//! Where the app keeps what it can make again at any time: browse previews
//! (`preview_cache.rs`) and converted copies for playback
//! (`playback_compat.rs`).
//!
//! Linux: `~/.cache/cronostream`. Windows: `cache` inside the app's local
//! data folder, `%LOCALAPPDATA%\com.felixheck.cronostream`. A folder just
//! called `cronostream` won't do there: Windows ignores case, and
//! `%LOCALAPPDATA%\CronoStream` is where the installer puts the program. The
//! caches of earlier versions did lie in there, and kept the program folder
//! from going away with the program.

use std::fs;
use std::path::{Path, PathBuf};

use crate::former_name::IDENTIFIER;

pub const PREVIEW_DB: &str = "preview_cache.sqlite";
const PLAYBACK_DIR: &str = "playback";

/// None on a system without a cache folder.
pub fn dir() -> Option<PathBuf> {
    dirs::cache_dir().map(|base| dir_in(&base, cfg!(windows)))
}

pub fn playback_dir() -> Option<PathBuf> {
    dir().map(|dir| dir.join(PLAYBACK_DIR))
}

fn dir_in(base: &Path, windows: bool) -> PathBuf {
    if windows {
        base.join(IDENTIFIER).join("cache")
    } else {
        base.join("cronostream")
    }
}

/// Windows only: takes the caches of earlier versions out of the program
/// folder. Runs before anything opens them.
pub fn leave_program_folder() {
    if !cfg!(windows) {
        return;
    }
    if let Some(base) = dirs::cache_dir() {
        move_out(&base.join("cronostream"), &dir_in(&base, true));
    }
}

/// Touches nothing in `old` but the caches themselves, since the program
/// lies there too. The converted copies move along, they can take long to
/// make; the previews come back by themselves as they are needed.
fn move_out(old: &Path, new: &Path) {
    remove_preview_db(old);
    let playback = old.join(PLAYBACK_DIR);
    if !playback.is_dir() {
        return;
    }
    let target = new.join(PLAYBACK_DIR);
    let moved = !target.exists() && fs::create_dir_all(new).is_ok() && fs::rename(&playback, &target).is_ok();
    if !moved {
        if let Err(e) = fs::remove_dir_all(&playback) {
            eprintln!("Konnte {} nicht entfernen: {e}", playback.display());
        }
    }
}

/// The database with the two files SQLite keeps beside it.
pub fn remove_preview_db(dir: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let _ = fs::remove_file(dir.join(format!("{PREVIEW_DB}{suffix}")));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn on_windows_the_cache_stays_out_of_the_program_folder() {
        let base = Path::new("base");
        let program = base.join("CronoStream").to_string_lossy().to_lowercase();
        let cache = dir_in(base, true);
        assert!(cache.ancestors().all(|dir| dir.to_string_lossy().to_lowercase() != program));
        assert_eq!(dir_in(base, false), base.join("cronostream"));
    }

    #[test]
    fn old_caches_leave_and_the_program_stays() {
        let base = std::env::temp_dir().join(format!("cronostream-app-cache-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let (old, new) = (base.join("program"), base.join("id").join("cache"));
        fs::create_dir_all(old.join(PLAYBACK_DIR)).unwrap();
        fs::write(old.join(PLAYBACK_DIR).join("a.webm"), "copy").unwrap();
        fs::write(old.join("cronostream.exe"), "program").unwrap();
        for suffix in ["", "-wal", "-shm"] {
            fs::write(old.join(format!("{PREVIEW_DB}{suffix}")), "x").unwrap();
        }

        move_out(&old, &new);

        let left: Vec<_> = fs::read_dir(&old).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left, ["cronostream.exe"]);
        assert_eq!(fs::read_to_string(new.join(PLAYBACK_DIR).join("a.webm")).unwrap(), "copy");

        // An older version used again in between: its copies go, the newer stay.
        fs::create_dir_all(old.join(PLAYBACK_DIR)).unwrap();
        fs::write(old.join(PLAYBACK_DIR).join("a.webm"), "older").unwrap();
        move_out(&old, &new);
        assert!(!old.join(PLAYBACK_DIR).exists());
        assert_eq!(fs::read_to_string(new.join(PLAYBACK_DIR).join("a.webm")).unwrap(), "copy");
        let _ = fs::remove_dir_all(&base);
    }
}
