//! Value display formats shared by web (wasm) and native (UniFFI): fixed en-US
//! shapes, independent of any device locale and free of `Intl`/`NumberFormatter`.
//!
//! Pinned by `packages/schemas/golden-vectors/display-format.json`, which the
//! tests below read directly (its amounts render through
//! [`crate::format_amount_labeled`]); the web and Swift suites read the same file
//! as binding checks. Plain dates are Gregorian calendar components, with no
//! timezone conversion; timestamps stay platform code.

use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::{WEstimateCoverage, WMeasureEstimate, WUnavailableReason};

/// Which rounding convention a compact nutrition figure uses.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
#[serde(rename_all = "lowercase")]
pub enum WCompactUnit {
    /// A whole number, halves rounding up.
    Kcal,
    /// One decimal, halves rounding up, a trailing `.0` dropped.
    Macro,
}

/// Insert thousands separators into a plain decimal string (`-1234.5` ->
/// `-1,234.5`). Input is Rust `Display` output, which never uses an exponent.
fn group_thousands(plain: &str) -> String {
    let (sign, rest) = plain
        .strip_prefix('-')
        .map_or(("", plain), |rest| ("-", rest));
    let (int, frac) = rest
        .split_once('.')
        .map_or((rest, None), |(i, f)| (i, Some(f)));
    let mut out = String::with_capacity(plain.len() + int.len() / 3);
    out.push_str(sign);
    for (index, digit) in int.chars().enumerate() {
        if index > 0 && (int.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    if let Some(frac) = frac {
        out.push('.');
        out.push_str(frac);
    }
    out
}

/// Round the shortest round-trip decimal of `abs` (what a person reads, so
/// `1.005` is `1.005` and rounds up) half away from zero to `max` places.
/// Returns the integer and fraction digit strings.
fn round_half_away(abs: f64, max: usize) -> (String, String) {
    let text = abs.to_string();
    let (int, frac) = text.split_once('.').unwrap_or((&text, ""));
    if frac.len() <= max {
        return (int.to_string(), frac.to_string());
    }
    let round_up = frac.as_bytes()[max] >= b'5';
    let mut digits: Vec<u8> = int.bytes().chain(frac.bytes().take(max)).collect();
    if round_up {
        let mut index = digits.len();
        loop {
            if index == 0 {
                digits.insert(0, b'1');
                break;
            }
            index -= 1;
            if digits[index] == b'9' {
                digits[index] = b'0';
            } else {
                digits[index] += 1;
                break;
            }
        }
    }
    let split = digits.len() - max;
    let mut int_digits = String::from_utf8_lossy_owned(digits);
    let frac_digits = int_digits.split_off(split);
    (int_digits, frac_digits)
}

/// Typographic minus sign (U+2212) for negative display figures.
const MINUS: &str = "\u{2212}";

/// USD text: grouping, `min..=max` fraction digits (half away from zero), a
/// leading `−` (U+2212) for a negative value (`−$5.00`; the sign is never spelled `+`).
/// Nonzero amounts below display precision use a signed threshold; only exact
/// zero prints as zero. Non-finite values print as `$NaN` / `$∞`. Callers pass
/// `Intl`'s USD defaults (2 and 2) unless a surface needs other precision.
pub fn format_currency(value: f64, min_fraction_digits: u32, max_fraction_digits: u32) -> String {
    if value.is_nan() {
        return "$NaN".to_string();
    }
    let sign = if value.is_sign_negative() && value != 0.0 {
        MINUS
    } else {
        ""
    };
    if value.is_infinite() {
        return format!("{sign}$∞");
    }
    let quantum = 10_f64.powf(-f64::from(max_fraction_digits));
    if value != 0.0 && value.abs() < quantum {
        let threshold = if max_fraction_digits == 0 {
            "1".to_string()
        } else {
            format!("0.{}1", "0".repeat(max_fraction_digits as usize - 1))
        };
        return format!("{sign}<${threshold}");
    }
    let min = min_fraction_digits.min(max_fraction_digits) as usize;
    let (int, mut frac) = round_half_away(value.abs(), max_fraction_digits as usize);
    while frac.len() > min && frac.ends_with('0') {
        frac.pop();
    }
    while frac.len() < min {
        frac.push('0');
    }
    let is_zero = int.bytes().chain(frac.bytes()).all(|digit| digit == b'0');
    let sign = if is_zero { "" } else { sign };
    let int = group_thousands(&int);
    if frac.is_empty() {
        format!("{sign}${int}")
    } else {
        format!("{sign}${int}.{frac}")
    }
}

/// Money as people read it: USD to the cent, except a whole-dollar amount
/// drops its `.00` (`$2,270`, `−$5`, `$0`) while `$2,270.50` keeps its cents.
/// Every standalone figure uses this; only columns aligned by digit ask
/// [`format_currency`] for fixed cents.
pub fn format_money(value: f64) -> String {
    let text = format_currency(value, 2, 2);
    match text.strip_suffix(".00") {
        Some(whole) => whole.to_string(),
        None => text,
    }
}

/// The fewest decimals, at most two, that keep `value` within half a percent:
/// `7.174` -> `7.2`, `3.254` -> `3.25`, `33.814` -> `33.8`, `1.25` -> `1.25`.
/// No grouping, like every other amount. A nonzero value too small for two
/// decimals prints as a `<0.01` threshold rather than a false zero.
pub(crate) fn format_short_decimal(value: f64) -> String {
    const TOLERANCE: f64 = 0.005;
    if !value.is_finite() {
        return format_number(value);
    }
    let abs = value.abs();
    let (places, rounded) = (0..=2_i32)
        .map(|places| {
            let scale = 10_f64.powi(places);
            (places, (abs * scale).round() / scale)
        })
        .find(|(places, rounded)| *places == 2 || (rounded - abs).abs() <= abs * TOLERANCE)
        .unwrap_or((2, abs));
    if rounded == 0.0 {
        return if abs == 0.0 { "0" } else { "<0.01" }.to_string();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let text = format!("{rounded:.*}", places as usize);
    let text = if text.contains('.') {
        text.trim_end_matches('0').trim_end_matches('.')
    } else {
        &text
    };
    format!("{sign}{text}")
}

/// A bare numeric field: the shortest round-trip decimal, no grouping and no
/// rounding (`0.1` -> `0.1`, `1234567` -> `1234567`, `-0` -> `0`).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn format_number(value: f64) -> String {
    if value.is_nan() {
        "NaN".to_string()
    } else if value.is_infinite() {
        if value < 0.0 { "-Infinity" } else { "Infinity" }.to_string()
    } else if value == 0.0 {
        "0".to_string()
    } else {
        value.to_string()
    }
}

/// A grouped count, rounded half away from zero, with no trailing zeroes.
pub fn format_count(value: f64, max_fraction_digits: u32) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value.is_infinite() {
        return if value < 0.0 {
            format!("{MINUS}∞")
        } else {
            "∞".to_string()
        };
    }
    let (int, mut frac) = round_half_away(value.abs(), max_fraction_digits as usize);
    while frac.ends_with('0') {
        frac.pop();
    }
    let sign = if value < 0.0 && int.bytes().chain(frac.bytes()).any(|digit| digit != b'0') {
        MINUS
    } else {
        ""
    };
    let int = group_thousands(&int);
    if frac.is_empty() {
        format!("{sign}{int}")
    } else {
        format!("{sign}{int}.{frac}")
    }
}

/// Missing or empty text uses the declared label, otherwise `—` in a list or
/// `Not recorded` in detail. Nonempty text (including `0` and `No`) is evidence.
pub fn format_text(value: Option<String>, empty_label: Option<String>, detail: bool) -> String {
    value.filter(|value| !value.is_empty()).unwrap_or_else(|| {
        empty_label.unwrap_or_else(|| if detail { "Not recorded" } else { "—" }.to_string())
    })
}

/// A real Gregorian `YYYY-MM-DD` day as `MMM d, yyyy`. Invalid inputs stay
/// visible unchanged. Calendar components need no timezone database.
pub fn format_plain_date(value: &str) -> String {
    let bytes = value.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
    {
        return value.to_string();
    }
    let component = |start: usize, end: usize| {
        bytes[start..end]
            .iter()
            .fold(0_u32, |number, digit| number * 10 + u32::from(digit - b'0'))
    };
    let year = component(0, 4);
    let month = component(5, 7);
    let day = component(8, 10);
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days = match month {
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => 0,
    };
    if year == 0 || day == 0 || day > days {
        return value.to_string();
    }
    let name = match month {
        1 => "Jan",
        2 => "Feb",
        3 => "Mar",
        4 => "Apr",
        5 => "May",
        6 => "Jun",
        7 => "Jul",
        8 => "Aug",
        9 => "Sep",
        10 => "Oct",
        11 => "Nov",
        12 => "Dec",
        _ => return value.to_string(),
    };
    format!("{name} {day}, {year}")
}

fn compact_number_text(value: f64, unit: WCompactUnit) -> String {
    let rounded = match unit {
        WCompactUnit::Kcal => (value + 0.5).floor(),
        // `value + EPSILON` nudges a binary-just-below half (12.25 is exact, 1.005 is not)
        // over the line, matching the web's `roundTo(value, 1)`.
        WCompactUnit::Macro => ((value + f64::EPSILON) * 10.0 + 0.5).floor() / 10.0,
    };
    group_thousands(&format_number(rounded))
}

/// A figure or a range joined with an en dash. A spread that is immaterial at
/// display precision (both ends render the same text, e.g. `420.2–420.4 kcal`)
/// shows `≈420` instead of printing `420–420`.
fn range_text(lower: f64, upper: Option<f64>, text: impl Fn(f64) -> String) -> String {
    let lower_text = text(lower);
    match upper.map(&text) {
        Some(upper_text) if upper_text != lower_text => format!("{lower_text}–{upper_text}"),
        Some(_) if upper.is_some_and(|high| high > lower) => format!("≈{lower_text}"),
        _ => lower_text,
    }
}

/// One compact nutrition figure or range (see [`range_text`]).
fn compact_range_text(lower: f64, upper: Option<f64>, unit: WCompactUnit) -> String {
    range_text(lower, upper, |value| compact_number_text(value, unit))
}

fn append_alternative_gap(text: &mut String, coverage: &WEstimateCoverage) {
    if let (Some(known), Some(total)) = (coverage.alternatives_covered, coverage.alternatives_total)
        && known < total
    {
        let label = if known == 1 { "proxy" } else { "coverage" };
        text.push_str(&format!(" · {label} {known}/{total}"));
    }
}

/// The one-line macro/cost cell: a partial estimate ends in `+`, and anything
/// unavailable or pending is `—`.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn format_compact_estimate(estimate: WMeasureEstimate, unit: WCompactUnit) -> String {
    match estimate {
        WMeasureEstimate::Complete {
            lower,
            upper,
            coverage,
        } => {
            let mut text = compact_range_text(lower, upper, unit);
            append_alternative_gap(&mut text, &coverage);
            text
        }
        WMeasureEstimate::Partial {
            lower,
            upper,
            coverage,
        } => {
            let mut text = format!("{}+", compact_range_text(lower, upper, unit));
            append_alternative_gap(&mut text, &coverage);
            text
        }
        WMeasureEstimate::Unavailable { .. } | WMeasureEstimate::Pending { .. } => "—".to_string(),
    }
}

/// Which number rule a long-form estimate label uses.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
#[serde(rename_all = "lowercase")]
pub enum WEstimateMeasure {
    /// USD with cents.
    Cost,
    /// A whole number, grouped.
    Kcal,
    /// One decimal, grouped, a trailing `.0` dropped.
    Macro,
    /// A fraction printed as a one-decimal percent (`0.333` -> `33.3%`).
    Share,
}

fn measure_number_text(value: f64, measure: WEstimateMeasure) -> String {
    match measure {
        WEstimateMeasure::Cost => format_money(value),
        WEstimateMeasure::Kcal => compact_number_text(value, WCompactUnit::Kcal),
        WEstimateMeasure::Macro => compact_number_text(value, WCompactUnit::Macro),
        WEstimateMeasure::Share => compact_number_text(value * 100.0, WCompactUnit::Macro),
    }
}

/// The long form of an estimate for detail pages and labels: the figure or
/// range (see [`range_text`]), then `unit` once (`1,500–2,250 kcal`), then the
/// confidence language
/// (` known · partial`, ` · includes inferred zero`). Pending is `Pending`,
/// not-applicable `N/A`, and anything else unavailable `—`.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn format_estimate(
    estimate: WMeasureEstimate,
    measure: WEstimateMeasure,
    unit: Option<String>,
) -> String {
    let (lower, upper, coverage, partial) = match estimate {
        WMeasureEstimate::Pending { .. } => return "Pending".to_string(),
        WMeasureEstimate::Unavailable {
            reason: WUnavailableReason::NotApplicable,
            ..
        } => return "N/A".to_string(),
        WMeasureEstimate::Unavailable { .. } => return "—".to_string(),
        WMeasureEstimate::Complete {
            lower,
            upper,
            coverage,
        } => (lower, upper, coverage, false),
        WMeasureEstimate::Partial {
            lower,
            upper,
            coverage,
        } => (lower, upper, coverage, true),
    };
    let mut text = range_text(lower, upper, |value| measure_number_text(value, measure));
    if measure == WEstimateMeasure::Share {
        text.push('%');
    }
    if let Some(unit) = unit.filter(|unit| !unit.is_empty()) {
        text.push(' ');
        text.push_str(&unit);
    }
    if partial {
        text.push_str(" known · partial");
    }
    append_alternative_gap(&mut text, &coverage);
    if coverage.inferred_zero > 0 {
        text.push_str(" · includes inferred zero");
    }
    text
}

/// A bare calorie figure: whole, grouped, `kcal` (`1,234 kcal`).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn format_kcal(value: f64) -> String {
    format!("{} kcal", compact_number_text(value, WCompactUnit::Kcal))
}

/// Two USD values joined by an en dash (`$2–$3.50`); a missing upper, or
/// one that rounds to the same cents, prints once.
pub fn format_currency_range(lower: f64, upper: Option<f64>) -> String {
    range_text(lower, upper, format_money)
}

/// ISO-4217 minor-unit exponents for currencies that are not two-decimal.
/// HUF and TWD are listed as zero-decimal because card networks and receipts
/// settle them in whole units. Every other code defaults to two decimals.
pub fn currency_minor_digits(code: &str) -> u8 {
    match code.trim().to_ascii_uppercase().as_str() {
        "BIF" | "CLP" | "DJF" | "GNF" | "HUF" | "ISK" | "JPY" | "KMF" | "KRW" | "PYG" | "RWF"
        | "TWD" | "UGX" | "UYI" | "VND" | "VUV" | "XAF" | "XOF" | "XPF" => 0,
        "BHD" | "IQD" | "JOD" | "KWD" | "LYD" | "OMR" | "TND" => 3,
        _ => 2,
    }
}

fn currency_prefix(code: &str) -> Option<&'static str> {
    match code {
        "AUD" => Some("A$"),
        "CAD" => Some("CA$"),
        "CHF" => Some("CHF "),
        "CNY" => Some("CN¥"),
        "EUR" => Some("€"),
        "GBP" => Some("£"),
        "HKD" => Some("HK$"),
        "INR" => Some("₹"),
        "JPY" => Some("¥"),
        "KRW" => Some("₩"),
        "MXN" => Some("MX$"),
        "NZD" => Some("NZ$"),
        "USD" => Some("$"),
        _ => None,
    }
}

/// Source-currency minor units as display text with the currency's exact
/// decimals: `€563.50`, `¥1,000`, `-£4.20`, `12.345 KWD`. A whole amount drops
/// its zero fraction (`€563`, `15 SGD`), as USD money does.
pub fn format_source_money(minor: i64, currency: &str) -> String {
    let code = currency.trim().to_ascii_uppercase();
    let digits = usize::from(currency_minor_digits(&code));
    let sign = if minor < 0 { "-" } else { "" };
    let abs = minor.unsigned_abs();
    let raw = abs.to_string();
    let padded = if raw.len() <= digits {
        format!("{}{raw}", "0".repeat(digits + 1 - raw.len()))
    } else {
        raw
    };
    let split = padded.len() - digits;
    let whole = group_thousands(&padded[..split]);
    let fraction = &padded[split..];
    let amount = if digits == 0 || fraction.bytes().all(|b| b == b'0') {
        whole
    } else {
        format!("{whole}.{fraction}")
    };
    match currency_prefix(&code) {
        Some(prefix) => format!("{sign}{prefix}{amount}"),
        None => format!("{sign}{amount} {code}"),
    }
}

/// One FX rate (quote units per one source unit) as reader-facing text. A rate
/// below 0.1 reads inverted (`1 USD = 148.5 JPY`, 4 significant figures with
/// thousands grouping); otherwise it reads forward to four decimals
/// (`1 EUR = 1.1627 USD`). Non-positive or non-finite rates return empty string.
pub fn format_fx_rate(rate: f64, source_currency: &str, quote_currency: &str) -> String {
    if !rate.is_finite() || rate <= 0.0 {
        return String::new();
    }
    let source = source_currency.trim().to_ascii_uppercase();
    let quote = quote_currency.trim().to_ascii_uppercase();
    if rate >= 0.1 {
        let (int, mut frac) = round_half_away(rate, 4);
        while frac.len() < 4 {
            frac.push('0');
        }
        return format!("1 {source} = {int}.{frac} {quote}");
    }
    let inverse = 1.0 / rate;
    if !inverse.is_finite() {
        return String::new();
    }
    let integer_digits = inverse.log10().floor() as i32 + 1;
    let decimals = usize::try_from((4 - integer_digits).max(0)).unwrap_or(0);
    let (int, frac) = round_half_away(inverse, decimals);
    let trimmed = frac.trim_end_matches('0');
    let grouped = group_thousands(&int);
    let amount = if trimmed.is_empty() {
        grouped
    } else {
        format!("{grouped}.{trimmed}")
    };
    format!("1 {quote} = {amount} {source}")
}

/// Micro-dollars as the machinery panel's cost: `"$0"`, `"$0.004"`, `"$1.20"`.
/// Uses exact integer micro-dollar arithmetic (half away from zero) so web and
/// Apple agree on every sub-dollar half-way boundary and negative value.
pub fn format_machinery_cost(micros: i64) -> String {
    if micros == 0 {
        return "$0".to_string();
    }
    let sign = if micros < 0 { "-" } else { "" };
    let abs = micros.unsigned_abs();
    if abs >= 1_000_000 {
        let cents = (abs + 5_000) / 10_000;
        let whole = cents / 100;
        let frac = cents % 100;
        return format!("{sign}${whole}.{frac:02}");
    }
    // Two significant decimal digits below $1.00, rounded half away from zero.
    let step: u64 = if abs >= 100_000 {
        10_000
    } else if abs >= 10_000 {
        1_000
    } else if abs >= 1_000 {
        100
    } else if abs >= 100 {
        10
    } else {
        1
    };
    let rounded = if step > 1 {
        ((abs + step / 2) / step) * step
    } else {
        abs
    };
    if rounded >= 1_000_000 {
        return format!("{sign}$1");
    }
    let frac = format!("{rounded:06}");
    let trimmed = frac.trim_end_matches('0');
    format!("{sign}$0.{trimmed}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct ValueVector {
        value: f64,
        out: String,
    }

    #[derive(Deserialize)]
    struct EstimateVector {
        unit: WCompactUnit,
        estimate: WMeasureEstimate,
        out: String,
    }

    #[derive(Deserialize)]
    struct LabelVector {
        measure: WEstimateMeasure,
        unit: Option<String>,
        estimate: WMeasureEstimate,
        out: String,
    }

    #[derive(Deserialize)]
    struct RangeVector {
        lower: f64,
        upper: Option<f64>,
        out: String,
    }

    #[derive(Deserialize)]
    struct AmountVector {
        unit: String,
        value: f64,
        upper: Option<f64>,
        out: String,
    }

    #[derive(Deserialize)]
    struct DateVector {
        #[serde(rename = "in")]
        input: String,
        out: String,
    }

    #[derive(Deserialize)]
    struct TextVector {
        value: Option<String>,
        #[serde(rename = "emptyLabel")]
        empty_label: Option<String>,
        detail: bool,
        out: String,
    }

    #[derive(Deserialize)]
    struct CountVector {
        value: f64,
        decimals: u32,
        out: String,
    }

    #[derive(Deserialize)]
    struct SourceMoneyVector {
        minor: i64,
        currency: String,
        #[serde(rename = "minorDigits")]
        minor_digits: u8,
        out: String,
    }

    #[derive(Deserialize)]
    struct FxRateVector {
        rate: f64,
        source: String,
        quote: String,
        out: String,
    }

    #[derive(Deserialize)]
    struct MachineryCostVector {
        micros: i64,
        out: String,
    }

    #[derive(Deserialize)]
    struct Vectors {
        currency: Vec<ValueVector>,
        #[serde(rename = "signedCurrency")]
        signed_currency: Vec<ValueVector>,
        money: Vec<ValueVector>,
        number: Vec<ValueVector>,
        #[serde(rename = "plainDate")]
        plain_date: Vec<DateVector>,
        text: Vec<TextVector>,
        count: Vec<CountVector>,
        #[serde(rename = "compactEstimate")]
        compact_estimate: Vec<EstimateVector>,
        estimate: Vec<LabelVector>,
        kcal: Vec<ValueVector>,
        #[serde(rename = "currencyRange")]
        currency_range: Vec<RangeVector>,
        amount: Vec<AmountVector>,
        quantity: Vec<AmountVector>,
        #[serde(rename = "sourceMoney")]
        source_money: Vec<SourceMoneyVector>,
        #[serde(rename = "fxRate")]
        fx_rate: Vec<FxRateVector>,
        #[serde(rename = "machineryCost")]
        machinery_cost: Vec<MachineryCostVector>,
    }

    fn vectors() -> Vectors {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/schemas/golden-vectors/display-format.json"
        );
        let text = std::fs::read_to_string(path).unwrap();
        serde_json::from_str(&text).unwrap()
    }

    #[test]
    fn currency_matches_the_shared_vectors() {
        for v in vectors()
            .currency
            .into_iter()
            .chain(vectors().signed_currency)
        {
            assert_eq!(format_currency(v.value, 2, 2), v.out, "value {}", v.value);
        }
    }

    #[test]
    fn money_matches_the_shared_vectors() {
        for v in vectors().money {
            assert_eq!(format_money(v.value), v.out, "value {}", v.value);
        }
    }

    #[test]
    fn number_matches_the_shared_vectors() {
        for v in vectors().number {
            assert_eq!(format_number(v.value), v.out, "value {}", v.value);
        }
    }

    #[test]
    fn plain_date_matches_the_shared_vectors() {
        for v in vectors().plain_date {
            assert_eq!(format_plain_date(&v.input), v.out, "input {}", v.input);
        }
    }

    #[test]
    fn text_matches_the_shared_vectors() {
        for v in vectors().text {
            assert_eq!(format_text(v.value, v.empty_label, v.detail), v.out);
        }
    }

    #[test]
    fn count_matches_the_shared_vectors() {
        for v in vectors().count {
            assert_eq!(format_count(v.value, v.decimals), v.out);
        }
    }

    #[test]
    fn compact_estimate_matches_the_shared_vectors() {
        for v in vectors().compact_estimate {
            let label = format!("{:?}", v.estimate);
            assert_eq!(
                format_compact_estimate(v.estimate, v.unit),
                v.out,
                "{label}"
            );
        }
    }

    #[test]
    fn estimate_label_matches_the_shared_vectors() {
        for v in vectors().estimate {
            let label = format!("{:?}", v.estimate);
            assert_eq!(
                format_estimate(v.estimate, v.measure, v.unit),
                v.out,
                "{label}"
            );
        }
    }

    #[test]
    fn kcal_matches_the_shared_vectors() {
        for v in vectors().kcal {
            assert_eq!(format_kcal(v.value), v.out, "value {}", v.value);
        }
    }

    #[test]
    fn currency_range_matches_the_shared_vectors() {
        for v in vectors().currency_range {
            assert_eq!(format_currency_range(v.lower, v.upper), v.out);
        }
    }

    #[test]
    fn amount_matches_the_shared_vectors() {
        for v in vectors().amount {
            let label = format!("{:?} {} {:?}", v.unit, v.value, v.upper);
            let amount = crate::WAmount {
                unit: v.unit,
                value: v.value,
                upper_value: v.upper,
            };
            assert_eq!(crate::format_amount_labeled(amount), v.out, "{label}");
        }
    }

    #[test]
    fn quantity_matches_the_shared_vectors() {
        for v in vectors().quantity {
            let label = format!("{:?} {}", v.unit, v.value);
            assert_eq!(
                crate::parse::format_display_quantity(v.value, v.unit),
                v.out,
                "{label}"
            );
        }
    }

    #[test]
    fn source_money_matches_the_shared_vectors() {
        for v in vectors().source_money {
            assert_eq!(
                currency_minor_digits(&v.currency),
                v.minor_digits,
                "minorDigits {}",
                v.currency
            );
            assert_eq!(
                format_source_money(v.minor, &v.currency),
                v.out,
                "minor {} {}",
                v.minor,
                v.currency
            );
        }
    }

    #[test]
    fn fx_rate_matches_the_shared_vectors() {
        for v in vectors().fx_rate {
            assert_eq!(
                format_fx_rate(v.rate, &v.source, &v.quote),
                v.out,
                "rate {} {}/{}",
                v.rate,
                v.source,
                v.quote
            );
        }
    }

    #[test]
    fn machinery_cost_matches_the_shared_vectors() {
        for v in vectors().machinery_cost {
            assert_eq!(
                format_machinery_cost(v.micros),
                v.out,
                "micros {}",
                v.micros
            );
        }
    }

    #[test]
    fn currency_honours_custom_fraction_digits() {
        // Sub-cent AI usage costs ask for more precision; whole-dollar surfaces for none.
        assert_eq!(format_currency(0.00123, 2, 4), "$0.0012");
        assert_eq!(format_currency(0.5, 2, 4), "$0.50");
        assert_eq!(format_currency(1234.567, 0, 0), "$1,235");
        assert_eq!(format_currency(999.999, 2, 2), "$1,000.00");
        assert_eq!(format_currency(f64::NAN, 2, 2), "$NaN");
    }

    #[test]
    fn nonzero_money_never_displays_as_zero() {
        assert_eq!(format_currency(0.004, 2, 2), "<$0.01");
        assert_eq!(format_currency(-0.004, 2, 2), "−<$0.01");
        assert_eq!(format_currency(0.00000001, 4, 6), "<$0.000001");
        assert_eq!(format_currency(-0.00000001, 4, 6), "−<$0.000001");
        assert_eq!(format_currency(f64::MIN_POSITIVE, 2, 2), "<$0.01");
        assert_eq!(format_currency(0.25, 0, 0), "<$1");
        assert_eq!(format_currency(-0.0, 2, 2), "$0.00");
    }

    #[test]
    fn plain_number_never_uses_an_exponent() {
        assert_eq!(format_number(-0.0), "0");
        assert_eq!(format_number(1e21), "1000000000000000000000");
    }
}
