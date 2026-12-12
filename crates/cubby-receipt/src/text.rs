//! JavaScript's text rules, where the extension's page functions and the
//! intake schema apply them and Rust's own differ.

/// `String.prototype.trim`'s whitespace: Rust's `char::is_whitespace` omits
/// U+FEFF and includes U+0085.
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}'..='\u{d}'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

/// How an `/iu` pattern of ASCII letters sees a character: ASCII case folds,
/// and so do the two non-ASCII characters whose simple case folding is an
/// ASCII letter (long s and the Kelvin sign).
fn fold(c: char) -> char {
    match c {
        '\u{17f}' => 's',
        '\u{212a}' => 'k',
        _ => c.to_ascii_lowercase(),
    }
}

/// A label folded for case-insensitive matching against lowercase patterns.
pub fn folded(label: &str) -> String {
    label.chars().map(fold).collect()
}

/// Whether `folded` holds `word` between `\b` boundaries.
pub fn has_word(folded: &str, word: &str) -> bool {
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    folded.match_indices(word).any(|(start, found)| {
        let before = folded[..start].chars().next_back();
        let after = folded[start + found.len()..].chars().next();
        !before.is_some_and(is_word) && !after.is_some_and(is_word)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_the_characters_an_iu_pattern_folds() {
        assert_eq!(folded("Gift Card \u{17f}hop \u{212a}"), "gift card shop k");
        assert_eq!(folded("É"), "É");
    }

    #[test]
    fn matches_whole_words_only() {
        assert!(has_word("late payment fee", "payment"));
        assert!(has_word("payment", "payment"));
        assert!(has_word("pre-payment.", "payment"));
        assert!(!has_word("repayment", "payment"));
        assert!(!has_word("payments", "payment"));
        assert!(!has_word("payment_plan", "payment"));
    }

    #[test]
    fn trims_what_javascript_trims() {
        assert!(is_js_space('\u{feff}'));
        assert!(is_js_space('\u{a0}'));
        assert!(!is_js_space('\u{85}'));
    }
}
