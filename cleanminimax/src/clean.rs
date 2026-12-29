//! Manual-confirmation cleanup: a plan is built from explicit user picks, and
//! only a plan the user confirmed is ever applied.
//!
//! Deletion is permanent (no trash), so every target is re-validated right
//! before it is removed and protected paths are refused.

use std::fs;
use std::path::{Component, Path, PathBuf};

/// One entry the user selected for cleanup.
#[derive(Clone, Debug)]
pub struct Pick {
    /// Shown in the plan table (session id, background task id, category name...).
    pub label: String,
    /// Shown next to the label (kind, updated date...).
    pub detail: String,
    pub path: PathBuf,
    /// Blocked picks stay in the plan but are never deleted.
    pub blocked: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct Plan {
    pub picks: Vec<Pick>,
}

impl Plan {
    pub fn bytes(&self) -> u64 {
        self.picks
            .iter()
            .filter(|p| p.blocked.is_none())
            .map(|p| crate::scan::measure(&p.path).1)
            .sum()
    }
}

#[derive(Clone, Debug, Default)]
pub struct ExecReport {
    pub deleted: Vec<PathBuf>,
    pub freed_bytes: u64,
    pub failed: Vec<(PathBuf, String)>,
    pub skipped: Vec<(PathBuf, String)>,
    /// Entries removed together with a selected parent (still counted in the
    /// parent's freed bytes).
    pub covered: Vec<PathBuf>,
}

fn is_ancestor(ancestor: &Path, path: &Path) -> bool {
    let a: Vec<Component> = ancestor.components().collect();
    let b: Vec<Component> = path.components().collect();
    a.len() < b.len() && b[..a.len()] == a[..]
}

/// Validate one target against the data root.
pub fn validate(root: &Path, path: &Path) -> Result<(), String> {
    let Ok(path) = path.canonicalize() else {
        return Err("路径不存在".to_string());
    };
    let Ok(root_c) = root.canonicalize() else {
        return Err("数据目录不存在".to_string());
    };
    if !is_ancestor(&root_c, &path) {
        return Err("不在数据目录内".to_string());
    }
    let rel = path.strip_prefix(&root_c).unwrap_or(&path);
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    let joined = parts.join("/");
    // The whole data dir or a first-level entry is never a cleanup target.
    if parts.len() < 2 {
        return Err("拒绝删除数据目录本身或一级条目".to_string());
    }
    for protected in [
        "v2/sqlite",
        "auth",
        "memory",
        "memories",
        "agents",
        ".builtin-skills",
        "plugins",
        "config.yaml",
    ] {
        if joined == protected || joined.starts_with(&format!("{}/", protected)) {
            return Err(format!("受保护路径: {}", protected));
        }
    }
    Ok(())
}

/// Permanently remove the given targets, one at a time.
///
/// Nothing happens until the caller decides to call this: the UI only calls it
/// after the user confirmed the plan.
pub fn execute(root: &Path, targets: &[PathBuf]) -> ExecReport {
    let mut report = ExecReport::default();
    let mut seen = Vec::<PathBuf>::new();
    let mut covered = Vec::<PathBuf>::new();
    for target in targets {
        // A selected ancestor already removed this entry together with its
        // subtree: it is deleted. Only when it is really gone; if it still
        // exists (partial parent failure) fall through and handle it normally.
        if covered
            .iter()
            .any(|c| c == target || is_ancestor(c, target))
            && !target.exists()
        {
            report.covered.push(target.clone());
            continue;
        }
        if let Err(reason) = validate(root, target) {
            report.skipped.push((target.clone(), reason));
            continue;
        }
        // Never delete a directory that contains another selected target.
        if seen.iter().any(|s| is_ancestor(target, s)) {
            report
                .skipped
                .push((target.clone(), "包含其它已选目标".to_string()));
            continue;
        }
        seen.push(target.clone());
        let (_, bytes) = crate::scan::measure(target);
        let result = match fs::symlink_metadata(target) {
            Ok(meta) if meta.is_dir() => fs::remove_dir_all(target),
            Ok(_) => fs::remove_file(target),
            Err(e) => Err(e),
        };
        match result {
            Ok(()) => {
                report.freed_bytes += bytes;
                report.deleted.push(target.clone());
                covered.push(target.clone());
            }
            Err(e) => report.failed.push((target.clone(), e.to_string())),
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cleanminimax-test-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn refuses_protected_and_outside_paths() {
        let root = temp_root("guard");
        fs::create_dir_all(root.join("v2").join("sqlite")).unwrap();
        fs::create_dir_all(root.join("v2").join("sessions").join("s1")).unwrap();
        assert!(validate(&root, &root.join("v2").join("sqlite")).is_err());
        assert!(validate(&root, &root.join("v2").join("sessions").join("s1")).is_ok());
        assert!(validate(&root, Path::new("C:/Windows")).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn execute_deletes_only_valid_targets() {
        let root = temp_root("exec");
        let session = root.join("v2").join("sessions").join("s1");
        fs::create_dir_all(&session).unwrap();
        fs::write(session.join("messages.jsonl"), b"12345").unwrap();
        let sqlite = root.join("v2").join("sqlite");
        fs::create_dir_all(&sqlite).unwrap();
        fs::write(sqlite.join("runtime-state.sqlite"), b"db").unwrap();
        let report = execute(&root, &[session.clone(), sqlite.clone()]);
        assert_eq!(report.deleted, vec![session.clone()]);
        assert_eq!(report.freed_bytes, 5);
        assert_eq!(report.skipped.len(), 1);
        assert!(!session.exists());
        assert!(sqlite.exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn descendants_of_a_selected_parent_are_covered() {
        let root = temp_root("cover");
        let parent = root.join("v2").join("sessions").join("p");
        let child = parent.join("child");
        fs::create_dir_all(&child).unwrap();
        fs::write(parent.join("a.jsonl"), b"123").unwrap();
        fs::write(child.join("b.jsonl"), b"45").unwrap();
        // Parent first, child second: the child is removed with the parent.
        let report = execute(&root, &[parent.clone(), child.clone()]);
        assert_eq!(report.deleted, vec![parent.clone()]);
        assert_eq!(report.covered, vec![child]);
        assert!(report.skipped.is_empty());
        assert_eq!(report.freed_bytes, 5);
        let _ = fs::remove_dir_all(&root);
    }
}
