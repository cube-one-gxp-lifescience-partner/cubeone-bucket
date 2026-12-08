use std::os::windows::{
    ffi::OsStrExt,
    fs::MetadataExt,
    io::{AsRawHandle, FromRawHandle},
};
use std::{
    ffi::c_void,
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    mem::{size_of, zeroed},
    path::Path,
    ptr::{null, null_mut},
};
type Handle = *mut c_void;
#[repr(C)]
struct UnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *mut u16,
}
#[repr(C)]
struct ObjectAttributes {
    length: u32,
    root: Handle,
    name: *mut UnicodeString,
    attributes: u32,
    security: *mut c_void,
    qos: *mut c_void,
}
#[repr(C)]
struct IoStatus {
    status: usize,
    information: usize,
}
#[repr(C)]
struct Rename {
    replace: u8,
    root: Handle,
    length: u32,
    name: [u16; 80],
}
#[link(name = "ntdll")]
extern "system" {
    fn NtCreateFile(
        handle: *mut Handle,
        access: u32,
        attributes: *mut ObjectAttributes,
        status: *mut IoStatus,
        allocation: *const i64,
        file_attributes: u32,
        share: u32,
        disposition: u32,
        options: u32,
        ea: *const c_void,
        ea_length: u32,
    ) -> i32;
    fn NtSetInformationFile(
        handle: Handle,
        status: *mut IoStatus,
        information: *const c_void,
        length: u32,
        class: u32,
    ) -> i32;
}
#[link(name = "kernel32")]
extern "system" {
    fn SetFileInformationByHandle(
        handle: Handle,
        class: u32,
        information: *const c_void,
        size: u32,
    ) -> i32;
    fn GetFileType(handle: Handle) -> u32;
    fn GetFileInformationByHandle(handle: Handle, information: *mut c_void) -> i32;
}
#[link(name = "bcrypt")]
extern "system" {
    fn BCryptGenRandom(algorithm: Handle, buffer: *mut u8, length: u32, flags: u32) -> i32;
}
fn failure() -> io::Error {
    io::Error::other("native operation rejected")
}
fn wide(name: &str) -> Vec<u16> {
    name.encode_utf16().collect()
}
fn open(
    parent: Handle,
    mut name: Vec<u16>,
    directory: bool,
    disposition: u32,
    access: u32,
    share: u32,
) -> io::Result<File> {
    let length = name
        .len()
        .checked_mul(2)
        .filter(|n| *n <= 65534)
        .ok_or_else(failure)? as u16;
    if name.contains(&0) {
        return Err(failure());
    }
    let mut string = UnicodeString {
        length,
        maximum_length: length,
        buffer: name.as_mut_ptr(),
    };
    let mut attributes = ObjectAttributes {
        length: size_of::<ObjectAttributes>() as u32,
        root: parent,
        name: &mut string,
        attributes: 0x40,
        security: null_mut(),
        qos: null_mut(),
    };
    let mut status = IoStatus {
        status: 0,
        information: 0,
    };
    let mut handle = null_mut();
    // Metadata validation requires FILE_READ_ATTRIBUTES on every handle, including directories.
    // OPEN_REPARSE_POINT, synchronous IO; no FILE_SHARE_DELETE, including directories.
    let result = unsafe {
        NtCreateFile(
            &mut handle,
            access | 0x100000 | 0x80,
            &mut attributes,
            &mut status,
            null(),
            0x80,
            share,
            disposition,
            0x200000 | 0x20 | if directory { 1 } else { 0x40 },
            null(),
            0,
        )
    };
    if result < 0 {
        return Err(failure());
    }
    let file = unsafe { File::from_raw_handle(handle) };
    let flags = file.metadata()?.file_attributes();
    if flags & 0x400 != 0 || (flags & 0x10 != 0) != directory || unsafe { GetFileType(handle) } != 1
    {
        return Err(failure());
    }
    Ok(file)
}
fn dispose(file: &File) -> io::Result<()> {
    let delete: u8 = 1;
    if unsafe {
        SetFileInformationByHandle(file.as_raw_handle(), 4, (&delete as *const u8).cast(), 1)
    } == 0
    {
        Err(failure())
    } else {
        Ok(())
    }
}
pub fn operate(
    root: &Path,
    name: &str,
    operation: &str,
    expected: &[u8],
    data: &[u8],
) -> io::Result<()> {
    let put = operation != "delete";
    // Trusted A1 root: accept ordinary drive/UNC paths, reject device namespaces.
    let raw: Vec<u16> = root.as_os_str().encode_wide().collect();
    let nt = if raw.starts_with(&wide("\\\\"))
        && !raw.starts_with(&wide("\\\\?\\"))
        && !raw.starts_with(&wide("\\\\.\\"))
    {
        [wide("\\??\\UNC\\"), raw[2..].to_vec()].concat()
    } else if raw.len() >= 3
        && raw[0] <= 127
        && (raw[0] as u8).is_ascii_alphabetic()
        && raw[1] == b':' as u16
        && raw[2] == b'\\' as u16
    {
        [wide("\\??\\"), raw].concat()
    } else {
        return Err(failure());
    };
    let mut dirs = vec![open(null_mut(), nt, true, 1, 0x100007, 3)?];
    for component in [".cursor", "rules"] {
        dirs.push(open(
            dirs.last().unwrap().as_raw_handle(),
            wide(component),
            true,
            if put { 3 } else { 1 },
            0x100007,
            3,
        )?);
    }
    let parent = dirs.last().unwrap().as_raw_handle();
    let target = wide(&format!("{name}.mdc"));
    // Exclusive persistent lock handle serializes cooperating commands; bounded wait.
    let start = std::time::Instant::now();
    let _lock = loop {
        match open(
            parent,
            wide(".cursor-rule.lock"),
            false,
            3,
            0x1 | 0x2 | 0x80,
            0,
        ) {
            Ok(file) => break file,
            Err(_) if start.elapsed().as_secs() < 30 => {
                std::thread::sleep(std::time::Duration::from_millis(25))
            }
            Err(error) => return Err(error),
        }
    };
    if operation != "create" {
        // Share mode zero denies concurrent read/write/delete handles during verify and commit.
        let mut file = open(parent, target, false, 1, 0x10000 | 0x1 | 0x2 | 0x80, 0)?;
        let mut info: [u32; 13] = [0; 13];
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr().cast()) }
            == 0
            || info[10] != 1
        {
            return Err(failure());
        }
        let mut actual = Vec::new();
        (&mut file)
            .take((super::MAX_CONTENT + 1) as u64)
            .read_to_end(&mut actual)?;
        if actual != expected {
            return Err(failure());
        }
        if !put {
            return dispose(&file);
        }
        // In-place commit retains exclusive handle protection, but is not crash-atomic.
        file.seek(SeekFrom::Start(0))?;
        file.write_all(data)?;
        file.set_len(data.len() as u64)?;
        return file.sync_all();
    }
    let mut random = [0u8; 16];
    if unsafe { BCryptGenRandom(null_mut(), random.as_mut_ptr(), 16, 2) } < 0 {
        return Err(failure());
    }
    let temporary = wide(&format!(
        ".cursor-rule-{:032x}.tmp",
        u128::from_ne_bytes(random)
    ));
    let mut file = open(parent, temporary, false, 2, 0x10000 | 0x2 | 0x80, 3)?;
    let result = file
        .write_all(data)
        .and_then(|_| file.sync_all())
        .and_then(|_| {
            let mut rename: Rename = unsafe { zeroed() };
            rename.replace = 0;
            rename.root = parent;
            rename.length = (target.len() * 2) as u32;
            rename.name[..target.len()].copy_from_slice(&target);
            let mut status = IoStatus {
                status: 0,
                information: 0,
            };
            let offset = (&rename.name as *const _ as usize) - (&rename as *const _ as usize);
            if unsafe {
                NtSetInformationFile(
                    file.as_raw_handle(),
                    &mut status,
                    (&rename as *const Rename).cast(),
                    (offset + target.len() * 2) as u32,
                    10,
                )
            } < 0
            {
                Err(failure())
            } else {
                Ok(())
            }
        });
    if result.is_err() {
        let _ = dispose(&file);
    }
    result
}
