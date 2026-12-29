//! Writing files so that an interruption leaves no damage behind, and
//! containing panics from the many file parsers the app runs in-process.
//!
//! A plain `fs::copy` straight to its final name leaves a half-written file
//! there when the disk fills up, a USB drive is pulled or the power goes —
//! and even a finished copy may still sit only in the page cache when the
//! database row pointing at it is already committed. `copy_durably` writes
//! to a `.part` file, flushes it to the disk, and only then gives it its
//! real name: the final path is either absent or complete.

use std::fs;
use std::io;
use std::panic::{self, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// The temporary name a file is written under before it is complete —
/// next to its final name, so the closing rename never crosses a
/// filesystem boundary.
fn part_path(dst: &Path) -> PathBuf {
    let mut name = dst.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(".part");
    dst.with_file_name(name)
}

/// Lifts the write protection a copy takes over from its source (a photo
/// from a CD, say). The copy is the app's own: it has to be flushed, renamed
/// and one day deleted, which Windows refuses for a read-only file.
pub fn make_writable(path: &Path) -> io::Result<()> {
    let mut permissions = fs::metadata(path)?.permissions();
    if !permissions.readonly() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        permissions.set_mode(permissions.mode() | 0o200);
    }
    #[cfg(not(unix))]
    permissions.set_readonly(false);
    fs::set_permissions(path, permissions)
}

/// How long a rename or deletion waits for another program to let go of a
/// file. Virus scanners and the search index hold on to freshly written
/// files for a moment; a whole folder takes them longer than one file.
pub const FILE_PATIENCE: Duration = Duration::from_secs(3);
pub const FOLDER_PATIENCE: Duration = Duration::from_secs(20);

/// Whether `e` is how Windows reports a file someone else has open: access
/// denied (5), sharing violation (32), lock violation (33). Elsewhere open
/// files get in nobody's way, and a refusal will not go away by waiting.
fn is_held_by_another_program(e: &io::Error) -> bool {
    cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32 | 33))
}

fn retry_while(
    is_temporary: impl Fn(&io::Error) -> bool,
    patience: Duration,
    mut work: impl FnMut() -> io::Result<()>,
) -> io::Result<()> {
    let started = Instant::now();
    let mut pause = Duration::from_millis(50);
    loop {
        match work() {
            Err(e) if is_temporary(&e) && started.elapsed() < patience => {
                std::thread::sleep(pause);
                pause = (pause * 2).min(Duration::from_secs(1));
            }
            result => return result,
        }
    }
}

/// `fs::rename`, waiting up to `patience` for other programs on Windows.
pub fn rename_patiently(from: &Path, to: &Path, patience: Duration) -> io::Result<()> {
    retry_while(is_held_by_another_program, patience, || fs::rename(from, to))
}

/// `fs::remove_dir_all`, waiting the same way.
pub fn remove_dir_all_patiently(dir: &Path, patience: Duration) -> io::Result<()> {
    retry_while(is_held_by_another_program, patience, || fs::remove_dir_all(dir))
}

/// Flushes a written file's data to the disk. Opened for writing because
/// Windows refuses to flush a handle without write access.
pub fn sync_file(path: &Path) -> io::Result<()> {
    make_writable(path)?;
    fs::OpenOptions::new().write(true).open(path)?.sync_all()
}

/// Makes a rename inside `dir` survive a power loss. Best effort: not
/// every platform lets a directory be opened and flushed (Windows does not
/// need it), so a failure here is not an error.
pub fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(handle) = fs::File::open(dir) {
        let _ = handle.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// Copies `src` to `dst` so that `dst` is either missing or complete and on
/// the disk — never a partial file. On any failure the temporary file is
/// removed again.
pub fn copy_durably(src: &Path, dst: &Path) -> io::Result<u64> {
    let part = part_path(dst);
    let result = (|| {
        let bytes = fs::copy(src, &part)?;
        sync_file(&part)?;
        rename_patiently(&part, dst, FILE_PATIENCE)?;
        Ok(bytes)
    })();
    match result {
        Ok(bytes) => {
            if let Some(dir) = dst.parent() {
                sync_dir(dir);
            }
            Ok(bytes)
        }
        Err(e) => {
            let _ = fs::remove_file(&part);
            Err(e)
        }
    }
}

/// Writes `bytes` to `path` the same way: never a half-written file under
/// the real name, and on the disk before this returns. For files whose
/// loss would hurt (settings, the recent list, diary text, a kept database).
pub fn write_durably(path: &Path, bytes: impl AsRef<[u8]>) -> io::Result<()> {
    write_via_part(path, bytes.as_ref(), true)
}

/// Like `write_durably` but without forcing it to the disk — for files that
/// can be made again (thumbnails), where an interruption must only never
/// leave a half-written file behind for the viewer to choke on.
pub fn write_atomically(path: &Path, bytes: impl AsRef<[u8]>) -> io::Result<()> {
    write_via_part(path, bytes.as_ref(), false)
}

/// New contents for `path`, on the disk but not in place yet — for a file
/// that has to change together with a database row: written before the
/// commit, put in place after it. Dropped without that, it leaves no trace.
pub struct StagedFile {
    part: PathBuf,
    path: PathBuf,
}

pub fn stage_durably(path: &Path, bytes: impl AsRef<[u8]>) -> io::Result<StagedFile> {
    let staged = StagedFile { part: part_path(path), path: path.to_path_buf() };
    fs::write(&staged.part, bytes)?;
    sync_file(&staged.part)?;
    Ok(staged)
}

impl StagedFile {
    pub fn put_in_place(self) -> io::Result<()> {
        rename_patiently(&self.part, &self.path, FILE_PATIENCE)?;
        if let Some(dir) = self.path.parent() {
            sync_dir(dir);
        }
        Ok(())
    }
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.part);
    }
}

fn write_via_part(path: &Path, bytes: &[u8], durable: bool) -> io::Result<()> {
    let part = part_path(path);
    let result = (|| {
        fs::write(&part, bytes)?;
        if durable {
            sync_file(&part)?;
        }
        rename_patiently(&part, path, FILE_PATIENCE)
    })();
    match result {
        Ok(()) => {
            if durable {
                if let Some(dir) = path.parent() {
                    sync_dir(dir);
                }
            }
            Ok(())
        }
        Err(e) => {
            let _ = fs::remove_file(&part);
            Err(e)
        }
    }
}

/// Runs `work`, turning a panic inside it into an ordinary error. For the
/// third-party decoders and parsers (images, PDF, Office, mail) a single
/// broken file can trip: that file fails, the import of the others goes on,
/// and no lock is left poisoned by it.
pub fn catch_panic<T>(work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    match panic::catch_unwind(AssertUnwindSafe(work)) {
        Ok(result) => result,
        Err(payload) => {
            let detail = payload
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_default();
            Err(crate::trf!("Interner Fehler beim Verarbeiten der Datei. {detail}", detail = detail).trim_end().to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cronostream-safe-io-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn copies_and_leaves_no_part_file() {
        let dir = scratch();
        let src = dir.join("a.jpg");
        fs::write(&src, b"hallo").unwrap();
        let dst = dir.join("b.jpg");

        assert_eq!(copy_durably(&src, &dst).unwrap(), 5);
        assert_eq!(fs::read(&dst).unwrap(), b"hallo");
        assert!(!part_path(&dst).exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_write_protected_source_is_copied_and_the_copy_is_writable() {
        let dir = scratch();
        let src = dir.join("cd.jpg");
        fs::write(&src, b"hallo").unwrap();
        let mut permissions = fs::metadata(&src).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&src, permissions).unwrap();
        let dst = dir.join("b.jpg");

        assert_eq!(copy_durably(&src, &dst).unwrap(), 5);
        assert!(!fs::metadata(&dst).unwrap().permissions().readonly());
        assert!(fs::metadata(&src).unwrap().permissions().readonly(), "the source stays as it was");
        make_writable(&src).unwrap();
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn waits_for_a_file_to_be_let_go_but_not_for_ever() {
        let held = || io::Error::from(io::ErrorKind::PermissionDenied);
        let mut tries = 0;
        let result = retry_while(|_| true, Duration::from_secs(5), || {
            tries += 1;
            if tries < 3 { Err(held()) } else { Ok(()) }
        });
        assert!(result.is_ok());
        assert_eq!(tries, 3);

        assert!(retry_while(|_| true, Duration::from_millis(60), || Err(held())).is_err());

        let mut tries = 0;
        assert!(retry_while(|_| false, Duration::from_secs(5), || { tries += 1; Err(held()) }).is_err());
        assert_eq!(tries, 1, "any other error is reported at once");
    }

    #[test]
    fn a_failed_copy_leaves_neither_target_nor_part_file() {
        let dir = scratch();
        let dst = dir.join("b.jpg");

        assert!(copy_durably(&dir.join("gibtesnicht.jpg"), &dst).is_err());
        assert!(!dst.exists());
        assert!(!part_path(&dst).exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn write_durably_replaces_the_file_in_one_step() {
        let dir = scratch();
        let path = dir.join("settings.json");
        fs::write(&path, b"alt").unwrap();

        write_durably(&path, b"neu").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"neu");
        assert!(!part_path(&path).exists());

        // A target that cannot be written (its folder is gone) fails
        // without leaving a part file behind.
        assert!(write_durably(&dir.join("fehlt/x.json"), b"x").is_err());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_panic_becomes_an_error() {
        let result: Result<(), String> = catch_panic(|| panic!("kaputtes JPEG"));
        let message = result.unwrap_err();
        assert!(message.contains("kaputtes JPEG"), "{message}");
    }

    #[test]
    fn a_normal_result_passes_through() {
        assert_eq!(catch_panic(|| Ok(7)), Ok(7));
        assert_eq!(catch_panic::<()>(|| Err("nein".into())), Err("nein".to_string()));
    }
}
