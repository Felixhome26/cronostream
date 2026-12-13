//! Web addresses dropped on a window, on Linux (see `dropped_urls.rs` for
//! why the webview alone doesn't deliver them).
//!
//! Hooks the GTK drag signals of the webview widget, next to wry's and
//! WebKit's own:
//! - `drag-data-received` sees every piece of drag data WebKit asks for
//!   while the pointer is over the page (it reads it all before the drop),
//!   `_NETSCAPE_URL` with the page title among it. The addresses are kept
//!   per window for the current drag.
//! - `drag-drop` runs after wry's handler. wry takes a drop that carried
//!   `text/uri-list` (files, Firefox links) and stops the signal; if it got
//!   that far, wry passed, and a drag that brought web addresses is taken
//!   here and sent to the frontend as `native-file-drop` with `urls`.
//!   Otherwise WebKit would hand it to the page or try to load the address.
//! - When wry took the drop, the frontend asks `take_dropped_urls` for the
//!   exact addresses and titles of this drag.
//!
//! Drags that start inside the app (a picture or a lane being moved) are
//! left alone.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use gtk::prelude::*;
use serde::Serialize;
use tauri::{Emitter, Manager};

use crate::dropped_urls::{self, DroppedUrl};

const EVENT: &str = "native-file-drop";
/// A drop is answered right away; addresses older than this are stale.
const FRESH_FOR: Duration = Duration::from_secs(30);

#[derive(Default)]
struct Drag {
    urls: Vec<DroppedUrl>,
    /// The drag began inside the app.
    internal: bool,
    /// The pointer left the window since (GTK also sends a leave right
    /// before a drop); the next motion belongs to a new drag.
    left: bool,
    at: Option<Instant>,
}

static DRAGS: Mutex<Option<HashMap<String, Drag>>> = Mutex::new(None);

fn with_drag<T>(label: &str, f: impl FnOnce(&mut Drag) -> T) -> T {
    let mut guard = DRAGS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let map = guard.get_or_insert_with(HashMap::new);
    f(map.entry(label.to_string()).or_default())
}

#[derive(Serialize, Clone)]
struct Payload {
    label: String,
    #[serde(rename = "type")]
    kind: &'static str,
    paths: Vec<String>,
    failed: Vec<String>,
    urls: Vec<DroppedUrl>,
}

/// The addresses of the window's latest drag, once (`take_dropped_urls`).
pub fn take(label: &str) -> Vec<DroppedUrl> {
    with_drag(label, |drag| {
        let fresh = drag.at.is_some_and(|at| at.elapsed() < FRESH_FOR);
        let urls = std::mem::take(&mut drag.urls);
        if fresh && !drag.internal {
            urls
        } else {
            Vec::new()
        }
    })
}

fn utf16_text(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    String::from_utf16_lossy(&units)
}

fn read(data: &gtk::SelectionData, into: &mut Vec<DroppedUrl>) {
    if data.length() <= 0 {
        return;
    }
    let target = data.target().name();
    let bytes = data.data();
    match target.as_str() {
        "_NETSCAPE_URL" => dropped_urls::parse_url_title_pairs(&String::from_utf8_lossy(&bytes), into),
        "text/x-moz-url" => dropped_urls::parse_url_title_pairs(&utf16_text(&bytes), into),
        "text/uri-list" => dropped_urls::parse_uri_list(&String::from_utf8_lossy(&bytes), into),
        t if t.starts_with("text/plain") || matches!(t, "UTF8_STRING" | "STRING" | "TEXT" | "COMPOUND_TEXT") => {
            if let Some(text) = data.text() {
                dropped_urls::parse_plain_text(&text, into);
            }
        }
        _ => {}
    }
}

/// Hooks the window's webview. Once per webview, right after it is built.
pub fn install(window: &tauri::WebviewWindow) {
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    let _ = window.with_webview(move |platform| {
        let webview = platform.inner();

        let motion_label = label.clone();
        webview.connect_drag_motion(move |_, ctx, _, _, _| {
            with_drag(&motion_label, |drag| {
                if drag.left || drag.at.is_none() {
                    *drag = Drag {
                        internal: ctx.drag_get_source_widget().is_some(),
                        at: Some(Instant::now()),
                        ..Drag::default()
                    };
                }
            });
            false
        });

        let data_label = label.clone();
        webview.connect_drag_data_received(move |_, ctx, _, _, data, _, _| {
            with_drag(&data_label, |drag| {
                drag.internal |= ctx.drag_get_source_widget().is_some();
                drag.at = Some(Instant::now());
                if !drag.internal {
                    read(data, &mut drag.urls);
                }
            });
        });

        let leave_label = label.clone();
        webview.connect_drag_leave(move |_, _, _| {
            with_drag(&leave_label, |drag| drag.left = true);
        });

        webview.connect_drag_drop(move |_, ctx, _, _, time| {
            let urls = with_drag(&label, |drag| {
                if drag.internal {
                    Vec::new()
                } else {
                    std::mem::take(&mut drag.urls)
                }
            });
            if urls.is_empty() {
                return false;
            }
            ctx.drop_finish(true, time);
            let _ = app.emit(
                EVENT,
                Payload {
                    label: label.clone(),
                    kind: "drop",
                    paths: Vec::new(),
                    failed: Vec::new(),
                    urls,
                },
            );
            true
        });
    });
}
