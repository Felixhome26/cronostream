use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use walkdir::WalkDir;

use crate::disk_search_index::{self, DiskSearchIndexHandle, IndexedEntry};
use crate::duplicate_hash::{CopyFinder, FileHashes, StreamMatcher};
use crate::fsbrowse::{self, FileKind, MAX_WALK_ENTRIES};
use crate::state::AppStateHandle;

const PROGRESS_EVENT: &str = "disk-search-progress";
const HITS_EVENT: &str = "disk-search-hits";
const DONE_EVENT: &str = "disk-search-done";
const EMIT_INTERVAL: Duration = Duration::from_millis(200);
const MAX_HITS_PER_EVENT: usize = 1000;
/// Nothing larger is opened to see whether it is an e-mail without a proper
/// extension.
const MAX_EMAIL_BYTES: u64 = 100 * 1024 * 1024;
/// Reading a file this large from end to end takes long enough to say which
/// one it is beforehand.
const SLOW_TO_READ_BYTES: u64 = 16 * 1024 * 1024;

/// Registry of in-flight disk searches, keyed by task id — same
/// register/cancel/unregister shape as `copy_task::CopyTasks`, so
/// `cancel_disk_search` can signal a running background walk.
#[derive(Default)]
pub struct DiskSearchTasks(Mutex<HashMap<String, Arc<AtomicBool>>>);

impl DiskSearchTasks {
    fn register(&self, task_id: String) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        self.0.lock().unwrap().insert(task_id, flag.clone());
        flag
    }

    fn unregister(&self, task_id: &str) {
        if let Ok(mut map) = self.0.lock() {
            map.remove(task_id);
        }
    }

    /// Stops every running search — on app exit.
    pub fn cancel_all(&self) {
        if let Ok(map) = self.0.lock() {
            map.values().for_each(|flag| flag.store(true, Ordering::SeqCst));
        }
    }
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DateField {
    Created,
    Modified,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DiskSearchParams {
    pub root_path: String,
    /// Off = only the files directly in the folder. Those are always read
    /// fresh, one folder is quick, and never touch the index.
    pub include_subfolders: bool,
    /// Empty/absent = every kind matches.
    #[serde(default)]
    pub kinds: Vec<FileKind>,
    /// Optional filename filter — case-insensitive substring match against
    /// the file name (not the full path). `None`/empty = every name matches.
    #[serde(default)]
    pub name_contains: Option<String>,
    pub date_field: DateField,
    /// Inclusive, "YYYY-MM-DD" — compared against the file's calendar day in
    /// local time, the day the app shows for it.
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub size_min: Option<u64>,
    pub size_max: Option<u64>,
    /// "Duplikate ausblenden": of files with the same *content* found at
    /// more than one path within this very search, only the first is a hit.
    /// Has nothing to do with the stream.
    #[serde(default)]
    pub dedupe_within_results: bool,
    /// "Bereits im Stream enthaltene Dateien ausblenden": files whose
    /// *content* is already in the open stream (even under another name)
    /// are no hits.
    #[serde(default)]
    pub hide_already_in_project: bool,
    /// Shared by both toggles above — false = "schnell" (size + `quick_hash`
    /// only), true = "gründlich" (every byte as well).
    #[serde(default)]
    pub verify_duplicate_content: bool,
    /// "Neu einlesen": walk the disk even if the folder is in the index.
    #[serde(default)]
    pub reindex: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct DiskSearchHit {
    pub path: String,
    pub name: String,
    pub kind: FileKind,
    pub size: u64,
    pub fs_created_at: Option<String>,
    pub fs_modified_at: Option<String>,
}

#[derive(Serialize, Clone)]
struct DiskSearchProgress {
    task_id: String,
    done: usize,
    /// 0 = not known: the folder is being read for the first time.
    total: usize,
    hits: usize,
    /// The file at hand, with its folder.
    current_action: String,
    estimated_seconds_remaining: Option<f64>,
}

/// The next hits, in the order found; together with the ones before they are
/// the result so far.
#[derive(Serialize, Clone)]
struct DiskSearchHits {
    task_id: String,
    hits: Vec<DiskSearchHit>,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq)]
struct DiskSearchDone {
    task_id: String,
    hit_count: usize,
    cancelled: bool,
    error: Option<String>,
    /// How many files were left out as copies of another hit.
    within_results_duplicates_removed: usize,
    /// How many files were left out because the stream already has them.
    already_in_project_hidden: usize,
    /// Folders that could not be opened, so their files are missing.
    unreadable_folders: usize,
    /// Set when the walk stopped at the safety cap: how many files it read.
    stopped_after: Option<usize>,
    /// Unix seconds; set when the hits come from the index instead of the
    /// disk.
    indexed_at: Option<i64>,
}

/// Elapsed-time-based ETA: `done`/`elapsed` gives a rate, which projects
/// the remaining `total - done` items forward. Deliberately simple (no
/// smoothing/averaging) — good enough for a progress bar, and self-
/// correcting every time it's recomputed as the real rate becomes clearer.
fn estimate_remaining_seconds(started: Instant, done: usize, total: usize) -> Option<f64> {
    if done == 0 || total == 0 || done >= total {
        return None;
    }
    let elapsed = started.elapsed().as_secs_f64();
    let rate = done as f64 / elapsed.max(0.001);
    Some(((total - done) as f64 / rate).max(0.0))
}

fn system_time_to_epoch_secs(t: std::io::Result<std::time::SystemTime>) -> Option<i64> {
    let t = t.ok()?;
    let duration = t.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(duration.as_secs() as i64)
}

fn epoch_to_local_date(secs: i64) -> Option<NaiveDate> {
    chrono::DateTime::<chrono::Utc>::from_timestamp(secs, 0).map(|dt| crate::local_time::to_local(&dt).date_naive())
}

fn epoch_to_rfc3339(secs: Option<i64>) -> Option<String> {
    secs.and_then(|s| chrono::DateTime::<chrono::Utc>::from_timestamp(s, 0)).map(|dt| dt.to_rfc3339())
}

/// The search's criteria, parsed once instead of per file. Shared by the walk
/// and the index, so the two cannot drift apart on what counts as a match.
struct Filter {
    kinds: Vec<FileKind>,
    /// Lowercased, Unicode-aware, so "müller" finds "Müller" — same
    /// reasoning as the timeline's own `search_items`.
    needle: Option<String>,
    date_field: DateField,
    date_from: Option<NaiveDate>,
    date_to: Option<NaiveDate>,
    size_min: u64,
    size_max: u64,
}

impl Filter {
    fn new(params: &DiskSearchParams) -> Self {
        let date = |s: &Option<String>| s.as_deref().and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok());
        Self {
            kinds: params.kinds.clone(),
            needle: params.name_contains.as_deref().map(str::trim).filter(|n| !n.is_empty()).map(crate::search_text::fold),
            date_field: params.date_field,
            date_from: date(&params.date_from),
            date_to: date(&params.date_to),
            size_min: params.size_min.unwrap_or(0),
            size_max: params.size_max.unwrap_or(u64::MAX),
        }
    }

    fn wants(&self, kind: FileKind) -> bool {
        self.kinds.is_empty() || self.kinds.contains(&kind)
    }

    /// Everything that can be decided without opening the file. An unknown
    /// kind passes if it could still turn out to be a wanted one.
    fn may_match(&self, e: &IndexedEntry) -> bool {
        let kind_fits = match e.kind {
            Some(kind) => self.wants(kind),
            None => self.wants(FileKind::Email) || self.wants(FileKind::Other),
        };
        kind_fits
            && (self.size_min..=self.size_max).contains(&e.size)
            && self.needle.as_ref().is_none_or(|n| crate::search_text::fold(&e.name).contains(n))
            && self.date_fits(e)
    }

    fn date_fits(&self, e: &IndexedEntry) -> bool {
        if self.date_from.is_none() && self.date_to.is_none() {
            return true;
        }
        let secs = match self.date_field {
            DateField::Created => e.created_secs,
            DateField::Modified => e.modified_secs,
        };
        // No reliable timestamp to compare — excluded rather than guessed at,
        // once a date filter is set.
        secs.and_then(epoch_to_local_date)
            .is_some_and(|d| self.date_from.is_none_or(|from| d >= from) && self.date_to.is_none_or(|to| d <= to))
    }
}

/// What a running search reports, in this order: hits as they are found, and
/// now and then how far it is.
enum Update<'a> {
    Hits(Vec<DiskSearchHit>),
    Progress { done: usize, total: usize, hits: usize, current: &'a str, eta: Option<f64> },
}

/// Takes one file after another, from the walk or from the index, and passes
/// the hits on right away. All reading of file contents happens here, and
/// only for files that passed every cheaper check.
struct Search<'a, F: FnMut(Update)> {
    filter: Filter,
    verify_content: bool,
    copies: Option<CopyFinder>,
    stream: Option<&'a StreamMatcher>,
    cancel: &'a AtomicBool,
    report: F,
    total: usize,
    done: usize,
    started: Instant,
    last_report: Instant,
    waiting: Vec<DiskSearchHit>,
    outcome: DiskSearchDone,
}

impl<'a, F: FnMut(Update)> Search<'a, F> {
    /// `total` = 0 if it is not known how many files will come.
    fn new(params: &DiskSearchParams, stream: Option<&'a StreamMatcher>, cancel: &'a AtomicBool, total: usize, report: F) -> Self {
        Self {
            filter: Filter::new(params),
            verify_content: params.verify_duplicate_content,
            copies: params.dedupe_within_results.then(CopyFinder::default),
            stream,
            cancel,
            report,
            total,
            done: 0,
            started: Instant::now(),
            last_report: Instant::now(),
            waiting: Vec::new(),
            outcome: DiskSearchDone::default(),
        }
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    fn send_hits(&mut self) {
        if !self.waiting.is_empty() {
            (self.report)(Update::Hits(std::mem::take(&mut self.waiting)));
        }
    }

    fn report_progress(&mut self, current: &str) {
        self.send_hits();
        // More files than the last time: the total was out of date.
        let total = if self.total == 0 { 0 } else { self.total.max(self.done) };
        (self.report)(Update::Progress {
            done: self.done,
            total,
            hits: self.outcome.hit_count,
            current,
            eta: estimate_remaining_seconds(self.started, self.done, total),
        });
        self.last_report = Instant::now();
    }

    /// `is_there` is asked only for files that match so far. An unknown kind
    /// that had to be looked up is filled in on `e`.
    fn take(&mut self, e: &mut IndexedEntry, is_there: impl FnOnce(&Path) -> bool) {
        self.done += 1;
        if self.last_report.elapsed() >= EMIT_INTERVAL {
            self.report_progress(&e.path);
        }

        let path = Path::new(&e.path);
        if !self.filter.may_match(e) || !is_there(path) {
            return;
        }
        let kind = *e.kind.get_or_insert_with(|| {
            if e.size <= MAX_EMAIL_BYTES { fsbrowse::kind_by_content(path) } else { FileKind::Other }
        });
        if !self.filter.wants(kind) {
            return;
        }

        if self.copies.is_some() || self.stream.is_some() {
            let hashes = Rc::new(FileHashes::new(path));
            let (size, verify, cancel) = (e.size, self.verify_content, self.cancel);
            let must_read = self.copies.as_ref().is_some_and(|c| c.knows_size(size)) || self.stream.is_some_and(|s| s.knows_size(size));
            if verify && must_read && size >= SLOW_TO_READ_BYTES {
                self.report_progress(&e.path);
            }
            if self.copies.as_mut().is_some_and(|c| c.is_copy(&hashes, size, verify, cancel)) {
                self.outcome.within_results_duplicates_removed += 1;
                return;
            }
            if self.stream.is_some_and(|s| s.contains(&hashes, size, verify, cancel)) {
                self.outcome.already_in_project_hidden += 1;
                return;
            }
            // Cancelled in the middle of comparing: not known to be a hit.
            if self.cancelled() {
                return;
            }
        }

        self.outcome.hit_count += 1;
        self.waiting.push(DiskSearchHit {
            path: e.path.clone(),
            name: e.name.clone(),
            kind,
            size: e.size,
            fs_created_at: epoch_to_rfc3339(e.created_secs),
            fs_modified_at: epoch_to_rfc3339(e.modified_secs),
        });
        if self.waiting.len() >= MAX_HITS_PER_EVENT {
            self.send_hits();
        }
    }

    fn finish(mut self) -> DiskSearchDone {
        self.send_hits();
        self.outcome.cancelled = self.cancelled();
        self.outcome
    }
}

/// Reads the disk below `root` and hands every non-hidden file to `search`.
/// Returns the complete listing, whatever the filters let through, for the
/// index — `None` if it is not complete.
///
/// `cap` is a safety backstop, not a tuning knob: a root picked via the
/// folder tree can be an entire drive (the tree's "Laufwerke" shortcuts are
/// real mount points, see `quick_access.rs`), and an unbounded recursive walk
/// with a `metadata()` call per file over such a root, on a large
/// NTFS-via-FUSE drive in particular, can take the whole system down under
/// sustained I/O + memory pressure. Confirmed the hard way (2026-10-13: a
/// test run froze the machine and left the NTFS `$MFT`/`$MFTMirr` out of sync
/// after the forced reset). For the same reason one thread reads one file
/// after another, and `.same_file_system(true)` keeps the walk from wandering
/// into another drive.
///
/// Sorted by name within each folder, so the same search always brings the
/// same order, and of several copies always the same one.
fn walk<F: FnMut(Update)>(root: &Path, recursive: bool, cap: usize, search: &mut Search<F>) -> Option<Vec<IndexedEntry>> {
    let mut entries = Vec::new();
    let walker = WalkDir::new(root)
        .min_depth(1)
        .max_depth(if recursive { usize::MAX } else { 1 })
        .same_file_system(true)
        .sort_by(|a, b| {
            let key = |e: &walkdir::DirEntry| e.file_name().to_string_lossy().to_lowercase();
            key(a).cmp(&key(b)).then_with(|| a.file_name().cmp(b.file_name()))
        })
        .into_iter()
        .filter_entry(|e| !crate::system_files::skip_in_walk(e));
    for entry in walker {
        if search.cancelled() {
            return None;
        }
        let Ok(entry) = entry else {
            search.outcome.unreadable_folders += 1;
            continue;
        };
        if entry.file_type().is_dir() {
            continue;
        }
        if entries.len() >= cap {
            search.outcome.stopped_after = Some(cap);
            return None;
        }
        let Ok(metadata) = entry.metadata() else { continue };
        let mut e = IndexedEntry {
            path: entry.path().to_string_lossy().to_string(),
            name: entry.file_name().to_string_lossy().to_string(),
            kind: fsbrowse::kind_by_extension(entry.path()),
            size: metadata.len(),
            created_secs: system_time_to_epoch_secs(metadata.created()),
            modified_secs: system_time_to_epoch_secs(metadata.modified()),
        };
        search.take(&mut e, |_| true);
        entries.push(e);
    }
    (!search.cancelled()).then_some(entries)
}

/// Tells whether indexed files still exist by listing each folder once, far
/// cheaper than asking for every single file.
#[derive(Default)]
struct Presence(HashMap<PathBuf, Option<HashSet<String>>>);

impl Presence {
    fn has(&mut self, path: &Path) -> bool {
        let (Some(folder), Some(name)) = (path.parent(), path.file_name()) else { return true };
        if !self.0.contains_key(folder) {
            let names = match std::fs::read_dir(folder) {
                Ok(dir) => Some(dir.flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(HashSet::new()),
                // Cannot tell; the file is shown rather than hidden.
                Err(_) => None,
            };
            self.0.insert(folder.to_path_buf(), names);
        }
        self.0[folder].as_ref().is_none_or(|names| names.contains(name.to_string_lossy().as_ref()))
    }
}

/// The index' counterpart to `walk`. Returns the kinds that had to be looked
/// up in the files.
fn search_entries<F: FnMut(Update)>(entries: &mut [IndexedEntry], search: &mut Search<F>) -> Vec<(String, FileKind)> {
    let mut presence = Presence::default();
    let mut looked_up = Vec::new();
    for e in entries {
        if search.cancelled() {
            break;
        }
        let was_unknown = e.kind.is_none();
        search.take(e, |path| presence.has(path));
        if let (true, Some(kind)) = (was_unknown, e.kind) {
            looked_up.push((e.path.clone(), kind));
        }
    }
    looked_up
}

/// The folder as the index names it: without a trailing separator.
fn index_key(root: &Path) -> String {
    root.components().collect::<PathBuf>().to_string_lossy().to_string()
}

/// The whole search. The index is only a shortcut: if it cannot be read or
/// written, the disk is read, and the next search does so again.
fn run(
    index: &Mutex<rusqlite::Connection>,
    params: &DiskSearchParams,
    stream: Option<&StreamMatcher>,
    cancel: &AtomicBool,
    report: impl FnMut(Update),
) -> Result<DiskSearchDone, String> {
    let root = Path::new(&params.root_path);
    if !root.is_dir() {
        return Err(crate::i18n::tr("Dieser Ordner existiert nicht (mehr).").to_string());
    }
    let key = index_key(root);

    if !params.include_subfolders {
        let mut search = Search::new(params, stream, cancel, 0, report);
        walk(Path::new(&key), false, MAX_WALK_ENTRIES, &mut search);
        return Ok(search.finish());
    }

    let known = index.lock().ok().and_then(|conn| disk_search_index::covering_root(&conn, &key).ok().flatten());
    if let (false, Some(known)) = (params.reindex, &known) {
        let entries = index.lock().ok().and_then(|conn| disk_search_index::load(&conn, &known.root_path, &key).ok());
        if let Some(mut entries) = entries {
            let mut search = Search::new(params, stream, cancel, entries.len(), report);
            let looked_up = search_entries(&mut entries, &mut search);
            if let (false, Ok(mut conn)) = (looked_up.is_empty(), index.lock()) {
                let _ = disk_search_index::store_kinds(&mut conn, &known.root_path, &looked_up);
            }
            search.outcome.indexed_at = Some(known.indexed_at);
            if known.root_path == key {
                search.outcome.unreadable_folders = known.unreadable_folders;
            }
            return Ok(search.finish());
        }
    }

    // The count of the last time makes for a percentage.
    let total = known.filter(|k| k.root_path == key).map_or(0, |k| k.file_count);
    let mut search = Search::new(params, stream, cancel, total, report);
    let started_at = chrono::Utc::now().timestamp();
    let entries = walk(Path::new(&key), true, MAX_WALK_ENTRIES, &mut search);
    if let (Some(entries), Ok(mut conn)) = (entries, index.lock()) {
        let _ = disk_search_index::replace_root(&mut conn, &key, &entries, started_at, search.outcome.unreadable_folders);
    }
    Ok(search.finish())
}

/// The open stream's files to compare against. The lock is held for this one
/// query, not while files are read.
fn load_stream_matcher(app: &AppHandle) -> Option<(PathBuf, StreamMatcher)> {
    let state = app.state::<AppStateHandle>();
    let guard = state.lock().ok()?;
    let current = guard.current_project.as_ref()?;
    Some((current.path.clone(), StreamMatcher::load(&current.conn).ok()?))
}

/// Starts a cancellable disk search on a background thread and returns
/// immediately. The frontend follows `disk-search-hits`,
/// `disk-search-progress` and `disk-search-done` (filtered by task id); all
/// come from one thread, so in order. Same shape as `copy_task::spawn_copy`.
///
/// `task_id` is supplied by the *caller*, not generated here — the frontend
/// subscribes to `disk-search-progress`/`disk-search-done` for this exact
/// id before it ever invokes this command. A small folder can finish (and
/// emit `disk-search-done`) within a few milliseconds; if the id instead
/// came back as this command's return value, the frontend would only learn
/// it, and only then attach its listener, after that round trip — a real
/// race that silently drops the done event for anything fast enough to
/// finish first, leaving the UI stuck in "searching" forever with nothing
/// left to cancel (confirmed 2026-10-13: a 117-file search left every
/// thread idle/asleep, not looping — the search had already finished).
#[tauri::command(async)]
pub fn search_disk(app: AppHandle, tasks: State<DiskSearchTasks>, task_id: String, params: DiskSearchParams) {
    let cancel = tasks.register(task_id.clone());

    std::thread::spawn(move || {
        let stream = if params.hide_already_in_project { load_stream_matcher(&app) } else { None };
        let index = app.state::<DiskSearchIndexHandle>();
        let result = run(&index.0, &params, stream.as_ref().map(|(_, matcher)| matcher), &cancel, |update| {
            let task_id = task_id.clone();
            let _ = match update {
                Update::Hits(hits) => app.emit(HITS_EVENT, DiskSearchHits { task_id, hits }),
                Update::Progress { done, total, hits, current, eta } => app.emit(
                    PROGRESS_EVENT,
                    DiskSearchProgress {
                        task_id,
                        done,
                        total,
                        hits,
                        current_action: current.to_string(),
                        estimated_seconds_remaining: eta,
                    },
                ),
            };
        });
        // Best effort: a stream closed meanwhile simply doesn't get them.
        if let Some((project_path, matcher)) = &stream {
            let state = app.state::<AppStateHandle>();
            if let Ok(guard) = crate::state::lock_project(&state, project_path) {
                if let Some(current) = guard.current_project.as_ref() {
                    let _ = matcher.store_new_hashes(&current.conn);
                }
            };
        }

        let outcome = result.unwrap_or_else(|error| DiskSearchDone { error: Some(error), ..Default::default() });
        let _ = app.emit(DONE_EVENT, DiskSearchDone { task_id: task_id.clone(), ..outcome });
        app.state::<DiskSearchTasks>().unregister(&task_id);
    });
}

#[tauri::command(async)]
pub fn cancel_disk_search(tasks: State<DiskSearchTasks>, task_id: String) -> Result<(), String> {
    let map = tasks.0.lock().map_err(|e| e.to_string())?;
    match map.get(&task_id) {
        Some(flag) => {
            flag.store(true, Ordering::SeqCst);
            Ok(())
        }
        None => Err(crate::i18n::tr("Diese Suche läuft nicht (mehr).").into()),
    }
}

/// When the listing was read that a search in `root_path` would be answered
/// from (Unix seconds) — `None` if the disk would be read.
#[tauri::command(async)]
pub fn disk_search_indexed_at(app: AppHandle, root_path: String) -> Option<i64> {
    let index = app.state::<DiskSearchIndexHandle>();
    let conn = index.0.lock().ok()?;
    let key = index_key(Path::new(&root_path));
    disk_search_index::covering_root(&conn, &key).ok().flatten().map(|root| root.indexed_at)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    /// A folder with files (`/` in a name makes subfolders) and an index of
    /// its own; removed at the end.
    struct Folder {
        root: PathBuf,
        config: PathBuf,
        index: Mutex<rusqlite::Connection>,
    }

    impl Folder {
        fn with(files: &[(&str, &[u8])]) -> Self {
            let base = std::env::temp_dir().join(format!("cronostream-disksearch-{}", uuid::Uuid::new_v4()));
            let (root, config) = (base.join("files"), base.join("config"));
            fs::create_dir_all(&root).unwrap();
            let index = Mutex::new(disk_search_index::open(&config).unwrap());
            let folder = Self { root, config, index };
            files.iter().for_each(|(name, content)| folder.write(name, content));
            folder
        }

        fn write(&self, name: &str, content: &[u8]) {
            let path = self.root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }

        fn params(&self) -> DiskSearchParams {
            DiskSearchParams {
                root_path: self.root.to_string_lossy().to_string(),
                include_subfolders: true,
                kinds: Vec::new(),
                name_contains: None,
                date_field: DateField::Modified,
                date_from: None,
                date_to: None,
                size_min: None,
                size_max: None,
                dedupe_within_results: false,
                hide_already_in_project: false,
                verify_duplicate_content: false,
                reindex: false,
            }
        }

        fn search(&self, params: &DiskSearchParams) -> (Vec<String>, DiskSearchDone) {
            let mut names = Vec::new();
            let done = run(&self.index, params, None, &AtomicBool::new(false), |update| {
                if let Update::Hits(hits) = update {
                    names.extend(hits.into_iter().map(|h| h.name));
                }
            })
            .unwrap();
            assert_eq!(names.len(), done.hit_count);
            (names, done)
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            fs::remove_dir_all(self.config.parent().unwrap()).ok();
        }
    }

    fn entry(name: &str, modified_secs: Option<i64>) -> IndexedEntry {
        IndexedEntry { path: format!("/x/{name}"), name: name.into(), kind: Some(FileKind::Image), size: 10, created_secs: None, modified_secs }
    }

    #[test]
    fn finds_everything_below_in_a_fixed_order_and_skips_hidden_files() {
        let f = Folder::with(&[("B.jpg", b"1"), ("a/z.jpg", b"2"), (".secret.jpg", b"3"), (".cache/x.jpg", b"4"), ("c.mp3", b"5")]);
        assert_eq!(f.search(&f.params()).0, ["z.jpg", "B.jpg", "c.mp3"]);
    }

    #[test]
    fn the_second_search_comes_from_the_index_until_read_again() {
        let f = Folder::with(&[("a.jpg", b"1"), ("sub/b.jpg", b"2")]);
        let mut params = f.params();
        assert_eq!(f.search(&params).1.indexed_at, None);

        f.write("sub/new.jpg", b"3");
        fs::remove_file(f.root.join("a.jpg")).unwrap();
        let (names, done) = f.search(&params);
        assert!(done.indexed_at.is_some());
        assert_eq!(names, ["b.jpg"], "a deleted file is not offered, a new one not known yet");

        // A folder below is answered by the same listing.
        params.root_path = f.root.join("sub").to_string_lossy().to_string();
        assert_eq!(f.search(&params), (vec!["b.jpg".to_string()], done));

        params = f.params();
        params.reindex = true;
        let (names, done) = f.search(&params);
        assert_eq!(names, ["b.jpg", "new.jpg"]);
        assert_eq!(done.indexed_at, None);
    }

    #[test]
    fn without_subfolders_only_the_folder_itself_is_read_and_always_fresh() {
        let f = Folder::with(&[("a.jpg", b"1"), ("sub/b.jpg", b"2")]);
        let params = DiskSearchParams { include_subfolders: false, ..f.params() };
        assert_eq!(f.search(&params).0, ["a.jpg"]);
        f.write("c.jpg", b"3");
        assert_eq!(f.search(&params).0, ["a.jpg", "c.jpg"]);
        assert_eq!(f.search(&f.params()).1.indexed_at, None, "nothing half was kept as an index");
    }

    #[test]
    fn size_and_kind_and_name_restrict_the_hits() {
        let f = Folder::with(&[("small.jpg", &[0; 10]), ("big.jpg", &[0; 1000]), ("b.mp3", &[0; 1000])]);
        let sized = DiskSearchParams { size_min: Some(500), ..f.params() };
        assert_eq!(f.search(&sized).0, ["b.mp3", "big.jpg"]);
        assert_eq!(f.search(&DiskSearchParams { kinds: vec![FileKind::Image], ..sized.clone() }).0, ["big.jpg"]);
        assert_eq!(f.search(&DiskSearchParams { name_contains: Some(" SMALL ".into()), ..f.params() }).0, ["small.jpg"]);
    }

    #[test]
    fn copies_are_left_out_and_counted() {
        let f = Folder::with(&[("sub1/a.jpg", b"same content"), ("sub2/b.jpg", b"same content"), ("sub3/c.jpg", b"else content")]);
        let params = DiskSearchParams { dedupe_within_results: true, ..f.params() };
        let (names, done) = f.search(&params);
        assert_eq!(names, ["a.jpg", "c.jpg"]);
        assert_eq!(done.within_results_duplicates_removed, 1);
    }

    #[test]
    fn files_of_the_stream_are_left_out_and_counted() {
        let f = Folder::with(&[("a.jpg", b"in the stream"), ("b.jpg", b"something new")]);
        let stored = f.config.join("stored.jpg");
        fs::write(&stored, b"in the stream").unwrap();
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(crate::schema::SCHEMA).unwrap();
        conn.execute(
            "INSERT INTO items (id, original_filename, stored_path, file_type, resolved_timestamp, timestamp_source, added_at, file_size_bytes)
             VALUES ('i', 'x.jpg', ?1, 'image', '2024-01-01T00:00:00+00:00', 'exif', '2024-01-01T00:00:00+00:00', 13)",
            [stored.to_string_lossy()],
        )
        .unwrap();
        let matcher = StreamMatcher::load(&conn).unwrap();
        let done = run(&f.index, &f.params(), Some(&matcher), &AtomicBool::new(false), |_| {}).unwrap();
        assert_eq!((done.hit_count, done.already_in_project_hidden), (1, 1));
    }

    #[test]
    fn a_mail_without_extension_is_recognised_only_when_asked_for_and_then_remembered() {
        let f = Folder::with(&[("mail", b"From: a@b.c\r\nSubject: Hi\r\n\r\nText"), ("notes.xyz", b"nothing"), ("a.jpg", b"1")]);
        let kind_of = |name: &str| {
            let key = index_key(&f.root);
            let entries = disk_search_index::load(&f.index.lock().unwrap(), &key, &key).unwrap();
            entries.into_iter().find(|e| e.name == name).unwrap().kind
        };
        let images = DiskSearchParams { kinds: vec![FileKind::Image], ..f.params() };
        assert_eq!(f.search(&images).0, ["a.jpg"]);
        assert_eq!(kind_of("mail"), None, "not opened for a search that cannot want it");

        let mails = DiskSearchParams { kinds: vec![FileKind::Email], ..f.params() };
        assert_eq!(f.search(&mails).0, ["mail"]);
        assert_eq!(kind_of("mail"), Some(FileKind::Email));
        assert_eq!(kind_of("notes.xyz"), Some(FileKind::Other));
    }

    #[test]
    fn a_cancelled_search_leaves_no_index_behind() {
        let f = Folder::with(&[("a.jpg", b"1")]);
        let done = run(&f.index, &f.params(), None, &AtomicBool::new(true), |_| {}).unwrap();
        assert!(done.cancelled);
        assert_eq!(done.hit_count, 0);
        assert_eq!(f.search(&f.params()).1.indexed_at, None);
    }

    #[test]
    fn the_cap_ends_the_walk_and_keeps_the_hits_so_far() {
        let f = Folder::with(&[("a.jpg", b"1"), ("b.jpg", b"2"), ("c.jpg", b"3")]);
        let cancel = AtomicBool::new(false);
        let walked = |cap| {
            let mut search = Search::new(&f.params(), None, &cancel, 0, |_| {});
            let complete = walk(&f.root, true, cap, &mut search).is_some();
            let done = search.finish();
            (complete, done.hit_count, done.stopped_after)
        };
        assert_eq!(walked(2), (false, 2, Some(2)));
        assert_eq!(walked(3), (true, 3, None));
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_folders_are_counted_also_when_the_index_answers() {
        use std::os::unix::fs::PermissionsExt;
        let f = Folder::with(&[("a.jpg", b"1"), ("locked/b.jpg", b"2")]);
        let lock = |mode| fs::set_permissions(f.root.join("locked"), fs::Permissions::from_mode(mode)).unwrap();
        lock(0o000);
        let readable_anyway = fs::read_dir(f.root.join("locked")).is_ok(); // root
        let counts = [f.search(&f.params()).1.unreadable_folders, f.search(&f.params()).1.unreadable_folders];
        lock(0o755);
        assert!(readable_anyway || counts == [1, 1], "{counts:?}");
    }

    #[test]
    fn missing_root_path_is_a_friendly_error() {
        let f = Folder::with(&[]);
        let params = DiskSearchParams { root_path: "/this/does/not/exist".into(), ..f.params() };
        let err = run(&f.index, &params, None, &AtomicBool::new(false), |_| {}).unwrap_err();
        assert!(err.contains("existiert nicht"), "{err}");
    }

    #[test]
    fn eta_is_unknown_without_enough_information() {
        let started = Instant::now();
        assert!(estimate_remaining_seconds(started, 0, 10).is_none(), "nothing done yet");
        assert!(estimate_remaining_seconds(started, 5, 0).is_none(), "no known total");
        assert!(estimate_remaining_seconds(started, 10, 10).is_none(), "already finished");
    }

    #[test]
    fn eta_shrinks_as_more_work_completes() {
        let started = Instant::now() - std::time::Duration::from_secs(10);
        // 10s elapsed, 5 of 10 done → rate 0.5/s → 5 remaining ≈ 10s left.
        let early = estimate_remaining_seconds(started, 5, 10).unwrap();
        // Same elapsed, further along → less work left at a similar rate.
        let later = estimate_remaining_seconds(started, 9, 10).unwrap();
        assert!(later < early, "later={later}, early={early}");
    }

    #[test]
    fn name_filter_ignores_case_in_any_alphabet_and_blank_matches_everything() {
        let f = Folder::with(&[]);
        let matches = |term: &str, name: &str| {
            let params = DiskSearchParams { name_contains: Some(term.into()), ..f.params() };
            Filter::new(&params).may_match(&entry(name, None))
        };
        assert!(matches("MÜLLER", "urlaub_müller_2013.jpg"));
        assert!(!matches("MÜLLER", "urlaub_schmidt_2013.jpg"));
        assert!(matches("   ", "anything.jpg"));
    }

    #[test]
    fn dates_are_inclusive_local_days_and_need_a_timestamp() {
        use chrono::{Local, TimeZone};
        let f = Folder::with(&[]);
        let day = |s: &str| Some(s.to_string());
        let filter = Filter::new(&DiskSearchParams { date_from: day("2024-01-01"), date_to: day("2024-01-31"), ..f.params() });
        let at = |y, m, d, h, min| Some(Local.with_ymd_and_hms(y, m, d, h, min, 0).unwrap().timestamp());
        assert!(filter.may_match(&entry("a.jpg", at(2024, 1, 1, 0, 5))), "just after local midnight");
        assert!(filter.may_match(&entry("a.jpg", at(2024, 1, 31, 23, 55))));
        assert!(!filter.may_match(&entry("a.jpg", at(2024, 2, 1, 0, 5))));
        assert!(!filter.may_match(&entry("a.jpg", None)));
    }
}
