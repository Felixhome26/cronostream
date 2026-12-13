//! Web addresses dragged in from a browser (address bar or link), on every
//! platform. They become diary entries in the frontend (`src/utils/urlEntry.ts`).
//!
//! Neither webview hands them over by itself:
//! - Linux: wry's drop handler only reads `text/uri-list`, which Chromium
//!   based browsers (Chrome, Opera, Edge, Brave) don't offer for a link; they
//!   send `_NETSCAPE_URL` ("address\ntitle") and text. Firefox does offer
//!   `text/uri-list`, which wry then turns into a "path" of the form
//!   `https:/…`, percent-decoded and without the title. `linux_url_drop.rs`
//!   reads the data itself and takes the drops wry leaves alone.
//! - Windows: the app's own drop target (`win_drop.rs`) replaces the
//!   webview's, so it reads `text/x-moz-url`, `UniformResourceLocatorW` and
//!   the like there.
//!
//! The page title comes with the drag data (the browser knows it), so no
//! page is ever fetched.

use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::dropped_files;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct DroppedUrl {
    pub url: String,
    /// The page or link title as the browser handed it over, if any.
    pub title: Option<String>,
}

/// Longest title kept; a browser may hand over a whole paragraph of link text.
const MAX_TITLE_CHARS: usize = 200;

/// The address if it is one this app files: http(s), not the app's own
/// pages (a picture dragged inside the app carries its local address).
pub fn web_address(candidate: &str) -> Option<String> {
    let url = candidate.trim().trim_matches(char::from(0)).trim();
    if url.is_empty() || url.chars().any(char::is_whitespace) {
        return None;
    }
    let lower = url.to_ascii_lowercase();
    let rest = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://"))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    let host = if host_port.starts_with('[') {
        host_port.split(']').next().map(|h| format!("{h}]")).unwrap_or_default()
    } else {
        host_port.split(':').next().unwrap_or("").to_string()
    };
    if host.is_empty() || is_local_host(&host) {
        return None;
    }
    Some(url.to_string())
}

fn is_local_host(host: &str) -> bool {
    host == "localhost"
        || host.ends_with(".localhost")
        || host == "[::1]"
        || host == "0.0.0.0"
        || host.starts_with("127.")
}

/// Title cleaned for one line; none when empty or just the address again.
pub fn clean_title(title: &str, url: &str) -> Option<String> {
    let one_line = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let t: String = one_line.chars().take(MAX_TITLE_CHARS).collect();
    let t = t.trim();
    if t.is_empty() || t.trim_end_matches('/') == url.trim_end_matches('/') {
        None
    } else {
        Some(t.to_string())
    }
}

/// Adds an address (and its title, if it brings one) to a list, once.
pub fn merge(list: &mut Vec<DroppedUrl>, url: &str, title: Option<&str>) {
    let Some(url) = web_address(url) else { return };
    let title = title.and_then(|t| clean_title(t, &url));
    match list.iter_mut().find(|u| u.url == url) {
        Some(known) => {
            if known.title.is_none() {
                known.title = title;
            }
        }
        None => list.push(DroppedUrl { url, title }),
    }
}

/// `_NETSCAPE_URL` and `text/x-moz-url`: address and title on alternate
/// lines (Firefox puts several links one pair after another).
pub fn parse_url_title_pairs(text: &str, into: &mut Vec<DroppedUrl>) {
    let lines: Vec<&str> = text.split(['\n', '\r']).filter(|l| !l.trim().is_empty()).collect();
    let mut i = 0;
    while i < lines.len() {
        if web_address(lines[i]).is_some() {
            let title = lines.get(i + 1).copied().filter(|t| web_address(t).is_none());
            merge(into, lines[i], title);
            i += if title.is_some() { 2 } else { 1 };
        } else {
            i += 1;
        }
    }
}

/// `text/uri-list`: one address per line, `#` lines are comments.
pub fn parse_uri_list(text: &str, into: &mut Vec<DroppedUrl>) {
    for line in text.lines() {
        let line = line.trim();
        if !line.starts_with('#') {
            merge(into, line, None);
        }
    }
}

/// Plain text: taken only when it is nothing but addresses, one per line
/// (a dragged text passage that merely contains one is no link).
pub fn parse_plain_text(text: &str, into: &mut Vec<DroppedUrl>) {
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if !lines.is_empty() && lines.iter().all(|l| web_address(l).is_some()) {
        for line in lines {
            merge(into, line, None);
        }
    }
}

/// Windows: an Internet shortcut a browser offers as virtual file is named
/// after the page ("Title.url").
#[cfg_attr(not(windows), allow(dead_code))]
pub fn title_from_shortcut_name(name: &str) -> Option<&str> {
    let n = name.len();
    if n > 4 && name.is_char_boundary(n - 4) && name[n - 4..].eq_ignore_ascii_case(".url") {
        Some(&name[..n - 4])
    } else {
        None
    }
}

/// An Internet shortcut (`.url`) waiting in the drop box: what it points
/// to, and when it was dropped (see `stage_url_drops`).
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct LinkInfo {
    pub url: String,
    pub title: String,
    /// RFC 3339; the drop for shortcuts the drop box wrote, else the file's
    /// last change (when the shortcut was made or saved).
    pub dropped_at: Option<String>,
}

/// Larger files are no shortcut.
const MAX_SHORTCUT_BYTES: u64 = 64 * 1024;
/// Own section in the shortcuts the drop box writes; Windows ignores it.
const OWN_SECTION: &str = "cronostream";

/// The content of a shortcut file: the standard `[InternetShortcut]` part
/// that Windows and Linux file managers open, plus the exact title and the
/// moment of the drop, which a file name can't hold.
pub fn shortcut_contents(url: &str, title: Option<&str>, dropped_at: &str) -> String {
    let mut text = format!("[InternetShortcut]\r\nURL={url}\r\n\r\n[CronoStream]\r\n");
    if let Some(title) = title {
        text.push_str(&format!("Title={title}\r\n"));
    }
    text.push_str(&format!("Dropped={dropped_at}\r\n"));
    text
}

/// Reads a shortcut's text: the address of `[InternetShortcut]` (only a web
/// address counts, a shortcut may point anywhere), and title and drop time
/// from the app's own section if there is one.
pub fn parse_shortcut(text: &str) -> Option<(String, Option<String>, Option<String>)> {
    let mut section = String::new();
    let (mut url, mut title, mut dropped) = (None, None, None);
    for line in text.trim_start_matches('\u{feff}').lines() {
        let line = line.trim();
        if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            section = name.trim().to_ascii_lowercase();
            continue;
        }
        let Some((key, value)) = line.split_once('=') else { continue };
        let (key, value) = (key.trim().to_ascii_lowercase(), value.trim());
        match (section.as_str(), key.as_str()) {
            ("internetshortcut", "url") => url = web_address(value),
            (OWN_SECTION, "title") if !value.is_empty() => title = Some(value.to_string()),
            (OWN_SECTION, "dropped") if chrono::DateTime::parse_from_rfc3339(value).is_ok() => {
                dropped = Some(value.to_string())
            }
            _ => {}
        }
    }
    url.map(|u| (u, title, dropped))
}

/// The link a `.url` file holds, for the drop box list (`pending_drops.rs`).
pub fn read_shortcut(path: &Path) -> Option<LinkInfo> {
    let is_url = path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("url"));
    if !is_url {
        return None;
    }
    let meta = std::fs::metadata(path).ok().filter(|m| m.is_file() && m.len() <= MAX_SHORTCUT_BYTES)?;
    let bytes = std::fs::read(path).ok()?;
    let (url, title, dropped) = parse_shortcut(&String::from_utf8_lossy(&bytes))?;
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned());
    let title = title
        .or(stem)
        .and_then(|t| clean_title(&t, &url))
        .unwrap_or_else(|| url.clone());
    let dropped_at = dropped.or_else(|| {
        meta.modified().ok().map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
    });
    Some(LinkInfo { url, title, dropped_at })
}

/// Writes dropped web addresses into the drop box's store as shortcut
/// files, named after the page, so they wait in the drop box like files
/// (the caller adds the returned paths with `add_pending_drops`). On adding
/// they become link entries dated to this moment (`PendingDrops.tsx`).
#[tauri::command(async)]
pub fn stage_url_drops(app: AppHandle, urls: Vec<DroppedUrl>) -> Result<Vec<String>, String> {
    let store = dropped_files::store_dir(&app).ok_or("no data folder")?;
    let now = chrono::Utc::now().to_rfc3339();
    let mut paths = Vec::new();
    for dropped in urls {
        let Some(url) = web_address(&dropped.url) else { continue };
        let title = dropped.title.as_deref().and_then(|t| clean_title(t, &url));
        let host = url.split("://").nth(1).and_then(|r| r.split(['/', '?', '#']).next()).unwrap_or("link");
        let name = format!("{}.url", title.as_deref().unwrap_or(host));
        let file = dropped_files::new_slot(&store, &name).map_err(|e| e.to_string())?;
        if let Err(e) = std::fs::write(&file, shortcut_contents(&url, title.as_deref(), &now)) {
            dropped_files::remove_slot(&store, &file);
            return Err(e.to_string());
        }
        paths.push(file.to_string_lossy().into_owned());
    }
    Ok(paths)
}

/// The addresses of the latest drag that reached a window, for a drop that
/// wry took first (Linux, see `linux_url_drop.rs`): the frontend gets only a
/// decoded "path" or nothing from wry and asks here for the exact address
/// and its title. Empty elsewhere.
#[tauri::command]
pub fn take_dropped_urls(webview: tauri::Webview) -> Vec<DroppedUrl> {
    #[cfg(target_os = "linux")]
    {
        crate::linux_url_drop::take(webview.label())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = webview;
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_outside_web_addresses_count() {
        assert_eq!(web_address(" https://example.org/a?b=1 "), Some("https://example.org/a?b=1".into()));
        assert_eq!(web_address("HTTP://Example.org"), Some("HTTP://Example.org".into()));
        assert_eq!(web_address("http://127.0.0.1:41234/thumb/1.jpg"), None);
        assert_eq!(web_address("http://localhost:1420/"), None);
        assert_eq!(web_address("http://tauri.localhost/index.html"), None);
        assert_eq!(web_address("http://[::1]:80/"), None);
        assert_eq!(web_address("file:///home/a.txt"), None);
        assert_eq!(web_address("https://"), None);
        assert_eq!(web_address("https://a.org/x y"), None);
        assert_eq!(web_address("https://user@localhost/"), None);
    }

    #[test]
    fn netscape_and_moz_url_give_titles() {
        let mut list = Vec::new();
        parse_url_title_pairs("https://a.org/x\nSeite A\r\nhttps://b.org\nhttps://c.org\nC", &mut list);
        assert_eq!(
            list,
            vec![
                DroppedUrl { url: "https://a.org/x".into(), title: Some("Seite A".into()) },
                DroppedUrl { url: "https://b.org".into(), title: None },
                DroppedUrl { url: "https://c.org".into(), title: Some("C".into()) },
            ]
        );
        // A later source adds the title the first one lacked, nothing twice.
        let mut list = Vec::new();
        parse_uri_list("# comment\nhttps://a.org/x\n", &mut list);
        parse_url_title_pairs("https://a.org/x\n  Seite   A ", &mut list);
        assert_eq!(list, vec![DroppedUrl { url: "https://a.org/x".into(), title: Some("Seite A".into()) }]);
    }

    #[test]
    fn text_counts_only_when_it_is_just_addresses() {
        let mut list = Vec::new();
        parse_plain_text("siehe https://a.org", &mut list);
        assert!(list.is_empty());
        parse_plain_text("https://a.org\n\nhttps://b.org", &mut list);
        assert_eq!(list.len(), 2);
    }

    #[test]
    fn shortcuts_round_trip() {
        let text = shortcut_contents("https://a.org/x?y=1", Some("Seite: A"), "2026-12-13T11:42:42+00:00");
        assert_eq!(
            parse_shortcut(&text),
            Some(("https://a.org/x?y=1".into(), Some("Seite: A".into()), Some("2026-12-13T11:42:42+00:00".into())))
        );
        // A shortcut Windows wrote: no own section, other keys around.
        let windows = "\u{feff}[{000214A0-0000-0000-C000-000000000046}]\r\nProp3=19,11\r\n[InternetShortcut]\r\nIDList=\r\nurl=https://b.org/\r\n";
        assert_eq!(parse_shortcut(windows), Some(("https://b.org/".into(), None, None)));
        // Only web addresses: a shortcut may point at a program.
        assert_eq!(parse_shortcut("[InternetShortcut]\nURL=file:///C:/evil.exe\n"), None);
        assert_eq!(parse_shortcut("[Other]\nURL=https://c.org\n"), None);
    }

    #[test]
    fn shortcut_names_and_titles() {
        assert_eq!(title_from_shortcut_name("Wetter heute.url"), Some("Wetter heute"));
        assert_eq!(title_from_shortcut_name("bild.jpg"), None);
        assert_eq!(clean_title("https://a.org/", "https://a.org"), None);
    }
}
