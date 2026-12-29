//! PDF previews and text through PDFium — Chrome's PDF engine, BSD/Apache
//! licensed — loaded from the shared library that ships with the app
//! (`scripts/fetch-pdfium.mjs` puts it into `src-tauri/pdfium/`, Tauri
//! bundles that folder as a resource). It replaced the Poppler tools
//! (`pdftoppm`/`pdftotext`), whose GPL doesn't fit a commercial app and
//! which Windows and macOS don't have anyway.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use pdfium_render::prelude::*;

/// Set at startup to the bundled resource folder (see `lib.rs`), so the
/// library is found wherever the installer put the app.
static LIBRARY_DIR: OnceLock<PathBuf> = OnceLock::new();
static PDFIUM: OnceLock<Pdfium> = OnceLock::new();
static BINDING: Mutex<()> = Mutex::new(());

pub fn set_library_dir(dir: PathBuf) {
    let _ = LIBRARY_DIR.set(dir);
}

/// Where to look for the library, in order: the bundled resource folder,
/// the checkout's `src-tauri/pdfium/` (dev runs and the maintenance
/// binaries in `src/bin`), next to the executable.
fn candidate_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = LIBRARY_DIR.get().cloned().into_iter().collect();
    dirs.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("pdfium"));
    if let Some(exe_dir) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf)) {
        dirs.push(exe_dir.join("pdfium"));
        dirs.push(exe_dir);
    }
    dirs
}

/// The process-wide PDFium instance. PDFium can only be initialized once
/// per process, hence one shared instance (the crate's `thread_safe`
/// feature serializes access to it). A failed load is not cached, so a
/// library that turns up later is still picked up.
fn pdfium() -> Result<&'static Pdfium, String> {
    if let Some(pdfium) = PDFIUM.get() {
        return Ok(pdfium);
    }
    let _guard = BINDING.lock().map_err(|_| crate::i18n::tr("PDF-Bibliothek ist in einem ungültigen Zustand.").to_string())?;
    if let Some(pdfium) = PDFIUM.get() {
        return Ok(pdfium);
    }

    let bindings = candidate_dirs()
        .into_iter()
        .map(|dir| Pdfium::pdfium_platform_library_name_at_path(&dir))
        .filter(|path| path.is_file())
        .find_map(|path| Pdfium::bind_to_library(&path).ok())
        .or_else(|| Pdfium::bind_to_system_library().ok())
        .ok_or(crate::i18n::tr("Die PDF-Bibliothek (PDFium) wurde nicht gefunden."))?;

    Ok(PDFIUM.get_or_init(|| Pdfium::new(bindings)))
}

fn cannot_open(error: PdfiumError) -> String {
    let reason = match error {
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::PasswordError) => {
            crate::i18n::tr("Das PDF ist mit einem Passwort geschützt").to_string()
        }
        PdfiumError::PdfiumLibraryInternalError(_) => crate::i18n::tr("Das PDF ist beschädigt oder keine gültige PDF-Datei").to_string(),
        other => other.to_string(),
    };
    crate::trf!("PDF konnte nicht geöffnet werden: {e}", e = reason)
}

/// Renders the first page of a PDF to a JPEG whose longer side is 640 px.
/// `dest_without_ext` is the desired output path *without* an extension;
/// the file written is `{dest_without_ext}.jpg`, whose full path is
/// returned.
pub fn render_first_page(source: &Path, dest_without_ext: &Path) -> Result<PathBuf, String> {
    if let Some(parent) = dest_without_ext.parent() {
        std::fs::create_dir_all(parent).map_err(|e| crate::trf!("Konnte Vorschau-Ordner nicht anlegen: {e}", e = e))?;
    }

    let document = pdfium()?
        .load_pdf_from_file(source, None)
        .map_err(cannot_open)?;
    let page = document.pages().first().map_err(|e| crate::trf!("PDF hat keine Seite: {e}", e = e))?;
    let config = PdfRenderConfig::new().set_target_width(640).set_maximum_height(640);
    let image = page
        .render_with_config(&config)
        .and_then(|bitmap| bitmap.as_image())
        .map_err(|e| crate::trf!("Konnte keine PDF-Vorschau erzeugen: {e}", e = e))?;

    let produced = dest_without_ext.with_extension("jpg");
    // JPEG has no alpha channel; PDFium renders onto white already.
    image
        .into_rgb8()
        .save_with_format(&produced, image::ImageFormat::Jpeg)
        .map_err(|e| crate::trf!("Konnte PDF-Vorschau nicht speichern: {e}", e = e))?;
    Ok(produced)
}

/// Extracts the plain text content of a PDF, page by page.
pub fn extract_text(source: &Path) -> Result<String, String> {
    let document = pdfium()?
        .load_pdf_from_file(source, None)
        .map_err(cannot_open)?;
    let pages: Vec<String> = document
        .pages()
        .iter()
        .filter_map(|page| page.text().ok().map(|text| text.all()))
        .collect();
    Ok(pages.join("\n\n").trim().to_string())
}

/// Every page's size in PDF points (width, height), in order — enough for
/// the viewer to lay out the whole document before any page is drawn.
pub fn page_sizes(source: &Path) -> Result<Vec<(f32, f32)>, String> {
    let document = pdfium()?
        .load_pdf_from_file(source, None)
        .map_err(cannot_open)?;
    Ok(document
        .pages()
        .iter()
        .map(|page| (page.width().value, page.height().value))
        .collect())
}

/// Renders one page (0-based) `target_width` pixels wide and returns it as
/// JPEG bytes — the in-app document view draws each page this way, lazily,
/// as it scrolls into sight.
pub fn render_page_jpeg(source: &Path, index: i32, target_width: i32) -> Result<Vec<u8>, String> {
    let document = pdfium()?
        .load_pdf_from_file(source, None)
        .map_err(cannot_open)?;
    let page = document.pages().get(index).map_err(|e| crate::trf!("PDF hat keine Seite: {e}", e = e))?;
    // A very tall page (a receipt roll) must not turn into a bitmap of
    // hundreds of megapixels: its height is capped at three widths' worth.
    let config = PdfRenderConfig::new()
        .set_target_width(target_width)
        .set_maximum_height(target_width.saturating_mul(3));
    let image = page
        .render_with_config(&config)
        .and_then(|bitmap| bitmap.as_image())
        .map_err(|e| crate::trf!("Konnte keine PDF-Vorschau erzeugen: {e}", e = e))?;
    let mut bytes = Vec::new();
    image
        .into_rgb8()
        .write_to(&mut std::io::Cursor::new(&mut bytes), image::ImageFormat::Jpeg)
        .map_err(|e| crate::trf!("Konnte PDF-Vorschau nicht speichern: {e}", e = e))?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One page, 300 × 200 points, with a black box and a line of text.
    fn small_pdf() -> Vec<u8> {
        let content = "0 0 0 rg 200 20 80 80 re f BT /F 24 Tf 20 150 Td (Gr\\374\\337e aus Bonn) Tj ET";
        let objects = [
            "<</Type/Catalog/Pages 2 0 R>>".to_string(),
            "<</Type/Pages/Kids[3 0 R]/Count 1>>".to_string(),
            "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F 5 0 R>>>>>>".to_string(),
            format!("<</Length {}>>stream\n{content}\nendstream", content.len()),
            "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>".to_string(),
        ];
        let mut pdf = "%PDF-1.4\n".to_string();
        let mut offsets = Vec::new();
        for (i, object) in objects.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.push_str(&format!("{} 0 obj{object}endobj\n", i + 1));
        }
        let xref = pdf.len();
        pdf.push_str("xref\n0 6\n0000000000 65535 f \n");
        for offset in offsets {
            pdf.push_str(&format!("{offset:010} 00000 n \n"));
        }
        pdf.push_str(&format!("trailer<</Size 6/Root 1 0 R>>\nstartxref\n{xref}\n%%EOF"));
        pdf.into_bytes()
    }

    /// Guards the pairing of `pdfium-render` and the PDFium version that
    /// scripts/fetch-pdfium.mjs fetches.
    #[test]
    fn the_bundled_library_reads_and_draws_a_page() {
        if !candidate_dirs().iter().any(|dir| Pdfium::pdfium_platform_library_name_at_path(dir).is_file()) {
            eprintln!("skipped: no PDFium library, run scripts/fetch-pdfium.mjs");
            return;
        }
        let dir = std::env::temp_dir().join(format!("cronostream-pdf-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let source = dir.join("a.pdf");
        std::fs::write(&source, small_pdf()).unwrap();

        assert_eq!(extract_text(&source).unwrap(), "Grüße aus Bonn");
        assert_eq!(page_sizes(&source).unwrap(), [(300.0, 200.0)]);
        let page = image::load_from_memory(&render_page_jpeg(&source, 0, 600).unwrap()).unwrap().into_luma8();
        assert_eq!(page.dimensions(), (600, 400));
        assert!(page.get_pixel(480, 280).0[0] < 20, "box");
        assert!(page.get_pixel(100, 300).0[0] > 235, "paper");
        assert!(render_first_page(&source, &dir.join("thumb")).unwrap().is_file());

        std::fs::write(&source, b"%PDF-1.4 kaputt").unwrap();
        assert!(extract_text(&source).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
