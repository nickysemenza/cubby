//! Money as whole cents: printed USD text, and the decimal numbers an order
//! payload carries.

use crate::text::is_js_space;

/// JavaScript's largest exactly representable integer, 2^53 − 1.
const MAX_SAFE_CENTS: u64 = (1 << 53) - 1;

/// Signed whole cents of one printed USD amount.
///
/// The text is a single token, apart from surrounding whitespace:
/// `$1,234.56`, `$0.99`, `-$5.99` or `$-5.99`. The dollar sign and exactly two
/// decimals are required. The dollars are written either without separators or
/// with every thousands separator in place. Anything else is refused rather
/// than guessed at: a bare number, a second sign, parentheses, a currency code,
/// a range, or an amount too large to hold as an exact integer.
#[must_use]
pub fn parse_usd(text: &str) -> Option<i64> {
    let token = text.trim_matches(is_js_space);
    let (leading, token) = strip_minus(token);
    let (trailing, token) = strip_minus(token.strip_prefix('$')?);
    if leading && trailing {
        return None;
    }
    let (dollars, cents) = token.split_once('.')?;
    let dollars = match dollars.split_once(',') {
        None => digits(dollars, 1..=usize::MAX)?,
        Some((head, groups)) => groups
            .split(',')
            .try_fold(digits(head, 1..=3)?, |value, group| {
                value.checked_mul(1000)?.checked_add(digits(group, 3..=3)?)
            })?,
    };
    let amount = dollars
        .checked_mul(100)?
        .checked_add(digits(cents, 2..=2)?)?;
    if amount > MAX_SAFE_CENTS {
        return None;
    }
    let amount = i64::try_from(amount).ok()?;
    Some(if leading || trailing { -amount } else { amount })
}

fn strip_minus(token: &str) -> (bool, &str) {
    token
        .strip_prefix('-')
        .map_or((false, token), |rest| (true, rest))
}

/// A run of ASCII digits whose length is within `length`, as a number.
fn digits(text: &str, length: std::ops::RangeInclusive<usize>) -> Option<u64> {
    if !length.contains(&text.len()) {
        return None;
    }
    text.bytes().try_fold(0u64, |value, byte| {
        if !byte.is_ascii_digit() {
            return None;
        }
        value.checked_mul(10)?.checked_add(u64::from(byte - b'0'))
    })
}

/// `Math.round`: halves round toward positive infinity. Rust's `f64::round`
/// rounds them away from zero.
fn js_round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// The cents of a payload amount, when it is a whole number of cents.
///
/// A payload carries dollars as a JSON number, so `26.47` arrives as the
/// nearest double. This is the intake's rule, evaluated as JavaScript does:
/// `round(value × 100)` within `1e-6` of `value × 100`. The result stays an
/// `f64` so sums of it are the same doubles the JavaScript callers add.
#[must_use]
pub fn whole_cents(value: f64) -> Option<f64> {
    let scaled = value * 100.0;
    let cents = js_round(scaled);
    ((cents - scaled).abs() < 1e-6).then_some(cents)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_halves_as_javascript_does() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(-2.51), -3.0);
        assert_eq!(js_round(0.499_999_999_999_999_94), 0.0);
        assert_eq!(js_round(1e300), 1e300);
    }

    #[test]
    fn reads_payload_amounts_as_whole_cents() {
        assert_eq!(whole_cents(26.47), Some(2647.0));
        assert_eq!(whole_cents(-5.99), Some(-599.0));
        assert_eq!(whole_cents(0.0), Some(0.0));
        // 0.07 × 100 is 7.000000000000001 in binary floating point.
        assert_eq!(whole_cents(0.07), Some(7.0));
        assert_eq!(whole_cents(1.005), None);
        assert_eq!(whole_cents(10.001), None);
        assert_eq!(whole_cents(f64::MAX), None);
        assert_eq!(whole_cents(f64::NAN), None);
        assert_eq!(whole_cents(f64::INFINITY), None);
    }

    #[test]
    fn refuses_amounts_too_large_to_be_exact() {
        assert_eq!(
            parse_usd("$90,071,992,547,409.91"),
            Some(9_007_199_254_740_991)
        );
        assert_eq!(parse_usd("$90,071,992,547,409.92"), None);
        assert_eq!(parse_usd("$99999999999999999999999999.00"), None);
    }
}
