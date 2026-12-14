//! JavaScript string, number and JSON semantics the extension's code relies
//! on, so the Rust port reads and writes exactly what it did.

use serde_json::Value;

/// JavaScript's `\s` (WhiteSpace and LineTerminator), as a regex class body.
pub const WS: &str = r"\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}";

/// JavaScript's `.`: anything but a line terminator.
pub const DOT: &str = r"[^\n\r\u{2028}\u{2029}]";

/// Whether `c` is JavaScript whitespace (`\s`, and what `trim()` removes).
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `value.trim()`.
pub fn trim(value: &str) -> &str {
    value.trim_matches(is_space)
}

/// `value.replace(/\s+/gu, " ").trim()`.
pub fn collapse(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut space = false;
    for c in value.chars() {
        if is_space(c) {
            space = true;
        } else {
            if space && !out.is_empty() {
                out.push(' ');
            }
            space = false;
            out.push(c);
        }
    }
    out
}

/// `value.length`: UTF-16 code units.
pub fn len16(value: &str) -> usize {
    value.chars().map(char::len_utf16).sum()
}

/// `value.slice(0, max)`: the first `max` UTF-16 code units. A surrogate
/// pair straddling the cut is dropped whole (JavaScript would keep half).
pub fn slice16(value: &str, max: usize) -> String {
    let mut units = 0;
    let mut end = value.len();
    for (index, c) in value.char_indices() {
        units += c.len_utf16();
        if units > max {
            end = index;
            break;
        }
    }
    value[..end].to_owned()
}

/// `String(number)` (and `JSON.stringify` of a finite number).
pub fn number_string(value: f64) -> String {
    if !value.is_finite() {
        return if value.is_nan() {
            "NaN".to_owned()
        } else if value > 0.0 {
            "Infinity".to_owned()
        } else {
            "-Infinity".to_owned()
        };
    }
    if value == 0.0 {
        return "0".to_owned();
    }
    let magnitude = value.abs();
    if (1e-6..1e21).contains(&magnitude) {
        // Rust's shortest round-trip digits, never in exponent form here.
        return format!("{value}");
    }
    // `1e+21`, `1.5e-7`: Rust's `{:e}` minus the explicit `+`.
    let formatted = format!("{value:e}");
    match formatted.split_once('e') {
        Some((mantissa, exponent)) if !exponent.starts_with('-') => {
            format!("{mantissa}e+{exponent}")
        }
        _ => formatted,
    }
}

/// `Number(value)` for a JSON value.
pub fn to_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(flag) => f64::from(u8::from(*flag)),
        Value::Number(number) => number.as_f64().unwrap_or(f64::NAN),
        Value::String(text) => string_to_number(text),
        Value::Array(items) => match items.as_slice() {
            [] => 0.0,
            [only] => match only {
                Value::Null => 0.0,
                Value::Object(_) => f64::NAN,
                Value::String(text) => string_to_number(text),
                other => string_to_number(&to_js_string(other)),
            },
            _ => f64::NAN,
        },
        Value::Object(_) => f64::NAN,
    }
}

/// `String(value)` for the primitives and arrays `Number()` reads.
fn to_js_string(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number_string(number.as_f64().unwrap_or(f64::NAN)),
        Value::String(text) => text.clone(),
        Value::Array(items) => items.iter().map(to_js_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

/// JavaScript's StringToNumber: trimmed, empty is 0, decimal, `Infinity`, or
/// a `0x`/`0o`/`0b` integer; anything else is NaN.
pub fn string_to_number(text: &str) -> f64 {
    let text = trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits
                .chars()
                .filter_map(|c| c.to_digit(radix))
                .fold(0.0, |acc, digit| acc * f64::from(radix) + f64::from(digit));
        }
    }
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    if unsigned == "Infinity" {
        return if text.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        };
    }
    // StrDecimalLiteral: digits, an optional fraction, an optional exponent.
    let bytes = unsigned.as_bytes();
    let mut index = 0;
    let digits = |index: &mut usize| {
        let start = *index;
        while *index < bytes.len() && bytes[*index].is_ascii_digit() {
            *index += 1;
        }
        *index - start
    };
    let whole = digits(&mut index);
    let mut fraction = 0;
    if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        fraction = digits(&mut index);
    }
    if whole == 0 && fraction == 0 {
        return f64::NAN;
    }
    if index < bytes.len() && (bytes[index] == b'e' || bytes[index] == b'E') {
        index += 1;
        if index < bytes.len() && (bytes[index] == b'+' || bytes[index] == b'-') {
            index += 1;
        }
        if digits(&mut index) == 0 {
            return f64::NAN;
        }
    }
    if index != bytes.len() {
        return f64::NAN;
    }
    text.parse::<f64>().unwrap_or(f64::NAN)
}

/// `JSON.stringify(value)`: compact, JavaScript number format, object keys in
/// their stored order.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write_json(value, &mut out);
    out
}

fn write_json(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.is_finite() => out.push_str(&number_string(float)),
            _ => out.push_str("null"),
        },
        Value::String(text) => write_string(text, out),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_json(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (index, (key, item)) in map.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_string(key, out);
                out.push(':');
                write_json(item, out);
            }
            out.push('}');
        }
    }
}

/// A JSON string as `JSON.stringify` escapes it (serde_json's escaping is the
/// same set: `"`, `\`, and C0 controls with lowercase `\u00xx`).
pub fn write_string(text: &str, out: &mut String) {
    match serde_json::to_string(text) {
        Ok(quoted) => out.push_str(&quoted),
        Err(_) => out.push_str("\"\""),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers_print_like_javascript() {
        assert_eq!(number_string(12.0), "12");
        assert_eq!(number_string(-0.0), "0");
        assert_eq!(number_string(12.5), "12.5");
        assert_eq!(number_string(0.1 + 0.2), "0.30000000000000004");
        assert_eq!(number_string(1e21), "1e+21");
        assert_eq!(number_string(1.5e-7), "1.5e-7");
        assert_eq!(number_string(0.000_001), "0.000001");
        assert_eq!(number_string(123_456_789_012.0), "123456789012");
    }

    #[test]
    fn number_coercion_matches_javascript() {
        assert_eq!(to_number(&json!(null)), 0.0);
        assert_eq!(to_number(&json!("")), 0.0);
        assert_eq!(to_number(&json!(" 12.50 ")), 12.5);
        assert_eq!(to_number(&json!("0x1F")), 31.0);
        assert_eq!(to_number(&json!(true)), 1.0);
        assert_eq!(to_number(&json!([])), 0.0);
        assert_eq!(to_number(&json!(["7"])), 7.0);
        assert!(to_number(&json!([1, 2])).is_nan());
        assert!(to_number(&json!({})).is_nan());
        assert!(to_number(&json!("12 USD")).is_nan());
        assert!(to_number(&json!("1e")).is_nan());
        assert_eq!(to_number(&json!("-Infinity")), f64::NEG_INFINITY);
        assert_eq!(to_number(&json!(".5")), 0.5);
    }

    #[test]
    fn strings_collapse_trim_and_slice_like_javascript() {
        assert_eq!(collapse("\u{FEFF} a \n\t b\u{3000}"), "a b");
        assert_eq!(trim("\u{A0}x\u{2028}"), "x");
        assert_eq!(len16("a😀"), 3);
        assert_eq!(slice16("ab😀c", 3), "ab");
        assert_eq!(slice16("abc", 10), "abc");
    }

    #[test]
    fn stringify_matches_json_stringify() {
        let value = json!({"b": [1.0, 2.5, null, "x\"\n"], "a": true});
        assert_eq!(stringify(&value), r#"{"b":[1,2.5,null,"x\"\n"],"a":true}"#);
    }
}
