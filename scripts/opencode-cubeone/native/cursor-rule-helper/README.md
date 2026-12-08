# Cursor rule helper (isolated first package)

One process per operation:

```
cursor-rule-helper put ABSOLUTE_SESSION_ROOT basename
cursor-rule-helper delete ABSOLUTE_SESSION_ROOT basename
```

The caller MUST obtain the root from the SDK session, never from model/tool arguments. This CLI cannot attest the origin of argv. No integration is included. Only `.cursor/rules/<basename>.mdc` is addressable; no company rules or disabled-file operations.

Names: ASCII lowercase/digits, first character alphanumeric, subsequent `_`/`-` allowed, 1–64 bytes. Windows device basenames are rejected. Put reads at most 65537 bytes to enforce a 65536-byte UTF-8/no-NUL limit before filesystem access. Delete does not read stdin.

Stdout is exactly one line: `OK`, `E_ARGS`, `E_INPUT`, `E_IO`, `E_PLATFORM`, or `E_INTERNAL`. Only OK exits zero. No OS error, path or content is printed. Missing delete targets fail. A failed put may leave newly created directories; best-effort temporary cleanup is handle-relative. Crash recovery, durability of the directory entry, and stale-temp cleanup are not part of this package.

## Security assumptions and platform semantics

A1: the session root and its ancestors are stable and trusted. Real `.cursor`/`rules` directories must not concurrently move out of the project on Linux: a handle binds identity, not location. This is a precondition, not a location guarantee inferred from a handle. The executable must not run elevated; authorization and SDK-root provenance are the caller's responsibility.

Linux: every root component and both rule directories use `openat(O_DIRECTORY|O_NOFOLLOW)`. Only put uses `mkdirat`. Exclusive no-follow temporary creation, write/sync, then `renameat` replace the name atomically, never writing through existing hardlinks. Delete deliberately has no regular-file precheck: `unlinkat(..., 0)` removes the entry present at syscall time (including symlinks), never its target and never a directory. A regular-file precheck would NOT exclude a concurrent swap and must not be described as doing so.

Windows: the trusted root uses an NT absolute drive/UNC path; device/verbatim namespaces are rejected (the SDK caller must supply ordinary absolute paths). Child opens are `NtCreateFile` relative to RootDirectory with FILE_OPEN_REPARSE_POINT, followed by handle metadata rejection of reparse points. Directory handles omit share-delete and remain open throughout the operation, pinning real child directories. Put creates exclusively, writes, flushes, then uses handle-relative FileRenameInformation with replace. Delete opens a non-directory, non-reparse disk-file handle and uses FileDispositionInfo on that handle. No fallback pathname mutations. Windows intentionally rejects deleting a symlink, whereas Linux unlinks its entry.

## Verification (not executed by implementing subagent)

Rust/Cargo and GCC were discovered on the Windows host. Run from this folder:

- `cargo fmt -- --check`
- `cargo test` on Windows and Linux (unit validation, process protocol, hardlink replacement, basic delete; Linux symlink escape tests).
- `cargo build --release` on both platforms.

Before integration/release, independently verify raw Windows ABI and access masks on supported Windows versions/NTFS; add and run Windows junction/symlink and concurrent swap tests, Linux repeated concurrent directory/symlink swaps, and Windows directory pinning tests. These adversarial concurrency tests are NOT included or executed yet. No build, type check or test has been executed, so compilation and runtime correctness remain unverified. No dependencies have been downloaded and no Cargo.lock has been generated.
