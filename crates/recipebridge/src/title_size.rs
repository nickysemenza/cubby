//! Unambiguous pack-size extraction from product catalog titles (`worker` feature).
//!
//! Replaces `apps/web/src/server/lib/title-unit-size.ts`, running the regex
//! scan, `parse_amount`, and dual-unit (imperial/metric) equivalence checks
//! natively in Rust without bouncing per-match across WASM.

use std::collections::HashMap;
use std::sync::LazyLock;

use ingredient::unit::MeasureKind;
use regex::bytes::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::WAmount;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WTitleSizeProposal {
    pub amount: WAmount,
    pub token: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WTitleSizeProposals(pub Vec<Option<WTitleSizeProposal>>);

fn ascii_re(pat: &str) -> Regex {
    RegexBuilder::new(pat)
        .unicode(false)
        .build()
        .unwrap_or_else(|_| unreachable!())
}

fn try_ascii_re(pat: &str) -> Regex {
    RegexBuilder::new(pat)
        .unicode(false)
        .build()
        .unwrap_or_else(|_| ascii_re(r"$^"))
}

static PACK_MARKER_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r"(?i)\b(?:pack\s+of\s+\d+|case\s+of\s+\d+|box\s+of\s+\d+|set\s+of\s+\d+|\d+\s*-?\s*(?:pack|pk)s?\b|\d+\s*-?\s*(?:ct|count)\b|\d+\s+snack\s+packs?\b|\d+\s*servings?\b)",
    )
});

/// Matches `N x ` or `N × ` (`\xC3\x97` in UTF-8) immediately before a size token.
static MULTIPLIER_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r"(?i)\d+(?:\.\d+)?\s*(?:x|\xC3\x97)\s*$"));

static COMPATIBILITY_MARKER_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r"(?i)\b(?:fits|compatible\s+with|replacement\s+for)\b"));

static LOAD_RATING_MARKER_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r"(?i)\b(?:capacity|safe\s+working\s+load|working\s+load|load\s+rating|payload|rated\s+(?:for|to|at)|(?:holds?\s+)?up\s+to\s+\d+(?:\.\d+)?)\b",
    )
});

static HIGH_LOAD_HARDGOOD_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r"(?i)\b(?:ladders?|step\s+stools?|casters?)\b"));

static BUCKET_COMPATIBILITY_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r"(?i)\b(?:for|fits?)\s*$"));

static BUCKET_SUFFIX_RE: LazyLock<Regex> = LazyLock::new(|| ascii_re(r"(?i)^\s*\.?\s+bucket\b"));

static BUCKET_ACCESSORY_SUFFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r"(?i)^\s*\.?\s+(?:(?:metal|plastic|steel)\s+)?bucket\s+(?:grid|lid|liner|insert|tool)\b",
    )
});

static VOLUME_CAPACITY_PRODUCT_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(r"(?i)\b(?:shop\s?vac|wet/dry(?:\s+shop)?\s+vacuum|storage\s+tote)\b")
});

static VESSEL_BEFORE_SIZE_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r"(?i)\b(?:(?:insulated\s+)?water\s+bottle|insulated(?:\s+travel)?\s+tumbler(?:\s+with\b[^,]*)?)[,:-]?\s*$",
    )
});

static VESSEL_AFTER_SIZE_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r"(?i)^\s*\.?\s+(?:(?:insulated\s+)?water\s+bottle|insulated(?:\s+travel)?\s+tumbler)\b",
    )
});

const RECIPE_MEASURE_STEMS: &[&str] = &["c", "cup", "q", "tsp", "teaspoon", "tbsp", "tablespoon"];

fn stem_of(alias: &str) -> &str {
    alias.trim_suffix('s')
}

fn is_bare_alias(alias: &str) -> bool {
    stem_of(alias).len() == 1
}

fn escape_for_regex(alias: &str) -> String {
    let mut out = String::with_capacity(alias.len());
    for ch in alias.chars() {
        if matches!(
            ch,
            '.' | '*' | '+' | '?' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn alternation_of(aliases: &[String]) -> String {
    aliases
        .iter()
        .map(|a| escape_for_regex(a))
        .collect::<Vec<_>>()
        .join("|")
}

struct Vocabulary {
    worded: Regex,
    bare: Regex,
    range: Regex,
    alternation: String,
}

static VOCABULARY: LazyLock<Vocabulary> = LazyLock::new(|| {
    let aliases: Vec<String> = crate::conversion::size_unit_aliases()
        .into_iter()
        .filter(|a| a.is_ascii())
        .collect();
    let alternation = alternation_of(&aliases);
    let matched: Vec<String> = aliases
        .into_iter()
        .filter(|a| !RECIPE_MEASURE_STEMS.contains(&stem_of(a)))
        .collect();
    let worded_aliases: Vec<String> = matched
        .iter()
        .filter(|a| !is_bare_alias(a))
        .cloned()
        .collect();
    let bare_aliases: Vec<String> = matched
        .iter()
        .filter(|a| is_bare_alias(a))
        .cloned()
        .collect();

    // Worded aliases may end in punctuation (e.g. `"fl. oz."`), where `\b` would
    // fail at end-of-string or before whitespace. Terminate with `(?:$|\W)` on
    // non-word endings and `\b` on alphabetic endings.
    let worded_pattern = worded_aliases
        .iter()
        .map(|a| {
            let escaped = escape_for_regex(a);
            if a.chars().last().is_some_and(char::is_alphanumeric) {
                format!(r"{escaped}\b")
            } else {
                format!(r"{escaped}(?:$|[^A-Za-z0-9_])")
            }
        })
        .collect::<Vec<_>>()
        .join("|");
    let worded = try_ascii_re(&format!(r"(?i)\b(\d+(?:\.\d+)?)\s*({worded_pattern})"));
    let bare = try_ascii_re(&format!(
        r"\b(\d+(?:\.\d+)?)\s*({})\b",
        alternation_of(&bare_aliases)
    ));
    let range_pattern = matched
        .iter()
        .map(|a| {
            let escaped = escape_for_regex(a);
            if a.chars().last().is_some_and(char::is_alphanumeric) {
                format!(r"{escaped}\b")
            } else {
                format!(r"{escaped}(?:$|[^A-Za-z0-9_])")
            }
        })
        .collect::<Vec<_>>()
        .join("|");
    let number = r"\d+(?:[.,]\d+)?";
    let range = try_ascii_re(&format!(
        r"(?i){number}\s*(?:-|\xE2\x80\x93|\xE2\x88\x92)\s*{number}\s*(?:{range_pattern})"
    ));

    Vocabulary {
        worded,
        bare,
        range,
        alternation,
    }
});

/// Regex alternation source for Postgres `~*` prefiltering; a strict superset
/// of the sizes matched by [`propose_size_from_title`].
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn size_unit_alternation() -> String {
    VOCABULARY.alternation.clone()
}

fn normalize_token(token: &str) -> String {
    let mut out = String::with_capacity(token.len());
    for part in token.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(&part.to_ascii_lowercase());
    }
    out
}

fn is_metric_size_unit(unit: &str) -> bool {
    matches!(unit, "g" | "kg" | "mg" | "ml" | "cl" | "dl" | "l")
}

#[derive(Clone, Copy)]
struct TokenMatch {
    start: usize,
    end: usize,
}

fn find_size_matches(re: &Regex, bytes: &[u8]) -> Vec<TokenMatch> {
    let mut out = Vec::new();
    for m in re.find_iter(bytes) {
        // A candidate cannot start inside a fraction or decimal.
        let prefix = &bytes[..m.start()];
        if matches!(prefix.last(), Some(b'0'..=b'9' | b'/' | b'.'))
            || matches!(prefix, [.., b'0'..=b'9', b','])
        {
            continue;
        }
        if m.end() < bytes.len() && matches!(bytes[m.end()], b'/' | b'0'..=b'9') {
            continue;
        }
        out.push(TokenMatch {
            start: m.start(),
            end: m.end(),
        });
    }
    out
}

struct ParsedSizedMatch {
    span: TokenMatch,
    amount: WAmount,
    kind: MeasureKind,
    base: f64,
}

fn parse_sized_token(name: &str, span: TokenMatch) -> Option<(WAmount, MeasureKind)> {
    let token = &name[span.start..span.end];
    let amount = crate::parse::parse_amount(token).ok()?;
    if !amount.value.is_finite() || amount.value <= 0.0 {
        return None;
    }
    let kind = amount.to_measure().kind();
    if !matches!(kind, MeasureKind::Weight | MeasureKind::Volume) {
        return None;
    }
    Some((
        WAmount {
            value: amount.value,
            unit: amount.unit,
            upper_value: None,
        },
        kind,
    ))
}

fn try_parse_sized_match(name: &str, span: TokenMatch) -> Option<ParsedSizedMatch> {
    let (amount, kind) = parse_sized_token(name, span)?;
    let measure = amount.to_measure();
    // Seed the standard US tsp <-> mL bridge so dual imperial/metric volume
    // labels (e.g. "16.9 fl oz (500 mL)") compare in mL as well as weights in g.
    let seed = [(
        ingredient::unit::Measure::new("tsp", 1.0),
        ingredient::unit::Measure::new("ml", 4.928_921_593_75),
    )];
    let converted = measure.convert_measure_via_mappings(kind.clone(), &seed)?;
    let base = converted.value();
    if !base.is_finite() || base <= 0.0 {
        return None;
    }
    Some(ParsedSizedMatch {
        span,
        amount,
        kind,
        base,
    })
}

fn find_unambiguous_size_match(name: &str) -> Option<TokenMatch> {
    let vocab = &*VOCABULARY;
    let bytes = name.as_bytes();
    if vocab.range.is_match(bytes) {
        return None;
    }

    let mut matches = find_size_matches(&vocab.worded, bytes);
    matches.extend(find_size_matches(&vocab.bare, bytes));
    if matches.is_empty() {
        return None;
    }

    if matches
        .iter()
        .any(|m| MULTIPLIER_PREFIX_RE.is_match(&bytes[..m.start]))
    {
        return None;
    }

    let mut by_norm: HashMap<String, TokenMatch> = HashMap::new();
    let mut distinct: Vec<TokenMatch> = Vec::new();
    for m in matches {
        let key = normalize_token(&name[m.start..m.end]);
        if let std::collections::hash_map::Entry::Vacant(entry) = by_norm.entry(key) {
            entry.insert(m);
            distinct.push(m);
        }
    }
    if distinct.len() == 1 {
        return Some(distinct[0]);
    }
    if distinct.len() == 2 {
        let first = try_parse_sized_match(name, distinct[0])?;
        let second = try_parse_sized_match(name, distinct[1])?;
        if first.kind == second.kind
            && first.amount.unit != second.amount.unit
            && (first.base - second.base).abs() / first.base.max(second.base) <= 0.03
        {
            if is_metric_size_unit(&first.amount.unit) {
                return Some(first.span);
            }
            if is_metric_size_unit(&second.amount.unit) {
                return Some(second.span);
            }
            return Some(first.span);
        }
    }
    None
}

fn has_non_package_context(
    name: &str,
    span: TokenMatch,
    amount: &WAmount,
    kind: &MeasureKind,
) -> bool {
    let bytes = name.as_bytes();
    if LOAD_RATING_MARKER_RE.is_match(bytes) {
        return true;
    }
    if *kind == MeasureKind::Weight
        && amount.unit == "lb"
        && amount.value >= 100.0
        && HIGH_LOAD_HARDGOOD_RE.is_match(bytes)
    {
        return true;
    }
    let before = &bytes[..span.start];
    let after = &bytes[span.end..];
    if VESSEL_BEFORE_SIZE_RE.is_match(before) || VESSEL_AFTER_SIZE_RE.is_match(after) {
        return true;
    }
    *kind == MeasureKind::Volume
        && (VOLUME_CAPACITY_PRODUCT_RE.is_match(bytes)
            || BUCKET_ACCESSORY_SUFFIX_RE.is_match(after)
            || (BUCKET_COMPATIBILITY_PREFIX_RE.is_match(before)
                && BUCKET_SUFFIX_RE.is_match(after)))
}

/// Propose `1 each = <size>` when a catalog product title states a single
/// unambiguous weight or volume size; returns `None` on ambiguity or
/// non-package context (pack counts, load ratings, vessel capacities).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn propose_size_from_title(name: &str) -> Option<WTitleSizeProposal> {
    let bytes = name.as_bytes();
    if PACK_MARKER_RE.is_match(bytes) || COMPATIBILITY_MARKER_RE.is_match(bytes) {
        return None;
    }
    let span = find_unambiguous_size_match(name)?;
    let (amount, kind) = parse_sized_token(name, span)?;
    if has_non_package_context(name, span, &amount, &kind) {
        return None;
    }
    Some(WTitleSizeProposal {
        amount,
        token: name[span.start..span.end].to_owned(),
    })
}

/// Batch [`propose_size_from_title`] across N product titles in one WASM call.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn propose_sizes_from_titles(names: Vec<String>) -> WTitleSizeProposals {
    WTitleSizeProposals(
        names
            .iter()
            .map(|name| propose_size_from_title(name))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_size_declines_fragments_and_ranges_and_prefers_metric_labels() {
        for title in [
            "Synthetic 1,5 kg",
            "Synthetic 6–8 oz",
            "Synthetic 6.5-8.5 oz",
            "Synthetic 6,5–8,5 oz",
        ] {
            assert!(propose_size_from_title(title).is_none(), "{title}");
        }
        assert_eq!(
            propose_size_from_title("Synthetic,5 kg")
                .unwrap()
                .amount
                .value,
            5.0
        );
        assert_eq!(
            propose_size_from_title("Synthetic 2 — 8 oz")
                .unwrap()
                .amount
                .value,
            8.0
        );
        for (label, unit) in [("50 cl", "cl"), ("5 dl", "dl")] {
            let proposal =
                propose_size_from_title(&format!("Synthetic 16.9 fl oz ({label})")).unwrap();
            assert_eq!(proposal.amount.unit, unit);
        }
    }

    #[test]
    fn title_size_core_cases() {
        let p = propose_size_from_title("Bagged Yellow Onions, 32 OZ").unwrap();
        assert_eq!(p.amount.value, 32.0);
        assert_eq!(p.amount.unit, "oz");
        assert_eq!(p.token, "32 OZ");

        assert!(propose_size_from_title("Grapefruit Sparkling Water, 12-pack, 12 fl oz").is_none());
        assert!(propose_size_from_title("Protein Bars, 12 × 1.4 oz").is_none());
        assert!(
            propose_size_from_title(
                "Cat6 Ethernet Bulk Cable - Stranded, 550Mhz, 10G, UTP, CM, 24AWG, Pull Box, 250 Feet, Blue"
            )
            .is_none()
        );
        let curry = propose_size_from_title("S&B Golden Curry Hot - 3.2 Oz (92g)").unwrap();
        assert_eq!(curry.amount.value, 92.0);
        assert_eq!(curry.amount.unit, "g");

        let milk = propose_size_from_title("Whole Milk, 1 gal").unwrap();
        assert_eq!(milk.amount.value, 1.0);
        assert_eq!(milk.amount.unit, "gallon");

        let water = propose_size_from_title("Sparkling Water, 12 fl oz").unwrap();
        assert_eq!(water.amount.value, 12.0);
    }
}
