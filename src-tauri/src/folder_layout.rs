//! Where the project's copies of files lie and what they are called.
//!
//! A stream carries one of four folder schemes (`Scheme`) in its own
//! settings, plus whether the date goes in front of the file name. New
//! imports follow it (`Layout::place`), and "Ordner aufräumen" brings every
//! file already there in line (`folder_tidy.rs`). A stream without the
//! setting predates the schemes and keeps the old layout
//! (`originals/<year>/<month>/<short id>_<name>`) until it is first tidied.
//!
//! File names used to be unique through their random prefix. Now two files
//! can want the same name, so a name is only handed out when no file has it,
//! no row refers to it (a removed entry whose copy was deleted still does,
//! and purging it later must not take someone else's file along), and no
//! import running at the same time was given it. All of that ignores letter
//! case: a stream or its backup may live on a drive that does not tell
//! `IMG.jpg` from `img.jpg`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, PoisonError};

use chrono::{Datelike, NaiveDate};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::settings;

const SCHEME_KEY: &str = "folder_scheme";
const DATE_IN_NAME_KEY: &str = "folder_date_in_name";
/// The language of the type folders ("Fotos"/"Photos"). Fixed once per
/// stream, or a language switch would leave both side by side.
const LANGUAGE_KEY: &str = "folder_language";

/// Longest file name handed out, in bytes. File systems stop at 255; the
/// rest is room for " - 2" and the `.part` a file is written under.
const MAX_NAME_BYTES: usize = 230;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Scheme {
    TypeYearMonth,
    TypeYear,
    YearMonth,
    YearMonthDay,
}

impl Scheme {
    pub fn as_str(self) -> &'static str {
        match self {
            Scheme::TypeYearMonth => "type_year_month",
            Scheme::TypeYear => "type_year",
            Scheme::YearMonth => "year_month",
            Scheme::YearMonthDay => "year_month_day",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        [Scheme::TypeYearMonth, Scheme::TypeYear, Scheme::YearMonth, Scheme::YearMonthDay]
            .into_iter()
            .find(|scheme| scheme.as_str() == value)
    }
}

/// The type folders, in the order of `i18n::language_index`.
fn type_folder(kind: &str, language: usize) -> &'static str {
    let names = match kind {
        "image" => ["Fotos", "Photos", "Fotos"],
        "video" => ["Videos", "Videos", "Vídeos"],
        "audio" => ["Audio", "Audio", "Audio"],
        "document" => ["Dokumente", "Documents", "Documentos"],
        "email" => ["E-Mails", "Emails", "Correos"],
        _ => ["Sonstiges", "Other", "Otros"],
    };
    names[language.min(2)]
}

/// The day an entry sits on in the timeline, i.e. in local time.
fn local_day(timestamp: &str) -> Option<NaiveDate> {
    chrono::DateTime::parse_from_rfc3339(timestamp).ok().map(|dt| crate::local_time::to_local(&dt).date_naive())
}

fn split_name(name: &str) -> (&str, Option<&str>) {
    let path = Path::new(name);
    match (path.file_stem().and_then(|s| s.to_str()), path.extension().and_then(|e| e.to_str())) {
        (Some(stem), Some(ext)) => (stem, Some(ext)),
        _ => (name, None),
    }
}

fn join_name(stem: &str, ext: Option<&str>) -> String {
    match ext {
        Some(ext) => format!("{stem}.{ext}"),
        None => stem.to_string(),
    }
}

/// `name`, then "name - 2", "name - 3", …
fn numbered(name: &str, n: usize) -> String {
    if n < 2 {
        return name.to_string();
    }
    let (stem, ext) = split_name(name);
    join_name(&format!("{stem} - {n}"), ext)
}

/// Whether `actual` is `wanted` or one of its numbered variants.
fn is_variant_of(actual: &str, wanted: &str) -> bool {
    if actual == wanted {
        return true;
    }
    let ((actual_stem, actual_ext), (wanted_stem, wanted_ext)) = (split_name(actual), split_name(wanted));
    actual_ext == wanted_ext
        && actual_stem
            .strip_prefix(wanted_stem)
            .and_then(|rest| rest.strip_prefix(" - "))
            .is_some_and(|n| n.parse::<usize>().is_ok_and(|n| n >= 2) && !n.starts_with(['0', '+']))
}

/// One scheme with everything that decides a file's place.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Rule {
    pub scheme: Scheme,
    pub date_in_name: bool,
    pub language: usize,
}

impl Rule {
    /// The stream's own rule; `None` for one that was never given a scheme.
    pub fn load(conn: &Connection) -> Result<Option<Rule>, String> {
        let Some(scheme) = settings::get(conn, SCHEME_KEY)?.as_deref().and_then(Scheme::parse) else { return Ok(None) };
        Ok(Some(Rule {
            scheme,
            date_in_name: settings::get(conn, DATE_IN_NAME_KEY)?.as_deref() != Some("false"),
            language: stored_language(conn)?,
        }))
    }

    /// The rule for a choice made in the app, in the language the stream's
    /// folders already have.
    pub fn chosen(conn: &Connection, scheme: Scheme, date_in_name: bool) -> Result<Rule, String> {
        Ok(Rule { scheme, date_in_name, language: stored_language(conn)? })
    }

    pub fn save(&self, conn: &Connection) -> Result<(), String> {
        settings::set(conn, SCHEME_KEY, self.scheme.as_str())?;
        settings::set(conn, DATE_IN_NAME_KEY, if self.date_in_name { "true" } else { "false" })?;
        settings::set(conn, LANGUAGE_KEY, ["de", "en", "es"][self.language.min(2)])
    }

    /// The folders below `originals/`.
    pub fn folders(&self, kind: &str, timestamp: &str) -> Vec<String> {
        let day = local_day(timestamp);
        let year = day.map_or("0000".to_string(), |d| format!("{:04}", d.year()));
        let month = day.map_or("00".to_string(), |d| format!("{:02}", d.month()));
        let day = day.map_or("00".to_string(), |d| format!("{:02}", d.day()));
        let kind = type_folder(kind, self.language).to_string();
        match self.scheme {
            Scheme::TypeYearMonth => vec![kind, year, month],
            Scheme::TypeYear => vec![kind, year],
            Scheme::YearMonth => vec![year, month],
            Scheme::YearMonthDay => vec![year, month, day],
        }
    }

    /// The file's name before any numbering. Characters a backup drive would
    /// refuse are replaced here already, so that two names can never become
    /// one only when they are backed up.
    pub fn file_name(&self, original: &str, timestamp: &str) -> String {
        let name = crate::diary::safe_name(&original.replace(['/', '\\'], "_"));
        let prefix = match local_day(timestamp).filter(|_| self.date_in_name) {
            // A file that already carries this date in front keeps it once.
            Some(day) => format!("{}_", day.format("%Y-%m-%d")),
            None => String::new(),
        };
        let already = !prefix.is_empty()
            && name.strip_prefix(&prefix[..prefix.len() - 1]).is_some_and(|rest| rest.starts_with(['_', ' ', '-']));
        let name = if already { name } else { format!("{prefix}{name}") };
        if name.len() <= MAX_NAME_BYTES {
            return name;
        }
        let (stem, ext) = split_name(&name);
        let mut end = MAX_NAME_BYTES.saturating_sub(ext.map_or(0, |e| e.len() + 1)).min(stem.len());
        while !stem.is_char_boundary(end) {
            end -= 1;
        }
        join_name(stem[..end].trim_end(), ext)
    }

    /// Whether the parts of a path below the project root (`originals`, …)
    /// are where this rule puts the file.
    pub fn is_in_place(&self, parts: &[&str], folders: &[String], name: &str) -> bool {
        let Some((file, dirs)) = parts.split_last() else { return false };
        dirs.split_first().is_some_and(|(top, rest)| *top == "originals" && rest == folders) && is_variant_of(file, name)
    }
}

fn stored_language(conn: &Connection) -> Result<usize, String> {
    Ok(match settings::get(conn, LANGUAGE_KEY)?.as_deref() {
        Some("de") => 0,
        Some("en") => 1,
        Some("es") => 2,
        _ => crate::i18n::language_index(),
    })
}

/// A new stream starts with the default scheme.
pub fn save_default(conn: &Connection) -> Result<(), String> {
    Rule::chosen(conn, Scheme::TypeYearMonth, true)?.save(conn)
}

/// A stored path independent of where the project lies and of letter case.
pub(crate) fn path_key(path: &str) -> String {
    match crate::relocation::split_stored(path) {
        Some((_, parts)) => parts.join("/").to_lowercase(),
        None => path.to_lowercase(),
    }
}

/// Paths handed out by a `Layout` that still lives, across all of them.
static CLAIMED: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Default::default);

/// The rule of a stream together with the names already in use there. Read
/// once under the project lock, then usable by several import threads. Must
/// live until the rows of the files it placed are written.
pub struct Layout {
    root: PathBuf,
    rule: Option<Rule>,
    taken: HashSet<String>,
    claims: Mutex<Vec<PathBuf>>,
}

impl Layout {
    pub fn load(conn: &Connection, root: &Path) -> Result<Layout, String> {
        let rule = Rule::load(conn)?;
        Self::with_rule(conn, root, rule)
    }

    pub fn with_rule(conn: &Connection, root: &Path, rule: Option<Rule>) -> Result<Layout, String> {
        let mut taken = HashSet::new();
        // The old layout's random prefixes cannot collide.
        if rule.is_some() {
            let mut stmt = conn.prepare("SELECT stored_path FROM items").map_err(|e| e.to_string())?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0)).map_err(|e| e.to_string())?;
            for row in rows {
                taken.insert(path_key(&row.map_err(|e| e.to_string())?));
            }
        }
        Ok(Layout { root: root.to_path_buf(), rule, taken, claims: Mutex::default() })
    }

    /// The path a new copy of `original` goes to; its folder exists
    /// afterwards. `own` is the path the entry already refers to, which it
    /// may get back if the file there is gone.
    pub fn place(
        &self,
        kind: &str,
        timestamp: &str,
        original: &str,
        short_id: &str,
        own: Option<&str>,
    ) -> Result<PathBuf, String> {
        let originals = self.root.join("originals");
        let (dir, name) = match &self.rule {
            Some(rule) => {
                let dir = rule.folders(kind, timestamp).iter().fold(originals, |dir, part| dir.join(part));
                (dir, rule.file_name(original, timestamp))
            }
            None => {
                let (year, month) = crate::items::year_month(timestamp);
                (originals.join(year).join(month), format!("{short_id}_{original}"))
            }
        };
        std::fs::create_dir_all(&dir).map_err(|e| crate::trf!("Konnte Zielordner nicht anlegen: {e}", e = e))?;
        if self.rule.is_none() {
            return Ok(dir.join(name));
        }
        Ok(self.claim(&dir, &name, own))
    }

    /// The first free variant of `name` in `dir`, reserved for the caller.
    pub fn claim(&self, dir: &Path, name: &str, own: Option<&str>) -> PathBuf {
        let own = own.map(path_key);
        let mut claimed = CLAIMED.lock().unwrap_or_else(PoisonError::into_inner);
        let mut n = 1;
        loop {
            let path = dir.join(numbered(name, n));
            let text = path.to_string_lossy();
            let key = path_key(&text);
            let folded = PathBuf::from(text.to_lowercase());
            let taken = self.taken.contains(&key) && own.as_ref() != Some(&key);
            if !taken && !claimed.contains(&folded) && path.symlink_metadata().is_err() {
                claimed.insert(folded.clone());
                self.claims.lock().unwrap_or_else(PoisonError::into_inner).push(folded);
                return path;
            }
            n += 1;
        }
    }
}

impl Drop for Layout {
    fn drop(&mut self) {
        let mut claimed = CLAIMED.lock().unwrap_or_else(PoisonError::into_inner);
        for path in self.claims.get_mut().unwrap_or_else(PoisonError::into_inner).drain(..) {
            claimed.remove(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOON: &str = "2024-06-12T12:00:00+00:00";

    fn rule(scheme: Scheme) -> Rule {
        Rule { scheme, date_in_name: true, language: 0 }
    }

    #[test]
    fn every_scheme_has_its_folders() {
        assert_eq!(rule(Scheme::TypeYearMonth).folders("image", NOON), ["Fotos", "2024", "06"]);
        assert_eq!(rule(Scheme::TypeYear).folders("email", NOON), ["E-Mails", "2024"]);
        assert_eq!(rule(Scheme::YearMonth).folders("video", NOON), ["2024", "06"]);
        assert_eq!(rule(Scheme::YearMonthDay).folders("video", NOON), ["2024", "06", "12"]);
        for scheme in [Scheme::TypeYearMonth, Scheme::TypeYear, Scheme::YearMonth, Scheme::YearMonthDay] {
            assert_eq!(Scheme::parse(scheme.as_str()), Some(scheme));
        }
    }

    #[test]
    fn the_date_goes_in_front_once() {
        let with = rule(Scheme::YearMonth);
        assert_eq!(with.file_name("IMG_1.jpg", NOON), "2024-06-12_IMG_1.jpg");
        assert_eq!(with.file_name("2024-06-12_IMG_1.jpg", NOON), "2024-06-12_IMG_1.jpg");
        assert_eq!(with.file_name("2024-06-11 Fest.jpg", NOON), "2024-06-12_2024-06-11 Fest.jpg");
        let without = Rule { date_in_name: false, ..with };
        assert_eq!(without.file_name("IMG_1.jpg", NOON), "IMG_1.jpg");
    }

    #[test]
    fn names_are_portable_and_not_too_long() {
        let rule = rule(Scheme::YearMonth);
        assert_eq!(rule.file_name("Re: Frage?.eml", NOON), "2024-06-12_Re_ Frage_.eml");
        let long = rule.file_name(&format!("{}.jpg", "ä".repeat(200)), NOON);
        assert!(long.len() <= MAX_NAME_BYTES && long.ends_with("ä.jpg"), "{long}");
    }

    #[test]
    fn numbered_variants_are_recognised() {
        assert_eq!(numbered("a.jpg", 1), "a.jpg");
        assert_eq!(numbered("a.jpg", 3), "a - 3.jpg");
        assert!(is_variant_of("a.jpg", "a.jpg"));
        assert!(is_variant_of("a - 2.jpg", "a.jpg"));
        assert!(!is_variant_of("a - b.jpg", "a.jpg"));
        assert!(!is_variant_of("a - 1.jpg", "a.jpg"));
        assert!(!is_variant_of("a - 2.png", "a.jpg"));
    }

    #[test]
    fn a_name_is_never_handed_out_twice() {
        let root = std::env::temp_dir().join(format!("cronostream-layout-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let conn = crate::project::open_project_db(&root).unwrap();
        rule(Scheme::YearMonth).save(&conn).unwrap();
        // A removed entry whose copy is gone still refers to its path.
        let gone = root.join("originals/2024/06/2024-06-12_a.jpg").to_string_lossy().into_owned();
        conn.execute(
            "INSERT INTO items (id, original_filename, stored_path, file_type, resolved_timestamp, timestamp_source, added_at, removed_at)
             VALUES ('weg', 'a.jpg', ?1, 'image', ?2, 'exif', ?2, ?2)",
            rusqlite::params![gone, NOON],
        )
        .unwrap();

        let layout = Layout::load(&conn, &root).unwrap();
        let place = |layout: &Layout, name: &str, own: Option<&str>| {
            let path = layout.place("image", NOON, name, "abcd1234", own).unwrap();
            path.file_name().unwrap().to_string_lossy().into_owned()
        };
        assert_eq!(place(&layout, "a.jpg", None), "2024-06-12_a - 2.jpg");
        // Another import at the same time, and other letter case.
        let parallel = Layout::load(&conn, &root).unwrap();
        assert_eq!(place(&parallel, "A.JPG", None), "2024-06-12_A - 3.JPG");
        // The entry itself gets its old name back.
        assert_eq!(place(&layout, "a.jpg", Some(&gone)), "2024-06-12_a.jpg");
        drop((layout, parallel));
        assert!(CLAIMED.lock().unwrap().iter().all(|p| !p.starts_with(root.to_string_lossy().to_lowercase())));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_stream_without_a_scheme_keeps_the_old_layout() {
        let root = std::env::temp_dir().join(format!("cronostream-layout-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let conn = crate::project::open_project_db(&root).unwrap();
        let layout = Layout::load(&conn, &root).unwrap();
        let path = layout.place("image", NOON, "a.jpg", "abcd1234", None).unwrap();
        assert_eq!(path, root.join("originals/2024/06/abcd1234_a.jpg"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
