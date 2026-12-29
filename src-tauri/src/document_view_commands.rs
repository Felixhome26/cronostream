//! The in-app document view: a PDF's pages drawn by PDFium (see
//! `pdf_preview`), so a PDF reads in the detail viewer itself instead of
//! only in the system's PDF program.

use std::path::PathBuf;

use rusqlite::params;
use tauri::{AppHandle, Manager};

use crate::state::AppStateHandle;

/// Narrowest and widest page rendition served. The upper bound covers the
/// freed full-screen view on a 4K display without letting a stray request
/// ask PDFium for a gigapixel bitmap.
const MIN_PAGE_WIDTH: u32 = 200;
const MAX_PAGE_WIDTH: u32 = 3200;

/// The stored file of a live PDF entry of the open stream. Only PDFs: the
/// commands below hand any other path to nobody.
fn stored_pdf(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let state = app.state::<AppStateHandle>();
    let guard = state.lock().map_err(|e| e.to_string())?;
    let current = guard.current_project.as_ref().ok_or(crate::i18n::no_stream_open())?;
    crate::privacy::ensure_visible(current, id)?;
    let stored: String = current
        .conn
        .query_row(
            "SELECT stored_path FROM items WHERE id = ?1 AND removed_at IS NULL AND file_type = 'document'",
            params![id],
            |r| r.get(0),
        )
        .map_err(|e| crate::trf!("Eintrag nicht gefunden: {e}", e = e))?;
    let stored = PathBuf::from(stored);
    if !crate::items::is_pdf(&stored) {
        return Err(crate::i18n::tr("Kein PDF").to_string());
    }
    Ok(stored)
}

/// Page sizes in PDF points, `[width, height]` per page. Fails for a PDF
/// PDFium can't open (damaged, password-protected) — the viewer then falls
/// back to "In Standard-App öffnen".
#[tauri::command]
pub async fn get_pdf_page_sizes(app: AppHandle, id: String) -> Result<Vec<[f32; 2]>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let stored = stored_pdf(&app, &id)?;
        crate::safe_io::catch_panic(|| crate::pdf_preview::page_sizes(&stored))
            .map(|sizes| sizes.into_iter().map(|(w, h)| [w, h]).collect())
    })
    .await
    .map_err(|e| crate::trf!("Hintergrund-Aufgabe fehlgeschlagen: {e}", e = e))?
}

/// One page (0-based) as JPEG bytes, `width` pixels wide (clamped).
#[tauri::command]
pub async fn render_pdf_page(app: AppHandle, id: String, page: u16, width: u32) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let stored = stored_pdf(&app, &id)?;
        let width = width.clamp(MIN_PAGE_WIDTH, MAX_PAGE_WIDTH) as i32;
        let bytes = crate::preview::with_full_preview_slot(|| {
            crate::safe_io::catch_panic(|| crate::pdf_preview::render_page_jpeg(&stored, i32::from(page), width))
        })?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| crate::trf!("Hintergrund-Aufgabe fehlgeschlagen: {e}", e = e))?
}
