//! The creation date a video, a sound recording or a document carries inside
//! itself — the container's or the document's own metadata, as opposed to
//! the filesystem's dates, which every copy rewrites.
//!
//! For videos this is the automatic choice (see
//! `items::compute_date_candidates`, which also handles the one exception:
//! a container date far from the date in the file name). For recordings and
//! documents it is only ever offered as an extra choice (the review screen's
//! date dropdown, the AI export) and read in the background.
//!
//! MP4/MOV/M4V/3GP are read by the small box walker below in a few reads,
//! since `get_date_candidates` runs while files are being marked; every
//! other container goes through ffprobe.

use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Condvar, Mutex, PoisonError};
use std::time::Duration;

use chrono::{DateTime, Datelike, FixedOffset, NaiveDateTime, TimeZone};

use crate::fsbrowse::FileKind;

/// A probe of a few container tags takes well under a second (about 60 ms
/// measured); anything longer means ffprobe is stuck on the file.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// ffprobe processes running at once across the whole app (the review
/// screen, the date dropdowns, the AI export), so reading these dates never
/// crowds out the thumbnails and imports running beside it.
const MAX_PROBES: usize = 2;

static PROBES_RUNNING: Mutex<usize> = Mutex::new(0);
static PROBE_FREED: Condvar = Condvar::new();

/// One of the `MAX_PROBES` slots, held for the duration of one ffprobe run.
struct ProbeSlot;

impl ProbeSlot {
    fn acquire() -> Self {
        let mut running = PROBES_RUNNING.lock().unwrap_or_else(PoisonError::into_inner);
        while *running >= MAX_PROBES {
            running = PROBE_FREED.wait(running).unwrap_or_else(PoisonError::into_inner);
        }
        *running += 1;
        ProbeSlot
    }
}

impl Drop for ProbeSlot {
    fn drop(&mut self) {
        *PROBES_RUNNING.lock().unwrap_or_else(PoisonError::into_inner) -= 1;
        PROBE_FREED.notify_one();
    }
}
/// How much of a PDF's start and end is searched for its info dictionary
/// and XMP packet, where the creation date lives in practice.
const PDF_SCAN_BYTES: u64 = 1024 * 1024;
/// Upper bound for the small XML part of an office file that holds the date.
const META_XML_MAX_BYTES: u64 = 1024 * 1024;

/// The file's own creation date as RFC 3339, if it has a plausible one.
pub fn read(path: &Path, kind: FileKind) -> Option<String> {
    let found = match kind {
        FileKind::Video => read_video(path).best(),
        FileKind::Audio => from_container(path).and_then(|dates| dates.checked().best()),
        FileKind::Document => {
            let ext = path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase);
            match ext.as_deref() {
                Some("pdf") => from_pdf(path),
                Some("docx" | "xlsx" | "pptx") => from_zip_xml(path, "docProps/core.xml", "<dcterms:created"),
                Some("odt" | "ods" | "odp") => from_zip_xml(path, "meta.xml", "<meta:creation-date"),
                _ => None,
            }
        }
        _ => None,
    }?;
    plausible(found).map(|dt| dt.to_rfc3339())
}

/// Zero dates (1904/1970 epochs of the formats) and dates in the future are
/// a missing value written as a number, not a date.
fn plausible(dt: DateTime<FixedOffset>) -> Option<DateTime<FixedOffset>> {
    let now = chrono::Utc::now();
    (dt.year() > 1970 && dt <= now + chrono::Duration::days(1)).then_some(dt)
}

/// A wall-clock time without zone, read as this computer's local time.
fn local(naive: NaiveDateTime) -> Option<DateTime<FixedOffset>> {
    crate::local_time::from_local(naive)
}

// ---- video and audio ---------------------------------------------------------

/// The two dates a video or sound container can carry.
#[derive(Clone, Copy, Debug, Default)]
pub struct ContainerDates {
    /// Apple's `com.apple.quicktime.creationdate`: the moment of recording,
    /// with the zone it was recorded in.
    pub apple: Option<DateTime<FixedOffset>>,
    /// The container's `creation_time` (UTC): the moment of recording for
    /// most cameras, but the moment of conversion for re-saved footage.
    pub created: Option<DateTime<FixedOffset>>,
}

impl ContainerDates {
    /// Each date on its own through `plausible`, so a zero `creation_time`
    /// does not hide a good Apple date and vice versa.
    fn checked(self) -> Self {
        ContainerDates { apple: self.apple.and_then(plausible), created: self.created.and_then(plausible) }
    }

    /// Apple's date first, then the container's.
    pub fn best(&self) -> Option<DateTime<FixedOffset>> {
        self.apple.or(self.created)
    }
}

/// Both dates inside a video, already checked by `plausible`: MP4-family
/// files by the box walker below, falling back to ffprobe only when that
/// does not recognise the file; everything else by ffprobe.
pub fn read_video(path: &Path) -> ContainerDates {
    let ext = path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase);
    let quick = match ext.as_deref() {
        Some("mp4" | "mov" | "m4v" | "3gp") => mp4_dates(path),
        _ => None,
    };
    quick.or_else(|| from_container(path)).unwrap_or_default().checked()
}

fn from_container(path: &Path) -> Option<ContainerDates> {
    let mut command = crate::ffmpeg_tool::command("ffprobe");
    command
        .args(crate::ffmpeg_tool::LOCAL_FILES_ONLY)
        .args([
            "-v",
            "error",
            "-show_entries",
            "format_tags=com.apple.quicktime.creationdate,creation_time",
            "-of",
            "json",
        ])
        .arg(path);
    let output = {
        let _slot = ProbeSlot::acquire();
        crate::ffmpeg_tool::output_with_timeout(&mut command, PROBE_TIMEOUT).ok()?
    };
    if !output.status.success() {
        return None;
    }
    parse_ffprobe_tags(&String::from_utf8_lossy(&output.stdout))
}

/// Both tags as ffprobe reports them; which one counts is up to the caller
/// (see `ContainerDates`). A file without tags has no dates, which is still
/// an answer.
fn parse_ffprobe_tags(json: &str) -> Option<ContainerDates> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    let Some(tags) = value.get("format")?.get("tags") else {
        return Some(ContainerDates::default());
    };
    let tag = |name: &str| tags.get(name).and_then(|v| v.as_str()).map(str::trim).and_then(parse_iso);
    Some(ContainerDates { apple: tag("com.apple.quicktime.creationdate"), created: tag("creation_time") })
}

// ---- MP4 / QuickTime box walker ------------------------------------------------
//
// The file comes from anywhere, so every size is checked against the box it
// sits in and every loop is bounded; a file that does not add up is "not
// recognised" (ffprobe gets a go), never a panic or a huge read.

/// Top-level boxes looked at before giving up: real files have a handful
/// (ftyp, free, mdat, moov …), with `moov` often last, behind the media data.
const MAX_TOP_LEVEL_BOXES: usize = 64;
/// Children of one box looked at: `moov` holds one `trak` per stream.
const MAX_CHILD_BOXES: usize = 256;
/// Largest `meta` box read into memory; Apple's holds a few hundred bytes.
const MAX_META_BYTES: u64 = 1024 * 1024;
/// Seconds from the QuickTime epoch (1904-01-01) to the Unix epoch.
const QUICKTIME_EPOCH_OFFSET: i64 = 2_082_844_800;
const APPLE_CREATION_KEY: &[u8] = b"com.apple.quicktime.creationdate";

struct BoxAt {
    kind: [u8; 4],
    /// First byte after the header.
    body: u64,
    /// First byte after the box.
    end: u64,
}

fn be_u32(bytes: &[u8]) -> Option<u32> {
    Some(u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?))
}

fn be_u64(bytes: &[u8]) -> Option<u64> {
    Some(u64::from_be_bytes(bytes.get(..8)?.try_into().ok()?))
}

/// The header of the box at `at`, which must end by `limit`.
fn box_at<R: Read + Seek>(file: &mut R, at: u64, limit: u64) -> Option<BoxAt> {
    if at.checked_add(8)? > limit {
        return None;
    }
    file.seek(SeekFrom::Start(at)).ok()?;
    let mut head = [0u8; 16];
    file.read_exact(&mut head[..8]).ok()?;
    let kind: [u8; 4] = head[4..8].try_into().ok()?;
    let (size, header) = match be_u32(&head)? {
        0 => (limit - at, 8),
        1 => {
            file.read_exact(&mut head[8..]).ok()?;
            (be_u64(&head[8..])?, 16)
        }
        n => (u64::from(n), 8),
    };
    let end = at.checked_add(size)?;
    (size >= header && end <= limit).then_some(BoxAt { kind, body: at + header, end })
}

/// The boxes directly inside `parent` (or at the top level for `0..len`).
fn boxes_in<R: Read + Seek>(file: &mut R, start: u64, end: u64, max: usize) -> Vec<BoxAt> {
    let mut found = Vec::new();
    let mut at = start;
    while at < end && found.len() < max {
        let Some(next) = box_at(file, at, end) else { break };
        at = next.end;
        found.push(next);
    }
    found
}

/// `None` when this is not an MP4/QuickTime file with a `moov` box.
fn mp4_dates(path: &Path) -> Option<ContainerDates> {
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let top = boxes_in(&mut file, 0, len, MAX_TOP_LEVEL_BOXES);
    let moov = top.iter().find(|b| &b.kind == b"moov")?;
    let mut dates = ContainerDates::default();
    for child in boxes_in(&mut file, moov.body, moov.end, MAX_CHILD_BOXES) {
        match &child.kind {
            b"mvhd" => dates.created = mvhd_creation(&mut file, &child),
            b"meta" => dates.apple = dates.apple.or_else(|| apple_date_in_meta(&mut file, &child)),
            b"udta" => {
                for inner in boxes_in(&mut file, child.body, child.end, MAX_CHILD_BOXES) {
                    if &inner.kind == b"meta" {
                        dates.apple = dates.apple.or_else(|| apple_date_in_meta(&mut file, &inner));
                    }
                }
            }
            _ => {}
        }
    }
    Some(dates)
}

/// The movie header's creation time: seconds since 1904 in UTC, 32 bits in
/// version 0 and 64 bits in version 1.
fn mvhd_creation<R: Read + Seek>(file: &mut R, mvhd: &BoxAt) -> Option<DateTime<FixedOffset>> {
    let mut head = [0u8; 12];
    if mvhd.end.saturating_sub(mvhd.body) < head.len() as u64 {
        return None;
    }
    file.seek(SeekFrom::Start(mvhd.body)).ok()?;
    file.read_exact(&mut head).ok()?;
    let seconds = match head[0] {
        0 => u64::from(be_u32(&head[4..])?),
        1 => be_u64(&head[4..])?,
        _ => return None,
    };
    let unix = i64::try_from(seconds).ok()?.checked_sub(QUICKTIME_EPOCH_OFFSET)?;
    DateTime::from_timestamp(unix, 0).map(|dt| dt.fixed_offset())
}

fn apple_date_in_meta<R: Read + Seek>(file: &mut R, meta: &BoxAt) -> Option<DateTime<FixedOffset>> {
    let size = meta.end - meta.body;
    if size > MAX_META_BYTES {
        return None;
    }
    file.seek(SeekFrom::Start(meta.body)).ok()?;
    let mut body = vec![0u8; usize::try_from(size).ok()?];
    file.read_exact(&mut body).ok()?;
    apple_date_in_meta_body(&body)
}

/// Apple's date in a `meta` box: `keys` lists the tag names, `ilst` holds
/// the values, each under the 1-based number of its name, in a `data` box.
fn apple_date_in_meta_body(body: &[u8]) -> Option<DateTime<FixedOffset>> {
    // QuickTime writes `meta` as a plain box, MP4 as a full box with four
    // bytes of version and flags in front of its children.
    let body = if body.get(4..8) == Some(b"hdlr") { body } else { body.get(4..)? };
    let children = slice_boxes(body);
    let keys = children.iter().find(|(kind, _)| kind == b"keys")?.1;
    let ilst = children.iter().find(|(kind, _)| kind == b"ilst")?.1;

    let count = be_u32(keys.get(4..)?)?;
    let mut at = 8usize;
    let mut index = None;
    for number in 1..=count.min(MAX_CHILD_BOXES as u32) {
        let size = be_u32(keys.get(at..)?)? as usize;
        let end = at.checked_add(size)?;
        if size < 8 {
            return None;
        }
        if keys.get(at + 8..end)? == APPLE_CREATION_KEY {
            index = Some(number);
            break;
        }
        at = end;
    }
    let index = index?;

    let item = slice_boxes(ilst).into_iter().find(|(kind, _)| u32::from_be_bytes(*kind) == index)?.1;
    let data = slice_boxes(item).into_iter().find(|(kind, _)| kind == b"data")?.1;
    // Four bytes of type, four of locale, then the text.
    let text = std::str::from_utf8(data.get(8..)?).ok()?;
    parse_iso(text.trim_matches('\0').trim())
}

/// The boxes inside an in-memory box body.
fn slice_boxes(mut data: &[u8]) -> Vec<([u8; 4], &[u8])> {
    let mut found = Vec::new();
    while found.len() < MAX_CHILD_BOXES {
        let Some(size) = be_u32(data) else { break };
        let Some(kind) = data.get(4..8).and_then(|k| <[u8; 4]>::try_from(k).ok()) else { break };
        let (size, header) = match size {
            0 => (data.len(), 8),
            1 => match be_u64(data.get(8..).unwrap_or_default()).and_then(|s| usize::try_from(s).ok()) {
                Some(s) => (s, 16),
                None => break,
            },
            n => (n as usize, 8),
        };
        if size < header || size > data.len() {
            break;
        }
        found.push((kind, &data[header..size]));
        data = &data[size..];
    }
    found
}

/// RFC 3339, also with a zone written without colon ("+0200").
fn parse_iso(s: &str) -> Option<DateTime<FixedOffset>> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .or_else(|| DateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%z").ok())
        .or_else(|| DateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f%z").ok())
        .or_else(|| NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S").ok().and_then(local))
        .or_else(|| NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f").ok().and_then(local))
}

// ---- PDF ---------------------------------------------------------------------

fn from_pdf(path: &Path) -> Option<DateTime<FixedOffset>> {
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let mut head = Vec::new();
    (&mut file).take(PDF_SCAN_BYTES).read_to_end(&mut head).ok()?;
    let mut text = String::from_utf8_lossy(&head).into_owned();
    if len > PDF_SCAN_BYTES {
        use std::io::{Seek, SeekFrom};
        let start = len.saturating_sub(PDF_SCAN_BYTES).max(PDF_SCAN_BYTES);
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut tail = Vec::new();
        file.take(PDF_SCAN_BYTES).read_to_end(&mut tail).ok()?;
        text.push_str(&String::from_utf8_lossy(&tail));
    }
    pdf_date_in(&text)
}

/// The info dictionary's `/CreationDate (D:…)`, else the XMP packet's
/// `xmp:CreateDate`.
fn pdf_date_in(text: &str) -> Option<DateTime<FixedOffset>> {
    if let Some(at) = text.find("/CreationDate") {
        let rest = &text[at + "/CreationDate".len()..];
        if let Some(open) = rest.find('(') {
            if open < 8 {
                let value = &rest[open + 1..];
                if let Some(close) = value.find(')') {
                    if let Some(dt) = parse_pdf_date(&value[..close]) {
                        return Some(dt);
                    }
                }
            }
        }
    }
    let at = text.find("xmp:CreateDate")?;
    let rest = &text[at + "xmp:CreateDate".len()..];
    // Either an attribute (xmp:CreateDate="…") or an element (>…<).
    let rest = rest.trim_start_matches(['=', '"', '>', ' ']);
    let end = rest.find(['"', '<'])?;
    parse_iso(rest[..end].trim())
}

/// "D:YYYYMMDDHHmmSSOHH'mm'" with everything after the year optional.
fn parse_pdf_date(raw: &str) -> Option<DateTime<FixedOffset>> {
    let s = raw.trim().trim_start_matches("D:");
    let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.len() < 8 {
        return None;
    }
    let num = |from: usize, len: usize, default: u32| -> u32 {
        digits.get(from..from + len).and_then(|d| d.parse().ok()).unwrap_or(default)
    };
    let date = chrono::NaiveDate::from_ymd_opt(num(0, 4, 0) as i32, num(4, 2, 1), num(6, 2, 1))?;
    let naive = date.and_hms_opt(num(8, 2, 0), num(10, 2, 0), num(12, 2, 0))?;
    let zone = &s[digits.len()..];
    match zone.chars().next() {
        Some('Z') => Some(naive.and_utc().fixed_offset()),
        Some(sign @ ('+' | '-')) => {
            let parts: Vec<u32> = zone[1..].split('\'').filter_map(|p| p.trim().parse().ok()).collect();
            let (hours, minutes) = (parts.first().copied().unwrap_or(0), parts.get(1).copied().unwrap_or(0));
            // A damaged file can carry any number here; beyond a day it is
            // no zone, and multiplying it out would overflow.
            if hours > 23 || minutes > 59 {
                return None;
            }
            let seconds = (hours * 3600 + minutes * 60) as i32;
            let offset = FixedOffset::east_opt(if sign == '-' { -seconds } else { seconds })?;
            offset.from_local_datetime(&naive).single()
        }
        _ => local(naive),
    }
}

// ---- office documents --------------------------------------------------------

/// The text of the `tag` element in a zip part: Word/Excel/PowerPoint keep
/// it in docProps/core.xml (with zone), LibreOffice in meta.xml (local time).
fn from_zip_xml(path: &Path, part: &str, tag: &str) -> Option<DateTime<FixedOffset>> {
    let file = std::fs::File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let entry = archive.by_name(part).ok()?;
    let mut xml = String::new();
    entry.take(META_XML_MAX_BYTES).read_to_string(&mut xml).ok()?;
    xml_element_text(&xml, tag).and_then(|value| parse_iso(value.trim()))
}

fn xml_element_text<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let at = xml.find(tag)?;
    let rest = &xml[at..];
    let open_end = rest.find('>')?;
    let body = &rest[open_end + 1..];
    let close = body.find('<')?;
    Some(&body[..close])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_apples_recording_date_over_the_container_date() {
        let json = r#"{"format":{"tags":{"creation_time":"2019-06-12T12:30:00.000000Z","com.apple.quicktime.creationdate":"2019-06-12T14:23:01+0200"}}}"#;
        assert_eq!(parse_ffprobe_tags(json).unwrap().best().unwrap().to_rfc3339(), "2019-06-12T14:23:01+02:00");
        let json = r#"{"format":{"tags":{"creation_time":"2019-06-12T12:30:00.000000Z"}}}"#;
        let dates = parse_ffprobe_tags(json).unwrap();
        assert!(dates.apple.is_none());
        assert_eq!(dates.best().unwrap().to_rfc3339(), "2019-06-12T12:30:00+00:00");
        assert!(parse_ffprobe_tags(r#"{"format":{}}"#).unwrap().best().is_none());
        // A zero container date does not hide Apple's.
        let json = r#"{"format":{"tags":{"creation_time":"1970-01-01T00:00:00.000000Z","com.apple.quicktime.creationdate":"2019-06-12T14:23:01+0200"}}}"#;
        let dates = parse_ffprobe_tags(json).unwrap().checked();
        assert!(dates.created.is_none());
        assert!(dates.apple.is_some());
    }

    fn boxed(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        [&((body.len() + 8) as u32).to_be_bytes()[..], kind, body].concat()
    }

    /// An MP4 the way phones and ffmpeg write it without "fast start": the
    /// media data first, `moov` with the movie header and Apple's keys last.
    fn mp4(created_1904: u32, apple: Option<&str>, full_box_meta: bool) -> Vec<u8> {
        let mut mvhd = vec![0u8; 100];
        mvhd[4..8].copy_from_slice(&created_1904.to_be_bytes());
        let mut moov = boxed(b"mvhd", &mvhd);
        if let Some(apple) = apple {
            let hdlr = boxed(b"hdlr", &[0u8; 24]);
            let other_key = [&11u32.to_be_bytes()[..], b"mdta", b"x.y"].concat();
            let key = [&((APPLE_CREATION_KEY.len() + 8) as u32).to_be_bytes()[..], b"mdta", APPLE_CREATION_KEY].concat();
            let keys = boxed(b"keys", &[&[0u8; 4][..], &2u32.to_be_bytes(), &other_key[..], &key[..]].concat());
            let value = boxed(b"data", &[&[0, 0, 0, 1, 0, 0, 0, 0][..], apple.as_bytes()].concat());
            let ilst = boxed(b"ilst", &[boxed(&1u32.to_be_bytes(), &boxed(b"data", b"\0\0\0\x01\0\0\0\0zz")), boxed(&2u32.to_be_bytes(), &value)].concat());
            let version: &[u8] = if full_box_meta { &[0, 0, 0, 0] } else { &[] };
            moov.extend(boxed(b"meta", &[version, &hdlr, &keys, &ilst].concat()));
        }
        [boxed(b"ftyp", b"isom\0\0\x02\0"), boxed(b"mdat", &[7u8; 5000]), boxed(b"moov", &moov)].concat()
    }

    #[test]
    fn reads_both_dates_from_an_mp4_with_moov_at_the_end() {
        let dir = std::env::temp_dir().join(format!("cronostream-mp4-date-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let write = |name: &str, bytes: Vec<u8>| {
            let path = dir.join(name);
            std::fs::write(&path, bytes).unwrap();
            path
        };
        // 2019-06-12T12:30:00Z in seconds since 1904.
        let created = (1_560_342_600i64 + QUICKTIME_EPOCH_OFFSET) as u32;
        for full_box in [false, true] {
            let path = write("a.mov", mp4(created, Some("2019-06-12T14:23:01+0200"), full_box));
            let dates = read_video(&path);
            assert_eq!(dates.apple.unwrap().to_rfc3339(), "2019-06-12T14:23:01+02:00");
            assert_eq!(dates.created.unwrap().to_rfc3339(), "2019-06-12T12:30:00+00:00");
        }
        let dates = read_video(&write("b.mp4", mp4(created, None, false)));
        assert!(dates.apple.is_none());
        assert_eq!(dates.created.unwrap().to_rfc3339(), "2019-06-12T12:30:00+00:00");
        // A zero movie header date is no date.
        assert!(mp4_dates(&write("c.m4v", mp4(0, None, false))).unwrap().checked().best().is_none());
        // Damaged files: cut off, sizes pointing past the end, garbage.
        let whole = mp4(created, Some("2019-06-12T14:23:01+0200"), true);
        for cut in [10, 100, whole.len() - 30, whole.len() - 1] {
            let _ = mp4_dates(&write("d.mp4", whole[..cut].to_vec()));
        }
        let mut lying = whole.clone();
        let at = lying.len() - 60;
        lying[at..at + 4].copy_from_slice(&u32::MAX.to_be_bytes());
        let _ = mp4_dates(&write("e.mp4", lying));
        assert!(mp4_dates(&write("f.mp4", vec![0xff; 64])).is_none());
        assert!(apple_date_in_meta_body(&[0, 0, 0, 1, 0, 0, 0, 0]).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn zero_and_future_dates_are_not_dates() {
        assert!(plausible(parse_iso("1970-01-01T00:00:00Z").unwrap()).is_none());
        assert!(plausible(parse_iso("1904-01-01T00:00:00Z").unwrap()).is_none());
        assert!(plausible(parse_iso("2999-01-01T00:00:00Z").unwrap()).is_none());
        assert!(plausible(parse_iso("2003-05-01T10:00:00Z").unwrap()).is_some());
    }

    #[test]
    fn reads_pdf_dates_with_and_without_zone() {
        assert_eq!(parse_pdf_date("D:20190612142301+02'00'").unwrap().to_rfc3339(), "2019-06-12T14:23:01+02:00");
        assert_eq!(parse_pdf_date("D:20190612142301Z").unwrap().to_rfc3339(), "2019-06-12T14:23:01+00:00");
        assert_eq!(parse_pdf_date("D:20190612").unwrap().date_naive().to_string(), "2019-06-12");
        assert!(parse_pdf_date("D:2019").is_none());
        assert!(parse_pdf_date("D:20190612142301+99999999'00'").is_none(), "a damaged zone is no date");
        assert!(parse_pdf_date("D:20190612142301+02'75'").is_none());
        let text = "1 0 obj << /Producer (x) /CreationDate (D:20030501100000-05'00') >> endobj";
        assert_eq!(pdf_date_in(text).unwrap().to_rfc3339(), "2003-05-01T10:00:00-05:00");
        let xmp = r#"<xmp:CreateDate>2011-02-03T04:05:06+01:00</xmp:CreateDate>"#;
        assert_eq!(pdf_date_in(xmp).unwrap().to_rfc3339(), "2011-02-03T04:05:06+01:00");
    }

    #[test]
    fn reads_the_creation_date_of_word_and_libreoffice_files() {
        let dir = std::env::temp_dir().join(format!("cronostream-media-date-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let write = |name: &str, part: &str, xml: &str| {
            let path = dir.join(name);
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            zip.start_file(part, zip::write::SimpleFileOptions::default()).unwrap();
            std::io::Write::write_all(&mut zip, xml.as_bytes()).unwrap();
            zip.finish().unwrap();
            path
        };
        let docx = write(
            "brief.docx",
            "docProps/core.xml",
            r#"<cp:coreProperties><dcterms:created xsi:type="dcterms:W3CDTF">2012-03-04T05:06:07Z</dcterms:created></cp:coreProperties>"#,
        );
        assert_eq!(read(&docx, FileKind::Document).unwrap(), "2012-03-04T05:06:07+00:00");
        let odt = write("brief.odt", "meta.xml", "<office:meta><meta:creation-date>2012-03-04T05:06:07</meta:creation-date></office:meta>");
        let local = NaiveDateTime::parse_from_str("2012-03-04T05:06:07", "%Y-%m-%dT%H:%M:%S").unwrap();
        assert_eq!(read(&odt, FileKind::Document).unwrap(), super::local(local).unwrap().to_rfc3339());
        assert!(read(&dir.join("fehlt.docx"), FileKind::Document).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
