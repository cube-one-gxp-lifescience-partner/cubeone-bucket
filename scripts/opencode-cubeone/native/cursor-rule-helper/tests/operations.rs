use std::{
    fs,
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
};
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "cursor-helper-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        Self(root)
    }
    fn call(&self, operation: &str, name: &str, expected: &[u8], data: &[u8]) -> bool {
        let mut child = Command::new(env!("CARGO_BIN_EXE_cursor-rule-helper"))
            .arg(operation)
            .arg(&self.0)
            .arg(name)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = (expected.len() as u32).to_le_bytes().to_vec();
        input.extend_from_slice(expected);
        input.extend_from_slice(data);
        // Invalid arguments can close stdin before input is written.
        let _ = child.stdin.take().unwrap().write_all(&input);
        let output = child.wait_with_output().unwrap();
        assert!(output.stderr.is_empty());
        assert!(matches!(
            String::from_utf8(output.stdout).unwrap().trim(),
            "OK" | "E_IO" | "E_ARGS" | "E_INPUT"
        ));
        output.status.success()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
#[test]
fn create_never_overwrites_and_stale_update_delete_preserve_user_changes() {
    let f = Fixture::new();
    assert!(f.call("create", "example", b"", b"first"));
    let target = f.0.join(".cursor/rules/example.mdc");
    assert!(!f.call("create", "example", b"", b"overwrite"));
    fs::write(&target, b"user change").unwrap();
    assert!(!f.call("update", "example", b"first", b"second"));
    assert!(!f.call("delete", "example", b"first", b""));
    assert_eq!(fs::read(&target).unwrap(), b"user change");
    assert!(f.call("update", "example", b"user change", b"second"));
    assert!(f.call("delete", "example", b"second", b""));
    assert!(!target.exists());
}
#[test]
fn concurrent_cooperating_updates_have_one_winner() {
    let f = Fixture::new();
    assert!(f.call("create", "example", b"", b"first"));
    std::thread::scope(|scope| {
        let a = scope.spawn(|| f.call("update", "example", b"first", b"a"));
        let b = scope.spawn(|| f.call("update", "example", b"first", b"b"));
        assert_ne!(a.join().unwrap(), b.join().unwrap());
    });
}
#[test]
fn hardlinks_and_invalid_input_are_rejected() {
    let f = Fixture::new();
    assert!(!f.call("create", "../escape", b"", b"x"));
    assert!(!f.call("create", "nul", b"", b"x"));
    assert!(!f.call("create", "valid", b"", b"a\0b"));
    assert!(!f.0.join(".cursor").exists());
    assert!(f.call("create", "example", b"", b"first"));
    let target = f.0.join(".cursor/rules/example.mdc");
    fs::hard_link(&target, f.0.join("other")).unwrap();
    assert!(!f.call("update", "example", b"first", b"bad"));
    assert!(!f.call("delete", "example", b"first", b""));
    assert_eq!(fs::read(&target).unwrap(), b"first");
}
#[cfg(windows)]
#[test]
fn create_with_existing_directories_validates_handles_and_commits() {
    let f = Fixture::new();
    let rules = f.0.join(".cursor/rules");
    fs::create_dir_all(&rules).unwrap();
    assert!(f.call("create", "example", b"", b"first"));
    assert_eq!(fs::read(rules.join("example.mdc")).unwrap(), b"first");
    assert!(!f.call("create", "example", b"", b"overwrite"));
    assert_eq!(fs::read(rules.join("example.mdc")).unwrap(), b"first");
    assert!(fs::read_dir(&rules).unwrap().all(|entry| !entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .ends_with(".tmp")));
}

#[cfg(windows)]
#[test]
fn junction_directory_is_rejected() {
    let f = Fixture::new();
    let outside = Fixture::new();
    fs::create_dir(outside.0.join("rules")).unwrap();
    fs::write(outside.0.join("rules/example.mdc"), b"original").unwrap();
    let link = f.0.join(".cursor");
    let status = Command::new("cmd.exe")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(&link)
        .arg(&outside.0)
        .output()
        .unwrap();
    assert!(status.status.success());
    assert!(!f.call("create", "example", b"", b"bad"));
    assert!(!f.call("update", "example", b"original", b"bad"));
    assert!(!f.call("delete", "example", b"original", b""));
    assert_eq!(
        fs::read(outside.0.join("rules/example.mdc")).unwrap(),
        b"original"
    );
    fs::remove_dir(link).unwrap();
}

#[cfg(target_os = "linux")]
#[test]
fn symlink_target_is_rejected() {
    let f = Fixture::new();
    fs::create_dir_all(f.0.join(".cursor/rules")).unwrap();
    fs::write(f.0.join("other"), b"original").unwrap();
    std::os::unix::fs::symlink(f.0.join("other"), f.0.join(".cursor/rules/example.mdc")).unwrap();
    assert!(!f.call("create", "example", b"", b"bad"));
    assert!(!f.call("update", "example", b"original", b"bad"));
    assert!(!f.call("delete", "example", b"original", b""));
    assert_eq!(fs::read(f.0.join("other")).unwrap(), b"original");
}
