use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};

use rusqlite::{params, Connection, OptionalExtension, ToSql};
use serde::Serialize;
use tauri::Manager;

/// Fast, non-cryptographic fingerprint (FNV-1a over the size plus up to the
/// first and last 64KB) — cheap enough that reading two whole files
/// wouldn't be worth it, but reliable enough to rule files in or out before
/// ever reaching for a real content hash. Used both by the existing
/// pending-drops duplicate check (`browse_commands::check_pending_duplicates`)
/// and by the disk search's duplicate detection below.
pub(crate) fn quick_hash(path: &Path) -> std::io::Result<u64> {
    const SAMPLE: u64 = 64 * 1024;
    const FNV_PRIME: u64 = 0x100000001b3;

    let mut file = std::fs::File::open(path)?;
    let len = file.metadata()?.len();
    let mut hash = 0xcbf29ce484222325u64;
    let feed = |hash: &mut u64, bytes: &[u8]| {
        for &b in bytes {
            *hash ^= b as u64;
            *hash = hash.wrapping_mul(FNV_PRIME);
        }
    };
    feed(&mut hash, &len.to_le_bytes());

    let head_len = SAMPLE.min(len) as usize;
    let mut head = vec![0u8; head_len];
    file.read_exact(&mut head)?;
    feed(&mut hash, &head);

    if len > SAMPLE {
        let tail_start = len - SAMPLE;
        file.seek(SeekFrom::Start(tail_start))?;
        let mut tail = vec![0u8; SAMPLE as usize];
        file.read_exact(&mut tail)?;
        feed(&mut hash, &tail);
    }
    Ok(hash)
}

/// Real whole-file content hash (BLAKE3) — the expensive, final-word tier,
/// only ever reached when `quick_hash` already agrees and the user has
/// switched the disk search's "auch Dateiinhalt vergleichen" toggle to
/// "sicher". Streamed in 64KB chunks so a large video doesn't need to be
/// read into memory at once.
pub(crate) fn blake3_hash(path: &Path) -> std::io::Result<String> {
    blake3_hash_until(path, &AtomicBool::new(false))
}

/// `blake3_hash` that gives up as soon as `cancel` is set: a long video takes
/// minutes to read.
fn blake3_hash_until(path: &Path, cancel: &AtomicBool) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().to_hex().to_string())
}

/// Returns `item_id`'s cached quick-hash, computing and caching it first if
/// this is the first time anything has asked. Computed from the item's own
/// in-project copy (`stored_path`), never from the source file that
/// triggered the lookup — the cached value is reused across every future
/// disk search, not just this one.
pub(crate) fn ensure_item_quick_hash(conn: &Connection, item_id: &str, stored_path: &Path) -> Option<u64> {
    let cached: Option<i64> = conn
        .query_row("SELECT quick_hash FROM item_hashes WHERE item_id = ?1", params![item_id], |row| row.get(0))
        .optional()
        .ok()
        .flatten();
    if let Some(h) = cached {
        return Some(h as u64);
    }

    let hash = quick_hash(stored_path).ok()?;
    store_quick_hash(conn, item_id, hash);
    Some(hash)
}

/// Writes an already-known `quick_hash` for `item_id` — no file I/O, just
/// the cache write `ensure_item_quick_hash` itself does after computing one.
/// Split out so a caller that already has the value (an ingest that
/// computed it in parallel, see `items::prepare_item`, or a batch backfill,
/// see `scan_project_for_duplicates`) doesn't have to go through the
/// lazy-compute path just to store it.
pub(crate) fn store_quick_hash(conn: &Connection, item_id: &str, hash: u64) {
    let _ = conn.execute(
        "INSERT INTO item_hashes (item_id, quick_hash) VALUES (?1, ?2)
         ON CONFLICT(item_id) DO UPDATE SET quick_hash = excluded.quick_hash",
        params![item_id, hash as i64],
    );
}

/// One file's fingerprints: each read from disk at most once, and only when
/// a comparison really needs it.
pub(crate) struct FileHashes {
    path: PathBuf,
    quick: OnceCell<Option<u64>>,
    content: OnceCell<Option<String>>,
}

impl FileHashes {
    pub(crate) fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into(), quick: OnceCell::new(), content: OnceCell::new() }
    }

    fn quick(&self) -> Option<u64> {
        *self.quick.get_or_init(|| quick_hash(&self.path).ok())
    }

    fn content(&self, cancel: &AtomicBool) -> Option<&str> {
        self.content.get_or_init(|| blake3_hash_until(&self.path, cancel).ok()).as_deref()
    }

    /// Whether two files of the same size hold the same: `quick_hash`
    /// ("schnell"), with `verify_content` also every byte ("gründlich"). A
    /// file that cannot be read is never the same as anything.
    fn same_as(&self, other: &FileHashes, verify_content: bool, cancel: &AtomicBool) -> bool {
        self.quick().is_some()
            && self.quick() == other.quick()
            && (!verify_content || (self.content(cancel).is_some() && self.content(cancel) == other.content(cancel)))
    }
}

/// Recognises copies among files handed over one by one; the first of each
/// content counts as the original. Nothing is read for a file whose size has
/// not come up before.
#[derive(Default)]
pub(crate) struct CopyFinder(HashMap<u64, Vec<Rc<FileHashes>>>);

impl CopyFinder {
    /// Whether a file of this size has to be read to tell.
    pub(crate) fn knows_size(&self, size: u64) -> bool {
        self.0.contains_key(&size)
    }

    pub(crate) fn is_copy(&mut self, file: &Rc<FileHashes>, size: u64, verify_content: bool, cancel: &AtomicBool) -> bool {
        let same_size = self.0.entry(size).or_default();
        if same_size.iter().any(|seen| file.same_as(seen, verify_content, cancel)) {
            return true;
        }
        same_size.push(file.clone());
        false
    }
}

struct StreamFile {
    id: String,
    hashes: FileHashes,
    quick_was_known: bool,
    content_was_known: bool,
}

/// The stream's files by size, to tell whether a file on disk is already
/// among them. Loaded in one query; the comparing itself needs no database,
/// so nothing is locked while files are read.
pub(crate) struct StreamMatcher(HashMap<u64, Vec<StreamFile>>);

impl StreamMatcher {
    pub(crate) fn load(conn: &Connection) -> rusqlite::Result<Self> {
        let mut stmt = conn.prepare(
            "SELECT i.id, i.stored_path, i.file_size_bytes, h.quick_hash, h.blake3_hash
             FROM items i LEFT JOIN item_hashes h ON h.item_id = i.id
             WHERE i.removed_at IS NULL AND i.file_size_bytes IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |row| {
            let hashes = FileHashes::new(row.get::<_, String>(1)?);
            let quick: Option<i64> = row.get(3)?;
            let content: Option<String> = row.get(4)?;
            let file = StreamFile {
                id: row.get(0)?,
                quick_was_known: quick.is_some(),
                content_was_known: content.is_some(),
                hashes,
            };
            if let Some(hash) = quick {
                let _ = file.hashes.quick.set(Some(hash as u64));
            }
            if content.is_some() {
                let _ = file.hashes.content.set(content);
            }
            Ok((row.get::<_, i64>(2)? as u64, file))
        })?;
        let mut by_size: HashMap<u64, Vec<StreamFile>> = HashMap::new();
        for (size, file) in rows.flatten() {
            by_size.entry(size).or_default().push(file);
        }
        Ok(Self(by_size))
    }

    /// Whether a file of this size has to be read to tell.
    pub(crate) fn knows_size(&self, size: u64) -> bool {
        self.0.contains_key(&size)
    }

    pub(crate) fn contains(&self, file: &FileHashes, size: u64, verify_content: bool, cancel: &AtomicBool) -> bool {
        self.0
            .get(&size)
            .is_some_and(|files| files.iter().any(|f| file.same_as(&f.hashes, verify_content, cancel)))
    }

    /// Keeps what had to be computed for the next search, as
    /// `ensure_item_quick_hash` would have.
    pub(crate) fn store_new_hashes(&self, conn: &Connection) -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        for file in self.0.values().flatten() {
            if let (false, Some(Some(hash))) = (file.quick_was_known, file.hashes.quick.get()) {
                store_quick_hash(&tx, &file.id, *hash);
            }
            if let (false, Some(Some(hash))) = (file.content_was_known, file.hashes.content.get()) {
                tx.execute(
                    "INSERT INTO item_hashes (item_id, blake3_hash) VALUES (?1, ?2)
                     ON CONFLICT(item_id) DO UPDATE SET blake3_hash = excluded.blake3_hash",
                    params![file.id, hash],
                )?;
            }
        }
        tx.commit()
    }
}

/// Checks each of `paths` (files currently shown in the regular folder
/// browser, not a disk search) against the open project and returns just
/// the ones whose content already exists there — the "Bereits im Projekt
/// enthaltene Dateien ausblenden" toggle in the Übersicht grid filters its
/// tiles down to the complement of this list. Always "schnell" (size +
/// `quick_hash` only): the everyday browsing grid doesn't expose the
/// gründlich/schnell choice the disk search does, to keep it simple there.
///
/// Not one `items` query per path (the same size group re-fetched over and
/// over) — instead loads every live item's size once up front, then only ever does the real
/// per-file I/O (`quick_hash` of the browsed file) in parallel, same
/// reasoning as `scan_project_for_duplicates`'s own split. The project-side
/// `ensure_item_quick_hash` lookups stay sequential (they need the single
/// `Connection`), but only run for the — usually few — same-size
/// candidates, not for every browsed path regardless of whether anything
/// could even match.
#[tauri::command]
pub async fn check_already_in_project(app: tauri::AppHandle, paths: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<crate::state::AppStateHandle>();

        // The state lock is held for the size index here and for the final
        // comparison below, not for the parallel hashing in between.
        let (project_path, by_size) = {
            let guard = state.lock().map_err(|e| e.to_string())?;
            let current = guard.current_project.as_ref().ok_or(crate::i18n::no_stream_open())?;
            let mut stmt = current
                .conn
                .prepare("SELECT id, stored_path, file_size_bytes FROM items WHERE removed_at IS NULL AND file_size_bytes IS NOT NULL")
                .map_err(|e| e.to_string())?;
            let mut by_size: HashMap<u64, Vec<(String, String)>> = HashMap::new();
            for (id, stored_path, size) in stmt
                .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)))
                .map_err(|e| e.to_string())?
                .flatten()
            {
                by_size.entry(size as u64).or_default().push((id, stored_path));
            }
            (current.path.clone(), by_size)
        };

        // Pure file I/O, no `Connection` involved — safe to spread across
        // workers. A path whose size has no same-size item at all is
        // rejected here without ever reading it, since it cannot possibly
        // match regardless of its hash.
        let by_size = &by_size;
        let worker_count = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(paths.len().max(1));
        let mut chunks: Vec<Vec<String>> = (0..worker_count.max(1)).map(|_| Vec::new()).collect();
        for (i, path) in paths.into_iter().enumerate() {
            chunks[i % worker_count.max(1)].push(path);
        }
        let candidates_by_path: Vec<(String, u64, u64)> = std::thread::scope(|scope| {
            let handles: Vec<_> = chunks
                .into_iter()
                .map(|chunk| {
                    scope.spawn(move || {
                        chunk
                            .into_iter()
                            .filter_map(|path| {
                                let size = std::fs::metadata(&path).ok()?.len();
                                if !by_size.contains_key(&size) {
                                    return None;
                                }
                                let hash = quick_hash(Path::new(&path)).ok()?;
                                Some((path, size, hash))
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
        });

        // Small by construction: only paths that already passed the size
        // pre-filter above reach this sequential, `Connection`-owning part.
        let guard = crate::state::lock_project(&state, &project_path)?;
        let conn = &guard.current_project.as_ref().ok_or(crate::i18n::no_stream_open())?.conn;
        let mut matches = Vec::new();
        'paths: for (path, size, source_hash) in candidates_by_path {
            let Some(size_candidates) = by_size.get(&size) else { continue };
            for (id, stored_path) in size_candidates {
                let Some(item_hash) = ensure_item_quick_hash(conn, id, Path::new(stored_path)) else { continue };
                if item_hash == source_hash {
                    matches.push(path);
                    continue 'paths;
                }
            }
        }
        Ok(matches)
    })
    .await
    .map_err(|e| crate::trf!("Hintergrund-Aufgabe fehlgeschlagen: {e}", e = e))?
}

/// A set of live items that `quick_hash` cannot tell apart — the same
/// "schnell" confidence `StreamMatcher` offers, not a full
/// content hash. Driven by the Einstellungen "Jetzt Duplikat-Prüfung
/// durchführen" button and by the "Beim Einfügen auf Duplikate prüfen"
/// setting's own check, so the frontend can hand the ids straight to
/// Datei-Operationen for the user to look at and decide what to keep.
#[derive(Serialize, Clone, Debug)]
pub struct DuplicateGroup {
    pub item_ids: Vec<String>,
}

/// Groups `candidate_ids` (the items a batch just inserted) with any other
/// live item sharing their `quick_hash` — the "Beim Einfügen auf Duplikate
/// prüfen" setting's own check. Deliberately scoped to just this batch
/// rather than reusing `scan_project_for_duplicates`: importing something
/// unrelated must never re-surface an old duplicate pair the user already
/// knows about and chose to leave alone.
///
/// No file I/O here — every candidate's hash is expected to already be
/// cached (computed in `items::prepare_item`, on the same parallel worker as
/// the rest of the insert, whenever this setting is on). Two queries total,
/// not two per candidate: with a large batch into a large stream, one
/// lookup per candidate (even an indexed one) still means hundreds of
/// round trips on the connection that's held for the whole import.
pub(crate) fn duplicates_among(conn: &Connection, candidate_ids: &[String]) -> Vec<DuplicateGroup> {
    if candidate_ids.is_empty() {
        return Vec::new();
    }

    // Step A: every candidate's own hash, one query for the whole batch.
    let id_placeholders = candidate_ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let id_params: Vec<&dyn ToSql> = candidate_ids.iter().map(|id| id as &dyn ToSql).collect();
    let mut seen_hashes: HashSet<i64> = HashSet::new();
    {
        let Ok(mut stmt) = conn.prepare(&format!("SELECT quick_hash FROM item_hashes WHERE item_id IN ({id_placeholders})"))
        else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map(id_params.as_slice(), |row| row.get::<_, i64>(0)) else {
            return Vec::new();
        };
        seen_hashes.extend(rows.flatten());
    }
    if seen_hashes.is_empty() {
        return Vec::new();
    }

    // Step B: every live item sharing any of those hashes, one query for
    // every candidate hash at once, then grouped by hash in memory.
    let hashes: Vec<i64> = seen_hashes.into_iter().collect();
    let hash_placeholders = hashes.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let hash_params: Vec<&dyn ToSql> = hashes.iter().map(|h| h as &dyn ToSql).collect();
    let Ok(mut stmt) = conn.prepare(&format!(
        "SELECT item_hashes.quick_hash, items.id FROM item_hashes
         JOIN items ON items.id = item_hashes.item_id
         WHERE item_hashes.quick_hash IN ({hash_placeholders}) AND items.removed_at IS NULL"
    )) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map(hash_params.as_slice(), |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))) else {
        return Vec::new();
    };

    let mut members_by_hash: HashMap<i64, Vec<String>> = HashMap::new();
    for (hash, item_id) in rows.flatten() {
        members_by_hash.entry(hash).or_default().push(item_id);
    }

    members_by_hash
        .into_values()
        .filter(|members| members.len() > 1)
        .map(|item_ids| DuplicateGroup { item_ids })
        .collect()
}

/// Walks every live item, filling in any missing `quick_hash` as it goes
/// (see `ensure_item_quick_hash` — the same cache every other duplicate
/// check reads from), then groups the project by the result. Reports
/// progress because hashing a whole stream is real per-file I/O that
/// can take a while on a large one — same shape as `purge_items`.
#[tauri::command]
pub async fn scan_project_for_duplicates(
    app: tauri::AppHandle,
    operation_id: String,
) -> Result<Vec<DuplicateGroup>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _in_use = crate::copy_task::use_open_stream(&app)?;
        let state = app.state::<crate::state::AppStateHandle>();

        // One query, not one `ensure_item_quick_hash` lookup per row: the
        // `LEFT JOIN` already tells us which rows have a cached hash and
        // which don't, so the already-cached ones need no further work at
        // all — only the missing ones go on to the parallel phase below.
        // The state lock covers only this read and the final hash writes,
        // not the hashing of a possibly large project in between.
        let (project_path, rows) = {
            let guard = state.lock().map_err(|e| e.to_string())?;
            let current = guard.current_project.as_ref().ok_or(crate::i18n::no_stream_open())?;
            let mut stmt = current
                .conn
                .prepare(
                    "SELECT i.id, i.stored_path, i.original_filename, h.quick_hash
                     FROM items i LEFT JOIN item_hashes h ON h.item_id = i.id
                     WHERE i.removed_at IS NULL AND i.file_type != 'diary'",
                )
                .map_err(|e| e.to_string())?;
            let hidden = crate::privacy::hidden_ids(current, crate::privacy::Surface::Views)?;
            let rows: Vec<(String, String, String, Option<i64>)> = stmt
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
                .map_err(|e| e.to_string())?
                .flatten()
                .filter(|row: &(String, String, String, Option<i64>)| !hidden.as_ref().is_some_and(|hidden| hidden.contains(&row.0)))
                .collect();
            (current.path.clone(), rows)
        };

        let mut by_hash: HashMap<u64, Vec<String>> = HashMap::new();
        let mut missing: Vec<(String, String, String)> = Vec::new();
        for (id, stored_path, original_filename, cached) in rows {
            match cached {
                Some(h) => by_hash.entry(h as u64).or_default().push(id),
                None => missing.push((id, stored_path, original_filename)),
            }
        }

        // Real per-file I/O (reading up to 128KB per file) — parallelized
        // across workers the same way `add_items` parallelizes its own
        // per-file work, instead of one file at a time on this thread.
        let total = missing.len();
        let worker_count = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).min(total.max(1));
        let mut chunks: Vec<Vec<(String, String, String)>> = (0..worker_count.max(1)).map(|_| Vec::new()).collect();
        for (i, entry) in missing.into_iter().enumerate() {
            chunks[i % worker_count.max(1)].push(entry);
        }

        let progress_done = std::sync::atomic::AtomicUsize::new(0);
        let computed: Vec<(String, Option<u64>, String)> = std::thread::scope(|scope| {
            let handles: Vec<_> = chunks
                .into_iter()
                .map(|chunk| {
                    let progress_done = &progress_done;
                    let app = &app;
                    let operation_id = &operation_id;
                    scope.spawn(move || {
                        chunk
                            .into_iter()
                            .map(|(id, stored_path, original_filename)| {
                                let hash = quick_hash(Path::new(&stored_path)).ok();
                                let done = progress_done.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                                crate::progress::emit_progress(app, operation_id, done, total, &original_filename);
                                (id, hash, original_filename)
                            })
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
        });

        let guard = crate::state::lock_project(&state, &project_path)?;
        let conn = &guard.current_project.as_ref().ok_or(crate::i18n::no_stream_open())?.conn;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        for (id, hash, _original_filename) in computed {
            if let Some(hash) = hash {
                store_quick_hash(&tx, &id, hash);
                by_hash.entry(hash).or_default().push(id);
            }
        }
        tx.commit().map_err(|e| e.to_string())?;

        Ok(by_hash
            .into_values()
            .filter(|ids| ids.len() > 1)
            .map(|item_ids| DuplicateGroup { item_ids })
            .collect())
    })
    .await
    .map_err(|e| crate::trf!("Hintergrund-Aufgabe fehlgeschlagen: {e}", e = e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn scratch() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("cronostream-duphash-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(crate::schema::SCHEMA).unwrap();
        conn
    }

    fn insert_item(conn: &Connection, id: &str, stored_path: &Path, size: u64) {
        conn.execute(
            "INSERT INTO items (id, original_filename, stored_path, file_type, resolved_timestamp,
                                 timestamp_source, added_at, file_size_bytes)
             VALUES (?1, 'original.jpg', ?2, 'image', '2024-01-01T00:00:00+00:00', 'exif',
                     '2024-01-01T00:00:00+00:00', ?3)",
            params![id, stored_path.to_string_lossy().to_string(), size as i64],
        )
        .unwrap();
    }

    fn in_stream(conn: &Connection, path: &Path, size: u64, verify_content: bool) -> bool {
        let matcher = StreamMatcher::load(conn).unwrap();
        let found = matcher.contains(&FileHashes::new(path), size, verify_content, &AtomicBool::new(false));
        matcher.store_new_hashes(conn).unwrap();
        found
    }

    #[test]
    fn different_size_is_never_a_duplicate() {
        let dir = scratch();
        let stored = dir.join("stored.jpg");
        fs::write(&stored, vec![1u8; 100]).unwrap();
        let disk_file = dir.join("disk.jpg");
        fs::write(&disk_file, vec![1u8; 50]).unwrap();

        let conn = test_conn();
        insert_item(&conn, "item1", &stored, 100);

        assert!(!in_stream(&conn, &disk_file, 50, false));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn same_size_but_different_content_is_not_a_duplicate() {
        let dir = scratch();
        let stored = dir.join("stored.jpg");
        fs::write(&stored, vec![1u8; 100]).unwrap();
        let disk_file = dir.join("disk.jpg");
        fs::write(&disk_file, vec![2u8; 100]).unwrap();

        let conn = test_conn();
        insert_item(&conn, "item1", &stored, 100);

        assert!(!in_stream(&conn, &disk_file, 100, false));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn identical_content_is_found_in_fast_mode_without_verification() {
        let dir = scratch();
        let stored = dir.join("stored.jpg");
        fs::write(&stored, vec![7u8; 100]).unwrap();
        let disk_file = dir.join("disk.jpg");
        fs::write(&disk_file, vec![7u8; 100]).unwrap();

        let conn = test_conn();
        insert_item(&conn, "item1", &stored, 100);

        assert!(in_stream(&conn, &disk_file, 100, false));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn identical_content_is_confirmed_when_verification_is_on() {
        let dir = scratch();
        let stored = dir.join("stored.jpg");
        fs::write(&stored, vec![7u8; 100]).unwrap();
        let disk_file = dir.join("disk.jpg");
        fs::write(&disk_file, vec![7u8; 100]).unwrap();

        let conn = test_conn();
        insert_item(&conn, "item1", &stored, 100);

        assert!(in_stream(&conn, &disk_file, 100, true));
        let kept: Option<String> =
            conn.query_row("SELECT blake3_hash FROM item_hashes WHERE item_id = 'item1'", [], |row| row.get(0)).unwrap();
        assert!(kept.is_some(), "the next thorough search must not read the stream's file again");
        fs::remove_dir_all(&dir).ok();
    }

    /// The whole reason the "sicher" tier exists: two files large enough
    /// that `quick_hash` only samples the first/last 64KB can share an
    /// identical sample while differing in the middle. Fast mode would
    /// wrongly call this a duplicate; verified mode must catch it.
    #[test]
    fn verification_catches_a_quick_hash_collision_in_the_middle_of_large_files() {
        let dir = scratch();
        let sample = 64 * 1024;
        let middle = 8 * 1024;

        let mut a = vec![0xAAu8; sample];
        a.extend(vec![1u8; middle]);
        a.extend(vec![0xBBu8; sample]);

        let mut b = vec![0xAAu8; sample];
        b.extend(vec![2u8; middle]);
        b.extend(vec![0xBBu8; sample]);

        assert_eq!(a.len(), b.len());

        let stored = dir.join("stored.bin");
        fs::write(&stored, &a).unwrap();
        let disk_file = dir.join("disk.bin");
        fs::write(&disk_file, &b).unwrap();

        // Sanity check: quick_hash really does collide here, otherwise this
        // test wouldn't be exercising the case it claims to.
        assert_eq!(quick_hash(&stored).unwrap(), quick_hash(&disk_file).unwrap());

        let conn = test_conn();
        insert_item(&conn, "item1", &stored, a.len() as u64);

        assert!(in_stream(&conn, &disk_file, a.len() as u64, false));
        assert!(!in_stream(&conn, &disk_file, a.len() as u64, true));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn quick_hash_is_cached_after_first_lookup() {
        let dir = scratch();
        let stored = dir.join("stored.jpg");
        fs::write(&stored, vec![7u8; 100]).unwrap();
        let disk_file = dir.join("disk.jpg");
        fs::write(&disk_file, vec![7u8; 100]).unwrap();

        let conn = test_conn();
        insert_item(&conn, "item1", &stored, 100);

        assert!(in_stream(&conn, &disk_file, 100, false));

        let cached: Option<i64> = conn
            .query_row("SELECT quick_hash FROM item_hashes WHERE item_id = 'item1'", [], |row| row.get(0))
            .unwrap();
        assert!(cached.is_some());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn copies_are_found_and_unique_sizes_are_never_read() {
        let dir = scratch();
        let file = |name: &str, content: &[u8]| {
            fs::write(dir.join(name), content).unwrap();
            Rc::new(FileHashes::new(dir.join(name)))
        };
        let (a, copy, other, alone) = (file("a", b"same"), file("b", b"same"), file("c", b"diff"), file("d", b"longer"));
        let cancel = AtomicBool::new(false);
        let mut finder = CopyFinder::default();

        assert!(!finder.is_copy(&a, 4, true, &cancel));
        assert!(finder.is_copy(&copy, 4, true, &cancel));
        assert!(!finder.is_copy(&other, 4, true, &cancel));
        assert!(!finder.is_copy(&alone, 6, true, &cancel));
        assert!(alone.quick.get().is_none(), "a size of its own needs no reading");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn quick_hash_alone_takes_a_collision_for_a_copy_and_verifying_does_not() {
        let dir = scratch();
        let content = |middle: u8| [vec![0xAA; 64 * 1024], vec![middle; 1024], vec![0xBB; 64 * 1024]].concat();
        fs::write(dir.join("a"), content(1)).unwrap();
        fs::write(dir.join("b"), content(2)).unwrap();
        let copies = |verify| {
            let mut finder = CopyFinder::default();
            let cancel = AtomicBool::new(false);
            ["a", "b"].map(|n| finder.is_copy(&Rc::new(FileHashes::new(dir.join(n))), 129 * 1024, verify, &cancel))
        };
        assert_eq!(copies(false), [false, true]);
        assert_eq!(copies(true), [false, false]);
        fs::remove_dir_all(&dir).ok();
    }
}
