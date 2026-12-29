//! "Ordner aufräumen": brings the files already in a stream in line with a
//! folder scheme (`folder_layout.rs`), and lets a backup follow.
//!
//! Only `originals/` is touched. Thumbnails keep their random names (nobody
//! looks at them in a file manager) and a diary entry its own folder.
//!
//! A rename on disk and the row that refers to it cannot be changed in one
//! step. So every move is written down first (`file_moves`, relative to the
//! project), then done, then the rows are updated. The notes stay until the
//! stream is next opened, where `recover` looks for any entry whose file is
//! not where its row says and points it at whichever of the two places does
//! hold it. That covers a crash at any moment, including one that lost the
//! renames but not the database write.
//!
//! What was renamed to what is also appended to `LOG_FILENAME` in the stream
//! folder, in plain text, for people.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::copy_task::{CopyTasks, UseKind};
use crate::folder_layout::{path_key, Layout, Rule, Scheme};
use crate::relocation::split_stored;
use crate::state::AppStateHandle;

/// Moves per database round trip, and how long the project lock is held at
/// a time.
const BATCH: usize = 50;
/// Failures listed by name; the count covers all of them.
const LIST_LIMIT: usize = 200;
/// The readable record of every tidy, in the stream folder. Grows by one
/// section per run.
pub const LOG_FILENAME: &str = "cronostream-folders-log.txt";
const PROGRESS_EVENT: &str = "folder-tidy-progress";
/// The emergency brake: this many files failing one after the other, or one
/// batch taking this long, ends the tidy. A batch normally needs well under
/// a second, a few on a slow drive.
const FAILURES_IN_A_ROW: usize = 10;
const SLOW_BATCH: Duration = Duration::from_secs(30);

/// Rest after a batch: half as long as the batch took, so a drive that is
/// struggling gets more of it.
fn pause_after(took: Duration) -> Duration {
    (took / 2).clamp(Duration::from_millis(100), Duration::from_secs(1))
}

/// Whether the drive itself is the problem (read or write error, damaged
/// file system, gone, full, read-only) rather than this one file.
fn is_drive_error(e: &std::io::Error) -> bool {
    // EIO, ENXIO, ENODEV, ENOSPC, EROFS, ENOTCONN, ESTALE, EUCLEAN, EDQUOT
    #[cfg(not(windows))]
    const CODES: &[i32] = &[5, 6, 19, 28, 30, 107, 116, 117, 122];
    // WRITE_PROTECT, NOT_READY, CRC, SEEK, SECTOR_NOT_FOUND, WRITE_FAULT,
    // READ_FAULT, DEV_NOT_EXIST, DISK_FULL, NO_SUCH_DEVICE, FILE_INVALID,
    // IO_DEVICE, DEVICE_NOT_CONNECTED, FILE_CORRUPT, DISK_CORRUPT
    #[cfg(windows)]
    const CODES: &[i32] = &[19, 21, 23, 25, 27, 29, 30, 55, 112, 433, 1006, 1117, 1167, 1392, 1393];
    e.raw_os_error().is_some_and(|code| CODES.contains(&code))
}

/// Ends a tidy that is going wrong instead of trying every file of a
/// failing drive. It cannot interrupt a call the drive never answers, only
/// keep the next one from being made.
struct Brake {
    in_a_row: usize,
    batch_started: Instant,
    reason: Option<String>,
}

impl Brake {
    fn new() -> Brake {
        Brake { in_a_row: 0, batch_started: Instant::now(), reason: None }
    }

    fn failed(&mut self, e: &std::io::Error) {
        self.in_a_row += 1;
        if self.reason.is_some() {
            return;
        }
        if is_drive_error(e) {
            self.reason = Some(crate::trf!("Angehalten: Das Laufwerk meldet einen Fehler ({e}). Vor dem nächsten Versuch das Laufwerk prüfen.", e = e));
        } else if self.in_a_row >= FAILURES_IN_A_ROW {
            self.reason = Some(crate::trf!("Angehalten: {n} Dateien hintereinander ließen sich nicht verschieben. Letzter Grund: {e}", n = self.in_a_row, e = e));
        }
    }

    fn worked(&mut self) {
        self.in_a_row = 0;
    }

    /// Asked before every file.
    fn pulled(&mut self) -> bool {
        if self.reason.is_none() && self.batch_started.elapsed() > SLOW_BATCH {
            self.reason = Some(crate::i18n::tr("Angehalten: Das Laufwerk antwortet ungewöhnlich langsam. Vor dem nächsten Versuch das Laufwerk prüfen.").to_string());
        }
        self.reason.is_some()
    }
}

struct Move {
    id: String,
    name: String,
    from: PathBuf,
    to: PathBuf,
}

/// `path` relative to its project, `/`-separated.
fn relative(path: &Path) -> Option<String> {
    split_stored(&path.to_string_lossy()).map(|(_, parts)| parts.join("/"))
}

fn below(root: &Path, relative: &str) -> PathBuf {
    relative.split('/').fold(root.to_path_buf(), |path, part| path.join(part))
}

/// Carries out moves whose targets are free. Returns those that worked and
/// the others with the reason; those stay where they are, row and all. What
/// `brake` left undone is in neither.
fn apply(conn: &Connection, moves: Vec<Move>, mut brake: Option<&mut Brake>) -> Result<(Vec<Move>, Vec<(Move, String)>), String> {
    let store = |e: rusqlite::Error| crate::trf!("Konnte Eintrag nicht aktualisieren: {e}", e = e);
    let tx = conn.unchecked_transaction().map_err(store)?;
    for m in &moves {
        let (Some(from), Some(to)) = (relative(&m.from), relative(&m.to)) else { continue };
        tx.execute(
            "INSERT OR REPLACE INTO file_moves (item_id, old_path, new_path) VALUES (?1, ?2, ?3)",
            params![m.id, from, to],
        )
        .map_err(store)?;
    }
    tx.commit().map_err(store)?;

    let mut done = Vec::new();
    let mut failed = Vec::new();
    let mut untried = Vec::new();
    let mut dirs = HashSet::new();
    for m in moves {
        if brake.as_mut().is_some_and(|brake| brake.pulled()) {
            untried.push(m.id);
            continue;
        }
        let renamed = match m.to.parent() {
            Some(dir) => std::fs::create_dir_all(dir).and_then(|_| std::fs::rename(&m.from, &m.to)),
            None => std::fs::rename(&m.from, &m.to),
        };
        match renamed {
            Ok(()) => {
                if let Some(brake) = brake.as_mut() {
                    brake.worked();
                }
                dirs.extend([m.from.parent(), m.to.parent()].into_iter().flatten().map(Path::to_path_buf));
                done.push(m);
            }
            Err(e) => {
                if let Some(brake) = brake.as_mut() {
                    brake.failed(&e);
                }
                failed.push((m, e.to_string()));
            }
        }
    }
    dirs.iter().for_each(|dir| crate::safe_io::sync_dir(dir));

    let written = (|| {
        let tx = conn.unchecked_transaction()?;
        for m in &done {
            tx.execute("UPDATE items SET stored_path = ?1 WHERE id = ?2", params![m.to.to_string_lossy(), m.id])?;
        }
        for id in failed.iter().map(|(m, _)| &m.id).chain(&untried) {
            tx.execute("DELETE FROM file_moves WHERE item_id = ?1", params![id])?;
        }
        tx.commit()
    })();
    if let Err(e) = written {
        // The rows still name the old places, so the files go back there.
        // One that will not is found again by `recover`.
        for m in &done {
            let _ = std::fs::rename(&m.to, &m.from);
        }
        return Err(store(e));
    }
    Ok((done, failed))
}

/// Finishes what a crash during a tidy left half done: see the module docs.
/// Called when a stream has been opened.
pub fn recover(conn: &Connection, root: &Path) -> Result<usize, String> {
    let rows: Vec<(String, String, String, Option<String>)> = {
        let mut stmt = conn
            .prepare(
                "SELECT m.item_id, m.old_path, m.new_path, i.stored_path
                 FROM file_moves m LEFT JOIN items i ON i.id = m.item_id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    if rows.is_empty() {
        return Ok(0);
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let mut found = 0;
    for (id, old, new, stored) in rows {
        let Some(stored) = stored else { continue };
        if Path::new(&stored).is_file() {
            continue;
        }
        for candidate in [below(root, &new), below(root, &old)] {
            if !candidate.is_file() {
                continue;
            }
            // Never a file that meanwhile belongs to another entry.
            let text = candidate.to_string_lossy().into_owned();
            let other: bool = tx
                .query_row("SELECT EXISTS(SELECT 1 FROM items WHERE stored_path = ?1)", params![text], |row| row.get(0))
                .map_err(|e| e.to_string())?;
            if !other {
                tx.execute("UPDATE items SET stored_path = ?1 WHERE id = ?2", params![text, id]).map_err(|e| e.to_string())?;
                found += 1;
                break;
            }
        }
    }
    tx.execute("DELETE FROM file_moves", []).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(found)
}

/// An entry as the tidy sees it.
struct Row {
    id: String,
    original: String,
    label: String,
    stored: String,
    kind: String,
    timestamp: String,
}

/// Everything but diary entries, removed ones included: their copies lie in
/// the same folders.
const TIDY_ROWS: &str = "SELECT id, original_filename, COALESCE(display_name, original_filename), stored_path, file_type,
                                resolved_timestamp
                         FROM items WHERE file_type != 'diary'";

fn read_row(row: &rusqlite::Row) -> rusqlite::Result<Row> {
    Ok(Row {
        id: row.get(0)?,
        original: row.get(1)?,
        label: row.get(2)?,
        stored: row.get(3)?,
        kind: row.get(4)?,
        timestamp: row.get(5)?,
    })
}

fn all_rows(conn: &Connection) -> Result<Vec<Row>, String> {
    let mut stmt = conn
        .prepare(&format!("{TIDY_ROWS} ORDER BY datetime(resolved_timestamp), original_filename, id"))
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], read_row).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

impl Row {
    /// The folders and name `rule` wants, and whether the file has them. The
    /// name is the original one, with the ending the copy really has: a
    /// replaced file may be of another type than the one first imported.
    fn wanted(&self, rule: &Rule) -> (Vec<String>, String, bool) {
        let extension = |name: &str| Path::new(name).extension().map(|e| e.to_string_lossy().into_owned());
        let stored_ext = extension(&self.stored);
        let original = match &stored_ext {
            Some(ext) if extension(&self.original).is_none_or(|e| !e.eq_ignore_ascii_case(ext)) => {
                format!("{}.{ext}", crate::items::filename_without_extension(Path::new(&self.original)))
            }
            _ => self.original.clone(),
        };
        let folders = rule.folders(&self.kind, &self.timestamp);
        let name = rule.file_name(&original, &self.timestamp);
        let in_place = split_stored(&self.stored).is_some_and(|(_, parts)| rule.is_in_place(&parts, &folders, &name));
        (folders, name, in_place)
    }
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TidyFailure {
    pub name: String,
    pub reason: String,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct TidyReport {
    pub moved: usize,
    pub unchanged: usize,
    /// Entries whose file is not there (a removed one whose copy was
    /// deleted, or one that was lost). "Archiv prüfen" is what lists them.
    pub missing: usize,
    pub failed: Vec<TidyFailure>,
    pub failed_count: usize,
    pub cancelled: bool,
    /// Why the emergency brake ended it early, as a sentence.
    pub stopped: Option<String>,
    /// Where the record of this run is; `None` if it could not be written.
    pub log_path: Option<String>,
}

/// One file of the record: paths below `originals/`, and why it stayed.
#[derive(Serialize, Clone, Debug)]
struct LogLine {
    from: String,
    to: String,
    error: Option<String>,
    /// Private and not unlocked: in the file, but not shown in the app.
    #[serde(skip)]
    hidden: bool,
}

#[derive(Serialize, Clone)]
struct TidyProgress<'a> {
    id: &'a str,
    done: usize,
    total: usize,
    lines: Vec<&'a LogLine>,
}

fn log_text(lines: &[LogLine]) -> String {
    let mut text = String::new();
    for line in lines {
        let mark = if line.error.is_some() { "!" } else { " " };
        text.push_str(&format!("{mark} {}  →  {}\n", line.from, line.to));
        if let Some(error) = &line.error {
            text.push_str(&format!("      {error}\n"));
        }
    }
    text
}

fn below_originals(path: &Path) -> String {
    let text = relative(path).unwrap_or_else(|| path.to_string_lossy().into_owned());
    text.strip_prefix("originals/").map(str::to_string).unwrap_or(text)
}

/// Tidies the entries `ids`, as they are now. `vacated` collects the folders
/// files were moved out of.
fn tidy_batch(
    conn: &Connection,
    root: &Path,
    ids: &[String],
    hidden: &HashSet<String>,
    vacated: &mut HashSet<PathBuf>,
    report: &mut TidyReport,
    lines: &mut Vec<LogLine>,
    brake: &mut Brake,
) -> Result<(), String> {
    let layout = Layout::load(conn, root)?;
    let Some(rule) = Rule::load(conn)? else { return Ok(()) };
    let fail = |report: &mut TidyReport, id: &str, name: String, reason: String| {
        report.failed_count += 1;
        if report.failed.len() < LIST_LIMIT && !hidden.contains(id) {
            report.failed.push(TidyFailure { name, reason });
        }
    };
    let mut moves = Vec::new();
    for id in ids {
        if brake.pulled() {
            return Ok(());
        }
        let row = conn.query_row(&format!("{TIDY_ROWS} AND id = ?1"), params![id], read_row).optional().map_err(|e| e.to_string())?;
        // Deleted for good since the list was made.
        let Some(row) = row else { continue };
        let from = PathBuf::from(&row.stored);
        let (folders, name, in_place) = row.wanted(&rule);
        match std::fs::metadata(&from) {
            Ok(meta) if meta.is_file() => {}
            // Not merely gone: the drive could not say.
            Err(e) if !matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => {
                brake.failed(&e);
                lines.push(LogLine {
                    from: below_originals(&from),
                    to: format!("{}/{name}", folders.join("/")),
                    error: Some(e.to_string()),
                    hidden: hidden.contains(id),
                });
                fail(report, id, row.label, e.to_string());
                continue;
            }
            _ => {
                report.missing += 1;
                continue;
            }
        }
        if in_place {
            report.unchanged += 1;
            continue;
        }
        // Two entries on one file, or a path into another folder (a stream
        // copied by hand): nothing to rename on this entry's behalf.
        let shared: bool = conn
            .query_row("SELECT COUNT(*) > 1 FROM items WHERE stored_path = ?1", params![row.stored], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if shared || !crate::project_files::is_owned(root, &from) {
            let reason = crate::i18n::tr("Die Datei liegt nicht im Ordner dieses Streams.").to_string();
            lines.push(LogLine {
                from: row.stored,
                to: format!("{}/{name}", folders.join("/")),
                error: Some(reason.clone()),
                hidden: hidden.contains(id),
            });
            fail(report, id, row.label, reason);
            continue;
        }
        let dir = folders.iter().fold(root.join("originals"), |dir, part| dir.join(part));
        let to = layout.claim(&dir, &name, None);
        moves.push(Move { id: row.id, name: row.label, from, to });
    }
    let (done, failed) = apply(conn, moves, Some(brake))?;
    report.moved += done.len();
    let line = |m: &Move, error: Option<String>| LogLine {
        from: below_originals(&m.from),
        to: below_originals(&m.to),
        error,
        hidden: hidden.contains(&m.id),
    };
    lines.extend(done.iter().map(|m| line(m, None)));
    vacated.extend(done.iter().filter_map(|m| m.from.parent().map(Path::to_path_buf)));
    for (m, reason) in failed {
        lines.push(line(&m, Some(reason.clone())));
        fail(report, &m.id, m.name, reason);
    }
    Ok(())
}

/// Removes the folders that were left empty, up to (not including)
/// `originals/`. `remove_dir` refuses one that still holds anything.
fn remove_empty(root: &Path, vacated: &HashSet<PathBuf>) {
    for dir in vacated {
        let mut dir = dir.as_path();
        while split_stored(&dir.join("x").to_string_lossy()).is_some_and(|(_, parts)| parts.len() > 2)
            && dir != root
            && std::fs::remove_dir(dir).is_ok()
        {
            let Some(parent) = dir.parent() else { break };
            dir = parent;
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FolderLayout {
    /// `None`: a stream from before the schemes that was never tidied.
    pub scheme: Option<Scheme>,
    pub date_in_name: bool,
}

#[tauri::command(async)]
pub fn get_folder_layout(state: State<AppStateHandle>) -> Result<FolderLayout, String> {
    let guard = state.lock().map_err(|e| e.to_string())?;
    let current = guard.current_project.as_ref().ok_or(crate::i18n::no_stream_open())?;
    let rule = Rule::load(&current.conn)?;
    Ok(FolderLayout { scheme: rule.map(|r| r.scheme), date_in_name: rule.is_none_or(|r| r.date_in_name) })
}

#[derive(Serialize, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TidyPreview {
    pub total: usize,
    pub moves: usize,
    pub folders: usize,
    /// One file before and after, relative to `originals/`.
    pub example_from: Option<String>,
    pub example_to: Option<String>,
}

fn preview(rows: &[Row], rule: &Rule, hidden: &HashSet<String>) -> TidyPreview {
    let mut result = TidyPreview::default();
    let mut folders = HashSet::new();
    for row in rows.iter().filter(|row| Path::new(&row.stored).is_file()) {
        let (dirs, name, in_place) = row.wanted(rule);
        result.total += 1;
        result.moves += usize::from(!in_place);
        if !hidden.contains(&row.id) && (result.example_to.is_none() || (result.moves == 1 && !in_place)) {
            result.example_from = split_stored(&row.stored).map(|(_, parts)| parts[1..].join("/"));
            result.example_to = Some(format!("{}/{name}", dirs.join("/")));
        }
        folders.insert(dirs);
    }
    result.folders = folders.len();
    result
}

/// What tidying with this choice would do. Changes nothing.
#[tauri::command(async)]
pub fn preview_folder_tidy(state: State<AppStateHandle>, scheme: Scheme, date_in_name: bool) -> Result<TidyPreview, String> {
    let (rows, rule, hidden) = {
        let guard = state.lock().map_err(|e| e.to_string())?;
        let current = guard.current_project.as_ref().ok_or(crate::i18n::no_stream_open())?;
        let hidden = crate::privacy::hidden_ids(current, crate::privacy::Surface::Views)?.unwrap_or_default();
        (all_rows(&current.conn)?, Rule::chosen(&current.conn, scheme, date_in_name)?, hidden)
    };
    Ok(preview(&rows, &rule, &hidden))
}

/// Saves the choice, which new imports follow from then on, and moves every
/// file it does not fit. Cancelled through `cancel_copy_task` with
/// `operation_id`; what was moved by then stays moved, and running it again
/// does the rest. Refuses to run beside other work on this stream's files
/// (and that work beside it): a backup must not have files renamed away
/// while it reads them.
#[tauri::command]
pub async fn tidy_folders(app: AppHandle, scheme: Scheme, date_in_name: bool, operation_id: String) -> Result<TidyReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let tasks = app.state::<CopyTasks>();
        let root = {
            let state = app.state::<AppStateHandle>();
            let guard = state.lock().map_err(|e| e.to_string())?;
            guard.current_project.as_ref().ok_or(crate::i18n::no_stream_open())?.path.clone()
        };
        let cancel = tasks.register_as(&operation_id, &[&root], UseKind::Tidy)?;
        let result = tidy(&app, scheme, date_in_name, &operation_id, &cancel);
        tasks.unregister(&operation_id);
        result
    })
    .await
    .map_err(|e| crate::trf!("Hintergrund-Aufgabe fehlgeschlagen: {e}", e = e))?
}

fn tidy(app: &AppHandle, scheme: Scheme, date_in_name: bool, operation_id: &str, cancel: &AtomicBool) -> Result<TidyReport, String> {
    let state = app.state::<AppStateHandle>();
    let (root, ids, hidden) = {
        let guard = state.lock().map_err(|e| e.to_string())?;
        let current = guard.current_project.as_ref().ok_or(crate::i18n::no_stream_open())?;
        let hidden = crate::privacy::hidden_ids(current, crate::privacy::Surface::Views)?.unwrap_or_default();
        let ids: Vec<String> = all_rows(&current.conn)?.into_iter().map(|row| row.id).collect();
        let tx = current.conn.unchecked_transaction().map_err(|e| e.to_string())?;
        Rule::chosen(&tx, scheme, date_in_name)?.save(&tx)?;
        tx.commit().map_err(|e| e.to_string())?;
        (current.path.clone(), ids, hidden)
    };
    let mut report = TidyReport::default();
    let mut vacated = HashSet::new();
    let mut outcome = Ok(());
    // Best effort: a record that cannot be written stops no rename, but the
    // report then does not point at it either.
    let log_path = root.join(LOG_FILENAME);
    let mut log = std::fs::OpenOptions::new().create(true).append(true).open(&log_path).ok();
    let mut write = |text: String| {
        if log.as_mut().is_some_and(|file| file.write_all(text.as_bytes()).is_err()) {
            log = None;
        }
        log.is_some()
    };
    let now = || chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    write(format!("=== {} · {} · {} ===\n", now(), scheme.as_str(), if date_in_name { "YYYY-MM-DD_name" } else { "name" }));
    let mut brake = Brake::new();
    for (index, batch) in ids.chunks(BATCH).enumerate() {
        if cancel.load(Ordering::SeqCst) {
            report.cancelled = true;
            break;
        }
        let mut lines = Vec::new();
        outcome = crate::state::lock_project(&state, &root).and_then(|guard| {
            let current = guard.current_project.as_ref().ok_or(crate::i18n::no_stream_open())?;
            // From here, so waiting for the lock does not count.
            brake.batch_started = Instant::now();
            tidy_batch(&current.conn, &root, batch, &hidden, &mut vacated, &mut report, &mut lines, &mut brake)
        });
        let took = brake.batch_started.elapsed();
        write(log_text(&lines));
        if outcome.is_err() {
            break;
        }
        let done = (index * BATCH + batch.len()).min(ids.len());
        crate::progress::emit_progress(app, operation_id, done, ids.len(), "");
        let shown = lines.iter().filter(|line| !line.hidden).collect();
        let _ = app.emit(PROGRESS_EVENT, TidyProgress { id: operation_id, done, total: ids.len(), lines: shown });
        if brake.pulled() {
            break;
        }
        std::thread::sleep(pause_after(took));
    }
    report.stopped = brake.reason;
    // A drive in trouble is left alone, empty folders and all.
    if report.stopped.is_none() {
        remove_empty(&root, &vacated);
    }
    let end = match &outcome {
        Err(e) => e.clone(),
        Ok(()) if report.stopped.is_some() => report.stopped.clone().unwrap_or_default(),
        Ok(()) if report.cancelled => crate::i18n::tr("Abgebrochen").to_string(),
        Ok(()) => "OK".to_string(),
    };
    let summary = format!("--- {} · {end} · {} / {} · ! {}\n\n", now(), report.moved, ids.len(), report.failed_count);
    if write(summary) {
        report.log_path = Some(log_path.to_string_lossy().into_owned());
    }
    outcome.map(|_| report)
}

fn same_content(a: &Path, b: &Path) -> bool {
    use std::io::Read;
    let open = |path: &Path| std::fs::File::open(path).ok().map(std::io::BufReader::new);
    let size = |path: &Path| std::fs::metadata(path).ok().filter(|m| m.is_file()).map(|m| m.len());
    if size(a).is_none() || size(a) != size(b) {
        return false;
    }
    let (Some(a), Some(b)) = (open(a), open(b)) else { return false };
    let (mut a, mut b) = (a.bytes(), b.bytes());
    loop {
        match (a.next(), b.next()) {
            (None, None) => return true,
            (Some(Ok(x)), Some(Ok(y))) if x == y => {}
            _ => return false,
        }
    }
}

fn path_rows(conn: &Connection) -> Result<Vec<(String, String)>, String> {
    let mut stmt = conn.prepare("SELECT id, stored_path FROM items WHERE file_type != 'diary'").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

/// Before a backup is brought up to date: files the stream has renamed since
/// are renamed in the backup too, instead of being copied again beside their
/// old selves. `snapshot` is the stream's database as it will replace the
/// backup's; the backup's own one is kept in step, so an update cut short
/// still leaves a backup whose rows match its files.
///
/// It also clears the way: a file in the backup that sits where another
/// entry's copy now belongs (say, a deleted photo kept there under a name
/// the stream has since given out again) is renamed aside. Otherwise the copy
/// would overwrite it, or be skipped as "already there".
pub fn follow_moves(src: &Path, backup: &Path, snapshot: &Connection, cancel: &AtomicBool) -> Result<(), String> {
    let mut wanted: Vec<(String, PathBuf, PathBuf)> = Vec::new();
    for (id, stored) in path_rows(snapshot)? {
        let Some((_, parts)) = split_stored(&stored) else { continue };
        let in_src = parts.iter().fold(src.to_path_buf(), |path, part| path.join(part));
        let in_backup = parts
            .iter()
            .fold(backup.to_path_buf(), |path, part| path.join(crate::copy_task::sanitize_component(std::ffi::OsStr::new(part))));
        wanted.push((id, in_src, in_backup));
    }

    let read_only = Connection::open_with_flags(crate::project::db_path(backup), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| crate::trf!("Konnte die Datenbank nicht lesen: {e}", e = e))?;
    let mut have: HashMap<String, PathBuf> = path_rows(&read_only)?
        .into_iter()
        .filter_map(|(id, stored)| relative(Path::new(&stored)).map(|rel| (id, below(backup, &rel))))
        .collect();
    drop(read_only);
    wanted.retain(|(id, _, to)| have.get(id) != Some(to) && (have.contains_key(id) || to.exists()));
    if wanted.is_empty() {
        return Ok(());
    }

    let conn = crate::project::open_project_db(backup)?;
    let key = |path: &Path| path_key(&path.to_string_lossy());
    let mut owners: HashMap<String, String> = have.iter().map(|(id, path)| (key(path), id.clone())).collect();
    let mut vacated = HashSet::new();
    let mut pending: Vec<Move> = Vec::new();
    let mut flush = |pending: &mut Vec<Move>, have: &mut HashMap<String, PathBuf>, owners: &mut HashMap<String, String>| {
        let (done, _) = apply(&conn, std::mem::take(pending), None)?;
        for m in done {
            owners.remove(&key(&m.from));
            owners.insert(key(&m.to), m.id.clone());
            vacated.extend(m.from.parent().map(Path::to_path_buf));
            have.insert(m.id, m.to);
        }
        Ok::<(), String>(())
    };

    for (id, in_src, to) in wanted {
        if cancel.load(Ordering::SeqCst) {
            break;
        }
        // Whoever sits there may be about to leave with the pending moves.
        if to.exists() || pending.len() >= BATCH || pending.iter().any(|m| m.to == to) {
            flush(&mut pending, &mut have, &mut owners)?;
        }
        if to.exists() && have.get(&id).is_none_or(|from| key(from) != key(&to)) {
            let owner = owners.get(&key(&to)).cloned();
            // Copied by an update that was cut short before its database.
            if owner.is_none() && same_content(&in_src, &to) {
                continue;
            }
            let name = to.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let layout = Layout::load(&conn, backup)?;
            let aside = layout.claim(to.parent().unwrap_or(backup), &name, None);
            match owner {
                Some(owner) => {
                    pending.push(Move { id: owner, name, from: to.clone(), to: aside });
                    flush(&mut pending, &mut have, &mut owners)?;
                }
                None => std::fs::rename(&to, &aside).map_err(|e| crate::trf!("Konnte Datei nicht umbenennen: {e}", e = e))?,
            }
            if to.exists() {
                return Err(crate::trf!("Konnte Datei nicht umbenennen: {e}", e = to.display()));
            }
        }
        if let Some(from) = have.get(&id) {
            if crate::copy_task::is_up_to_date(&in_src, from) {
                pending.push(Move { id, name: String::new(), from: from.clone(), to });
            }
        }
    }
    flush(&mut pending, &mut have, &mut owners)?;
    remove_empty(backup, &vacated);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Stream {
        root: PathBuf,
        conn: Connection,
    }

    impl Drop for Stream {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    impl Stream {
        /// A stream in the old layout.
        fn new() -> Stream {
            let root = std::env::temp_dir().join(format!("cronostream-tidy-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(root.join("originals")).unwrap();
            let conn = crate::project::open_project_db(&root).unwrap();
            Stream { root, conn }
        }

        fn add(&self, id: &str, kind: &str, name: &str, day: &str) {
            // Windows takes no `:` in a file name, so no old stream there has one.
            let on_disk = if cfg!(windows) { name.replace(':', "_") } else { name.to_string() };
            let rel = format!("originals/{}/{}_{on_disk}", day[..7].replace('-', "/"), &format!("{id}00000000")[..8]);
            self.add_at(id, kind, name, day, &rel);
        }

        fn add_at(&self, id: &str, kind: &str, name: &str, day: &str, rel: &str) {
            let path = below(&self.root, rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, format!("Inhalt von {id}")).unwrap();
            self.conn
                .execute(
                    "INSERT INTO items (id, original_filename, stored_path, file_type, resolved_timestamp, timestamp_source, added_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, 'exif', '2024-01-01T00:00:00Z')",
                    params![id, name, path.to_string_lossy(), kind, format!("{day}T12:00:00+00:00")],
                )
                .unwrap();
        }

        fn tidy(&self, scheme: Scheme, date_in_name: bool) -> TidyReport {
            Rule { scheme, date_in_name, language: 0 }.save(&self.conn).unwrap();
            let ids: Vec<String> = all_rows(&self.conn).unwrap().into_iter().map(|r| r.id).collect();
            let (mut vacated, mut report) = (HashSet::new(), TidyReport::default());
            for batch in ids.chunks(2) {
                tidy_batch(&self.conn, &self.root, batch, &HashSet::new(), &mut vacated, &mut report, &mut Vec::new(), &mut Brake::new()).unwrap();
            }
            remove_empty(&self.root, &vacated);
            report
        }

        fn rel(&self, id: &str) -> String {
            let stored: String =
                self.conn.query_row("SELECT stored_path FROM items WHERE id = ?1", params![id], |r| r.get(0)).unwrap();
            relative(Path::new(&stored)).unwrap()
        }

        /// Every row's file is there and still the entry's own.
        fn assert_intact(&self) {
            for (id, stored) in path_rows(&self.conn).unwrap() {
                assert_eq!(std::fs::read_to_string(&stored).unwrap(), format!("Inhalt von {id}"), "{stored}");
            }
        }

        fn files(&self) -> Vec<String> {
            let mut files: Vec<String> = walkdir::WalkDir::new(self.root.join("originals"))
                .into_iter()
                .flatten()
                .filter(|e| e.file_type().is_file())
                .filter_map(|e| relative(e.path()))
                .collect();
            files.sort();
            files
        }
    }

    #[test]
    fn tidies_an_old_stream_and_switches_between_schemes() {
        let s = Stream::new();
        s.add("a", "image", "IMG.jpg", "2024-06-12");
        s.add("b", "image", "IMG.jpg", "2024-06-12");
        s.add("c", "email", "Re: Hallo.eml", "2023-01-05");
        // Imported under the wrong date, corrected since.
        s.add_at("d", "document", "Brief.pdf", "1985-05-01", "originals/2024/06/dddddddd_Brief.pdf");

        let report = s.tidy(Scheme::TypeYearMonth, true);
        assert_eq!((report.moved, report.failed_count), (4, 0));
        assert_eq!(s.rel("a"), "originals/Fotos/2024/06/2024-06-12_IMG.jpg");
        assert_eq!(s.rel("b"), "originals/Fotos/2024/06/2024-06-12_IMG - 2.jpg");
        assert_eq!(s.rel("c"), "originals/E-Mails/2023/01/2023-01-05_Re_ Hallo.eml");
        assert_eq!(s.rel("d"), "originals/Dokumente/1985/05/1985-05-01_Brief.pdf");
        assert!(!s.root.join("originals/2024").exists() && s.root.join("originals").exists());
        s.assert_intact();

        // Nothing left to do the second time.
        let again = s.tidy(Scheme::TypeYearMonth, true);
        assert_eq!((again.moved, again.unchanged), (0, 4));

        s.tidy(Scheme::YearMonthDay, false);
        assert_eq!(s.rel("a"), "originals/2024/06/12/IMG.jpg");
        s.assert_intact();
        s.tidy(Scheme::TypeYear, true);
        assert_eq!(s.rel("d"), "originals/Dokumente/1985/1985-05-01_Brief.pdf");
        s.assert_intact();
        assert_eq!(s.files().len(), 4);
    }

    #[test]
    fn missing_shared_and_foreign_files_are_left_alone() {
        let (s, other) = (Stream::new(), Stream::new());
        s.add("a", "image", "a.jpg", "2024-06-12");
        std::fs::remove_file(below(&s.root, &s.rel("a"))).unwrap();
        other.add("x", "image", "x.jpg", "2024-06-12");
        let foreign = below(&other.root, &other.rel("x"));
        s.add("b", "image", "b.jpg", "2024-06-12");
        s.conn.execute("UPDATE items SET stored_path = ?1 WHERE id = 'b'", params![foreign.to_string_lossy()]).unwrap();

        let report = s.tidy(Scheme::YearMonth, true);
        assert_eq!((report.moved, report.missing, report.failed_count), (0, 1, 1));
        other.assert_intact();
    }

    #[test]
    fn the_brake_ends_a_run_of_failures_and_nothing_is_lost() {
        let s = Stream::new();
        for i in 0..30 {
            s.add(&format!("{i:08}"), "image", &format!("{i}.jpg"), "2024-06-12");
        }
        // Where the folder should go is a file, so every move fails.
        let blocked = s.root.join("originals/Fotos");
        std::fs::write(&blocked, "x").unwrap();
        Rule { scheme: Scheme::TypeYear, date_in_name: true, language: 0 }.save(&s.conn).unwrap();
        let ids: Vec<String> = all_rows(&s.conn).unwrap().into_iter().map(|r| r.id).collect();
        let (mut report, mut brake) = (TidyReport::default(), Brake::new());
        tidy_batch(&s.conn, &s.root, &ids, &HashSet::new(), &mut HashSet::new(), &mut report, &mut Vec::new(), &mut brake).unwrap();
        assert_eq!((report.moved, report.failed_count), (0, FAILURES_IN_A_ROW));
        assert!(brake.reason.is_some());
        s.assert_intact();
        let journal: i64 = s.conn.query_row("SELECT COUNT(*) FROM file_moves", [], |r| r.get(0)).unwrap();
        assert_eq!(journal, 0, "untried moves must not linger");

        std::fs::remove_file(&blocked).unwrap();
        assert_eq!(s.tidy(Scheme::TypeYear, true).moved, 30);
        s.assert_intact();
    }

    #[test]
    fn the_brake_knows_a_drive_error_from_a_busy_file_and_a_slow_drive() {
        let error = std::io::Error::from_raw_os_error;
        let mut brake = Brake::new();
        for _ in 0..3 {
            for _ in 1..FAILURES_IN_A_ROW {
                brake.failed(&error(13));
            }
            brake.worked();
        }
        assert!(!brake.pulled(), "single failures in between are no reason to stop");
        brake.failed(&error(if cfg!(windows) { 1117 } else { 5 }));
        assert!(brake.pulled());

        let mut slow = Brake::new();
        slow.batch_started = Instant::now().checked_sub(SLOW_BATCH + Duration::from_secs(1)).unwrap();
        assert!(slow.pulled());
        assert_eq!(pause_after(Duration::from_millis(10)), Duration::from_millis(100));
        assert_eq!(pause_after(Duration::from_secs(20)), Duration::from_secs(1));
    }

    #[test]
    fn the_record_says_what_went_where() {
        let s = Stream::new();
        s.add("a", "image", "a.jpg", "2024-06-12");
        Rule { scheme: Scheme::TypeYear, date_in_name: true, language: 0 }.save(&s.conn).unwrap();
        let mut lines = Vec::new();
        let hidden = HashSet::from(["a".to_string()]);
        tidy_batch(&s.conn, &s.root, &["a".into()], &hidden, &mut HashSet::new(), &mut TidyReport::default(), &mut lines, &mut Brake::new()).unwrap();
        assert_eq!(log_text(&lines), "  2024/06/a0000000_a.jpg  →  Fotos/2024/2024-06-12_a.jpg\n");
        assert!(lines[0].hidden);
    }

    #[test]
    fn a_replaced_file_keeps_its_real_ending() {
        let s = Stream::new();
        s.add_at("a", "image", "Foto.heic", "2024-06-12", "originals/2024/06/aaaaaaaa_klein.jpg");
        s.tidy(Scheme::YearMonth, true);
        assert_eq!(s.rel("a"), "originals/2024/06/2024-06-12_Foto.jpg");
    }

    #[test]
    fn a_crash_between_rename_and_database_is_repaired() {
        let s = Stream::new();
        s.add("a", "image", "a.jpg", "2024-06-12");
        s.add("b", "image", "b.jpg", "2024-06-12");
        let note = |id: &str, new: &str| {
            s.conn.execute("INSERT INTO file_moves VALUES (?1, ?2, ?3)", params![id, s.rel(id), new]).unwrap();
        };
        // "a" was renamed, its row not yet updated.
        note("a", "originals/Fotos/a.jpg");
        std::fs::create_dir_all(s.root.join("originals/Fotos")).unwrap();
        std::fs::rename(below(&s.root, &s.rel("a")), s.root.join("originals/Fotos/a.jpg")).unwrap();
        // "b"'s row was updated, but the rename did not survive.
        note("b", "originals/Fotos/b.jpg");
        let new_b = s.root.join("originals/Fotos/b.jpg");
        s.conn.execute("UPDATE items SET stored_path = ?1 WHERE id = 'b'", params![new_b.to_string_lossy()]).unwrap();

        assert_eq!(recover(&s.conn, &s.root).unwrap(), 2);
        s.assert_intact();
        assert_eq!(recover(&s.conn, &s.root).unwrap(), 0);
    }

    #[test]
    fn recovery_never_takes_another_entrys_file() {
        let s = Stream::new();
        s.add("a", "image", "a.jpg", "2024-06-12");
        s.add("b", "image", "b.jpg", "2024-06-12");
        let (old, b) = (s.rel("a"), s.rel("b"));
        std::fs::remove_file(below(&s.root, &old)).unwrap();
        s.conn.execute("INSERT INTO file_moves VALUES ('a', ?1, 'originals/x.jpg')", params![b]).unwrap();
        assert_eq!(recover(&s.conn, &s.root).unwrap(), 0);
        assert_eq!(s.rel("a"), old);
    }

    #[test]
    fn preview_matches_what_tidying_does() {
        let s = Stream::new();
        s.add("a", "image", "a.jpg", "2024-06-12");
        s.add("b", "email", "b.eml", "2024-06-13");
        let rule = Rule { scheme: Scheme::TypeYearMonth, date_in_name: true, language: 0 };
        let shown = preview(&all_rows(&s.conn).unwrap(), &rule, &HashSet::new());
        assert_eq!((shown.total, shown.moves, shown.folders), (2, 2, 2));
        assert_eq!(shown.example_to.as_deref(), Some("Fotos/2024/06/2024-06-12_a.jpg"));
        assert_eq!(s.tidy(Scheme::TypeYearMonth, true).moved, shown.moves);
        let hidden = HashSet::from(["a".to_string()]);
        let shown = preview(&all_rows(&s.conn).unwrap(), &rule, &hidden);
        assert_eq!(shown.example_to.as_deref(), Some("E-Mails/2024/06/2024-06-13_b.eml"));
    }

    /// A copy of the stream as a backup makes it.
    fn backup_of(s: &Stream) -> Stream {
        let root = std::env::temp_dir().join(format!("cronostream-tidy-{}", uuid::Uuid::new_v4()));
        for file in s.files() {
            let to = below(&root, &file);
            std::fs::create_dir_all(to.parent().unwrap()).unwrap();
            std::fs::copy(below(&s.root, &file), to).unwrap();
        }
        let db = root.join(crate::project::DB_FILENAME);
        s.conn.execute("VACUUM INTO ?1", params![db.to_string_lossy()]).unwrap();
        crate::copy_task::rewrite_item_paths(&root, &s.root, &root, true).unwrap();
        let conn = crate::project::open_project_db(&root).unwrap();
        Stream { root, conn }
    }

    #[test]
    fn a_backup_follows_the_renames() {
        let s = Stream::new();
        s.add("a", "image", "a.jpg", "2024-06-12");
        s.add("b", "image", "b.jpg", "2024-06-12");
        let backup = backup_of(&s);
        s.tidy(Scheme::TypeYearMonth, true);
        follow_moves(&s.root, &backup.root, &s.conn, &AtomicBool::new(false)).unwrap();
        assert_eq!(backup.files(), s.files());
        backup.assert_intact();
    }

    #[test]
    fn a_file_only_the_backup_has_is_not_overwritten() {
        let s = Stream::new();
        s.add("a", "image", "a.jpg", "2024-06-12");
        s.tidy(Scheme::YearMonth, true);
        let backup = backup_of(&s);
        // Deleted for good here; a new file gets the same name and size.
        std::fs::remove_file(below(&s.root, &s.rel("a"))).unwrap();
        s.conn.execute("DELETE FROM items", []).unwrap();
        s.add_at("n", "image", "a.jpg", "2024-06-12", "originals/2024/06/2024-06-12_a.jpg");

        follow_moves(&s.root, &backup.root, &s.conn, &AtomicBool::new(false)).unwrap();
        assert_eq!(backup.files(), ["originals/2024/06/2024-06-12_a - 2.jpg"]);
        backup.assert_intact();
    }

    #[test]
    fn two_files_that_swapped_names_end_up_right() {
        let s = Stream::new();
        s.add_at("a", "image", "a.jpg", "2024-06-12", "originals/1.jpg");
        s.add_at("b", "image", "b.jpg", "2024-06-12", "originals/2.jpg");
        let backup = backup_of(&s);
        for (id, rel) in [("a", "originals/2.jpg"), ("b", "originals/1.jpg")] {
            let path = below(&s.root, rel);
            std::fs::write(&path, format!("Inhalt von {id}")).unwrap();
            s.conn.execute("UPDATE items SET stored_path = ?1 WHERE id = ?2", params![path.to_string_lossy(), id]).unwrap();
            // As a rename would: the content's own time, not a new one.
            let old = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
            std::fs::File::options().write(true).open(&path).unwrap().set_modified(old).unwrap();
        }
        follow_moves(&s.root, &backup.root, &s.conn, &AtomicBool::new(false)).unwrap();
        backup.assert_intact();
        assert_eq!((backup.rel("a"), backup.rel("b")), ("originals/2.jpg".to_string(), "originals/1.jpg".to_string()));
    }
}
