use std::io::{self, Read};
use std::path::Path;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(windows)]
mod windows;

const MAX_CONTENT: usize = 65536;

fn valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 64
        || !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit()
    {
        return false;
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
    {
        return false;
    }
    !matches!(
        name,
        "con"
            | "prn"
            | "aux"
            | "nul"
            | "com1"
            | "com2"
            | "com3"
            | "com4"
            | "com5"
            | "com6"
            | "com7"
            | "com8"
            | "com9"
            | "lpt1"
            | "lpt2"
            | "lpt3"
            | "lpt4"
            | "lpt5"
            | "lpt6"
            | "lpt7"
            | "lpt8"
            | "lpt9"
            | "conin"
            | "conout"
    )
}

fn content(reader: impl Read) -> Result<Vec<u8>, &'static str> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_CONTENT + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| "E_INPUT")?;
    if bytes.len() > MAX_CONTENT || bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
        return Err("E_INPUT");
    }
    Ok(bytes)
}

fn run() -> Result<(), &'static str> {
    let args: Vec<_> = std::env::args_os().collect();
    if args.len() != 4 {
        return Err("E_ARGS");
    }
    let operation = args[1].to_str().ok_or("E_ARGS")?;
    let name = args[3].to_str().ok_or("E_ARGS")?;
    if !matches!(operation, "create" | "update" | "delete")
        || !valid_name(name)
        || !Path::new(&args[2]).is_absolute()
    {
        return Err("E_ARGS");
    }
    let mut input = io::stdin().lock();
    let mut header = [0u8; 4];
    input.read_exact(&mut header).map_err(|_| "E_INPUT")?;
    let length = u32::from_le_bytes(header) as usize;
    if length > MAX_CONTENT || operation == "create" && length != 0 {
        return Err("E_INPUT");
    }
    let mut expected = vec![0u8; length];
    input.read_exact(&mut expected).map_err(|_| "E_INPUT")?;
    let data = content(input)?;
    if operation == "delete" && !data.is_empty() {
        return Err("E_INPUT");
    }
    #[cfg(target_os = "linux")]
    return linux::operate(Path::new(&args[2]), name, operation, &expected, &data)
        .map_err(|_| "E_IO");
    #[cfg(windows)]
    return windows::operate(Path::new(&args[2]), name, operation, &expected, &data)
        .map_err(|_| "E_IO");
    #[cfg(not(any(target_os = "linux", windows)))]
    Err("E_PLATFORM")
}

fn main() {
    // Never print OS errors, arguments, paths or content, including on panic.
    std::panic::set_hook(Box::new(|_| {}));
    let result = std::panic::catch_unwind(run).unwrap_or(Err("E_INTERNAL"));
    match result {
        Ok(()) => println!("OK"),
        Err(code) => {
            println!("{code}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn names() {
        for n in ["a", "0", "a_b-c", &"a".repeat(64)] {
            assert!(valid_name(n));
        }
        for n in [
            "",
            "A",
            "_a",
            "../a",
            "a.mdc",
            "ä",
            "nul",
            "con",
            "com1",
            "lpt9",
            &"a".repeat(65),
        ] {
            assert!(!valid_name(n));
        }
    }
    #[test]
    fn input() {
        assert!(content(&b"hello\n"[..]).is_ok());
        assert!(content(&vec![b'a'; MAX_CONTENT][..]).is_ok());
        assert!(content(&vec![b'a'; MAX_CONTENT + 1][..]).is_err());
        assert!(content(&b"a\0b"[..]).is_err());
        assert!(content(&[255][..]).is_err());
    }
}
