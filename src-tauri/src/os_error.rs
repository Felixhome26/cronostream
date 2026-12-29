//! What the operating system says when a file cannot be read or written, in
//! words that help: "File name too long (os error 36)" arrives in English
//! on Linux and as a number everywhere. `trf!` runs every value it fills in
//! through `readable`, so the messages of all commands profit.

use std::io::ErrorKind;

/// `text` with a trailing "… (os error N)" put into words. Anything in front
/// of it (a path) stays, and so does an error without a sentence here.
pub fn readable(text: String) -> String {
    let Some(at) = text.rfind(" (os error ") else { return text };
    let code = text[at + " (os error ".len()..].strip_suffix(')').and_then(|code| code.parse().ok());
    let Some(sentence) = code.and_then(sentence) else { return text };
    let start = text[..at].rfind(": ").map_or(0, |colon| colon + 2);
    format!("{}{sentence}", &text[..start])
}

/// The same for an error that is the whole message.
pub fn message(error: std::io::Error) -> String {
    readable(error.to_string())
}

fn sentence(code: i32) -> Option<&'static str> {
    // Not in `ErrorKind`: a file held by another program (Windows), and a
    // drive that was pulled out or fails.
    let (in_use, drive_fails): (&[i32], &[i32]) = if cfg!(windows) { (&[32, 33], &[21, 23, 1117, 1167]) } else { (&[], &[5, 6, 19]) };
    let text = if in_use.contains(&code) {
        "Die Datei wird gerade von einem anderen Programm benutzt"
    } else if drive_fails.contains(&code) {
        "Der Datenträger antwortet nicht oder ist beschädigt"
    } else {
        match std::io::Error::from_raw_os_error(code).kind() {
            ErrorKind::PermissionDenied => "Dafür fehlt die Berechtigung",
            ErrorKind::StorageFull | ErrorKind::QuotaExceeded => "Auf dem Datenträger ist kein Platz mehr frei",
            ErrorKind::InvalidFilename => "Der Name ist zu lang für diesen Datenträger oder enthält unerlaubte Zeichen",
            ErrorKind::ReadOnlyFilesystem => "Der Datenträger ist schreibgeschützt",
            ErrorKind::NotFound => "Datei oder Ordner nicht gefunden",
            ErrorKind::AlreadyExists => "Unter diesem Namen gibt es bereits eine Datei oder einen Ordner",
            ErrorKind::FileTooLarge => "Die Datei ist zu groß für diesen Datenträger",
            ErrorKind::ResourceBusy | ErrorKind::ExecutableFileBusy => "Die Datei wird gerade von einem anderen Programm benutzt",
            ErrorKind::StaleNetworkFileHandle | ErrorKind::NetworkDown | ErrorKind::NetworkUnreachable | ErrorKind::HostUnreachable => {
                "Die Netzwerkverbindung ist unterbrochen"
            }
            _ => return None,
        }
    };
    Some(crate::i18n::tr(text))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn known_errors_are_put_into_words() {
        let raw = |code| std::io::Error::from_raw_os_error(code);
        assert_eq!(message(raw(13)), "Dafür fehlt die Berechtigung");
        assert_eq!(message(raw(28)), "Auf dem Datenträger ist kein Platz mehr frei");
        assert_eq!(
            crate::trf!("Kopieren fehlgeschlagen: {e}", e = format!("/a: b/c.jpg: {}", raw(libc::ENAMETOOLONG))),
            "Kopieren fehlgeschlagen: /a: b/c.jpg: Der Name ist zu lang für diesen Datenträger oder enthält unerlaubte Zeichen"
        );
        assert!(message(raw(libc::ENOTTY)).ends_with(&format!("(os error {})", libc::ENOTTY)));
        assert_eq!(readable("Bericht (os error abc)".into()), "Bericht (os error abc)");
    }
}
