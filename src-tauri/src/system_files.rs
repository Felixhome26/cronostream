//! What a file system says about a file beyond its name: hidden, part of
//! the system, or only stored online. Linux hides files by a leading dot,
//! Windows by an attribute.

use std::fs::Metadata;
use std::path::{Path, PathBuf};

/// Files Windows leaves in folders of pictures, also found on Linux in
/// folders that came from there.
const LEFTOVERS: &[&str] = &["desktop.ini", "thumbs.db", "ehthumbs.db", "ehthumbs_vista.db"];

/// Folders at the top of a Windows drive that hold programs.
#[cfg(any(windows, test))]
const PROGRAM_FOLDERS: &[&str] = &["windows", "windows.old", "program files", "program files (x86)", "programdata"];

/// A name nobody means when they look for their files.
pub(crate) fn is_internal_name(name: &str) -> bool {
    name.starts_with('.') || LEFTOVERS.iter().any(|leftover| name.eq_ignore_ascii_case(leftover))
}

#[cfg(windows)]
fn has_attribute(metadata: &Metadata, mask: u32) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & mask != 0
}

/// Whether the file is hidden, by its name or by its attribute. A folder
/// marked "system" alone is not: Windows marks folders with an icon of
/// their own like that.
#[cfg_attr(not(windows), allow(unused_variables))]
pub(crate) fn is_hidden(name: &str, metadata: Option<&Metadata>) -> bool {
    #[cfg(windows)]
    {
        const HIDDEN: u32 = 0x2;
        const SYSTEM: u32 = 0x4;
        if metadata.is_some_and(|m| has_attribute(m, HIDDEN) || (m.is_file() && has_attribute(m, SYSTEM))) {
            return true;
        }
    }
    is_internal_name(name)
}

/// For walks through a folder: leaves out hidden entries and, at the top of
/// a Windows drive, the folders that hold programs. Never the folder the
/// walk starts at, which the user chose (and the top of a Windows drive is
/// itself marked hidden).
pub(crate) fn skip_in_walk(entry: &walkdir::DirEntry) -> bool {
    if entry.depth() == 0 {
        return false;
    }
    let name = entry.file_name().to_string_lossy();
    #[cfg(windows)]
    {
        if entry.file_type().is_dir() && is_program_folder(entry.path()) {
            return true;
        }
        // Read along with the listing, so this costs no access of its own.
        return is_hidden(&name, entry.metadata().ok().as_ref());
    }
    #[cfg(not(windows))]
    is_hidden(&name, None)
}

#[cfg(any(windows, test))]
fn is_program_folder(path: &Path) -> bool {
    let at_the_top = path.parent().is_some_and(|parent| parent.parent().is_none());
    at_the_top
        && path.file_name().and_then(|n| n.to_str()).is_some_and(|name| PROGRAM_FOLDERS.iter().any(|p| name.eq_ignore_ascii_case(p)))
}

/// A file of OneDrive or the like whose content is not on this computer.
/// Reading it would fetch it, so previews and searches leave it alone;
/// adding it does fetch it.
#[cfg_attr(not(windows), allow(unused_variables))]
pub(crate) fn is_online_only(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        const OFFLINE: u32 = 0x1000;
        const RECALL_ON_OPEN: u32 = 0x4_0000;
        const RECALL_ON_DATA_ACCESS: u32 = 0x40_0000;
        return has_attribute(metadata, OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS);
    }
    #[cfg(not(windows))]
    false
}

/// `is_online_only` for a path; false if it cannot be asked.
pub(crate) fn is_online_only_path(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| is_online_only(&m))
}

/// A path as people and other programs write it. `canonicalize` answers
/// `\\?\C:\…` on Windows, which not every program understands and which
/// matches no path in the app's own lists.
pub(crate) fn plain(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    if let Some(plain) = path.to_str().and_then(without_verbatim_prefix) {
        return PathBuf::from(plain);
    }
    path
}

/// `None` if there is no such prefix, or the path is only valid with it.
#[cfg(any(windows, test))]
fn without_verbatim_prefix(path: &str) -> Option<String> {
    /// The longest path Windows accepts without the prefix.
    const MAX_PATH: usize = 259;
    let rest = path.strip_prefix(r"\\?\")?;
    let plain = match rest.strip_prefix(r"UNC\") {
        Some(share) => format!(r"\\{share}"),
        None if rest.as_bytes().get(1) == Some(&b':') => rest.to_string(),
        None => return None,
    };
    (plain.encode_utf16().count() <= MAX_PATH).then_some(plain)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leftovers_of_windows_are_no_files_to_add() {
        for name in [".git", "desktop.ini", "Desktop.ini", "Thumbs.db", "ehthumbs_vista.db"] {
            assert!(is_internal_name(name), "{name}");
        }
        for name in ["Urlaub.jpg", "thumbs.db.txt", "Desktop"] {
            assert!(!is_internal_name(name), "{name}");
        }
    }

    #[test]
    fn program_folders_count_only_at_the_top_of_a_drive() {
        assert!(is_program_folder(Path::new("/Windows")));
        assert!(is_program_folder(Path::new("/program files (x86)")));
        assert!(!is_program_folder(Path::new("/Fotos/Windows")));
        assert!(!is_program_folder(Path::new("/Fotos")));
    }

    #[test]
    fn the_verbatim_prefix_goes_where_it_can() {
        assert_eq!(without_verbatim_prefix(r"\\?\C:\Fotos\a.jpg").as_deref(), Some(r"C:\Fotos\a.jpg"));
        assert_eq!(without_verbatim_prefix(r"\\?\UNC\nas\fotos").as_deref(), Some(r"\\nas\fotos"));
        assert_eq!(without_verbatim_prefix(r"C:\Fotos"), None);
        assert_eq!(without_verbatim_prefix(r"\\?\Volume{1}\a"), None);
        assert_eq!(without_verbatim_prefix(&format!(r"\\?\C:\{}", "a".repeat(300))), None);
    }
}
