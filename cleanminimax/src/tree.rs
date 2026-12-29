//! Session / background-task hierarchy, grouped by project.
//!
//! Shape of the forest:
//!
//! ```text
//! Project
//! ├── root session
//! │   ├── child / sub-agent session (depth is capped)
//! │   │   └── grandchild session (capped here)
//! │   │       └── background tasks of that leaf (not expandable)
//! │   └── background tasks of the root
//! └── orphan session (no parent, no children)
//!
//! 孤儿条目
//! ├── session-shaped directory with no readable session
//! └── background task no session references
//! ```
//!
//! Background tasks are attached to the session whose messages opened them.
//! A session's descendants are kept when the session is deleted, so the
//! subtree of a node is exactly what one cleanup of that node removes.

use std::collections::HashMap;

use crate::scan::{Kind, Report, UNASSIGNED};

/// Sessions are shown at most this deep (project is depth 0).
pub const MAX_SESSION_DEPTH: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NodeKind {
    Project,
    Session,
    Task,
}

#[derive(Clone, Debug)]
pub struct Node {
    /// Unique id: `project:<name>`, the session id, or the task id.
    pub id: String,
    pub kind: NodeKind,
    pub label: String,
    /// Secondary text: counts and size for a project, id / title for items.
    pub detail: String,
    /// The directory to remove (`Project` and `Session` nodes).
    pub path: Option<std::path::PathBuf>,
    pub parent: Option<usize>,
    pub children: Vec<usize>,
    pub depth: usize,
    /// File count and bytes of this node together with all descendants.
    pub subtree_files: u64,
    pub subtree_bytes: u64,
    pub files: u64,
    pub bytes: u64,
    pub modified_ms: u64,
    /// Session id a task belongs to (tasks only).
    pub owner_session: Option<String>,
    pub is_child: bool,
    /// This node or one of its descendants is an orphan entry.
    pub has_orphan: bool,
}

impl Node {
    fn new(id: String, kind: NodeKind, label: String) -> Self {
        Self {
            id,
            kind,
            label,
            detail: String::new(),
            path: None,
            parent: None,
            children: Vec::new(),
            depth: 0,
            subtree_files: 0,
            subtree_bytes: 0,
            files: 0,
            bytes: 0,
            modified_ms: 0,
            owner_session: None,
            is_child: false,
            has_orphan: false,
        }
    }

    pub fn is_expandable(&self) -> bool {
        matches!(self.kind, NodeKind::Project | NodeKind::Session) && !self.children.is_empty()
    }
}

/// Key of the group that collects entries belonging to no project.
pub const UNASSIGNED_KEY: &str = "未归类";
/// Key of the group that collects orphan entries.
pub const ORPHAN_KEY: &str = "孤儿条目";

#[derive(Clone, Debug, Default)]
pub struct Forest {
    pub nodes: Vec<Node>,
    pub roots: Vec<usize>,
}

impl Forest {
    pub fn build(report: &Report) -> Self {
        let mut forest = Forest::default();
        let mut project_nodes: HashMap<String, usize> = HashMap::new();

        // 1. Projects, in the order their sessions appear (largest first).
        for session in &report.sessions {
            let name = if session.project.is_empty() {
                UNASSIGNED.to_string()
            } else {
                session.project.clone()
            };
            if !project_nodes.contains_key(&name) {
                let index = forest.nodes.len();
                let node = Node::new(
                    format!("project:{}", name),
                    NodeKind::Project,
                    name.clone(),
                );
                forest.nodes.push(node);
                project_nodes.insert(name, index);
                forest.roots.push(index);
            }
        }
        // Always show the two special groups.
        for name in [UNASSIGNED_KEY, ORPHAN_KEY] {
            if !project_nodes.contains_key(name) {
                let index = forest.nodes.len();
                forest
                    .nodes
                    .push(Node::new(format!("project:{}", name), NodeKind::Project, name.to_string()));
                project_nodes.insert(name.to_string(), index);
                forest.roots.push(index);
            }
        }

        // 2. Sessions.
        let mut session_nodes: HashMap<String, usize> = HashMap::new();
        for session in &report.sessions {
            let project = if session.project.is_empty() {
                UNASSIGNED_KEY.to_string()
            } else {
                session.project.clone()
            };
            let project_index = *project_nodes.get(&project).unwrap_or(&0);
            let index = forest.nodes.len();
            let mut node = Node::new(session.id.clone(), NodeKind::Session, session.title.clone());
            node.detail = format!("{} · {} 个文件", session.id, session.files);
            node.path = Some(session.path.clone());
            node.files = session.files;
            node.bytes = session.bytes;
            node.modified_ms = session.modified_ms;
            node.is_child = session.is_child;
            node.parent = Some(project_index);
            forest.nodes.push(node);
            forest.nodes[project_index].children.push(index);
            session_nodes.insert(session.id.clone(), index);
        }

        // 3. Session parents, refusing self references and cycles.
        let links: Vec<(usize, Option<usize>)> = forest
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.kind == NodeKind::Session)
            .filter_map(|(i, n)| {
                let parent_id = report
                    .sessions
                    .iter()
                    .find(|s| s.id == n.id)
                    .and_then(|s| s.parent.clone())?;
                Some((i, session_nodes.get(&parent_id).copied()))
            })
            .collect();
        for (child, parent) in links {
            let Some(parent) = parent else { continue };
            if parent == child || forest.reaches(parent, child) {
                continue;
            }
            let old = forest.nodes[child].parent;
            if let Some(old) = old {
                forest.nodes[old].children.retain(|c| *c != child);
            }
            forest.nodes[child].parent = Some(parent);
            forest.nodes[parent].children.push(child);
        }

        // 4. Cap the session depth: deeper sessions keep their project as
        // parent (flattened), so the tree never nests without limit.
        forest.assign_depths();
        let mut promoted = true;
        while promoted {
            promoted = false;
            for index in 0..forest.nodes.len() {
                if forest.nodes[index].kind != NodeKind::Session
                    || forest.nodes[index].depth <= MAX_SESSION_DEPTH
                {
                    continue;
                }
                let Some(parent) = forest.nodes[index].parent else { continue };
                let Some(grand) = forest.nodes[parent].parent else { continue };
                forest.nodes[parent].children.retain(|c| *c != index);
                forest.nodes[index].parent = Some(grand);
                forest.nodes[grand].children.push(index);
                promoted = true;
            }
            forest.assign_depths();
        }

        // 5. Tasks under the session that opened them.
        for task in &report.tasks {
            let owner = task
                .owner_session
                .as_ref()
                .and_then(|id| session_nodes.get(id))
                .copied();
            let Some(owner) = owner else { continue };
            let index = forest.nodes.len();
            let mut node = Node::new(task.id.clone(), NodeKind::Task, task.title.clone());
            node.detail = format!("{} · {} 个文件", task.id, task.files);
            node.path = Some(task.path.clone());
            node.files = task.files;
            node.bytes = task.bytes;
            node.modified_ms = task.modified_ms;
            node.owner_session = task.owner_session.clone();
            node.is_child = true;
            node.parent = Some(owner);
            forest.nodes.push(node);
            forest.nodes[owner].children.push(index);
        }

        // 6. Orphan entries.
        let orphan_root = *project_nodes.get(ORPHAN_KEY).unwrap_or(&0);
        for item in report.orphan_sessions.iter().chain(report.orphan_tasks.iter()) {
            let index = forest.nodes.len();
            let mut node = Node::new(
                format!("orphan:{}", item.id),
                if item.kind == Kind::Session {
                    NodeKind::Session
                } else {
                    NodeKind::Task
                },
                if item.title.is_empty() {
                    item.id.clone()
                } else {
                    item.title.clone()
                },
            );
            node.detail = format!("{} · {} 个文件", item.id, item.files);
            node.path = Some(item.path.clone());
            node.files = item.files;
            node.bytes = item.bytes;
            node.modified_ms = item.modified_ms;
            node.owner_session = item.owner_session.clone();
            node.is_child = true;
            node.parent = Some(orphan_root);
            forest.nodes.push(node);
            forest.nodes[orphan_root].children.push(index);
        }
        forest.assign_depths();

        // 7. Subtree totals (post-order over the display order).
        let order = forest.display_order();
        for index in order.into_iter().rev() {
            let mut files = forest.nodes[index].files;
            let mut bytes = forest.nodes[index].bytes;
            for child in &forest.nodes[index].children {
                files += forest.nodes[*child].subtree_files;
                bytes += forest.nodes[*child].subtree_bytes;
            }
            let orphan = forest.nodes[index].kind != NodeKind::Project
                && forest.nodes[index].parent == Some(orphan_root);
            forest.nodes[index].subtree_files = files;
            forest.nodes[index].subtree_bytes = bytes;
            forest.nodes[index].has_orphan = orphan;
        }
        // A project has no time of its own: it shows the newest activity below
        // it, so the project level can be ordered by recency too.
        for index in 0..forest.nodes.len() {
            if forest.nodes[index].kind != NodeKind::Project {
                continue;
            }
            let latest = forest
                .subtree(index)
                .into_iter()
                .map(|i| forest.nodes[i].modified_ms)
                .max()
                .unwrap_or(0);
            forest.nodes[index].modified_ms = latest;
        }
        // Project labels carry their totals.
        for root in forest.roots.clone() {
            let sessions = forest.nodes[root]
                .children
                .iter()
                .filter(|c| forest.nodes[**c].kind == NodeKind::Session)
                .count();
            let tasks = forest
                .subtree(root)
                .into_iter()
                .filter(|i| forest.nodes[*i].kind == NodeKind::Task)
                .count();
            let bytes = forest.nodes[root].subtree_bytes;
            forest.nodes[root].detail = format!(
                "{} 个会话 · {} 条任务 · {}",
                sessions,
                tasks,
                crate::scan::fmt_bytes(bytes)
            );
        }

        // 8. Order every level newest first, so the top of each list is what a
        // human would check first. The special groups stay below real projects
        // and ties fall back to size.
        let weights: Vec<(u64, u64, u64)> = forest
            .nodes
            .iter()
            .map(|n| {
                let special = n.kind == NodeKind::Project
                    && (n.label == ORPHAN_KEY || n.label == UNASSIGNED_KEY);
                (!special as u64, n.modified_ms, n.subtree_bytes)
            })
            .collect();
        for node in &mut forest.nodes {
            node.children
                .sort_by(|a, b| weights[*b].cmp(&weights[*a]));
        }
        let mut roots = forest.roots.clone();
        roots.sort_by(|a, b| weights[*b].cmp(&weights[*a]));
        forest.roots = roots;
        forest
    }

    /// Whether `from` can reach `target` through parent links.
    fn reaches(&self, from: usize, target: usize) -> bool {
        let mut cursor = Some(from);
        let mut hops = 0;
        while let Some(node) = cursor {
            if node == target || hops > self.nodes.len() {
                return true;
            }
            cursor = self.nodes[node].parent;
            hops += 1;
        }
        false
    }

    fn assign_depths(&mut self) {
        let mut depths = vec![usize::MAX; self.nodes.len()];
        let mut stack: Vec<(usize, usize)> = self.roots.iter().map(|i| (*i, 0)).collect();
        while let Some((index, depth)) = stack.pop() {
            if depths[index] <= depth {
                continue;
            }
            depths[index] = depth;
            for child in &self.nodes[index].children {
                stack.push((*child, depth + 1));
            }
        }
        for (index, depth) in depths.into_iter().enumerate() {
            self.nodes[index].depth = if depth == usize::MAX { 0 } else { depth };
        }
    }

    /// Depth-first order of every node.
    pub fn display_order(&self) -> Vec<usize> {
        let mut out = Vec::with_capacity(self.nodes.len());
        let mut stack: Vec<usize> = self.roots.iter().rev().copied().collect();
        while let Some(index) = stack.pop() {
            out.push(index);
            for child in self.nodes[index].children.iter().rev() {
                stack.push(*child);
            }
        }
        out
    }

    /// Indices of `index` and every descendant, parents first.
    pub fn subtree(&self, index: usize) -> Vec<usize> {
        let mut out = Vec::new();
        let mut stack = vec![index];
        while let Some(current) = stack.pop() {
            out.push(current);
            stack.extend(self.nodes[current].children.iter().rev().copied());
        }
        out
    }

    pub fn find(&self, path: &std::path::Path) -> Option<usize> {
        self.nodes
            .iter()
            .position(|n| n.path.as_deref() == Some(path))
    }

    pub fn find_id(&self, id: &str) -> Option<usize> {
        self.nodes.iter().position(|n| n.id == id)
    }

    /// Count of orphan entries (sessions + tasks) in the forest.
    pub fn orphan_count(&self) -> usize {
        self.nodes.iter().filter(|n| n.has_orphan).count()
    }

    /// The paths one cleanup has to remove to clear every orphan entry.
    ///
    /// Orphans are distinct directories, so each is listed once; selecting a
    /// parent in the tree still selects its subtree through the checkbox.
    pub fn orphan_paths(&self) -> Vec<std::path::PathBuf> {
        let mut out: Vec<std::path::PathBuf> = Vec::new();
        for node in self.nodes.iter().filter(|n| n.has_orphan) {
            let Some(path) = &node.path else { continue };
            if !out.contains(path) {
                out.push(path.clone());
            }
        }
        out
    }

    /// Selected paths, each once, resolved to the node that holds its size.
    pub fn selection_nodes(&self, selected: &[std::path::PathBuf]) -> Vec<usize> {
        let mut out: Vec<usize> = Vec::new();
        for path in selected {
            if let Some(index) = self.find(path) {
                if !out.contains(&index) {
                    out.push(index);
                }
            }
        }
        out
    }

    /// Bytes a cleanup of `selected` frees.
    ///
    /// Every selected directory counts with its own size: sessions of one
    /// project are separate directories, so a parent and a child are two
    /// independent deletions and neither may be counted twice.
    pub fn selection_bytes(&self, selected: &[std::path::PathBuf]) -> u64 {
        self.selection_nodes(selected)
            .into_iter()
            .map(|i| self.nodes[i].bytes)
            .sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scan::Item;
    use std::path::PathBuf;

    fn item(
        kind: Kind,
        id: &str,
        bytes: u64,
        parent: Option<&str>,
        owner: Option<&str>,
        project: &str,
    ) -> Item {
        Item {
            kind,
            id: id.to_string(),
            path: PathBuf::from(format!("C:/data/{}", id)),
            files: 1,
            bytes,
            modified_ms: 0,
            is_child: parent.is_some(),
            parent: parent.map(str::to_string),
            title: String::new(),
            owner_session: owner.map(str::to_string),
            project: project.to_string(),
        }
    }

    fn report() -> Report {
        Report {
            sessions: vec![
                item(Kind::Session, "A", 100, None, None, "D:\\Code\\alpha"),
                item(Kind::Session, "B", 30, Some("A"), None, "D:\\Code\\alpha"),
                item(Kind::Session, "C", 10, None, None, "D:\\Code\\beta"),
                item(Kind::Session, "D", 5, Some("C"), None, "D:\\Code\\beta"),
                item(Kind::Session, "E", 4, Some("D"), None, "D:\\Code\\beta"),
                item(Kind::Session, "F", 3, Some("E"), None, "D:\\Code\\beta"),
                item(Kind::Session, "G", 2, Some("F"), None, "D:\\Code\\beta"),
            ],
            tasks: vec![
                item(Kind::BackgroundTask, "t1", 5, None, Some("B"), ""),
                item(Kind::BackgroundTask, "t2", 7, None, Some("G"), ""),
            ],
            orphan_tasks: vec![item(Kind::BackgroundTask, "t3", 9, None, None, "")],
            ..Default::default()
        }
    }

    #[test]
    fn projects_are_the_roots_and_sessions_nest_below_them() {
        let forest = Forest::build(&report());
        let roots: Vec<&str> = forest
            .roots
            .iter()
            .map(|i| forest.nodes[*i].label.as_str())
            .collect();
        assert!(roots.contains(&"D:\\Code\\alpha"));
        assert!(roots.contains(&"D:\\Code\\beta"));
        assert!(roots.contains(&ORPHAN_KEY));
        assert!(roots.contains(&UNASSIGNED_KEY));
        let a = forest.find_id("A").unwrap();
        let b = forest.find_id("B").unwrap();
        assert_eq!(forest.nodes[b].parent, Some(a));
        assert_eq!(forest.nodes[a].depth, 1);
    }

    #[test]
    fn tasks_hang_under_their_owner_and_orphans_are_separate() {
        let forest = Forest::build(&report());
        let b = forest.find_id("B").unwrap();
        let t1 = forest.find_id("t1").unwrap();
        assert_eq!(forest.nodes[t1].parent, Some(b));
        let t3 = forest.find_id("orphan:t3").unwrap();
        let orphan_root = forest.find_id("project:孤儿条目").unwrap();
        assert_eq!(forest.nodes[t3].parent, Some(orphan_root));
        assert!(forest.nodes[t3].has_orphan);
    }

    #[test]
    fn session_depth_is_capped() {
        let forest = Forest::build(&report());
        for node in &forest.nodes {
            if node.kind == NodeKind::Session {
                assert!(node.depth <= MAX_SESSION_DEPTH, "{} at {}", node.id, node.depth);
            }
        }
        // The deepest session is still reachable from its project.
        let g = forest.find_id("G").unwrap();
        let project = forest.find_id("project:D:\\Code\\beta").unwrap();
        assert!(forest.subtree(project).contains(&g));
    }

    #[test]
    fn subtree_bytes_include_descendants() {
        let forest = Forest::build(&report());
        let a = forest.find_id("A").unwrap();
        // A 100 + B 30 + t1 5
        assert_eq!(forest.nodes[a].subtree_bytes, 135);
    }

    #[test]
    fn cycles_are_broken() {
        let r = Report {
            sessions: vec![
                item(Kind::Session, "A", 1, Some("B"), None, "p"),
                item(Kind::Session, "B", 1, Some("A"), None, "p"),
            ],
            ..Default::default()
        };
        let forest = Forest::build(&r);
        let project = forest.find_id("project:p").unwrap();
        assert_eq!(forest.subtree(project).len(), 3);
    }

    #[test]
    fn every_level_is_ordered_newest_first() {
        let mut r = report();
        // B (child of A) is newer than its sibling-less parent; C is the
        // newest root session of its project.
        for session in &mut r.sessions {
            session.modified_ms = match session.id.as_str() {
                "A" => 100,
                "B" => 900,
                "C" => 500,
                "D" => 700,
                _ => 0,
            };
        }
        let forest = Forest::build(&r);
        // Children of the same parent are newest first.
        let a = forest.find_id("A").unwrap();
        let times: Vec<u64> = forest.nodes[a]
            .children
            .iter()
            .map(|c| forest.nodes[*c].modified_ms)
            .collect();
        let mut sorted = times.clone();
        sorted.sort_by(|x, y| y.cmp(x));
        assert_eq!(times, sorted);
        // A project shows the newest activity below it.
        let alpha = forest.find_id("project:D:\\Code\\alpha").unwrap();
        assert_eq!(forest.nodes[alpha].modified_ms, 900);
        // Real projects come before the special groups.
        let first_special = forest
            .roots
            .iter()
            .position(|i| {
                let n = &forest.nodes[*i];
                n.label == ORPHAN_KEY || n.label == UNASSIGNED_KEY
            })
            .unwrap();
        assert!(forest.roots[..first_special]
            .iter()
            .all(|i| forest.nodes[*i].label != ORPHAN_KEY
                && forest.nodes[*i].label != UNASSIGNED_KEY));
    }

    #[test]
    fn every_orphan_is_selectable_in_one_go() {
        let forest = Forest::build(&report());
        let paths = forest.orphan_paths();
        let t3 = forest.find_id("orphan:t3").unwrap();
        assert_eq!(paths, vec![forest.nodes[t3].path.clone().unwrap()]);
        assert_eq!(paths.len(), forest.orphan_count());
    }

    #[test]
    fn a_nested_orphan_is_listed_once_per_directory() {
        let r = Report {
            orphan_sessions: vec![item(Kind::Session, "P", 10, None, None, "")],
            orphan_tasks: vec![item(Kind::BackgroundTask, "T", 4, None, None, "")],
            ..Default::default()
        };
        let mut forest = Forest::build(&r);
        // Put the task under the orphan session, as a real nesting would.
        let p = forest.find_id("orphan:P").unwrap();
        let t = forest.find_id("orphan:T").unwrap();
        let root = forest.nodes[t].parent.unwrap();
        forest.nodes[root].children.retain(|c| *c != t);
        forest.nodes[p].children.push(t);
        forest.nodes[t].parent = Some(p);
        let paths = forest.orphan_paths();
        // Two distinct directories, each listed exactly once.
        assert_eq!(paths.len(), 2);
        assert_ne!(paths[0], paths[1]);
        assert_eq!(forest.selection_bytes(&paths), 14);
    }

    #[test]
    fn selected_size_counts_each_directory_once() {
        let forest = Forest::build(&report());
        let a = forest.nodes[forest.find_id("A").unwrap()].path.clone().unwrap();
        let b = forest.nodes[forest.find_id("B").unwrap()].path.clone().unwrap();
        assert_eq!(forest.selection_bytes(std::slice::from_ref(&a)), 100);
        // Both are separate directories: each counts once, none twice.
        assert_eq!(forest.selection_bytes(&[a.clone(), b]), 130);
        assert_eq!(forest.selection_bytes(&[a, a2()]), 100);
    }

    fn a2() -> std::path::PathBuf {
        std::path::PathBuf::from("C:/data/A")
    }
}
