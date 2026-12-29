/// Text as searches compare it: lower case, letters and accents in one piece
/// (macOS stores "ü" in file names as "u" plus two dots). The counterpart to
/// `search_text.rs`.
export function foldForSearch(text: string): string {
  return text.toLowerCase().normalize("NFC");
}

/// Whether a file name could not be read as text. The backend replaces what
/// it cannot read, so the path no longer names the file.
export function hasUnreadableName(name: string): boolean {
  return name.includes("\uFFFD");
}
