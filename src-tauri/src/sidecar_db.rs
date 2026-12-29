//! Opening the app's own helper databases (waiting list, preview cache,
//! search index) without ever keeping the app from starting.
//!
//! A power cut or a failing disk can leave one of them unreadable. The
//! streams are not affected then, so the app has to come up regardless: a
//! damaged file is put aside as `<name>.beschaedigt` and an empty one takes
//! its place. Whatever else goes wrong (the folder is read-only, the disk is
//! full) leaves this run with a database in memory.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, ErrorCode};

pub struct Opened {
    pub conn: Connection,
    /// The file could not be read and was replaced by an empty one.
    pub was_damaged: bool,
    /// The file could not be used at all: this one is empty, whatever the
    /// file holds, and gone when the app ends.
    pub in_memory: bool,
}

fn with_suffix(file: &Path, suffix: &str) -> PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn is_damage(e: &rusqlite::Error) -> bool {
    matches!(e.sqlite_error_code(), Some(ErrorCode::NotADatabase | ErrorCode::DatabaseCorrupt))
}

/// Opens `file` and runs `init` (pragmas and schema) on it.
pub fn open(file: &Path, init: impl Fn(&Connection) -> rusqlite::Result<()>) -> rusqlite::Result<Opened> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).ok();
    }
    let attempt = || {
        let conn = Connection::open(file)?;
        init(&conn)?;
        Ok(conn)
    };
    let first = match attempt() {
        Ok(conn) => return Ok(Opened { conn, was_damaged: false, in_memory: false }),
        Err(e) => e,
    };
    let was_damaged = is_damage(&first);
    if was_damaged {
        // The log and index files belong to the damaged database and would
        // be played back into the new one.
        for side in ["-wal", "-shm", "-journal"] {
            let _ = std::fs::remove_file(with_suffix(file, side));
        }
        if std::fs::rename(file, with_suffix(file, ".beschaedigt")).is_err() {
            let _ = std::fs::remove_file(file);
        }
        if let Ok(conn) = attempt() {
            return Ok(Opened { conn, was_damaged, in_memory: false });
        }
    }
    eprintln!("{}: {first}, using a database in memory", file.display());
    let conn = Connection::open_in_memory()?;
    init(&conn)?;
    Ok(Opened { conn, was_damaged, in_memory: true })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS t (x TEXT);")
    }

    fn rows(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn a_damaged_file_is_put_aside_and_replaced() {
        let dir = std::env::temp_dir().join(format!("cronostream-sidecar-{}", uuid::Uuid::new_v4()));
        let file = dir.join("x.sqlite");
        let healthy = open(&file, init).unwrap();
        assert!(!healthy.was_damaged);
        healthy.conn.execute("INSERT INTO t VALUES ('a')", []).unwrap();
        drop(healthy);
        assert_eq!(rows(&open(&file, init).unwrap().conn), 1, "a healthy file keeps its rows");

        std::fs::write(&file, b"kaputt ".repeat(400)).unwrap();
        let replaced = open(&file, init).unwrap();
        assert!(replaced.was_damaged);
        assert_eq!(rows(&replaced.conn), 0);
        assert!(with_suffix(&file, ".beschaedigt").is_file());
        replaced.conn.execute("INSERT INTO t VALUES ('b')", []).unwrap();
        drop(replaced);
        let again = open(&file, init).unwrap();
        assert!(!again.was_damaged);
        assert_eq!(rows(&again.conn), 1, "the new file is a lasting one");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_unusable_place_falls_back_to_memory() {
        let dir = std::env::temp_dir().join(format!("cronostream-sidecar-{}", uuid::Uuid::new_v4()));
        // A folder where the file should be: neither readable nor damaged.
        std::fs::create_dir_all(dir.join("x.sqlite")).unwrap();
        let opened = open(&dir.join("x.sqlite"), init).unwrap();
        assert!(!opened.was_damaged && opened.in_memory);
        assert_eq!(rows(&opened.conn), 0);
        std::fs::remove_dir_all(&dir).ok();
    }
}
