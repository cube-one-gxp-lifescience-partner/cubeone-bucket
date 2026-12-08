use std::ffi::CString;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path};

fn cvt(value: i32) -> io::Result<i32> {
    if value < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(value)
    }
}
fn directory(parent: i32, name: &CString, create: bool) -> io::Result<File> {
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let mut fd = unsafe { libc::openat(parent, name.as_ptr(), flags) };
    if fd < 0 && create && io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT) {
        let result = unsafe { libc::mkdirat(parent, name.as_ptr(), 0o700) };
        if result < 0 && io::Error::last_os_error().raw_os_error() != Some(libc::EEXIST) {
            return Err(io::Error::last_os_error());
        }
        fd = unsafe { libc::openat(parent, name.as_ptr(), flags) };
    }
    Ok(unsafe { File::from_raw_fd(cvt(fd)?) })
}

pub fn operate(
    root: &Path,
    name: &str,
    operation: &str,
    expected: &[u8],
    data: &[u8],
) -> io::Result<()> {
    let put = operation != "delete";
    let mut dirs = vec![directory(
        libc::AT_FDCWD,
        &CString::new("/").unwrap(),
        false,
    )?];
    for component in root.components() {
        match component {
            Component::RootDir => (),
            Component::Normal(n) => {
                let n = CString::new(n.as_bytes())?;
                dirs.push(directory(dirs.last().unwrap().as_raw_fd(), &n, false)?);
            }
            _ => return Err(io::Error::from_raw_os_error(libc::EINVAL)),
        }
    }
    for component in [".cursor", "rules"] {
        dirs.push(directory(
            dirs.last().unwrap().as_raw_fd(),
            &CString::new(component).unwrap(),
            put,
        )?);
    }
    let dir = dirs.last().unwrap().as_raw_fd();
    let target = CString::new(format!("{name}.mdc")).unwrap();
    // Persistent lock inode: never unlink it, or waiters could lock different inodes.
    let lock_name = CString::new(".cursor-rule.lock").unwrap();
    let lock = unsafe {
        File::from_raw_fd(cvt(libc::openat(
            dir,
            lock_name.as_ptr(),
            libc::O_RDWR | libc::O_CREAT | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600,
        ))?)
    };
    if !lock.metadata()?.is_file() {
        return Err(io::Error::from_raw_os_error(libc::EINVAL));
    }
    cvt(unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) })?;
    let verify = || -> io::Result<()> {
        let fd = unsafe {
            libc::openat(
                dir,
                target.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
            )
        };
        if operation == "create" {
            if fd >= 0 {
                unsafe {
                    libc::close(fd);
                }
                return Err(io::Error::from_raw_os_error(libc::EEXIST));
            }
            return if io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT) {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            };
        }
        let file = unsafe { File::from_raw_fd(cvt(fd)?) };
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.nlink() != 1 {
            return Err(io::Error::from_raw_os_error(libc::EINVAL));
        }
        let mut actual = Vec::new();
        file.take((super::MAX_CONTENT + 1) as u64)
            .read_to_end(&mut actual)?;
        if actual != expected {
            return Err(io::Error::from_raw_os_error(libc::ESTALE));
        }
        Ok(())
    };
    if !put {
        verify()?;
        return cvt(unsafe { libc::unlinkat(dir, target.as_ptr(), 0) }).map(|_| ());
    }
    let mut random = [0u8; 16];
    cvt(unsafe { libc::getrandom(random.as_mut_ptr().cast(), random.len(), 0) } as i32).and_then(
        |n| {
            if n == 16 {
                Ok(())
            } else {
                Err(io::Error::from_raw_os_error(libc::EIO))
            }
        },
    )?;
    let temporary = CString::new(format!(
        ".cursor-rule-{:032x}.tmp",
        u128::from_ne_bytes(random)
    ))
    .unwrap();
    let fd = cvt(unsafe {
        libc::openat(
            dir,
            temporary.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600,
        )
    })?;
    let mut file = unsafe { File::from_raw_fd(fd) };
    let result = file
        .write_all(data)
        .and_then(|_| file.sync_all())
        .and_then(|_| {
            verify()?;
            if operation == "create" {
                // linkat is atomic no-replace, even against non-cooperating creators.
                cvt(unsafe { libc::linkat(dir, temporary.as_ptr(), dir, target.as_ptr(), 0) })?;
                cvt(unsafe { libc::unlinkat(dir, temporary.as_ptr(), 0) }).map(|_| ())
            } else {
                // External writers can still race this rename: this is not an OS CAS.
                cvt(unsafe { libc::renameat(dir, temporary.as_ptr(), dir, target.as_ptr()) })
                    .map(|_| ())
            }
        });
    if result.is_err() {
        unsafe {
            libc::unlinkat(dir, temporary.as_ptr(), 0);
        }
    }
    result
}
