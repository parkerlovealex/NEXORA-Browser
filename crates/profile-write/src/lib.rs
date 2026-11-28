//! Atomic file replacement for profile migration (Phase 4.3c.6,
//! Commit 5.4).
//!
//! A migration write must never leave a partially written profile
//! behind, and a failed migration must leave the original profile
//! byte-for-byte intact. [`atomic_write`] performs exactly this
//! sequence:
//!
//! 1. Read and preserve the original bytes (held in memory for the
//!    duration of the write; the on-disk original is not touched yet).
//! 2. Write the new content to a temporary file in the SAME directory
//!    and flush it to disk.
//! 3. Read the temporary file back and validate it (caller-supplied
//!    check, e.g. "parses as a profile").
//! 4. Atomically replace the original with the temporary file. On
//!    Windows this is `MoveFileExW` with `MOVEFILE_REPLACE_EXISTING |
//!    MOVEFILE_WRITE_THROUGH` — the original is never deleted first.
//!    On other platforms it is `rename(2)`, atomic on the same
//!    filesystem.
//! 5. Read the replacement back and verify it byte-for-byte. If
//!    verification fails, roll back: the preserved original bytes are
//!    written through the same temp-and-replace sequence.
//!
//! Any failure before the replacement leaves the original untouched;
//! a failure after it triggers the rollback. Either way the caller
//! learns about it through the returned error and can count the
//! profile as NOT migrated.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

/// How a temporary file is moved over its destination. Injectable so
/// tests can force replacement failures and on-disk corruption.
pub type ReplaceFn<'a> = dyn Fn(&Path, &Path) -> io::Result<()> + 'a;

/// The platform replacement primitive: `MoveFileExW` with replacement
/// semantics on Windows, `rename` elsewhere.
pub fn platform_replace(tmp: &Path, dest: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        windows_replace(tmp, dest)
    }
    #[cfg(not(windows))]
    {
        fs::rename(tmp, dest)
    }
}

#[cfg(windows)]
fn windows_replace(tmp: &Path, dest: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let wide = |p: &Path| -> Vec<u16> {
        p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    };
    let (from, to) = (wide(tmp), wide(dest));
    let ok = unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// The temporary file for `dest`: same directory (so the replacement
/// stays on one filesystem), hidden, and unique to this process.
pub fn temp_path_for(dest: &Path) -> PathBuf {
    let name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "profile".to_string());
    dest.with_file_name(format!(".{name}.tmp-{}", std::process::id()))
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_string())
}

/// Replace `path` with `new_bytes` atomically, validating the new
/// content with `validate` both before and after the replacement.
/// The original file must exist. On any error the original bytes are
/// preserved (see the module docs).
pub fn atomic_write(
    path: &Path,
    new_bytes: &[u8],
    validate: &dyn Fn(&[u8]) -> bool,
) -> io::Result<()> {
    atomic_write_with(path, new_bytes, validate, &platform_replace)
}

/// [`atomic_write`] with an injectable replacement step (tests).
pub fn atomic_write_with(
    path: &Path,
    new_bytes: &[u8],
    validate: &dyn Fn(&[u8]) -> bool,
    replace: &ReplaceFn,
) -> io::Result<()> {
    // 1. Preserve the original bytes.
    let original = fs::read(path)?;
    let tmp = temp_path_for(path);
    let write_tmp = |bytes: &[u8]| -> io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    };

    // 2 + 3. Write the temporary file, then read it back and validate.
    let prepared = write_tmp(new_bytes).and_then(|_| fs::read(&tmp)).and_then(|on_disk| {
        if on_disk == new_bytes && validate(&on_disk) {
            Ok(())
        } else {
            Err(invalid("temporary file failed validation"))
        }
    });
    if let Err(e) = prepared {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }

    // 4. Atomically replace the original.
    if let Err(e) = replace(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }

    // 5. Verify the replacement; roll back on any mismatch. The
    // rollback itself is verified: a restoration that does not land
    // is reported distinctly, never claimed as successful.
    match fs::read(path) {
        Ok(on_disk) if on_disk == new_bytes && validate(&on_disk) => Ok(()),
        _ => {
            let rolled_back = write_tmp(&original)
                .and_then(|_| replace(&tmp, path))
                .and_then(|_| match fs::read(path) {
                    Ok(b) if b == original => Ok(()),
                    _ => Err(invalid("the restored bytes do not match the original")),
                });
            match rolled_back {
                Ok(()) => Err(invalid(
                    "replacement failed verification; the original was restored",
                )),
                Err(rollback_err) => Err(io::Error::new(
                    rollback_err.kind(),
                    format!(
                        "replacement failed verification and rollback failed: {rollback_err}"
                    ),
                )),
            }
        }
    }
}
