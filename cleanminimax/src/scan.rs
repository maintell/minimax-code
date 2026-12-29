//! Read-only analysis of a MiniMax Code data directory.
//!
//! Nothing in this module writes, moves or deletes anything: it walks the
//! directory, measures every entry and derives the tables the UI shows.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Files above this size get their first bytes inspected.
const HEAD_BYTES: usize = 4096;

#[derive(Clone, Debug, Default)]
pub struct Group {
    pub label: String,
    pub files: u64,
    pub bytes: u64,
}

#[derive(Clone, Debug, Default)]
pub struct TopEntry {
    pub name: String,
    pub is_dir: bool,
    pub files: u64,
    pub bytes: u64,
    pub modified_ms: u64,
}

#[derive(Clone, Debug, Default)]
pub struct Category {
    /// Stable key used by the selection model.
    pub key: String,
    pub title: String,
    pub description: String,
    pub files: u64,
    pub bytes: u64,
    /// `low` / `medium` / `high`
    pub risk: String,
    pub deletable: bool,
    /// Why it is or is not safe to delete.
    pub note: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Session,
    BackgroundTask,
}

#[derive(Clone, Debug)]
pub struct Item {
    pub kind: Kind,
    /// Opaque id (session id or `bg_...` id).
    pub id: String,
    /// Absolute path that a cleanup would remove.
    pub path: PathBuf,
    pub files: u64,
    pub bytes: u64,
    pub modified_ms: u64,
    /// Child / sub-agent session (spawned by a parent session).
    pub is_child: bool,
    pub parent: Option<String>,
    /// Short title, taken from the session manifest or the task output.
    pub title: String,
    /// Id of the session whose messages opened this background task.
    pub owner_session: Option<String>,
    /// Project this item belongs to (inferred from the conversation).
    pub project: String,
}

#[derive(Clone, Debug, Default)]
pub struct Report {
    pub root: PathBuf,
    pub scanned_ms: u64,
    pub total_bytes: u64,
    pub total_files: u64,
    pub top: Vec<TopEntry>,
    pub v2: Vec<Group>,
    pub categories: Vec<Category>,
    pub sessions: Vec<Item>,
    pub tasks: Vec<Item>,
    pub session_bytes: u64,
    pub task_bytes: u64,
    /// Session directories that could not be read as a session (no manifest
    /// or an unparsable one), plus tasks with no owning session.
    pub orphan_sessions: Vec<Item>,
    pub orphan_tasks: Vec<Item>,
    pub errors: Vec<String>,
}

impl Report {
    pub fn category(&self, key: &str) -> Option<&Category> {
        self.categories.iter().find(|c| c.key == key)
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Human readable byte size (`1.9 GB`, `109.6 MB`, `512 B`).
pub fn fmt_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{} {}", bytes, UNITS[0])
    } else {
        format!("{:.1} {}", value, UNITS[unit])
    }
}

/// Measure a directory tree (or a single file) without following symlinks.
pub fn measure(path: &Path) -> (u64, u64) {
    let mut files = 0u64;
    let mut bytes = 0u64;
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(_) => return (0, 0),
    };
    if meta.is_file() {
        return (1, meta.len());
    }
    if !meta.is_dir() {
        return (0, 0);
    }
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.file_type() else { continue };
            if meta.is_dir() {
                stack.push(entry.path());
            } else if meta.is_file() {
                files += 1;
                bytes += entry.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    (files, bytes)
}

fn modified_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn read_head(path: &Path) -> Vec<u8> {
    let Ok(mut f) = fs::File::open(path) else {
        return Vec::new();
    };
    let mut buf = vec![0u8; HEAD_BYTES];
    match f.read(&mut buf) {
        Ok(n) => {
            buf.truncate(n);
            buf
        }
        Err(_) => Vec::new(),
    }
}

#[allow(dead_code)]
fn read_tail(path: &Path, bytes: u64) -> String {
    let Ok(mut f) = fs::File::open(path) else {
        return String::new();
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let take = bytes.min(len);
    if f.seek(SeekFrom::End(-(take as i64))).is_err() {
        return String::new();
    }
    let mut buf = Vec::with_capacity(take as usize);
    let _ = f.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

fn json_field(text: &str, key: &str) -> Option<String> {
    let needle = format!("\"{}\"", key);
    let start = text.find(&needle)? + needle.len();
    let rest = &text[start..];
    let colon = rest.find(':')?;
    let rest = rest[colon + 1..].trim_start();
    if !rest.starts_with('"') {
        // number or bare token
        let end = rest
            .find(|c: char| c == ',' || c == '}' || c == '\n')
            .unwrap_or(rest.len());
        return Some(rest[..end].trim().to_string());
    }
    let mut out = String::new();
    let mut chars = rest[1..].chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                if let Some(n) = chars.next() {
                    out.push(n);
                }
            }
            '"' => return Some(out),
            c => out.push(c),
        }
    }
    Some(out)
}

fn classify_session_text(text: &str) -> (bool, Option<String>) {
    let parent = json_field(text, "parentSessionId");
    let child = parent.is_some()
        || text.contains("\"kind\":\"child\"")
        || text.contains("\"kind\": \"child\"");
    (child, parent)
}

/// Pull the first string value of `"text": "..."` and unescape it.
fn first_text_field(line: &str) -> Option<String> {
    for marker in ["\"text\":\"", "\"text\": \""] {
        if let Some(pos) = line.find(marker) {
            let rest = &line[pos + marker.len()..];
            let mut out = String::new();
            let mut chars = rest.chars();
            while let Some(c) = chars.next() {
                match c {
                    '\\' => {
                        if let Some(n) = chars.next() {
                            out.push(match n {
                                'n' | 'r' | 't' => ' ',
                                'u' => {
                                    let hex: String = chars.by_ref().take(4).collect();
                                    u32::from_str_radix(&hex, 16)
                                        .ok()
                                        .and_then(char::from_u32)
                                        .unwrap_or(' ')
                                }
                                other => other,
                            });
                        }
                    }
                    '"' => return Some(out),
                    c => out.push(c),
                }
            }
            return Some(out);
        }
    }
    None
}

/// Is this a plausible human title line?
fn is_title_line(t: &str) -> bool {
    !t.is_empty()
        && !t.starts_with('<')
        && !t.starts_with('-')
        && !t.starts_with('#')
        && !t.starts_with("```")
        && !t.starts_with('{')
        && !t.starts_with('[')
        && !t.starts_with(|c: char| c.is_ascii_digit())
        && !t.contains("\":")
        && !t.contains("matches")
}

/// Project name shown for sessions whose project cannot be inferred.
pub const UNASSIGNED: &str = "未归类";

/// Guess the project a session belongs to from the paths its conversation
/// mentions. A Windows drive path is taken, its prefix cut down to two
/// components (`D:\Code\minimax-code` -> `D:\Code`), the noise roots are
/// dropped, and the most frequent remainder wins.
fn infer_project(line: &str) -> Option<String> {
    // Every path contributes at each prefix length, so a specific project
    // outranks a drive that merely appears often.
    let mut counts: HashMap<String, usize> = HashMap::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i + 3 < bytes.len() {
        let c = bytes[i];
        let drive = c.is_ascii_uppercase()
            && bytes[i + 1] == b':'
            && (bytes[i + 2] == b'\\' || bytes[i + 2] == b'/');
        if drive {
            let start = i + 3;
            let mut end = start;
            while end < bytes.len() {
                let b = bytes[end];
                if b.is_ascii_alphanumeric() || matches!(b, b'\\' | b'/' | b'_' | b'-' | b'.' | b' ') {
                    end += 1;
                } else {
                    break;
                }
            }
            let parts: Vec<&str> = line[start..end]
                .split(|c| c == '\\' || c == '/')
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .filter(|p| !p.contains(' '))
                .take(3)
                .collect();
            if let Some(first) = parts.first() {
                let noisy = ["Users", "Windows", "Program", "ProgramData", "Temp", "tmp"]
                    .iter()
                    .any(|n| first.eq_ignore_ascii_case(n));
                if !noisy {
                    for len in 2..=parts.len() {
                        let key = format!("{}:\\{}", c as char, parts[..len].join("\\"));
                        *counts.entry(key).or_default() += 1;
                    }
                }
            }
            i = end;
            continue;
        }
        i += 1;
    }
    counts
        .into_iter()
        // Prefer the most mentioned, then the more specific, then drive order.
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)))
        .map(|(k, _)| k)
}

/// First real prose line of a session: title, the parent session id when the
/// runtime injected a `parentSessionId` block (child / sub-agent session), and
/// the inferred project.
fn session_probe(messages: &Path) -> (String, Option<String>, String) {
    let Ok(f) = fs::File::open(messages) else {
        return (String::new(), None, UNASSIGNED.to_string());
    };
    let mut title = String::new();
    let mut parent = None;
    let mut project = None;
    let mut searched = 0usize;
    for line in BufReader::new(f).lines().take(3).flatten() {
        searched += 1;
        if parent.is_none() {
            parent = json_field(&line, "parentSessionId");
        }
        if title.is_empty() {
            if let Some(text) = first_text_field(&line) {
                // Skip injected harness blocks: keep the first line of real prose.
                for raw in text.split('\n') {
                    let t = raw.trim();
                    if is_title_line(t) {
                        title = t.chars().take(80).collect();
                        break;
                    }
                }
            }
        }
        if project.is_none() {
            project = infer_project(&line);
        }
    }
    let _ = searched;
    (
        title,
        parent,
        project.unwrap_or_else(|| UNASSIGNED.to_string()),
    )
}

fn collect_session_dirs(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if !ft.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.contains("-session_") {
            out.push(entry.path());
        } else {
            collect_session_dirs(&entry.path(), out);
        }
    }
}

fn scan_sessions(root: &Path, report: &mut Report) {
    let dir = root.join("v2").join("sessions");
    if !dir.is_dir() {
        return;
    }
    let mut dirs = Vec::new();
    collect_session_dirs(&dir, &mut dirs);
    for path in dirs {
        let (files, bytes) = measure(&path);
        let manifest = path.join("manifest.json");
        let head = read_head(&manifest);
        let text = String::from_utf8_lossy(&head);
        let id = json_field(&text, "sessionId").unwrap_or_else(|| {
            path.file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default()
        });
        let (probe_title, probe_parent, project) =
            session_probe(&path.join("messages.jsonl"));
        let (manifest_child, manifest_parent) = classify_session_text(&text);
        let (is_child, parent) = if manifest_child || probe_parent.is_some() {
            (true, probe_parent.or(manifest_parent))
        } else {
            (false, None)
        };
        let title = probe_title;
        if id.is_empty() || text.trim().is_empty() {
            // A session-shaped directory that holds no readable session.
            report.orphan_sessions.push(Item {
                kind: Kind::Session,
                id: if id.is_empty() {
                    path.file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default()
                } else {
                    id
                },
                path: path.clone(),
                files,
                bytes,
                modified_ms: modified_ms(&path),
                is_child: false,
                parent: None,
                title: "无法解析的会话目录".to_string(),
                owner_session: None,
                project: UNASSIGNED.to_string(),
            });
            continue;
        }
        report.sessions.push(Item {
            kind: Kind::Session,
            id,
            path: path.clone(),
            files,
            bytes,
            modified_ms: modified_ms(&path),
            is_child,
            parent,
            title,
            owner_session: None,
            project,
        });
    }
    report.sessions.sort_by(|a, b| b.bytes.cmp(&a.bytes));
    report.session_bytes = report.sessions.iter().map(|s| s.bytes).sum();
}

/// Extract every `bg_<uuid>` token from a line.
fn bg_ids(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = line;
    while let Some(pos) = rest.find("bg_") {
        rest = &rest[pos + 3..];
        let end = rest
            .find(|c: char| !(c.is_ascii_hexdigit() || c == '-'))
            .unwrap_or(rest.len());
        let candidate = &rest[..end];
        if candidate.len() == 36 {
            out.push(format!("bg_{}", candidate));
        }
        rest = &rest[end..];
    }
    out
}

/// Map every background task id to the session whose messages opened it,
/// and collect each session's inferred project.
///
/// A session's `messages.jsonl` mentions the `bg_...` id of each background
/// command it started, so the first (smallest-path) mention wins. Reads are
/// streamed line by line and only the ids in `wanted` are matched.
fn task_owners(
    root: &Path,
    wanted: &HashSet<String>,
) -> (HashMap<String, String>, HashMap<String, String>) {
    let mut owners = HashMap::new();
    let mut projects = HashMap::new();
    let mut remaining = wanted.len();
    if wanted.is_empty() {
        return (owners, projects);
    }
    let dir = root.join("v2").join("sessions");
    let mut dirs = Vec::new();
    collect_session_dirs(&dir, &mut dirs);
    for path in dirs {
        if remaining == 0 {
            break;
        }
        let manifest = read_head(&path.join("manifest.json"));
        let session_id = match json_field(&String::from_utf8_lossy(&manifest), "sessionId") {
            Some(id) => id,
            None => continue,
        };
        let Ok(f) = fs::File::open(path.join("messages.jsonl")) else {
            continue;
        };
        let mut found = HashSet::new();
        let mut project = None;
        for line in BufReader::new(f).lines().map_while(Result::ok) {
            if project.is_none() {
                project = infer_project(&line);
            }
            if !line.contains("bg_") {
                continue;
            }
            for id in bg_ids(&line) {
                if wanted.contains(&id) && !found.contains(&id) {
                    found.insert(id.clone());
                    owners.insert(id, session_id.clone());
                }
            }
            if found.len() == wanted.len() && project.is_some() {
                break;
            }
        }
        if let Some(project) = project {
            projects.insert(session_id, project);
        }
        remaining = wanted.iter().filter(|id| !owners.contains_key(*id)).count();
    }
    (owners, projects)
}

fn scan_tasks(root: &Path, report: &mut Report) {
    let dir = root.join("background-tasks");
    if !dir.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if !ft.is_dir() {
            continue;
        }
        let path = entry.path();
        let id = entry.file_name().to_string_lossy().into_owned();
        let (files, bytes) = measure(&path);
        // A background command that was really a child Agent prints its
        // agent/session banner near the top of output.log.
        let head = String::from_utf8_lossy(&read_head(&path.join("output.log"))).into_owned();
        let is_child = head.contains("agent_name")
            || head.contains("parentSessionId")
            || head.contains("Subagent")
            || head.contains("subagent");
        // Lead with what the output looks like it is: a compile/test line, a
        // command, or plain text. The task id stays in the detail line.
        let first = head
            .lines()
            .map(|l| l.trim())
            .find(|l| !l.is_empty())
            .unwrap_or("");
        let title = if first.contains(": error") || first.starts_with("error") {
            format!("编译/运行错误 · {}", first.chars().take(60).collect::<String>())
        } else if first.contains("test ") || first.contains("TESTS") {
            format!("测试输出 · {}", first.chars().take(60).collect::<String>())
        } else if first.starts_with('>') || first.starts_with('$') {
            format!("命令 · {}", first.trim_start_matches(['>', '$']).trim())
        } else {
            first.chars().take(80).collect()
        }
        .chars()
        .take(90)
        .collect::<String>();
        report.tasks.push(Item {
            kind: Kind::BackgroundTask,
            id,
            path: path.clone(),
            files,
            bytes,
            modified_ms: modified_ms(&path),
            is_child,
            parent: json_field(&head, "parentSessionId"),
            title,
            owner_session: None,
            project: UNASSIGNED.to_string(),
        });
    }
    // Attach tasks to the session that opened them.
    let wanted: HashSet<String> = report.tasks.iter().map(|t| t.id.clone()).collect();
    let (owners, projects) = task_owners(root, &wanted);
    // A session with no project of its own inherits the one found while
    // mapping its tasks.
    for session in &mut report.sessions {
        if session.project == UNASSIGNED {
            if let Some(project) = projects.get(&session.id) {
                session.project = project.clone();
            }
        }
    }
    let project_of: HashMap<String, String> = report
        .sessions
        .iter()
        .map(|s| (s.id.clone(), s.project.clone()))
        .collect();
    for task_item in &mut report.tasks {
        task_item.owner_session = owners.get(&task_item.id).cloned();
        if let Some(owner) = &task_item.owner_session {
            task_item.is_child = true;
            task_item.project = project_of
                .get(owner)
                .cloned()
                .unwrap_or_else(|| UNASSIGNED.to_string());
        }
    }
    let orphans: Vec<Item> = report
        .tasks
        .iter()
        .filter(|t| t.owner_session.is_none())
        .cloned()
        .collect();
    report.orphan_tasks = orphans;
    report.tasks.sort_by(|a, b| b.bytes.cmp(&a.bytes));
    report.task_bytes = report.tasks.iter().map(|t| t.bytes).sum();
}

fn top_entries(root: &Path) -> Vec<TopEntry> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let meta = match fs::metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let (files, bytes) = measure(&path);
        out.push(TopEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            is_dir: meta.is_dir(),
            files,
            bytes,
            modified_ms: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
        });
    }
    out.sort_by(|a, b| b.bytes.cmp(&a.bytes));
    out
}

fn v2_groups(root: &Path) -> Vec<Group> {
    let dir = root.join("v2");
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let meta = match fs::metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !meta.is_dir() {
            continue;
        }
        let (files, bytes) = measure(&path);
        out.push(Group {
            label: format!("v2/{}", entry.file_name().to_string_lossy()),
            files,
            bytes,
        });
    }
    out.sort_by(|a, b| b.bytes.cmp(&a.bytes));
    out
}

/// Count `.tmp` leftovers under a directory.
fn count_tmp(dir: &Path) -> (u64, u64) {
    let mut files = 0;
    let mut bytes = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(entries) = fs::read_dir(&d) else { continue };
        for e in entries.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                stack.push(e.path());
            } else if ft.is_file() && e.file_name().to_string_lossy().ends_with(".tmp") {
                files += 1;
                bytes += e.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    (files, bytes)
}

fn dir_size_if_exists(path: &Path) -> (u64, u64) {
    if path.exists() { measure(path) } else { (0, 0) }
}

fn category(
    key: &str,
    title: &str,
    description: &str,
    (files, bytes): (u64, u64),
    risk: &str,
    deletable: bool,
    note: &str,
) -> Category {
    Category {
        key: key.to_string(),
        title: title.to_string(),
        description: description.to_string(),
        files,
        bytes,
        risk: risk.to_string(),
        deletable,
        note: note.to_string(),
    }
}

pub fn scan(root: &Path) -> Report {
    let started = now_ms();
    let mut report = Report {
        root: root.to_path_buf(),
        ..Default::default()
    };
    if !root.is_dir() {
        report
            .errors
            .push(format!("数据目录不存在: {}", root.display()));
        return report;
    }
    report.top = top_entries(root);
    report.v2 = v2_groups(root);
    scan_sessions(root, &mut report);
    scan_tasks(root, &mut report);
    report.total_bytes = report.top.iter().map(|t| t.bytes).sum();
    report.total_files = report.top.iter().map(|t| t.files).sum();

    let v2 = root.join("v2");
    let sqlite = dir_size_if_exists(&v2.join("sqlite"));
    let plugin_data = dir_size_if_exists(&v2.join("plugin-data"));
    let observability = dir_size_if_exists(&v2.join("observability"));
    let workspaces = dir_size_if_exists(&v2.join("workspaces"));
    let plugin_cache = dir_size_if_exists(&v2.join("plugin-cache"));
    let assets = dir_size_if_exists(&v2.join("assets"));
    let tmp = count_tmp(root);
    let top_txt: (u64, u64) = report
        .top
        .iter()
        .filter(|t| !t.is_dir && t.name.ends_with(".txt"))
        .fold((0, 0), |(f, b), t| (f + t.files, b + t.bytes));
    let backups: (u64, u64) = report
        .top
        .iter()
        .filter(|t| !t.is_dir && t.name.contains(".bak"))
        .fold((0, 0), |(f, b), t| (f + t.files, b + t.bytes));
    let computer_use = dir_size_if_exists(&root.join("computer-use"));
    let builtin_skills = dir_size_if_exists(&root.join(".builtin-skills"));
    let agents = dir_size_if_exists(&root.join("agents"));
    let memories = dir_size_if_exists(&root.join("memory"));
    let memories_v2 = dir_size_if_exists(&root.join("memories"));
    let plugins = dir_size_if_exists(&root.join("plugins"));
    let plugin_build = dir_size_if_exists(&root.join("plugin-build"));
    let cache = dir_size_if_exists(&root.join("cache"));
    let tmp_ia = dir_size_if_exists(&root.join("tmp-ia"));
    let auth = dir_size_if_exists(&root.join("auth"));
    let config = dir_size_if_exists(&root.join("config.yaml"));

    let mut cats = Vec::new();
    cats.push(category(
        "cat_v2_sessions",
        "会话记录 v2/sessions",
        "每个会话目录：messages.jsonl、llm-call.json、历史快照与网络搜索结果",
        (
            report.sessions.iter().map(|s| s.files).sum(),
            report.session_bytes,
        ),
        "medium",
        true,
        "删掉即永久丢失该会话的对话与历史；建议只删很旧、很大的会话，删除前先在下方列表里确认。",
    ));
    cats.push(category(
        "cat_v2_sqlite",
        "运行时数据库 v2/sqlite",
        "runtime-state.sqlite：会话/工作区索引、运行时状态（应用运行中）",
        sqlite,
        "high",
        false,
        "应用正在使用该数据库，不允许删除；需要时用应用自身的归档/清理功能。",
    ));
    cats.push(category(
        "cat_v2_workspaces",
        "工作区快照 v2/workspaces",
        "prewarm 预热包与 captures 每次改动的 workspace.zip 快照",
        workspaces,
        "medium",
        true,
        "快照用于回滚/回溯；删除旧会话的快照目录通常安全，但该会话将失去历史版本。",
    ));
    cats.push(category(
        "cat_v2_plugin_data",
        "插件数据 v2/plugin-data",
        "插件持久化数据；其中 hooks/hermes-memory/sessions.db 为记忆插件的会话索引",
        plugin_data,
        "medium",
        true,
        "删除插件数据会丢失插件状态（例如记忆索引需要重建）；建议先确认对应插件是否仍在用。",
    ));
    cats.push(category(
        "cat_v2_observability",
        "运行日志 v2/observability",
        "运行时按天滚动的日志（logs 目录）",
        observability,
        "low",
        true,
        "日志仅用于排障，可整目录清理；应用会重新创建。",
    ));
    cats.push(category(
        "cat_v2_plugin_cache",
        "插件缓存 v2/plugin-cache",
        "官方插件的可重建缓存",
        plugin_cache,
        "low",
        true,
        "缓存，删除后插件会按需重新生成。",
    ));
    cats.push(category(
        "cat_v2_assets",
        "附件资产 v2/assets",
        "对话中上传/生成的图片、文件等资产",
        assets,
        "medium",
        true,
        "删除后对应会话里的附件将无法再打开，请按日期确认。",
    ));
    cats.push(category(
        "cat_bg_tasks",
        "后台任务 background-tasks",
        "每条后台命令/子 Agent 的 output.log 与 summary.txt",
        (
            report.tasks.iter().map(|t| t.files).sum(),
            report.task_bytes,
        ),
        "low",
        true,
        "已完成任务的输出日志，删除不影响会话本身；正在运行的任务目录不要删。",
    ));
    cats.push(category(
        "cat_computer_use",
        "计算机使用组件 computer-use",
        "桌面自动化所需的组件",
        computer_use,
        "high",
        false,
        "属于程序运行所需组件，不建议删除；需要时通过应用重新安装。",
    ));
    cats.push(category(
        "cat_tmp",
        "临时残留 *.tmp",
        "写入中断留下的临时文件（例如 memory/tracking 下的 .tmp）",
        tmp,
        "low",
        true,
        "原子写入的中间产物，可安全删除。",
    ));
    cats.push(category(
        "cat_top_txt",
        "根目录导出的 .txt",
        "调试/分析时导出的对话内容（all_toolresults.txt、sess_*.txt 等）",
        top_txt,
        "low",
        true,
        "分析用的导出文本，不影响应用运行。",
    ));
    cats.push(category(
        "cat_backups",
        "配置备份 .bak",
        "config.yaml.bak-before-directcall 等旧配置备份",
        backups,
        "low",
        true,
        "旧配置备份；确认当前 config.yaml 正常后可删。",
    ));
    cats.push(category(
        "cat_bunny",
        "bunny 数据",
        "bunny 服务的本地数据库",
        dir_size_if_exists(&root.join("bunny")),
        "medium",
        true,
        "删除会丢失 bunny 的历史数据。",
    ));
    cats.push(category(
        "cat_builtin_skills",
        "内置技能 .builtin-skills",
        "内置技能（plugin-creator、lark-tools 等）",
        builtin_skills,
        "high",
        false,
        "程序自带的技能资源，会自动重建，但删除期间相关功能不可用。",
    ));
    cats.push(category(
        "cat_agents",
        "Agent 定义 agents",
        "自定义/内置 Agent 的说明与记忆",
        agents,
        "high",
        false,
        "删除会丢失自定义 Agent 及其记忆。",
    ));
    cats.push(category(
        "cat_memory",
        "记忆 memory / memories",
        "用户与 Agent 的长期记忆",
        (memories.0 + memories_v2.0, memories.1 + memories_v2.1),
        "high",
        false,
        "长期记忆是跨会话的资产，不要删除；需要时用记忆管理功能整理。",
    ));
    cats.push(category(
        "cat_plugins",
        "已安装插件 plugins",
        "插件源码与依赖",
        plugins,
        "high",
        false,
        "删掉会导致对应插件不可用，应通过插件管理卸载。",
    ));
    cats.push(category(
        "cat_plugin_build",
        "插件构建产物 plugin-build",
        "插件构建缓存",
        plugin_build,
        "low",
        true,
        "可重建的构建产物。",
    ));
    cats.push(category(
        "cat_cache",
        "缓存 cache",
        "模型目录等缓存文件",
        cache,
        "low",
        true,
        "可重建缓存。",
    ));
    cats.push(category(
        "cat_tmp_ia",
        "临时交互产物 tmp-ia",
        "界面调试时的截图与临时包",
        tmp_ia,
        "low",
        true,
        "临时产物，可删。",
    ));
    cats.push(category(
        "cat_auth",
        "认证与配置 auth / config.yaml",
        "登录凭据与主配置",
        (auth.0 + config.0, auth.1 + config.1),
        "high",
        false,
        "删除会导致退出登录或配置丢失。",
    ));
    cats.sort_by(|a, b| b.bytes.cmp(&a.bytes));
    report.categories = cats;

    report.scanned_ms = now_ms().saturating_sub(started);
    report
}

/// Aggregate per top-level name (used by the treemap).
pub fn top_map(top: &[TopEntry]) -> BTreeMap<String, u64> {
    top.iter().map(|t| (t.name.clone(), t.bytes)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_field_reads_strings_and_numbers() {
        let text = r#"{"sessionId":"mvs_1","createdAtMs":1797996483328}"#;
        assert_eq!(json_field(text, "sessionId").as_deref(), Some("mvs_1"));
        assert_eq!(
            json_field(text, "createdAtMs").as_deref(),
            Some("1797996483328")
        );
        assert_eq!(json_field(text, "missing"), None);
    }

    #[test]
    fn first_text_field_unescapes() {
        let line = r#"{"message":{"role":"user","content":[{"type":"text","text":"line1\nline2 \"quoted\""}]}}"#;
        assert_eq!(
            first_text_field(line).as_deref(),
            Some("line1 line2 \"quoted\"")
        );
    }

    #[test]
    fn infer_project_picks_the_most_specific_common_prefix() {
        let line = r#"working in D:\\Code\\minimax-code\\apps and D:\\Code\\minimax-code\\packages, note C:\\Windows\\System32"#;
        assert_eq!(
            infer_project(line).as_deref(),
            Some("D:\\Code\\minimax-code")
        );
        assert_eq!(infer_project("nothing here"), None);
        assert_eq!(infer_project(r#"see C:\\Windows\\System32"#), None);
    }

    #[test]
    fn child_sessions_are_detected_by_parent() {
        let (child, parent) = classify_session_text(r#"{"parentSessionId":"mvs_p"}"#);
        assert!(child);
        assert_eq!(parent.as_deref(), Some("mvs_p"));
        let (child, parent) = classify_session_text(r#"{"sessionId":"mvs_x"}"#);
        assert!(!child);
        assert!(parent.is_none());
    }
}
