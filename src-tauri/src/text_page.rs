use std::path::Path;

use ab_glyph::{FontRef, PxScale};
use image::{Rgb, RgbImage};
use imageproc::drawing::{draw_text_mut, text_size};

// The same bundled DejaVu Sans as the .doc card (see doc_card.rs), so the
// page looks the same on every system with nothing to install.
static FONT_BYTES: &[u8] = include_bytes!("../assets/fonts/DejaVuSans.ttf");

/// Portrait page in A4 proportions (1 : √2), its long side matching the
/// 640 px every other stored thumbnail is capped at — so it sits in a tile
/// exactly like a rendered PDF page does.
const PAGE_W: u32 = 453;
const PAGE_H: u32 = 640;
const MARGIN_X: i32 = 34;
const MARGIN_TOP: i32 = 36;
const MARGIN_BOTTOM: i32 = 30;
const FONT_PX: f32 = 15.0;
const LINE_H: i32 = 21;
/// A blank line between paragraphs is shorter than a full text line, the
/// way a word processor's paragraph spacing looks.
const PARAGRAPH_GAP: i32 = 8;

const PAPER: Rgb<u8> = Rgb([250, 250, 247]);
const INK: Rgb<u8> = Rgb([40, 40, 40]);

/// Whether `text_page` can make a preview for this file: the formats
/// `doc_text` reads the text of. PDFs have their own rendered page and
/// legacy `.doc` its card; spreadsheets are not covered by either.
pub(crate) fn supports(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref(),
        Some("docx" | "odt" | "rtf" | "txt")
    )
}

/// Draws the beginning of a document's plain text onto a paper-coloured
/// page and saves it as `dest` (JPEG by its extension). A stand-in for the
/// real page look, which would need a word processor's layout engine: it
/// shows what the document says, not its formatting. Fails on a text with
/// nothing visible in it, so such a file keeps its icon instead of showing
/// a blank sheet.
pub fn render_text_page(text: &str, dest: &Path) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err(crate::i18n::tr("Kein Text für die Vorschau").to_string());
    }
    let font = FontRef::try_from_slice(FONT_BYTES).map_err(|_| crate::i18n::tr("Konnte Schriftart nicht laden.").to_string())?;
    let scale = PxScale::from(FONT_PX);
    let max_width = PAGE_W as i32 - 2 * MARGIN_X;
    let bottom = PAGE_H as i32 - MARGIN_BOTTOM;

    let mut img = RgbImage::from_pixel(PAGE_W, PAGE_H, PAPER);
    let mut y = MARGIN_TOP;
    let mut previous_blank = true; // no gap before the first paragraph
    'paragraphs: for raw in text.lines() {
        let paragraph = clean_line(raw);
        if paragraph.trim().is_empty() {
            if !previous_blank {
                y += PARAGRAPH_GAP;
            }
            previous_blank = true;
            continue;
        }
        previous_blank = false;
        for line in wrap(&paragraph, &font, scale, max_width) {
            if y + LINE_H > bottom {
                break 'paragraphs;
            }
            draw_text_mut(&mut img, INK, MARGIN_X, y, scale, &font, &line);
            y += LINE_H;
        }
    }

    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| crate::trf!("Konnte Vorschau-Ordner nicht anlegen: {e}", e = e))?;
    }
    img.save(dest).map_err(|e| crate::trf!("Konnte Vorschaubild nicht speichern: {e}", e = e))
}

/// Tabs become spaces and control characters go — DejaVu draws those as
/// boxes, which on a small preview reads as garbage.
fn clean_line(raw: &str) -> String {
    raw.chars()
        .map(|c| if c == '\t' { ' ' } else { c })
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim_end()
        .to_string()
}

fn width(font: &FontRef, scale: PxScale, s: &str) -> i32 {
    text_size(scale, font, s).0 as i32
}

/// Greedy word wrap against the rendered width. A single word wider than
/// the line (a URL, a long path) is broken by characters instead of
/// running off the page.
fn wrap(paragraph: &str, font: &FontRef, scale: PxScale, max_width: i32) -> Vec<String> {
    let mut lines = Vec::new();
    let mut current = String::new();
    for word in paragraph.split(' ').filter(|w| !w.is_empty()) {
        // Stop measuring once far more lines exist than fit on the page:
        // a huge one-paragraph .txt must not be wrapped in full.
        if lines.len() > 64 {
            break;
        }
        let candidate = if current.is_empty() { word.to_string() } else { format!("{current} {word}") };
        if width(font, scale, &candidate) <= max_width {
            current = candidate;
            continue;
        }
        if !current.is_empty() {
            lines.push(std::mem::take(&mut current));
        }
        if width(font, scale, word) <= max_width {
            current = word.to_string();
            continue;
        }
        for c in word.chars() {
            let mut next = current.clone();
            next.push(c);
            if !current.is_empty() && width(font, scale, &next) > max_width {
                lines.push(std::mem::take(&mut current));
                current.push(c);
            } else {
                current = next;
            }
        }
    }
    if !current.is_empty() {
        lines.push(current);
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("cronostream-text-page-{}-{name}", uuid::Uuid::new_v4()))
    }

    #[test]
    fn a_text_becomes_a_portrait_page() {
        let dest = scratch("page.jpg");
        render_text_page("Liebe Oma,\n\nvielen Dank für das Paket. Äpfel, Öl, Übermut, Straße.", &dest).unwrap();
        let img = image::open(&dest).unwrap();
        assert_eq!((img.width(), img.height()), (PAGE_W, PAGE_H));
        let _ = std::fs::remove_file(&dest);
    }

    #[test]
    fn an_empty_text_makes_no_page() {
        let dest = scratch("empty.jpg");
        assert!(render_text_page(" \n\t\n", &dest).is_err());
        assert!(!dest.exists());
    }

    #[test]
    fn an_endless_line_is_cut_at_the_page_end() {
        let dest = scratch("long.jpg");
        let text = "Wort ".repeat(200_000) + &"x".repeat(5_000);
        render_text_page(&text, &dest).unwrap();
        let _ = std::fs::remove_file(&dest);
    }

    #[test]
    fn only_the_text_formats_are_supported() {
        assert!(supports(Path::new("/a/Brief.DOCX")));
        assert!(supports(Path::new("/a/notiz.txt")));
        assert!(!supports(Path::new("/a/scan.pdf")));
        assert!(!supports(Path::new("/a/alt.doc")));
        assert!(!supports(Path::new("/a/tabelle.xlsx")));
    }
}
