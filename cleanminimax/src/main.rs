//! cleanminimax - analyze the MiniMax Code data directory and clean it up
//! only after a human confirmed every selected entry.

use cleanminimax_core::clean;
use cleanminimax_core::scan;
use cleanminimax_core::tree::{Forest, Node, NodeKind};

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use gpui::{
    div, prelude::*, px, rgb, uniform_list, AnyElement, App, Bounds, Context, Hsla, IntoElement,
    ParentElement, Render, SharedString, Styled, Window, WindowBounds, WindowOptions,
};
use gpui_component::{
    button::{Button, ButtonVariants as _},
    checkbox::Checkbox,
    theme::{Theme, ThemeMode},
    ActiveTheme as _, Sizable as _, StyledExt as _,
};
use gpui_platform::application;

use clean::{ExecReport, Pick, Plan};
use scan::Report;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tab {
    Overview,
    Tree,
    Cleaned,
}

impl Tab {
    const ALL: [Tab; 3] = [Tab::Overview, Tab::Tree, Tab::Cleaned];

    fn label(self) -> &'static str {
        match self {
            Tab::Overview => "空间总览",
            Tab::Tree => "会话树",
            Tab::Cleaned => "清理记录",
        }
    }
}

struct CleanApp {
    root: PathBuf,
    report: Option<Report>,
    forest: Option<Forest>,
    scanning: bool,
    error: Option<SharedString>,
    tab: Tab,
    /// Paths ticked for the next cleanup. A parent's subtree is always
    /// included when the parent is ticked.
    selected: Vec<PathBuf>,
    /// A plan waiting for the user's confirmation.
    pending: Option<Plan>,
    last_result: Option<ExecReport>,
    /// Categories whose notes are expanded.
    expanded: Vec<String>,
    /// Nodes the user explicitly collapsed or expanded. Everything else
    /// follows the default: only the project level is open.
    collapsed: Vec<String>,
    opened: Vec<String>,
}

impl CleanApp {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            report: None,
            forest: None,
            scanning: false,
            error: None,
            tab: Tab::Overview,
            selected: Vec::new(),
            pending: None,
            last_result: None,
            expanded: Vec::new(),
            collapsed: Vec::new(),
            opened: Vec::new(),
        }
    }

    fn start_scan(&mut self, cx: &mut Context<Self>) {
        if self.scanning {
            return;
        }
        self.scanning = true;
        self.error = None;
        let root = self.root.clone();
        cx.spawn(async move |this, cx| {
            let report = cx
                .background_executor()
                .spawn(async move { scan::scan(&root) })
                .await;
            this.update(cx, |app, cx| {
                app.scanning = false;
                app.forest = Some(Forest::build(&report));
                app.report = Some(report);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn is_selected(&self, path: &PathBuf) -> bool {
        self.selected.iter().any(|p| p == path)
    }

    /// Toggle a tree node: selecting a parent selects its whole subtree, and
    /// deselecting it deselects the subtree too.
    fn toggle_subtree(&mut self, index: usize) {
        let Some(forest) = &self.forest else { return };
        let paths: Vec<PathBuf> = forest
            .subtree(index)
            .into_iter()
            .filter_map(|i| forest.nodes[i].path.clone())
            .collect();
        if paths.is_empty() {
            return;
        }
        let all_selected = paths.iter().all(|p| self.is_selected(p));
        if all_selected {
            self.selected.retain(|p| !paths.contains(p));
        } else {
            for path in paths {
                if !self.is_selected(&path) {
                    self.selected.push(path);
                }
            }
        }
    }

    /// Everything starts closed: the tree opens on its top level (projects)
    /// only, and a node is open only when the user opened it.
    fn is_collapsed(&self, forest: &Forest, index: usize) -> bool {
        let id = &forest.nodes[index].id;
        if self.collapsed.iter().any(|p| p == id) {
            return true;
        }
        !self.opened.iter().any(|p| p == id)
    }

    fn toggle_collapsed(&mut self, forest: &Forest, index: usize) {
        let id = forest.nodes[index].id.clone();
        let closed = self.is_collapsed(forest, index);
        self.toggle_id(id, closed);
    }

    fn toggle_id(&mut self, id: String, closed: bool) {
        if closed {
            self.collapsed.retain(|p| *p != id);
            if !self.opened.iter().any(|p| *p == id) {
                self.opened.push(id);
            }
        } else {
            self.opened.retain(|p| *p != id);
            if !self.collapsed.iter().any(|p| *p == id) {
                self.collapsed.push(id);
            }
        }
    }

    /// Open or close every node in one go.
    fn set_all(&mut self, open: bool) {
        let Some(forest) = &self.forest else { return };
        let ids: Vec<String> = forest
            .nodes
            .iter()
            .filter(|n| n.is_expandable())
            .map(|n| n.id.clone())
            .collect();
        self.collapsed.clear();
        self.opened.clear();
        if open {
            self.opened = ids;
        }
        // Closed is the default, so closing everything only needs the reset.
    }

    /// Select every orphan entry (sessions and tasks) in one go.
    fn select_orphans(&mut self) {
        let Some(forest) = &self.forest else { return };
        let paths = forest.orphan_paths();
        for path in paths {
            if !self.is_selected(&path) {
                self.selected.push(path);
            }
        }
    }

    /// Build a plan from the current selection; nothing is deleted.
    fn build_plan(&mut self) {
        let Some(report) = &self.report else { return };
        let mut picks = Vec::new();
        for path in &self.selected {
            let (label, detail) = self.describe(report, path);
            picks.push(Pick {
                label,
                detail,
                path: path.clone(),
                blocked: clean::validate(&self.root, path).err(),
            });
        }
        self.pending = Some(Plan { picks });
    }

    fn describe(&self, report: &Report, path: &PathBuf) -> (String, String) {
        for item in report.sessions.iter().chain(report.tasks.iter()) {
            if &item.path == path {
                let kind = match item.kind {
                    scan::Kind::Session => {
                        if item.is_child { "子 Agent 会话" } else { "会话" }
                    }
                    scan::Kind::BackgroundTask => {
                        if item.is_child { "子 Agent 后台任务" } else { "后台任务" }
                    }
                };
                return (item.id.clone(), kind.to_string());
            }
        }
        (path.display().to_string(), String::new())
    }

    fn confirm_plan(&mut self, cx: &mut Context<Self>) {
        let Some(plan) = self.pending.take() else { return };
        let targets: Vec<PathBuf> = plan
            .picks
            .iter()
            .filter(|p| p.blocked.is_none())
            .map(|p| p.path.clone())
            .collect();
        if targets.is_empty() {
            return;
        }
        let root = self.root.clone();
        let result = clean::execute(&root, &targets);
        let mut gone = result.deleted.clone();
        gone.extend(result.covered.clone());
        self.selected.retain(|p| !gone.contains(p));
        self.last_result = Some(result);
        self.tab = Tab::Cleaned;
        self.start_scan(cx);
    }

    /// Flatten the forest into visible rows, honouring collapsed nodes.
    fn visible_rows(&self) -> Vec<usize> {
        let Some(forest) = &self.forest else {
            return Vec::new();
        };
        let mut rows = Vec::new();
        let mut stack: Vec<usize> = forest.roots.iter().rev().copied().collect();
        while let Some(index) = stack.pop() {
            rows.push(index);
            if self.is_collapsed(forest, index) {
                continue;
            }
            for child in forest.nodes[index].children.iter().rev() {
                stack.push(*child);
            }
        }
        rows
    }

    // ------------------------------------------------------------ overview

    fn header(&self, cx: &mut Context<Self>) -> AnyElement {
        let total = self
            .report
            .as_ref()
            .map(|r| scan::fmt_bytes(r.total_bytes))
            .unwrap_or_else(|| "-".to_string());
        let status = if self.scanning {
            "正在扫描…".to_string()
        } else if let Some(r) = &self.report {
            format!(
                "{} 个文件 · {} · 扫描耗时 {} ms",
                r.total_files, total, r.scanned_ms
            )
        } else {
            "尚未扫描".to_string()
        };
        div()
            .flex()
            .flex_col()
            .w_full()
            .gap_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .w_full()
                    .child(
                        div()
                            .flex()
                            .items_baseline()
                            .gap_3()
                            .child(
                                div()
                                    .text_xl()
                                    .font_bold()
                                    .child("cleanminimax"),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(cx.theme().muted_foreground)
                                    .child(format!("数据目录 {}", self.root.display())),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_3()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(cx.theme().muted_foreground)
                                    .child(status),
                            )
                            .child(
                                Button::new("rescan")
                                    .small()
                                    .label(if self.scanning { "扫描中…" } else { "重新扫描" })
                                    .on_click(cx.listener(|this, _, _, cx| this.start_scan(cx))),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .w_full()
                    .border_b_1()
                    .border_color(cx.theme().border)
                    .children(Tab::ALL.iter().map(|tab| {
                        let active = self.tab == *tab;
                        div()
                            .id(SharedString::from(tab.label()))
                            .px_3()
                            .py_1p5()
                            .text_sm()
                            .cursor_pointer()
                            .text_color(if active {
                                cx.theme().foreground
                            } else {
                                cx.theme().muted_foreground
                            })
                            .border_b_2()
                            .border_color(if active {
                                cx.theme().primary
                            } else {
                                cx.theme().transparent
                            })
                            .hover(|s| s.text_color(rgb(0xffffff)))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.tab = *tab;
                                cx.notify();
                            }))
                            .child(tab.label())
                    })),
            )
            .into_any_element()
    }

    fn overview(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(report) = &self.report else {
            return empty_state(cx);
        };
        let total = report.total_bytes.max(1);
        let muted = cx.theme().muted_foreground;
        let border = cx.theme().border;
        let primary = cx.theme().primary;
        let top_entries = report.top.iter().take(8).map(|t| {
            let pct = t.bytes * 100 / total;
            let mut color = primary;
            color.l = (primary.l * (0.35 + 0.65 * (t.bytes as f64 / total as f64).sqrt()) as f32)
                .min(0.85);
            div()
                .flex()
                .flex_col()
                .gap_1()
                .w_full()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .text_xs()
                        .child(div().child(t.name.clone()))
                        .child(
                            div()
                                .text_color(muted)
                                .child(format!("{} · {}%", scan::fmt_bytes(t.bytes), pct)),
                        ),
                )
                .child(
                    div()
                        .h(px(6.))
                        .rounded_full()
                        .bg(border)
                        .child(
                            div()
                                .h(px(6.))
                                .rounded_full()
                                .bg(color)
                                .w(px((t.bytes.min(total) as f64 / total as f64) as f32 * 520.0)),
                        ),
                )
        });

        let mut v2_rows = Vec::new();
        for g in report.v2.iter().take(10) {
            v2_rows.push(
                div()
                    .flex()
                    .justify_between()
                    .w_full()
                    .text_xs()
                    .child(div().child(g.label.clone()))
                    .child(
                        div()
                            .text_color(cx.theme().muted_foreground)
                            .child(scan::fmt_bytes(g.bytes)),
                    ),
            );
        }

        let categories: Vec<AnyElement> = report
            .categories
            .iter()
            .map(|cat| self.category_row(cat, cx))
            .collect();

        div()
            .flex_1()
            .flex()
            .flex_col()
            .gap_3()
            .min_h_0()
            .child(
                div()
                    .flex()
                    .gap_3()
                    .w_full()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_1()
                            .bg(cx.theme().background)
                            .border_1()
                            .border_color(cx.theme().border)
                            .rounded(cx.theme().radius)
                            .p_4()
                            .gap_2()
                            .child(
                                div()
                                    .flex()
                                    .justify_between()
                                    .items_center()
                                    .child(div().text_sm().child("总占用"))
                                    .child(
                                        div()
                                            .text_lg()
                                            .font_bold()
                                            .child(scan::fmt_bytes(report.total_bytes)),
                                    ),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(cx.theme().muted_foreground)
                                    .child(format!(
                                        "{} 个文件 · {} 条会话 · {} 条后台任务 · 孤儿 {} 项",
                                        report.total_files,
                                        report.sessions.len(),
                                        report.tasks.len(),
                                        report.orphan_sessions.len() + report.orphan_tasks.len()
                                    )),
                            )
                            .children(top_entries),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .w(px(360.))
                            .bg(cx.theme().background)
                            .border_1()
                            .border_color(cx.theme().border)
                            .rounded(cx.theme().radius)
                            .p_4()
                            .gap_1p5()
                            .child(div().text_sm().child("v2 目录构成"))
                            .children(v2_rows),
                    ),
            )
            .child(
                div()
                    .flex_col()
                    .flex_1()
                    .min_h_0()
                    .id("categories")
                    .overflow_y_scroll()
                    .gap_2()
                    .children(categories),
            )
            .into_any_element()
    }

    fn category_row(&self, cat: &scan::Category, cx: &mut Context<Self>) -> AnyElement {
        let expanded = self.expanded.iter().any(|k| k == &cat.key);
        let selectable = cat.deletable && cat.bytes > 0;
        let path = self.root.join(cat_path(&cat.key));
        let checked = self.is_selected(&path);
        let risk_color = match cat.risk.as_str() {
            "high" => cx.theme().danger,
            "medium" => cx.theme().warning,
            _ => cx.theme().success,
        };
        let risk_label = match cat.risk.as_str() {
            "high" => "高风险",
            "medium" => "中风险",
            _ => "低风险",
        };
        div()
            .flex()
            .flex_col()
            .gap_1p5()
            .p_3()
            .bg(cx.theme().background)
            .border_1()
            .border_color(cx.theme().border)
            .rounded(cx.theme().radius)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .child(
                        div()
                            .w(px(380.))
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .child(div().text_sm().font_semibold().child(cat.title.clone()))
                                    .child(badge(risk_label, risk_color)),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(cx.theme().muted_foreground)
                                    .child(cat.description.clone()),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .w(px(110.))
                            .child(div().text_sm().child(scan::fmt_bytes(cat.bytes)))
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(cx.theme().muted_foreground)
                                    .child(format!("{} 个文件", cat.files)),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_1()
                            .text_xs()
                            .text_color(cx.theme().muted_foreground)
                            .child(if expanded {
                                cat.note.clone()
                            } else {
                                cat.note.chars().take(46).collect::<String>()
                            }),
                    )
                    .child(
                        Button::new(SharedString::from(format!("toggle-{}", cat.key)))
                            .small()
                            .ghost()
                            .label(if expanded { "收起" } else { "原因" })
                            .on_click(cx.listener({
                                let key = cat.key.clone();
                                move |this, _, _, cx| {
                                    if let Some(pos) =
                                        this.expanded.iter().position(|k| *k == key)
                                    {
                                        this.expanded.remove(pos);
                                    } else {
                                        this.expanded.push(key.clone());
                                    }
                                    cx.notify();
                                }
                            })),
                    )
                    .when(selectable, |d| {
                        d.child(
                            Button::new(SharedString::from(format!("select-{}", cat.key)))
                                .small()
                                .when(checked, |b| b.primary())
                                .label(if checked { "已选入清理" } else { "选入清理" })
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    toggle_one(&mut this.selected, &path);
                                    cx.notify();
                                })),
                        )
                    })
                    .when(!selectable, |d| {
                        d.child(
                            div()
                                .px_2()
                                .py_1()
                                .text_xs()
                                .text_color(cx.theme().muted_foreground)
                                .child("不可清理"),
                        )
                    }),
            )
            .into_any_element()
    }

    // ------------------------------------------------------------ tree

    fn tree_view(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(forest) = &self.forest else {
            return empty_state(cx);
        };
        let rows = self.visible_rows();
        let selected_bytes = forest.selection_bytes(&self.selected);
        let orphan_count = forest.orphan_count();
        let summary = format!(
            "{} 个项目 · {} 个会话 · {} 条后台任务 · 孤儿 {} 项 · 已选 {} 项 · 约 {}",
            forest
                .roots
                .iter()
                .filter(|r| forest.nodes[**r].children.iter().any(|c| forest.nodes[*c].kind != NodeKind::Project))
                .count(),
            forest.nodes.iter().filter(|n| n.kind == NodeKind::Session).count(),
            forest.nodes.iter().filter(|n| n.kind == NodeKind::Task).count(),
            orphan_count,
            forest.selection_nodes(&self.selected).len(),
            scan::fmt_bytes(selected_bytes),
        );
        let toolbar = div()
            .flex()
            .items_center()
            .justify_between()
            .w_full()
            .child(
                div()
                    .text_xs()
                    .text_color(cx.theme().muted_foreground)
                    .child(summary),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        Button::new("expand-all")
                            .small()
                            .label("全部展开")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.set_all(true);
                                cx.notify();
                            })),
                    )
                    .child(
                        Button::new("collapse-all")
                            .small()
                            .label("全部折叠")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.set_all(false);
                                cx.notify();
                            })),
                    )
                    .child(
                        Button::new("select-orphans")
                            .small()
                            .when(orphan_count > 0, |b| b.warning())
                            .label(format!("一键全选孤儿 ({})", orphan_count))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.select_orphans();
                                cx.notify();
                            })),
                    )
                    .child(
                        Button::new("clear")
                            .small()
                            .label("清空选择")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.selected.clear();
                                cx.notify();
                            })),
                    )
                    .child(
                        Button::new("plan")
                            .small()
                            .primary()
                            .label("生成清理清单")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.build_plan();
                                cx.notify();
                            })),
                    ),
            );

        let header = div()
            .flex()
            .items_center()
            .w_full()
            .gap_3()
            .px_2()
            .py_1()
            .border_b_1()
            .border_color(cx.theme().border)
            .text_xs()
            .text_color(cx.theme().muted_foreground)
            .child(div().w(px(26.)).child("选"))
            .child(div().flex_1().child("项目 / 会话 / 后台任务（每层按更新时间从新到旧）"))
            .child(div().w(px(96.)).text_right().child("大小 / 子树"))
            .child(div().w(px(150.)).child("更新时间"))
            .child(div().w(px(110.)).child("类型"));

        let row_count = rows.len();
        let list = uniform_list(
            "tree-rows",
            row_count,
            cx.processor(move |this, range: std::ops::Range<usize>, _window, cx| {
                let Some(forest) = &this.forest else {
                    return Vec::<AnyElement>::new();
                };
                let visible = this.visible_rows();
                let mut out = Vec::with_capacity(range.len());
                for index in range {
                    let Some(node_index) = visible.get(index) else { continue };
                    out.push(this.tree_row(forest, *node_index, cx));
                }
                out
            }),
        )
        .flex_1()
        .min_h_0();

        div()
            .flex_1()
            .flex()
            .flex_col()
            .min_h_0()
            .gap_2()
            .child(toolbar)
            .child(header)
            .child(list)
            .into_any_element()
    }

    fn tree_row(&self, forest: &Forest, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let node: &Node = &forest.nodes[index];
        let path = node.path.clone();
        let checked = path.as_ref().map(|p| self.is_selected(p)).unwrap_or(false);
        let expandable = node.is_expandable();
        let collapsed = self.is_collapsed(forest, index);
        let subtree = forest.subtree(index);
        let session_count = subtree
            .iter()
            .filter(|i| forest.nodes[**i].kind == NodeKind::Session)
            .count();
        let task_count = subtree
            .iter()
            .filter(|i| forest.nodes[**i].kind == NodeKind::Task)
            .count();
        let has_orphan = node.has_orphan
            || subtree.iter().any(|i| forest.nodes[*i].has_orphan);

        let (kind_label, kind_color) = match node.kind {
            NodeKind::Project => {
                if node.label == "孤儿条目" {
                    ("孤儿条目", cx.theme().warning)
                } else if node.label == scan::UNASSIGNED {
                    ("未归类", cx.theme().muted_foreground)
                } else {
                    ("项目", cx.theme().primary)
                }
            }
            NodeKind::Session if node.is_child => ("子 Agent 会话", cx.theme().info),
            NodeKind::Session => ("会话", cx.theme().primary),
            NodeKind::Task if node.owner_session.is_some() => ("后台任务", cx.theme().success),
            NodeKind::Task => ("后台任务", cx.theme().muted_foreground),
        };

        let size_note = if node.kind == NodeKind::Project {
            scan::fmt_bytes(node.subtree_bytes)
        } else if !node.children.is_empty() {
            format!(
                "{} (子树 {})",
                scan::fmt_bytes(node.bytes),
                scan::fmt_bytes(node.subtree_bytes)
            )
        } else {
            scan::fmt_bytes(node.bytes)
        };

        let detail = match node.kind {
            NodeKind::Project => format!(
                "{} 个会话 · {} 条任务{}",
                session_count,
                task_count,
                if has_orphan { " · 含孤儿" } else { "" }
            ),
            NodeKind::Session => format!(
                "{} · {} 个文件{}",
                node.detail,
                node.files,
                if task_count > 0 {
                    format!(" · {} 条任务", task_count)
                } else {
                    String::new()
                }
            ),
            NodeKind::Task => node.detail.clone(),
        };

        let row_bg = if node.kind == NodeKind::Project {
            cx.theme().list_head
        } else if node.kind == NodeKind::Session {
            cx.theme().background
        } else {
            cx.theme().list_even
        };
        let row_hover = cx.theme().list_hover;
        let indent = node.depth as f32 * 16.;

        div()
            .flex()
            .items_center()
            .w_full()
            .gap_3()
            .px_2()
            .py_1()
            .border_b_1()
            .border_color(cx.theme().border)
            .text_xs()
            .bg(row_bg)
            .hover(move |s| s.bg(row_hover))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .pl(px(indent))
                    .child(
                        div()
                            .w(px(16.))
                            .id(SharedString::from(format!("exp-{}", node.id)))
                            .when(expandable, |d| {
                                d.cursor_pointer()
                                    .hover(|s| s.text_color(rgb(0xffffff)))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        if let Some(forest) = this.forest.clone() {
                                            this.toggle_collapsed(&forest, index);
                                        }
                                        cx.notify();
                                    }))
                                    .child(if collapsed { "▸" } else { "▾" })
                            })
                            .when(!expandable, |d| d.child(" ")),
                    )
                    .when_some(path.clone(), |d, path| {
                        d.child(
                            Checkbox::new(SharedString::from(format!("chk-{}", node.id)))
                                .checked(checked)
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.toggle_subtree(index);
                                    let _ = &path;
                                    cx.notify();
                                })),
                        )
                    })
                    .when(path.is_none(), |d| d.child(div().w(px(20.)))),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w_0()
                    .gap_0p5()
                    .child(
                        div()
                            .when(node.kind == NodeKind::Project, |d| {
                                d.font_semibold().text_sm()
                            })
                            .child(if node.label.is_empty() {
                                node.id.clone()
                            } else {
                                node.label.clone()
                            }),
                    )
                    .child(
                        div()
                            .text_color(cx.theme().muted_foreground)
                            .child(detail),
                    ),
            )
            .child(
                div()
                    .w(px(96.))
                    .text_right()
                    .child(size_note),
            )
            .child(
                div()
                    .w(px(150.))
                    .text_color(cx.theme().muted_foreground)
                    .child(if node.modified_ms == 0 {
                        "-".to_string()
                    } else {
                        format!(
                            "{} ({} 天前)",
                            fmt_ms(node.modified_ms),
                            age_days(node.modified_ms)
                        )
                    }),
            )
            .child(div().w(px(110.)).child(badge(kind_label, kind_color)))
            .into_any_element()
    }

    fn confirm_dialog(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(plan) = &self.pending else {
            return div().into_any_element();
        };
        let rows = plan.picks.iter().map(|p| {
            div()
                .flex()
                .justify_between()
                .w_full()
                .px_1()
                .py_1()
                .text_xs()
                .border_b_1()
                .border_color(cx.theme().border)
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .min_w_0()
                        .child(div().child(p.label.clone()))
                        .child(
                            div()
                                .text_color(cx.theme().muted_foreground)
                                .child(p.path.display().to_string()),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .text_right()
                        .child(scan::fmt_bytes(scan::measure(&p.path).1))
                        .when_some(p.blocked.clone(), |d, reason| {
                            d.child(div().text_color(cx.theme().danger).child(reason))
                        }),
                )
        });
        let blocked = plan.picks.iter().filter(|p| p.blocked.is_some()).count();
        div()
            .flex()
            .flex_col()
            .gap_2()
            .p_3()
            .bg(cx.theme().popover)
            .border_1()
            .border_color(cx.theme().danger)
            .rounded(cx.theme().radius_lg)
            .child(
                div()
                    .flex()
                    .justify_between()
                    .child(
                        div()
                            .text_sm()
                            .font_bold()
                            .child(format!(
                                "请确认清理清单（永久删除，不进回收站）· {} 项",
                                plan.picks.len()
                            )),
                    )
                    .child(
                        div().text_sm().text_color(cx.theme().danger).child(format!(
                            "{} 可释放{}",
                            scan::fmt_bytes(
                                plan.picks
                                    .iter()
                                    .filter(|p| p.blocked.is_none())
                                    .map(|p| scan::measure(&p.path).1)
                                    .sum()
                            ),
                            if blocked > 0 {
                                format!(" · {} 项被保护跳过", blocked)
                            } else {
                                String::new()
                            }
                        )),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .max_h(px(260.))
                    .id("plan-rows")
                    .overflow_y_scroll()
                    .children(rows),
            )
            .child(
                div()
                    .flex()
                    .justify_end()
                    .gap_2()
                    .child(
                        Button::new("cancel-plan").small().label("取消").on_click(
                            cx.listener(|this, _, _, cx| {
                                this.pending = None;
                                cx.notify();
                            }),
                        ),
                    )
                    .child(
                        Button::new("confirm-delete")
                            .small()
                            .danger()
                            .label("确认删除")
                            .on_click(cx.listener(|this, _, _, cx| this.confirm_plan(cx))),
                    ),
            )
            .into_any_element()
    }

    fn cleaned_tab(&self, cx: &mut Context<Self>) -> AnyElement {
        let Some(result) = &self.last_result else {
            return empty_state(cx);
        };
        div()
            .flex_1()
            .flex()
            .flex_col()
            .gap_2()
            .min_h_0()
            .child(div().text_sm().child(format!(
                "上次清理：释放 {} · 删除 {} 项 · 随父目录一并删除 {} 项 · 失败 {} · 跳过 {}",
                scan::fmt_bytes(result.freed_bytes),
                result.deleted.len(),
                result.covered.len(),
                result.failed.len(),
                result.skipped.len()
            )))
            .child(
                div()
                    .flex_1()
                    .min_h_0()
                    .id("cleaned-rows")
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .children(result.deleted.iter().map(|p| {
                        div()
                            .text_xs()
                            .text_color(cx.theme().success)
                            .child(format!("已删除  {}", p.display()))
                    }))
                    .children(result.covered.iter().map(|p| {
                        div()
                            .text_xs()
                            .text_color(cx.theme().success)
                            .child(format!("随父删除  {}", p.display()))
                    }))
                    .children(result.skipped.iter().map(|(p, why)| {
                        div()
                            .text_xs()
                            .text_color(cx.theme().warning)
                            .child(format!("已跳过  {}  ({})", p.display(), why))
                    }))
                    .children(result.failed.iter().map(|(p, why)| {
                        div()
                            .text_xs()
                            .text_color(cx.theme().danger)
                            .child(format!("失败    {}  ({})", p.display(), why))
                    })),
            )
            .into_any_element()
    }
}

// ---------------------------------------------------------------- helpers

fn fmt_ms(ms: u64) -> String {
    if ms == 0 {
        return "-".to_string();
    }
    let secs = ms / 1000;
    let days = (secs / 86400) as i64;
    let rem = (secs % 86400) as i64;
    let civil = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}",
        civil.0,
        civil.1,
        civil.2,
        rem / 3600,
        (rem % 3600) / 60
    )
}

fn age_days(ms: u64) -> u64 {
    if ms == 0 {
        return 0;
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    now.saturating_sub(ms) / 86_400_000
}

/// Howard Hinnant's days-to-civil algorithm.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    if m <= 2 {
        (y + 1, m, d)
    } else {
        (y, m, d)
    }
}

fn toggle_one(selected: &mut Vec<PathBuf>, path: &PathBuf) {
    if let Some(pos) = selected.iter().position(|p| p == path) {
        selected.remove(pos);
    } else {
        selected.push(path.clone());
    }
}

fn badge(text: impl Into<SharedString>, color: Hsla) -> AnyElement {
    div()
        .px_2()
        .py_0p5()
        .rounded_full()
        .bg(color.opacity(0.14))
        .text_color(color)
        .text_xs()
        .child(text.into())
        .into_any_element()
}

fn cat_path(key: &str) -> &'static str {
    match key {
        "cat_v2_sessions" => "v2/sessions",
        "cat_v2_sqlite" => "v2/sqlite",
        "cat_v2_workspaces" => "v2/workspaces",
        "cat_v2_plugin_data" => "v2/plugin-data",
        "cat_v2_observability" => "v2/observability",
        "cat_v2_plugin_cache" => "v2/plugin-cache",
        "cat_v2_assets" => "v2/assets",
        "cat_bg_tasks" => "background-tasks",
        "cat_computer_use" => "computer-use",
        "cat_bunny" => "bunny",
        "cat_builtin_skills" => ".builtin-skills",
        "cat_agents" => "agents",
        "cat_memory" => "memory",
        "cat_plugins" => "plugins",
        "cat_plugin_build" => "plugin-build",
        "cat_cache" => "cache",
        "cat_tmp_ia" => "tmp-ia",
        "cat_auth" => "auth",
        _ => "",
    }
}

fn empty_state(cx: &Context<CleanApp>) -> AnyElement {
    div()
        .flex_1()
        .flex()
        .items_center()
        .justify_center()
        .text_color(cx.theme().muted_foreground)
        .child("暂无数据")
        .into_any_element()
}

impl Render for CleanApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let body = match self.tab {
            Tab::Overview => self.overview(cx),
            Tab::Tree => self.tree_view(cx),
            Tab::Cleaned => self.cleaned_tab(cx),
        };
        let pending = self.pending.is_some();
        let dialog = if pending {
            self.confirm_dialog(cx)
        } else {
            div().into_any_element()
        };
        let mut view = div()
            .flex()
            .flex_col()
            .size_full()
            .bg(cx.theme().background)
            .text_color(cx.theme().foreground)
            .font_family(cx.theme().font_family.clone())
            .text_size(cx.theme().font_size)
            .p_4()
            .gap_3()
            .child(self.header(cx))
            .when_some(self.error.clone(), |d, err| {
                d.child(div().text_sm().text_color(cx.theme().danger).child(err))
            })
            .child(body)
            .when(pending, |d| d.child(dialog));
        if let Some(from) = self.pending.as_ref() {
            let _ = from;
        }
        let _ = &mut view;
        let _ = window;
        view
    }
}

fn default_root() -> PathBuf {
    if let Ok(root) = std::env::var("MINIMAX_DATA_DIR") {
        if !root.trim().is_empty() {
            return PathBuf::from(root);
        }
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        return PathBuf::from(profile).join(".minimax");
    }
    PathBuf::from(".minimax")
}

fn main() {
    let root = default_root();
    application().run(move |cx: &mut App| {
        gpui_component::init(cx);
        Theme::global_mut(cx).mode = ThemeMode::Dark;
        let bounds = Bounds::centered(None, gpui::size(px(1180.), px(800.)), cx);
        cx.open_window(
            WindowOptions {
                titlebar: Some(gpui::TitlebarOptions {
                    title: Some(SharedString::from("cleanminimax")),
                    ..Default::default()
                }),
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                ..Default::default()
            },
            move |_window, cx| {
                let root = root.clone();
                cx.new(move |cx| {
                    let mut app = CleanApp::new(root);
                    app.start_scan(cx);
                    app
                })
            },
        )
        .detach_and_log_err(cx);
        cx.activate(true);
    });
}
