use std::path::{Path, MAIN_SEPARATOR};
use std::sync::Mutex;

use rusqlite::{params, Connection};

use crate::fsbrowse::FileKind;

/// Persistent cache of a full recursive file listing per searched root
/// folder — a later search in that folder, or in any folder below it, is
/// answered from here instead of walking the disk again.
///
/// A real newtype, not a `type X = Mutex<Connection>` alias: Tauri's
/// `manage()` keys on the exact Rust type, and a bare alias here would
/// resolve to the *same* type as `preview_cache::PreviewCacheHandle` (also
/// `Mutex<Connection>`) — exactly the collision documented in `lib.rs`'s
/// `assert!`s, which is why every sidecar DB handle in this app is a
/// newtype instead.
pub struct DiskSearchIndexHandle(pub Mutex<Connection>);

/// One cached file, independent of any particular search's filters — the
/// kind/size/timestamps needed to re-evaluate any future filter combination
/// against this root without touching the disk again.
#[derive(Clone, Debug)]
pub struct IndexedEntry {
    pub path: String,
    pub name: String,
    /// `None`: the name does not tell, and no search has needed to look into
    /// the file yet (see `fsbrowse::kind_by_content`).
    pub kind: Option<FileKind>,
    pub size: u64,
    pub created_secs: Option<i64>,
    pub modified_secs: Option<i64>,
}

/// A root that was read completely.
#[derive(Clone, Debug, PartialEq)]
pub struct IndexedRoot {
    pub root_path: String,
    pub indexed_at: i64,
    pub file_count: usize,
    pub unreadable_folders: usize,
}

const UNKNOWN_KIND: &str = "unknown";
const SCHEMA_VERSION: i64 = 1;
const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS disk_search_index (
        root_path TEXT NOT NULL,
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_secs INTEGER,
        modified_secs INTEGER,
        PRIMARY KEY (root_path, path)
    );
    CREATE TABLE IF NOT EXISTS disk_search_roots (
        root_path TEXT PRIMARY KEY,
        indexed_at INTEGER NOT NULL,
        file_count INTEGER NOT NULL,
        unreadable_folders INTEGER NOT NULL
    );";

pub fn open(app_config_dir: &Path) -> rusqlite::Result<Connection> {
    Ok(crate::sidecar_db::open(&app_config_dir.join("disk_search_index.sqlite"), init)?.conn)
}

fn init(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;",
    )?;
    // Listings from before the roots table have no date to show. They are a
    // cache, so they go; the next search in that folder reads it again.
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version < SCHEMA_VERSION {
        conn.execute_batch(&format!("DROP TABLE IF EXISTS disk_search_index; PRAGMA user_version = {SCHEMA_VERSION};"))?;
    }
    conn.execute_batch(SCHEMA)
}

/// The bounds of every path below `folder`, for a range over the primary key.
fn range_below(folder: &str) -> (String, String) {
    let base = folder.strip_suffix(MAIN_SEPARATOR).unwrap_or(folder);
    // The character right after the separator sorts behind everything that
    // starts with "<folder><separator>".
    let after = char::from(MAIN_SEPARATOR as u8 + 1);
    (format!("{base}{MAIN_SEPARATOR}"), format!("{base}{after}"))
}

/// The most recently read root that answers for `folder`: itself, or one
/// above it. One above counts only if it holds files from below `folder`;
/// a walk skips hidden folders and other drives, so it may know nothing.
pub fn covering_root(conn: &Connection, folder: &str) -> rusqlite::Result<Option<IndexedRoot>> {
    let mut stmt = conn
        .prepare("SELECT root_path, indexed_at, file_count, unreadable_folders FROM disk_search_roots ORDER BY indexed_at DESC")?;
    let roots = stmt.query_map([], |row| {
        Ok(IndexedRoot {
            root_path: row.get(0)?,
            indexed_at: row.get(1)?,
            file_count: row.get::<_, i64>(2)? as usize,
            unreadable_folders: row.get::<_, i64>(3)? as usize,
        })
    })?;
    let (from, to) = range_below(folder);
    for root in roots {
        let root = root?;
        if root.root_path == folder {
            return Ok(Some(root));
        }
        if Path::new(folder).starts_with(&root.root_path)
            && conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM disk_search_index WHERE root_path = ?1 AND path >= ?2 AND path < ?3)",
                params![root.root_path, from, to],
                |row| row.get(0),
            )?
        {
            return Ok(Some(root));
        }
    }
    Ok(None)
}

/// Replaces everything known about `root_path` in one transaction, so a
/// search reading at the same time never sees half a listing. Listings of
/// folders below go too, where the new one holds their files as well.
pub fn replace_root(
    conn: &mut Connection,
    root_path: &str,
    entries: &[IndexedEntry],
    indexed_at: i64,
    unreadable_folders: usize,
) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    let outdated: Vec<String> = {
        let mut stmt = tx.prepare("SELECT root_path FROM disk_search_roots")?;
        let roots = stmt.query_map([], |row| row.get::<_, String>(0))?;
        roots
            .flatten()
            .filter(|known| {
                known == root_path
                    || (Path::new(known).starts_with(root_path) && {
                        let (below, _) = range_below(known);
                        entries.iter().any(|e| e.path.starts_with(&below))
                    })
            })
            .collect()
    };
    for root in &outdated {
        tx.execute("DELETE FROM disk_search_index WHERE root_path = ?1", params![root])?;
        tx.execute("DELETE FROM disk_search_roots WHERE root_path = ?1", params![root])?;
    }
    {
        let mut stmt = tx.prepare(
            "INSERT INTO disk_search_index (root_path, path, name, kind, size, created_secs, modified_secs)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?;
        for e in entries {
            let kind = e.kind.map_or(UNKNOWN_KIND, FileKind::as_str);
            stmt.execute(params![root_path, e.path, e.name, kind, e.size as i64, e.created_secs, e.modified_secs])?;
        }
    }
    tx.execute(
        "INSERT INTO disk_search_roots (root_path, indexed_at, file_count, unreadable_folders) VALUES (?1, ?2, ?3, ?4)",
        params![root_path, indexed_at, entries.len() as i64, unreadable_folders as i64],
    )?;
    tx.commit()
}

/// The files below `folder` from the listing of `root_path`, in the order the
/// walk found them.
pub fn load(conn: &Connection, root_path: &str, folder: &str) -> rusqlite::Result<Vec<IndexedEntry>> {
    let (from, to) = range_below(folder);
    let mut stmt = conn.prepare(
        "SELECT path, name, kind, size, created_secs, modified_secs FROM disk_search_index
         WHERE root_path = ?1 AND path >= ?2 AND path < ?3 ORDER BY rowid",
    )?;
    let rows = stmt.query_map(params![root_path, from, to], |row| {
        Ok(IndexedEntry {
            path: row.get(0)?,
            name: row.get(1)?,
            kind: FileKind::from_str(&row.get::<_, String>(2)?),
            size: row.get::<_, i64>(3)? as u64,
            created_secs: row.get(4)?,
            modified_secs: row.get(5)?,
        })
    })?;
    rows.collect()
}

/// Remembers kinds a search had to look into the files for.
pub fn store_kinds(conn: &mut Connection, root_path: &str, found: &[(String, FileKind)]) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    {
        let mut stmt = tx.prepare("UPDATE disk_search_index SET kind = ?3 WHERE root_path = ?1 AND path = ?2")?;
        for (path, kind) in found {
            stmt.execute(params![root_path, path, kind.as_str()])?;
        }
    }
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        conn
    }

    /// Unix-style paths in the tests, in this platform's spelling.
    fn p(path: &str) -> String {
        path.replace('/', std::path::MAIN_SEPARATOR_STR)
    }

    fn entry(path: &str) -> IndexedEntry {
        IndexedEntry {
            path: p(path),
            name: path.rsplit('/').next().unwrap().to_string(),
            kind: Some(FileKind::Image),
            size: 100,
            created_secs: Some(1000),
            modified_secs: Some(2000),
        }
    }

    fn index(conn: &mut Connection, root: &str, files: &[&str], at: i64) {
        let entries: Vec<_> = files.iter().map(|f| entry(f)).collect();
        replace_root(conn, &p(root), &entries, at, 0).unwrap();
    }

    fn covering(conn: &Connection, folder: &str) -> Option<(String, i64)> {
        covering_root(conn, &p(folder)).unwrap().map(|r| (r.root_path, r.indexed_at))
    }

    fn names(conn: &Connection, root: &str, folder: &str) -> Vec<String> {
        load(conn, &p(root), &p(folder)).unwrap().into_iter().map(|e| e.name).collect()
    }

    #[test]
    fn a_fresh_root_has_no_index_yet() {
        assert_eq!(covering(&test_conn(), "/some/root"), None);
    }

    #[test]
    fn an_indexed_root_is_loadable_with_its_date_even_when_empty() {
        let mut conn = test_conn();
        index(&mut conn, "/root", &["/root/b.jpg", "/root/a.jpg"], 7);
        index(&mut conn, "/empty", &[], 8);
        assert_eq!(covering(&conn, "/root"), Some((p("/root"), 7)));
        assert_eq!(names(&conn, "/root", "/root"), ["b.jpg", "a.jpg"], "the walk's order");
        assert_eq!(covering(&conn, "/empty"), Some((p("/empty"), 8)));
    }

    #[test]
    fn reindexing_a_root_replaces_its_old_entries_and_leaves_others_alone() {
        let mut conn = test_conn();
        index(&mut conn, "/root", &["/root/old.jpg"], 1);
        index(&mut conn, "/root-b", &["/root-b/b.jpg"], 1);
        index(&mut conn, "/root", &["/root/new.jpg"], 2);
        assert_eq!(names(&conn, "/root", "/root"), ["new.jpg"]);
        assert_eq!(names(&conn, "/root-b", "/root-b"), ["b.jpg"]);
    }

    #[test]
    fn a_folder_below_is_answered_by_the_root_above() {
        let mut conn = test_conn();
        index(&mut conn, "/root", &["/root/a.jpg", "/root/sub/b.jpg", "/root/sub/deep/c.jpg", "/root/subway/d.jpg"], 1);
        assert_eq!(covering(&conn, "/root/sub"), Some((p("/root"), 1)));
        assert_eq!(names(&conn, "/root", "/root/sub"), ["b.jpg", "c.jpg"]);
        assert_eq!(covering(&conn, "/root/other-drive"), None, "nothing known from there");
        assert_eq!(covering(&conn, "/root-b"), None);
    }

    #[test]
    fn the_newest_listing_answers_and_a_newer_one_above_replaces_those_below() {
        let mut conn = test_conn();
        index(&mut conn, "/root", &["/root/sub/b.jpg"], 1);
        index(&mut conn, "/root/sub", &["/root/sub/b.jpg", "/root/sub/new.jpg"], 2);
        assert_eq!(covering(&conn, "/root/sub"), Some((p("/root/sub"), 2)));

        index(&mut conn, "/root/drive", &["/root/drive/x.jpg"], 2);
        index(&mut conn, "/root", &["/root/sub/b.jpg"], 3);
        assert_eq!(covering(&conn, "/root/sub"), Some((p("/root"), 3)));
        assert_eq!(covering(&conn, "/root/drive"), Some((p("/root/drive"), 2)), "the new listing knows nothing of it");
    }

    #[test]
    fn unknown_kinds_survive_and_can_be_filled_in_later() {
        let mut conn = test_conn();
        let unknown = IndexedEntry { kind: None, ..entry("/root/mail") };
        replace_root(&mut conn, &p("/root"), &[unknown], 1, 0).unwrap();
        let kind = |conn: &Connection| load(conn, &p("/root"), &p("/root")).unwrap()[0].kind;
        assert_eq!(kind(&conn), None);
        store_kinds(&mut conn, &p("/root"), &[(p("/root/mail"), FileKind::Email)]).unwrap();
        assert_eq!(kind(&conn), Some(FileKind::Email));
    }

    #[test]
    fn listings_from_before_the_roots_table_are_dropped_once() {
        let dir = std::env::temp_dir().join(format!("cronostream-diskindex-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Connection::open(dir.join("disk_search_index.sqlite"))
            .unwrap()
            .execute_batch(
                "CREATE TABLE disk_search_index (root_path TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL,
                    kind TEXT NOT NULL, size INTEGER NOT NULL, created_secs INTEGER, modified_secs INTEGER,
                    PRIMARY KEY (root_path, path));
                 INSERT INTO disk_search_index VALUES ('/r', '/r/a.jpg', 'a.jpg', 'image', 1, 1, 1);",
            )
            .unwrap();
        let mut conn = open(&dir).unwrap();
        assert!(load(&conn, "/r", "/r").unwrap().is_empty());
        index(&mut conn, "/root", &["/root/a.jpg"], 1);
        drop(conn);
        assert_eq!(names(&open(&dir).unwrap(), "/root", "/root"), ["a.jpg"], "kept from then on");
        std::fs::remove_dir_all(&dir).ok();
    }
}
