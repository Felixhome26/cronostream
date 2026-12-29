//! Text as searches compare it.

use icu_normalizer::ComposingNormalizerBorrowed;

/// Lower case, with letters and their accents in one piece: a Mac stores
/// "ü" in file names as "u" plus two dots, which a typed "ü" never matches.
pub(crate) fn fold(text: &str) -> String {
    ComposingNormalizerBorrowed::new_nfc().normalize(&text.to_lowercase()).into_owned()
}

#[cfg(test)]
mod tests {
    use super::fold;

    #[test]
    fn both_spellings_of_an_umlaut_are_the_same() {
        assert_eq!(fold("U\u{308}ber den A\u{308}rmelkanal.JPG"), "über den ärmelkanal.jpg");
        assert_eq!(fold("Über"), "über");
        assert_eq!(fold("I\u{307}stanbul"), fold("İstanbul"));
    }
}
