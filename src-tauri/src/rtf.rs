//! Own RTF reader for the two jobs the app needs from RTF: recovering the
//! HTML that Outlook wraps into a `.msg` file's RTF body, and turning an RTF
//! document (a `.rtf` file or an RTF-only mail) into plain text.
//!
//! Replaces two crate functions that both got real files wrong:
//! - `msg_parser::Outlook::html_from_rtf` looks for `{\*\htmltag ` with a
//!   space after it, but Outlook writes the tag number straight after the
//!   word (`{\*\htmltag19 <html>}`), so it never found a single tag and
//!   returned the leftovers instead: the font table (`Arial;Courier
//!   New;Symbol;…`) plus a `*` for every skipped group, which the viewer
//!   then showed as the mail's text.
//! - `rtf_parser`'s `get_text` let the font table leak the same way for
//!   font entries with nested groups or extra control words.
//!
//! Both jobs share one tokenizer. Groups whose content is not text
//! (font/colour tables, pictures, `{\*\…}` destinations, …) are skipped;
//! `\'hh` and raw high bytes are decoded as Windows-1252, the code page
//! Outlook and Word use for western text (`\uN` covers everything else).
//! HTML recovery follows Microsoft's description of the format
//! ([MS-OXRTFEX]): the HTML is the content of the `{\*\htmltagN …}` groups
//! plus the text outside them, except where `\htmlrtf` marks text that only
//! exists for RTF readers.

use crate::email::windows1252_char;

/// The HTML Outlook encapsulated in an RTF body (`\fromhtml1`), or `None`
/// when the RTF was not generated from HTML.
pub fn html_from_rtf(rtf: &[u8]) -> Option<String> {
    let (html, from_html) = convert(rtf, Mode::Html);
    from_html.then_some(html)
}

/// Plain text of an RTF document, with paragraphs as line breaks.
pub fn text_from_rtf(rtf: &[u8]) -> String {
    let (text, _) = convert(rtf, Mode::Text);
    let lines: Vec<&str> = text.lines().map(str::trim_end).collect();
    lines.join("\n").trim().to_string()
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Html,
    Text,
}

/// Per-group state; `{` saves a copy, `}` restores it.
#[derive(Clone, Copy)]
struct Group {
    /// Inside a destination whose content is not document text.
    skip: bool,
    /// Inside `{\*\htmltagN …}` (HTML mode only).
    html_tag: bool,
    /// `\htmlrtf` is on: RTF-only text the HTML must not contain.
    htmlrtf: bool,
    /// `\ucN`: how many fallback characters follow each `\uN`.
    uc: usize,
}

/// Destinations whose content is never document text. Groups starting with
/// `\*` are skipped as well unless the word is known (see `convert`).
const SKIPPED_DESTINATIONS: &[&str] = &[
    "fonttbl",
    "colortbl",
    "stylesheet",
    "info",
    "pict",
    "object",
    "objdata",
    "nonshppict",
    "fldinst",
    "filetbl",
    "listtable",
    "listoverridetable",
    "revtbl",
    "rsidtbl",
    "header",
    "headerl",
    "headerr",
    "headerf",
    "footer",
    "footerl",
    "footerr",
    "footerf",
    "footnote",
    "xmlnstbl",
    "themedata",
    "colorschememapping",
    "latentstyles",
    "datastore",
];

fn convert(rtf: &[u8], mode: Mode) -> (String, bool) {
    let mut out = String::with_capacity(rtf.len() / 2);
    let mut from_html = false;
    let mut stack: Vec<Group> = Vec::new();
    let mut state = Group { skip: false, html_tag: false, htmlrtf: false, uc: 1 };
    // `\*` seen: the next control word names an optional destination.
    let mut star = false;
    // A control word directly after `{` may open a destination.
    let mut group_start = false;
    // Fallback characters still to drop after a `\uN`.
    let mut pending_skip = 0usize;

    let emits = |state: &Group| {
        !state.skip
            && match mode {
                Mode::Html => state.html_tag || !state.htmlrtf,
                Mode::Text => true,
            }
    };

    let len = rtf.len();
    let mut i = 0;
    while i < len {
        let b = rtf[i];
        match b {
            b'{' => {
                stack.push(state);
                group_start = true;
                star = false;
                pending_skip = 0;
                i += 1;
            }
            b'}' => {
                if let Some(saved) = stack.pop() {
                    state = saved;
                }
                group_start = false;
                star = false;
                pending_skip = 0;
                i += 1;
            }
            b'\\' if i + 1 < len && rtf[i + 1].is_ascii_alphabetic() => {
                // Control word: letters, optional signed number, optional
                // single space delimiter.
                let start = i + 1;
                let mut j = start;
                while j < len && rtf[j].is_ascii_alphabetic() {
                    j += 1;
                }
                let word = std::str::from_utf8(&rtf[start..j]).unwrap_or("");
                let num_start = j;
                if j < len && rtf[j] == b'-' {
                    j += 1;
                }
                while j < len && rtf[j].is_ascii_digit() {
                    j += 1;
                }
                let param: Option<i32> = if j > num_start { std::str::from_utf8(&rtf[num_start..j]).ok().and_then(|s| s.parse().ok()) } else { None };
                if j < len && rtf[j] == b' ' {
                    j += 1;
                }
                i = j;

                if word == "bin" {
                    // Binary data of `param` bytes follows; never text.
                    i = (i + param.unwrap_or(0).max(0) as usize).min(len);
                    group_start = false;
                    star = false;
                    continue;
                }
                if pending_skip > 0 {
                    pending_skip -= 1;
                    group_start = false;
                    star = false;
                    continue;
                }

                let opens_destination = group_start || star;
                if opens_destination {
                    if mode == Mode::Html && star && word == "htmltag" {
                        state.html_tag = true;
                    } else if star || SKIPPED_DESTINATIONS.contains(&word) {
                        state.skip = true;
                    }
                }
                group_start = false;
                star = false;

                match word {
                    "fromhtml" => from_html = param.unwrap_or(1) != 0,
                    "htmlrtf" => state.htmlrtf = param.unwrap_or(1) != 0,
                    "uc" => state.uc = param.unwrap_or(1).max(0) as usize,
                    "u" => {
                        if let Some(n) = param {
                            let code = if n < 0 { n + 65536 } else { n } as u32;
                            if emits(&state) {
                                out.push(char::from_u32(code).unwrap_or(char::REPLACEMENT_CHARACTER));
                            }
                            pending_skip = state.uc;
                        }
                    }
                    _ => {
                        if emits(&state) {
                            if let Some(s) = control_word_text(word, mode) {
                                out.push_str(s);
                            }
                        }
                    }
                }
            }
            b'\\' if i + 1 < len => {
                // Control symbol.
                let symbol = rtf[i + 1];
                i += 2;
                if symbol == b'*' {
                    star = true;
                    continue;
                }
                group_start = false;
                star = false;
                let text: Option<char> = match symbol {
                    b'\'' => {
                        let hex = rtf.get(i..i + 2).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok());
                        if hex.is_some() {
                            i += 2;
                        }
                        hex.map(windows1252_char)
                    }
                    b'\\' | b'{' | b'}' => Some(symbol as char),
                    b'~' => Some('\u{a0}'),
                    b'_' => Some('-'),
                    b'\r' | b'\n' => {
                        if pending_skip == 0 && emits(&state) {
                            out.push_str(line_break(mode));
                        }
                        None
                    }
                    _ => None,
                };
                if pending_skip > 0 {
                    pending_skip -= 1;
                    continue;
                }
                if let Some(c) = text {
                    if emits(&state) {
                        out.push(c);
                    }
                }
            }
            b'\r' | b'\n' => {
                // Line breaks in the RTF source carry no meaning.
                i += 1;
            }
            _ => {
                group_start = false;
                star = false;
                i += 1;
                if pending_skip > 0 {
                    pending_skip -= 1;
                    continue;
                }
                if emits(&state) {
                    out.push(windows1252_char(b));
                }
            }
        }
    }
    (out, from_html)
}

fn line_break(mode: Mode) -> &'static str {
    match mode {
        Mode::Html => "\r\n",
        Mode::Text => "\n",
    }
}

/// Text a control word stands for, if any.
fn control_word_text(word: &str, mode: Mode) -> Option<&'static str> {
    Some(match word {
        "par" | "line" | "sect" | "page" | "row" => line_break(mode),
        "tab" | "cell" => "\t",
        "emdash" => "\u{2014}",
        "endash" => "\u{2013}",
        "bullet" => "\u{2022}",
        "lquote" => "\u{2018}",
        "rquote" => "\u{2019}",
        "ldblquote" => "\u{201c}",
        "rdblquote" => "\u{201d}",
        "emspace" | "enspace" | "qmspace" => " ",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovers_outlook_html_with_numbered_tags() {
        let rtf = br#"{\rtf1\ansi\ansicpg1252\fromhtml1 \deff0{\fonttbl
{\f0\fswiss\fcharset0 Arial;}
{\f1\fmodern Courier New;}}
{\colortbl\red0\green0\blue0;}
\uc1\pard\plain\deftab360 \f0\fs24
{\*\htmltag19 <html>}
{\*\htmltag50 <body>}\htmlrtf \lang1031 \htmlrtf0
{\*\htmltag64 <p class=MsoNormal>}\htmlrtf {\htmlrtf0 Sehr geehrter Herr M\'fcller,
{\*\htmltag84 &amp;}\htmlrtf &\htmlrtf0  Gr\'fc\'dfe \'80
{\*\htmltag72 </p>}\htmlrtf\par}\htmlrtf0
{\*\htmltag58 </body>}}"#;
        let html = html_from_rtf(rtf).unwrap();
        assert!(!html.contains("Arial"), "{html}");
        assert!(!html.contains('*'), "{html}");
        assert!(html.contains("<p class=MsoNormal>Sehr geehrter Herr Müller,"), "{html}");
        assert!(html.contains("&amp; Grüße €"), "{html}");
        assert!(html.contains("</body>"), "{html}");
    }

    #[test]
    fn no_html_without_fromhtml() {
        assert_eq!(html_from_rtf(br#"{\rtf1\ansi Hallo\par}"#), None);
    }

    #[test]
    fn text_skips_tables_and_decodes() {
        let rtf = br#"{\rtf1\ansi\ansicpg1252\deff0{\fonttbl{\f0\fswiss\fcharset0 Arial{\*\panose 020b0604020202020204};}{\f1 Symbol;}}{\colortbl;\red0\green0\blue0;}{\*\generator Riched20;}\pard\f0 Hallo in {\b fett}.\par Zweite Zeile mit \u8364?Euro und \'e4.\par}"#;
        assert_eq!(text_from_rtf(rtf), "Hallo in fett.\nZweite Zeile mit €Euro und ä.");
    }
}
