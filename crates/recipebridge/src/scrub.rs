//! Linear-time credential and diagnostic secret scrubber shared by Worker WASM
//! (`packages/worker-tracing/src/scrub-error-message.ts`) and Apple native
//! (`cubby-ffi` / `DiagnosticScrubber.swift`).
//!
//! Uses Rust's `regex` engine (finite-automata, guaranteed O(n) with zero
//! backtracking) plus explicit linear scans — never lookbehind or catastrophic
//! quantifiers.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::bytes::{Captures, Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

/// Maximum bytes scanned by Apple's `scrub_diagnostic_text` (matches
/// `DiagnosticScrubber.patternInputLimit` / CUBBY-APPLE-AF).
pub const DIAGNOSTIC_PATTERN_INPUT_LIMIT: usize = 16_384;
const DIAGNOSTIC_EMBEDDED_DEPTH_LIMIT: usize = 2;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WUrlParts {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fragment: Option<String>,
}

fn ascii_re(pat: &str) -> Regex {
    RegexBuilder::new(pat)
        .unicode(false)
        .build()
        .unwrap_or_else(|_| unreachable!())
}

static CREDENTIAL_PROPERTY_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r"(?i)^(?:password|passwd|secret|client[_-]?secret|code[_-]?verifier|(?:[A-Za-z0-9_-]*[_-])?api[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|authorization|(?:set-)?cookie|set-auth-token)$",
    )
});

static ANY_VALUE_LABEL_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r"(?i)^(?:pass(?:word|wd)|(?:[A-Za-z0-9_-]*[_-])?api[_-]?key|client[_-]?secret|code[_-]?verifier)$",
    )
});

static PAGINATION_TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r"(?i)^[A-Za-z0-9_-]*(?:page|next|prev|previous|continuation|pagination|sync|cursor)[_-]?token$",
    )
});

static SECRET_QUERY_PARAM_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r"(?i)^(?:key|sig|(?:[A-Za-z0-9_.-]*[_-])?(?:api_?key|token|secret|password|passwd|signature|credential|cookie))$",
    )
});

static OAUTH_CALLBACK_PATH_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r"/o?auth/callback(?:/[A-Za-z0-9_-]+)?/?$"));

static AUTH_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r#"(?i)(^|[\s"'{,])(authorization["']?\s*:\s*["']?)(?:[A-Za-z0-9-]+\s+[^\s"']+|[\w.+/=~-]{16,})[^\r\n"']*"#,
    )
});

/// Matches `X-Authorization: Bearer …` / `Proxy-Authorization: Bearer …` in Apple diagnostics
/// (including CLI preserve mode where short bearer tokens still must be redacted).
static APPLE_AUTH_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(r#"(?im)(\bauthorization\s*:\s*)(?:Bearer|Token|OAuth|Negotiate)\s+[^\s;,"']+"#)
});

static QUERY_FRAGMENT_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r#"(?i)([?&])([A-Za-z0-9_.-]+)=[^\s&#"'<>]*"#));

static APPLE_QUERY_FIELD_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r#"[?&][^=&\s"'<>#{}]+=[^&#\s"'<>{}]*"#));

static COOKIE_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(r#"(?i)(^|[\s"'{,])((?:set-)?cookie["']?\s*:\s*["']?)[^\s=;"']+=[^\r\n"']*"#)
});

static URL_USERINFO_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r"(?i)([a-z][a-z0-9+.-]{0,30}://)[^\s/@]+:[^\s/@]+@"));

static BEARER_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r"(?i)\b(Bearer)\s+[A-Za-z0-9_.+/=-]{16,}"));

static SHORT_BEARER_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r#"(?i)\b(Bearer\s+)[^\s,;"'<>]+"#));

static BASIC_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r"(?i)\b(Basic)\s+([A-Za-z0-9+/]{4,}={0,2})"));

static VENDOR_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r"\b(?:sk-(?:[A-Za-z0-9]{20,}|(?:ant|proj)-[A-Za-z0-9_-]{20,})|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{35}|xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+)",
    )
});

static LABELLED_HEAD_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r#"(?i)(password|passwd|secret|client[_-]?secret|code[_-]?verifier|(?:[A-Za-z0-9_-]*[_-])?api[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|authorization|(?:set-)?cookie|set-auth-token)(["']?[ \t]*([:=])[ \t]*)"#,
    )
});

static LABELLED_HEAD_MULTILINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r#"(?i)(password|passwd|secret|client[_-]?secret|code[_-]?verifier|(?:[A-Za-z0-9_-]*[_-])?api[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|authorization|(?:set-)?cookie|set-auth-token)(["']?\s*([:=])\s*)"#,
    )
});

static REQUEST_BODY_LINE_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r"(?im)\b(request\s+(?:body|payload)\s*[:=]\s*)[^\r\n]+"));

static UNPRESERVED_EXTRA_RE: LazyLock<Regex> = LazyLock::new(|| {
    ascii_re(
        r#"(?im)\b((?:x[-_])?api[-_]?key|(?:access|refresh|id|session)[-_]?token|client[-_]?secret|code[-_]?verifier|set-auth-token)([ \t]*[:=][ \t]*)[^\s,;}&"'<>]+"#,
    )
});

static ECHOED_FIELD_LABEL_RE: LazyLock<Regex> =
    LazyLock::new(|| ascii_re(r#"(?i)\b(?:input|payload)["']?[ \t]*[:=]\s*"#));

fn is_word_or_hyphen(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_url_scheme_pre_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-'
}

fn is_value_char(b: u8) -> bool {
    !b.is_ascii_whitespace() && !matches!(b, b',' | b';' | b'}' | b'&' | b'"' | b'\'' | b'<' | b'>')
}

fn percent_decode_lossy(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn normalized_path(path: &str) -> String {
    let decoded = percent_decode_lossy(path).to_ascii_lowercase();
    let mut segments: Vec<&str> = Vec::new();
    for seg in decoded.split('/') {
        if seg == "." {
            continue;
        }
        if seg == ".." {
            segments.pop();
        } else {
            segments.push(seg);
        }
    }
    segments.join("/")
}

fn query_name(raw: &str) -> String {
    percent_decode_lossy(raw).to_ascii_lowercase()
}

fn is_oauth_query(names: &HashSet<String>, path: &str, fragment: bool) -> bool {
    const STATE_MARKERS: [&str; 4] = ["error", "iss", "session_state", "code_challenge"];
    const CODE_MARKERS: [&str; 2] = ["iss", "session_state"];
    let has_any = |markers: &[&str]| markers.iter().any(|m| names.contains(*m));
    OAUTH_CALLBACK_PATH_RE.is_match(normalized_path(path).as_bytes())
        || (!fragment && names.contains("code") && names.contains("state"))
        || (names.contains("state") && has_any(&STATE_MARKERS))
        || (names.contains("code") && has_any(&CODE_MARKERS))
}

pub fn is_credential_query_name(raw_name: &str, oauth: bool) -> bool {
    let name = query_name(raw_name);
    if PAGINATION_TOKEN_RE.is_match(name.as_bytes()) {
        return false;
    }
    SECRET_QUERY_PARAM_RE.is_match(name.as_bytes())
        || CREDENTIAL_PROPERTY_RE.is_match(name.as_bytes())
        || (oauth && matches!(name.as_str(), "code" | "state"))
}

#[cfg_attr(all(feature = "wasm", feature = "worker"), wasm_bindgen)]
pub fn is_credential_property(name: &str) -> bool {
    CREDENTIAL_PROPERTY_RE.is_match(name.as_bytes())
}

/// Split a query string preserving `&` and `&amp;` separators.
fn split_query_parts(query: &str) -> Vec<(&str, bool)> {
    let mut parts = Vec::new();
    let bytes = query.as_bytes();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            parts.push((&query[start..i], false));
            let sep_len = if bytes.get(i..i + 5) == Some(b"&amp;") {
                5
            } else {
                1
            };
            parts.push((&query[i..i + sep_len], true));
            i += sep_len;
            start = i;
        } else {
            i += 1;
        }
    }
    parts.push((&query[start..], false));
    parts
}

fn query_string_names(query: &str) -> HashSet<String> {
    let mut names = HashSet::new();
    for (part, is_sep) in split_query_parts(query) {
        if is_sep {
            continue;
        }
        let raw_name = part.split('=').next().unwrap_or("");
        names.insert(query_name(raw_name));
    }
    names
}

pub fn split_url(url: &str) -> WUrlParts {
    let (before_hash, fragment) = match url.find('#') {
        Some(idx) => (&url[..idx], Some(url[idx + 1..].to_owned())),
        None => (url, None),
    };
    match before_hash.find('?') {
        Some(idx) => WUrlParts {
            path: before_hash[..idx].to_owned(),
            query: Some(before_hash[idx + 1..].to_owned()),
            fragment,
        },
        None => WUrlParts {
            path: before_hash.to_owned(),
            query: None,
            fragment,
        },
    }
}

#[cfg_attr(all(feature = "wasm", feature = "worker"), wasm_bindgen)]
pub fn redact_query_string(
    query: &str,
    path: &str,
    context_names: Vec<String>,
    fragment: bool,
) -> String {
    let mut all_names: HashSet<String> =
        context_names.into_iter().map(|n| query_name(&n)).collect();
    all_names.extend(query_string_names(query));
    let oauth = is_oauth_query(&all_names, path, fragment);

    let mut out = String::with_capacity(query.len());
    for (part, is_sep) in split_query_parts(query) {
        if is_sep {
            out.push_str(part);
            continue;
        }
        if let Some(eq) = part.find('=') {
            let name = &part[..eq];
            if is_credential_query_name(name, oauth) {
                out.push_str(name);
                out.push_str("=[REDACTED]");
                continue;
            }
        }
        out.push_str(part);
    }
    out
}

#[cfg_attr(all(feature = "wasm", feature = "worker"), wasm_bindgen)]
pub fn redact_url_query_parts(url: &str, context_names: Vec<String>) -> WUrlParts {
    let parts = split_url(url);
    let mut names: Vec<String> = context_names;
    if let Some(ref q) = parts.query {
        names.extend(query_string_names(q));
    }
    let query = parts
        .query
        .as_deref()
        .map(|q| redact_query_string(q, &parts.path, names.clone(), false));
    let fragment = parts.fragment.as_deref().map(|f| {
        if f.contains('=') {
            redact_query_string(f, &parts.path, names.clone(), true)
        } else {
            f.to_owned()
        }
    });
    WUrlParts {
        path: parts.path,
        query,
        fragment,
    }
}

fn redact_url_token(token: &str) -> String {
    if !token.contains('?') && !token.contains('#') {
        return token.to_owned();
    }
    let parts = redact_url_query_parts(token, Vec::new());
    let mut out = parts.path;
    if let Some(q) = parts.query {
        out.push('?');
        out.push_str(&q);
    }
    if let Some(f) = parts.fragment {
        out.push('#');
        out.push_str(&f);
    }
    out
}

fn is_basic_credential(encoded: &str) -> bool {
    let bytes = encoded.as_bytes();
    if bytes.is_empty() || bytes.len() % 4 == 1 {
        return false;
    }
    let decode_char = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut decoded = Vec::with_capacity(bytes.len() * 3 / 4);
    let mut buf = 0_u32;
    let mut bits = 0_u32;
    for &b in bytes {
        if b == b'=' {
            break;
        }
        let Some(v) = decode_char(b) else {
            return false;
        };
        buf = (buf << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            decoded.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    decoded.contains(&b':')
}

fn is_sql_placeholder(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() >= 2 && bytes[0] == b'$' && bytes[1..].iter().all(u8::is_ascii_digit)
}

fn starts_with_sql_placeholder(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 2 || bytes[0] != b'$' || !bytes[1].is_ascii_digit() {
        return false;
    }
    let mut i = 2;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    bytes
        .get(i)
        .is_none_or(|b| !b.is_ascii_alphanumeric() && *b != b'_')
}

fn is_sql_literal(value: &str) -> bool {
    value.eq_ignore_ascii_case("null")
        || value.eq_ignore_ascii_case("default")
        || value.eq_ignore_ascii_case("true")
        || value.eq_ignore_ascii_case("false")
}

fn is_excluded_column(label: &str, value: &str) -> bool {
    let strip_quotes = |s: &str| -> String {
        s.strip_prefix('"')
            .and_then(|rest| rest.strip_suffix('"'))
            .unwrap_or(s)
            .to_ascii_lowercase()
    };
    let mut parts = value.split('.');
    let (Some(table), Some(col), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    strip_quotes(table) == "excluded" && strip_quotes(col) == strip_quotes(label)
}

fn scrub_labelled_values(message: &str, allow_multiline_ws: bool) -> String {
    let bytes = message.as_bytes();
    let head_re = if allow_multiline_ws {
        &*LABELLED_HEAD_MULTILINE_RE
    } else {
        &*LABELLED_HEAD_RE
    };
    let mut out = String::with_capacity(message.len());
    let mut copied = 0_usize;
    let mut cursor = 0_usize;
    // Memoize the current maximal `is_value_char` run so chains of unredacted
    // labels (`token:token:token:...`) run in strictly O(N) time instead of O(N^2).
    let mut cached_span_end = 0_usize;
    let mut cached_last_token_char: Option<usize> = None;

    while cursor < bytes.len() {
        let Some(caps) = head_re.captures_at(bytes, cursor) else {
            break;
        };
        let whole = caps.get(0).unwrap_or_else(|| unreachable!());
        let label_m = caps.get(1).unwrap_or_else(|| unreachable!());
        let sep_m = caps.get(2).unwrap_or_else(|| unreachable!());
        let delim_m = caps.get(3).unwrap_or_else(|| unreachable!());
        let label = &message[label_m.start()..label_m.end()];
        let separator = &message[sep_m.start()..sep_m.end()];
        let delimiter = &message[delim_m.start()..delim_m.end()];

        // Check `(?<![\w-])` boundary before the label.
        if whole.start() > 0 && is_word_or_hyphen(bytes[whole.start() - 1]) {
            cursor = whole.start() + 1;
            continue;
        }

        let value_start = whole.end();
        if value_start >= bytes.len() {
            break;
        }

        let first = bytes[value_start];
        if first == b'"' || first == b'\'' {
            // Scan quoted string on the same line honoring backslash escapes.
            let quote = first;
            let mut i = value_start + 1;
            let mut closed = false;
            while i < bytes.len() {
                let b = bytes[i];
                if b == b'\r' || b == b'\n' {
                    break;
                }
                if b == b'\\' {
                    if i + 1 < bytes.len() && bytes[i + 1] != b'\r' && bytes[i + 1] != b'\n' {
                        i += 2;
                        continue;
                    }
                    break;
                }
                if b == quote {
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                cursor = value_start.max(whole.start() + 1);
                continue;
            }
            let quoted_inner = &message[value_start + 1..i];
            let match_end = i + 1;
            let rest = &message[match_end..];
            let is_excluded = delimiter == "=" && rest.starts_with('.') && {
                let tail = scan_dot_ident(rest);
                let qch = char::from(quote);
                let combined = format!("{qch}{quoted_inner}{qch}{tail}");
                is_excluded_column(label, &combined)
            };
            if !is_excluded && !is_sql_placeholder(quoted_inner) {
                let qch = char::from(quote);
                out.push_str(&message[copied..whole.start()]);
                out.push_str(label);
                out.push_str(separator);
                out.push(qch);
                out.push_str("[REDACTED]");
                out.push(qch);
                copied = match_end;
                cursor = match_end;
            } else {
                cursor = value_start.max(whole.start() + 1);
            }
        } else if is_value_char(first) {
            if value_start >= cached_span_end {
                let mut i = value_start;
                let mut last_tok = None;
                while i < bytes.len() && is_value_char(bytes[i]) {
                    let b = bytes[i];
                    if b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'+' | b'/' | b'=' | b'-') {
                        last_tok = Some(i);
                    }
                    i += 1;
                }
                cached_span_end = i;
                cached_last_token_char = last_tok;
            }
            let i = cached_span_end;
            let value = &message[value_start..i];
            let byte_len = i - value_start;
            let likely_token = byte_len >= 6
                && cached_last_token_char.is_some_and(|p| p >= value_start)
                && (byte_len >= 24 || value.chars().count() >= 6);
            let sql = starts_with_sql_placeholder(value)
                || (delimiter == "="
                    && (is_sql_literal(value) || is_excluded_column(label, value)));
            let should_redact = !sql
                && (delimiter == "="
                    || ANY_VALUE_LABEL_RE.is_match(label.as_bytes())
                    || likely_token);
            if should_redact {
                out.push_str(&message[copied..whole.start()]);
                out.push_str(label);
                out.push_str(separator);
                out.push_str("[REDACTED]");
                copied = i;
                cursor = i;
            } else {
                cursor = value_start.max(whole.start() + 1);
            }
        } else {
            cursor = value_start.max(whole.start() + 1);
        }
    }

    if copied == 0 {
        return message.to_owned();
    }
    out.push_str(&message[copied..]);
    out
}

fn scan_dot_ident(rest: &str) -> &str {
    let bytes = rest.as_bytes();
    if bytes.first() != Some(&b'.') {
        return "";
    }
    if bytes.get(1) == Some(&b'"') {
        let mut i = 2;
        while i < bytes.len() {
            if bytes[i] == b'"' {
                return &rest[..=i];
            }
            i += 1;
        }
        return "";
    }
    let mut i = 1;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    if i > 1 { &rest[..i] } else { "" }
}

fn replace_url_userinfo(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for caps in URL_USERINFO_RE.captures_iter(bytes) {
        let m = caps.get(0).unwrap_or_else(|| unreachable!());
        if m.start() > 0 && is_url_scheme_pre_char(bytes[m.start() - 1]) {
            continue;
        }
        let scheme_m = caps.get(1).unwrap_or_else(|| unreachable!());
        let scheme = &text[scheme_m.start()..scheme_m.end()];
        out.push_str(&text[last..m.start()]);
        out.push_str(scheme);
        out.push_str("[REDACTED]@");
        last = m.end();
    }
    if last == 0 {
        return text.to_owned();
    }
    out.push_str(&text[last..]);
    out
}

fn replace_basic_credentials(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for caps in BASIC_RE.captures_iter(bytes) {
        let m = caps.get(0).unwrap_or_else(|| unreachable!());
        if m.end() < bytes.len() && is_word_or_hyphen(bytes[m.end()]) {
            continue;
        }
        let scheme_m = caps.get(1).unwrap_or_else(|| unreachable!());
        let val_m = caps.get(2).unwrap_or_else(|| unreachable!());
        let scheme = &text[scheme_m.start()..scheme_m.end()];
        let val = &text[val_m.start()..val_m.end()];
        if !is_basic_credential(val) {
            continue;
        }
        out.push_str(&text[last..m.start()]);
        out.push_str(scheme);
        out.push_str(" [REDACTED]");
        last = m.end();
    }
    if last == 0 {
        return text.to_owned();
    }
    out.push_str(&text[last..]);
    out
}

fn replace_vendor_keys(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for m in VENDOR_KEY_RE.find_iter(bytes) {
        let matched = &text[m.start()..m.end()];
        // `AKIA...` and `AIza...` require `(?![\w-])` so SKUs like `AKIA0000000000000000-extra` stay untouched.
        if (matched.starts_with("AKIA") || matched.starts_with("AIza"))
            && m.end() < bytes.len()
            && is_word_or_hyphen(bytes[m.end()])
        {
            continue;
        }
        out.push_str(&text[last..m.start()]);
        out.push_str("[REDACTED]");
        last = m.end();
    }
    if last == 0 {
        return text.to_owned();
    }
    out.push_str(&text[last..]);
    out
}

fn replace_url_tokens(text: &str) -> String {
    if !text.contains('?') && !text.contains('#') {
        return text.to_owned();
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && !matches!(bytes[i], b'"' | b'\'' | b'<' | b'>')
        {
            i += 1;
        }
        if i > start {
            let tok = &text[start..i];
            if tok.contains('?') || tok.contains('#') {
                out.push_str(&redact_url_token(tok));
            } else {
                out.push_str(tok);
            }
        }
        let delim_start = i;
        while i < bytes.len()
            && (bytes[i].is_ascii_whitespace() || matches!(bytes[i], b'"' | b'\'' | b'<' | b'>'))
        {
            i += 1;
        }
        if i > delim_start {
            out.push_str(&text[delim_start..i]);
        }
    }
    out
}

fn replace_bytes_regex(re: &Regex, text: &str, rep: impl regex::bytes::Replacer) -> String {
    let replaced = re.replace_all(text.as_bytes(), rep);
    String::from_utf8_lossy(&replaced).into_owned()
}

fn replace_secret_query_fragments(text: &str) -> String {
    if !text.contains('?') && !text.contains('&') {
        return text.to_owned();
    }
    replace_bytes_regex(&QUERY_FRAGMENT_RE, text, |caps: &Captures<'_>| {
        let whole = caps.get(0).unwrap_or_else(|| unreachable!()).as_bytes();
        let delim = caps.get(1).unwrap_or_else(|| unreachable!()).as_bytes();
        let name = caps.get(2).unwrap_or_else(|| unreachable!()).as_bytes();
        if !PAGINATION_TOKEN_RE.is_match(name) && SECRET_QUERY_PARAM_RE.is_match(name) {
            let mut out = Vec::with_capacity(delim.len() + name.len() + 11);
            out.extend_from_slice(delim);
            out.extend_from_slice(name);
            out.extend_from_slice(b"=[REDACTED]");
            out
        } else {
            whole.to_vec()
        }
    })
}

/// Apple diagnostic query-field pass: redacts any `[?&]name=value` where the
/// percent-decoded ASCII-letter-normalized name ends with a credential suffix
/// (e.g. `?authToken=`, `?subscription-key=`, `?sharedaccesssignature=`),
/// while preserving pagination tokens (`page_token`, `next_token`, etc.).
fn replace_apple_query_fields(text: &str) -> String {
    const SUFFIXES: [&str; 9] = [
        "token",
        "key",
        "secret",
        "password",
        "passwd",
        "signature",
        "credential",
        "cookie",
        "sig",
    ];
    if !text.contains('?') && !text.contains('&') {
        return text.to_owned();
    }
    replace_bytes_regex(&APPLE_QUERY_FIELD_RE, text, |caps: &Captures<'_>| {
        let whole = caps.get(0).unwrap_or_else(|| unreachable!()).as_bytes();
        let Some(eq_pos) = whole.iter().position(|&b| b == b'=') else {
            return whole.to_vec();
        };
        let encoded = String::from_utf8_lossy(&whole[1..eq_pos]);
        let decoded = percent_decode_lossy(&encoded).to_ascii_lowercase();
        if PAGINATION_TOKEN_RE.is_match(decoded.as_bytes()) {
            return whole.to_vec();
        }
        let letters: String = decoded
            .chars()
            .filter(|c| c.is_ascii_alphabetic())
            .collect();
        if SUFFIXES.iter().any(|suffix| letters.ends_with(suffix)) {
            let mut out = Vec::with_capacity(eq_pos + 11);
            out.extend_from_slice(&whole[..=eq_pos]);
            out.extend_from_slice(b"[REDACTED]");
            out
        } else {
            whole.to_vec()
        }
    })
}

/// Redact credential-shaped values in plain text (URL userinfo, headers,
/// Bearer/Basic tokens, query parameters & OAuth callback `code`/`state`,
/// vendor keys/JWTs, and labelled secrets).
#[cfg_attr(all(feature = "wasm", feature = "worker"), wasm_bindgen)]
pub fn scrub_credential_values(message: &str) -> String {
    scrub_credential_values_inner(message, false)
}

fn scrub_credential_values_inner(message: &str, allow_multiline_ws: bool) -> String {
    let s = replace_bytes_regex(&AUTH_HEADER_RE, message, |caps: &Captures<'_>| {
        let mut out = Vec::new();
        if let Some(g1) = caps.get(1) {
            out.extend_from_slice(g1.as_bytes());
        }
        if let Some(g2) = caps.get(2) {
            out.extend_from_slice(g2.as_bytes());
        }
        out.extend_from_slice(b"[REDACTED]");
        out
    });
    let s = replace_bytes_regex(&COOKIE_HEADER_RE, &s, |caps: &Captures<'_>| {
        let mut out = Vec::new();
        if let Some(g1) = caps.get(1) {
            out.extend_from_slice(g1.as_bytes());
        }
        if let Some(g2) = caps.get(2) {
            out.extend_from_slice(g2.as_bytes());
        }
        out.extend_from_slice(b"[REDACTED]");
        out
    });
    let s = replace_url_userinfo(&s);
    let s = replace_bytes_regex(&BEARER_RE, &s, &b"$1 [REDACTED]"[..]);
    let s = replace_basic_credentials(&s);
    let s = replace_secret_query_fragments(&s);
    let s = replace_url_tokens(&s);
    let s = replace_vendor_keys(&s);
    scrub_labelled_values(&s, allow_multiline_ws)
}

/// Scan JSON-quoted string literals (`"..."`) linearly and recursively scrub
/// decoded string contents when they change.
fn scrub_embedded_json_strings<F>(text: &str, scrub_inner: &F) -> String
where
    F: Fn(&str) -> String,
{
    if !text.contains('"') {
        return text.to_owned();
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] != b'"' {
            i += 1;
            continue;
        }
        let start = i;
        i += 1;
        let mut closed = false;
        while i < bytes.len() {
            if bytes[i] == b'\\' {
                if i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                break;
            }
            if bytes[i] == b'"' {
                closed = true;
                i += 1;
                break;
            }
            i += 1;
        }
        if !closed {
            break;
        }
        let encoded = &text[start..i];
        if let Ok(decoded) = serde_json::from_str::<String>(encoded) {
            let scrubbed = scrub_inner(&decoded);
            if scrubbed != decoded
                && let Ok(reencoded) = serde_json::to_string(&scrubbed)
            {
                out.push_str(&text[copied..start]);
                out.push_str(&reencoded);
                copied = i;
            }
        }
    }

    if copied == 0 {
        return text.to_owned();
    }
    out.push_str(&text[copied..]);
    out
}

fn scrub_worker_json_value(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if let serde_json::Value::String(s) = v
                    && is_credential_property(k)
                    && !is_sql_placeholder(s)
                {
                    *s = "[REDACTED]".to_owned();
                    continue;
                }
                scrub_worker_json_value(v);
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                scrub_worker_json_value(item);
            }
        }
        _ => {}
    }
}

/// Worker error-message scrubber (matches `packages/worker-tracing/src/scrub-error-message.ts`).
#[cfg_attr(all(feature = "wasm", feature = "worker"), wasm_bindgen)]
pub fn scrub_error_message(message: &str) -> String {
    scrub_error_message_depth(message, 0)
}

fn scrub_error_message_depth(message: &str, depth: usize) -> String {
    if depth >= 8 {
        return scrub_credential_values(message);
    }
    if let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(message)
        && (parsed.is_object() || parsed.is_array())
        && let Ok(canonical) = serde_json::to_string(&parsed)
    {
        scrub_worker_json_value(&mut parsed);
        if let Ok(prop_scrubbed) = serde_json::to_string(&parsed) {
            let cred_scrubbed = scrub_credential_values(&prop_scrubbed);
            let final_scrubbed = scrub_embedded_json_strings(&cred_scrubbed, &|inner| {
                scrub_error_message_depth(inner, depth + 1)
            });
            if final_scrubbed != canonical {
                return final_scrubbed;
            }
        }
    }
    let cred_scrubbed = scrub_credential_values(message);
    scrub_embedded_json_strings(&cred_scrubbed, &|inner| {
        scrub_error_message_depth(inner, depth + 1)
    })
}

// ---------------------------------------------------------------------------
// Apple DiagnosticScrubber (shared via `cubby-ffi`)
// ---------------------------------------------------------------------------

/// Cuts at the last whitespace before `DIAGNOSTIC_PATTERN_INPUT_LIMIT` bytes,
/// dropping the tail rather than showing it unscrubbed (CUBBY-APPLE-AF).
pub fn bound_diagnostic_text(text: &str) -> String {
    if text.len() <= DIAGNOSTIC_PATTERN_INPUT_LIMIT {
        return text.to_owned();
    }
    let mut end = DIAGNOSTIC_PATTERN_INPUT_LIMIT;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let head = &text[..end];
    let cut = head
        .rfind(char::is_whitespace)
        .map_or(head, |idx| &head[..idx]);
    let dropped = text.len() - cut.len();
    format!("{cut}\n… [{dropped} more bytes not shown]")
}

fn normalized_diagnostic_key(key: &str) -> String {
    key.chars()
        .filter(|&c| c != '_' && c != '-')
        .flat_map(char::to_lowercase)
        .collect()
}

fn should_redact_diagnostic_key(
    norm_key: &str,
    in_request: bool,
    preserving_response_fields: bool,
) -> bool {
    const ALWAYS: &[&str] = &[
        "password",
        "passwd",
        "secret",
        "clientsecret",
        "codeverifier",
        "apikey",
        "token",
        "accesstoken",
        "refreshtoken",
        "idtoken",
        "sessiontoken",
        "authorization",
        "cookie",
        "setcookie",
        "setauthtoken",
        "credential",
        "credentials",
        "requestbody",
        "requestpayload",
        "jsonbody",
    ];
    if ALWAYS.contains(&norm_key) {
        return true;
    }
    if !preserving_response_fields
        && matches!(
            norm_key,
            "input" | "payload" | "xapikey" | "proxyauthorization"
        )
    {
        return true;
    }
    if in_request && matches!(norm_key, "body" | "input" | "payload" | "headers") {
        return true;
    }
    false
}

fn scrub_diagnostic_json_value(
    value: &mut serde_json::Value,
    in_request: bool,
    preserving_response_fields: bool,
) {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                let norm = normalized_diagnostic_key(k);
                if should_redact_diagnostic_key(&norm, in_request, preserving_response_fields) {
                    *v = serde_json::Value::String("[REDACTED]".to_owned());
                } else {
                    let is_req_key = matches!(norm.as_str(), "request" | "httprequest");
                    if is_req_key && v.is_string() {
                        *v = serde_json::Value::String("[REDACTED]".to_owned());
                    } else {
                        scrub_diagnostic_json_value(
                            v,
                            in_request || is_req_key,
                            preserving_response_fields,
                        );
                    }
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                scrub_diagnostic_json_value(item, in_request, preserving_response_fields);
            }
        }
        serde_json::Value::String(s) => {
            *s = scrub_diagnostic_text(s, preserving_response_fields);
        }
        _ => {}
    }
}

/// Redact multiline echoed `input:` / `payload:` fields in plain-text
/// diagnostics while keeping subsequent diagnostic lines intact.
fn redact_echoed_fields(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut remainder = text;

    while let Some(m) = ECHOED_FIELD_LABEL_RE.find(remainder.as_bytes()) {
        out.push_str(&remainder[..m.end()]);
        out.push_str("[REDACTED]");
        remainder = &remainder[m.end()..];
        let Some(first) = remainder.chars().next() else {
            break;
        };
        if !matches!(first, '{' | '[' | '(' | '"' | '\'') {
            if let Some(nl) = remainder.find('\n') {
                remainder = &remainder[nl..];
            } else {
                remainder = "";
            }
            continue;
        }
        let mut depth = 0_i32;
        let mut quote: Option<char> = None;
        let mut escaped = false;
        let mut consumed = remainder.len();
        for (idx, ch) in remainder.char_indices() {
            if escaped {
                escaped = false;
            } else if let Some(delim) = quote {
                if ch == '\\' {
                    escaped = true;
                } else if ch == delim {
                    quote = None;
                }
            } else if ch == '"' || ch == '\'' {
                quote = Some(ch);
            } else if matches!(ch, '{' | '[' | '(') {
                depth += 1;
            } else if matches!(ch, '}' | ']' | ')') {
                depth -= 1;
            }
            if depth == 0 && quote.is_none() {
                consumed = idx + ch.len_utf8();
                break;
            }
        }
        remainder = &remainder[consumed..];
    }
    out.push_str(remainder);
    out
}

/// Redact secrets in Apple diagnostics (plain text or JSON), with the
/// 16 KiB input bound and `preserving_response_fields` CLI mode.
pub fn scrub_diagnostic_text(text: &str, preserving_response_fields: bool) -> String {
    scrub_diagnostic_text_depth(text, preserving_response_fields, 0)
}

fn scrub_diagnostic_text_depth(
    text: &str,
    preserving_response_fields: bool,
    depth: usize,
) -> String {
    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(text)
        && (parsed.is_object() || parsed.is_array())
        && let Ok(original) = serde_json::to_string(&parsed)
    {
        let mut scrubbed_val = parsed;
        scrub_diagnostic_json_value(&mut scrubbed_val, false, preserving_response_fields);
        if let Ok(scrubbed) = serde_json::to_string(&scrubbed_val)
            && (scrubbed != original || !preserving_response_fields)
        {
            return scrubbed;
        }
    }

    let bounded = bound_diagnostic_text(text);
    let decoded = if depth >= DIAGNOSTIC_EMBEDDED_DEPTH_LIMIT {
        bounded
    } else {
        scrub_embedded_json_strings(&bounded, &|inner| {
            scrub_diagnostic_text_depth(inner, preserving_response_fields, depth + 1)
        })
    };

    let fields = if preserving_response_fields {
        decoded
    } else {
        redact_echoed_fields(&decoded)
    };
    let fields = if preserving_response_fields {
        fields
    } else {
        replace_apple_query_fields(&fields)
    };

    let s = replace_bytes_regex(&APPLE_AUTH_HEADER_RE, &fields, &b"$1[REDACTED]"[..]);
    let s = scrub_credential_values_inner(&s, true);
    let s = replace_bytes_regex(&REQUEST_BODY_LINE_RE, &s, &b"$1[REDACTED]"[..]);
    if preserving_response_fields {
        s
    } else {
        let s = replace_bytes_regex(&SHORT_BEARER_RE, &s, &b"$1[REDACTED]"[..]);
        replace_bytes_regex(&UNPRESERVED_EXTRA_RE, &s, &b"$1$2[REDACTED]"[..])
    }
}

/// Pretty-print & scrub JSON details, or fall back to plain-text diagnostic scrubbing.
pub fn scrub_diagnostic_formatted_details(text: &str) -> String {
    if let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(text) {
        scrub_diagnostic_json_value(&mut parsed, false, false);
        if let Ok(pretty) = serde_json::to_string_pretty(&parsed) {
            return pretty;
        }
    }
    scrub_diagnostic_text(text, false)
}

/// Scrub a JSON payload string preserving valid JSON structure (returns `None` if not valid JSON).
pub fn scrub_diagnostic_json(
    json: &str,
    in_request: bool,
    preserving_response_fields: bool,
) -> Option<String> {
    let mut parsed = serde_json::from_str::<serde_json::Value>(json).ok()?;
    scrub_diagnostic_json_value(&mut parsed, in_request, preserving_response_fields);
    serde_json::to_string(&parsed).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_scrub_parity_core_cases() {
        assert_eq!(
            scrub_credential_values("Authorization: Bearer synthetic-bearer-0000"),
            "Authorization: [REDACTED]"
        );
        assert_eq!(
            scrub_credential_values(r#"{"authorization":"Basic c3ludGhldGljOmZpeHR1cmU="}"#),
            r#"{"authorization":"[REDACTED]"}"#
        );
        assert_eq!(
            scrub_credential_values("Cookie: session=synthetic-cookie-value"),
            "Cookie: [REDACTED]"
        );
        assert_eq!(
            scrub_credential_values("upstream said Basic dXNlcjpwYXNz"),
            "upstream said Basic [REDACTED]"
        );
        assert_eq!(scrub_credential_values("Basic Tee"), "Basic Tee");
        assert_eq!(
            scrub_credential_values("password: hunter"),
            "password: [REDACTED]"
        );
        assert_eq!(
            scrub_credential_values(
                "https://api.invalid/orders?page_token=p2&next_token=n3&continuation-token=c4&pageToken=p5&next_page_token=p6"
            ),
            "https://api.invalid/orders?page_token=p2&next_token=n3&continuation-token=c4&pageToken=p5&next_page_token=p6"
        );
        assert_eq!(
            scrub_credential_values("https://api.invalid/?access_token=synthetic&page=2"),
            "https://api.invalid/?access_token=[REDACTED]&page=2"
        );
        assert_eq!(
            scrub_credential_values(
                "GET https://x.invalid/api/import/agent/oauth/callback?code=synthetic-code failed"
            ),
            "GET https://x.invalid/api/import/agent/oauth/callback?code=[REDACTED] failed"
        );
        assert_eq!(
            scrub_credential_values("https://shop.invalid/cart?code=SAVE10&page=2"),
            "https://shop.invalid/cart?code=SAVE10&page=2"
        );
        assert_eq!(
            scrub_credential_values("sk-ultrawide-monitor-27in-2026"),
            "sk-ultrawide-monitor-27in-2026"
        );
        assert_eq!(
            scrub_credential_values("AKIA0000000000000000-extra"),
            "AKIA0000000000000000-extra"
        );
        assert_eq!(
            scrub_credential_values("id AKIA0000000000000000 denied"),
            "id [REDACTED] denied"
        );
        assert_eq!(
            scrub_credential_values("Secret: password: alphabeticonly"),
            "Secret: password: [REDACTED]"
        );
        assert_eq!(
            scrub_credential_values("select * from session where token = $1 and secret=$2"),
            "select * from session where token = $1 and secret=$2"
        );
        assert_eq!(
            scrub_credential_values("UPDATE service SET client_secret = NULL WHERE id = $1"),
            "UPDATE service SET client_secret = NULL WHERE id = $1"
        );
        assert_eq!(
            scrub_credential_values(
                r#"INSERT ... ON CONFLICT DO UPDATE SET "clientSecret" = "excluded"."clientSecret""#
            ),
            r#"INSERT ... ON CONFLICT DO UPDATE SET "clientSecret" = "excluded"."clientSecret""#
        );
        assert_eq!(
            scrub_credential_values("client_secret=excluded.syntheticvalue"),
            "client_secret=[REDACTED]"
        );
        assert_eq!(
            scrub_credential_values("postgres://user:synthetic@db.invalid/x"),
            "postgres://[REDACTED]@db.invalid/x"
        );
        assert_eq!(
            scrub_credential_values(
                "https://example.invalid/file?token=synthetic-secret&access%54oken=synthetic-encoded"
            ),
            "https://example.invalid/file?token=[REDACTED]&access%54oken=[REDACTED]"
        );
        // Bare query fragments without `?` or `#`.
        assert_eq!(
            scrub_credential_values("a=1&x-amz-signature=abc123&sig=xyz&key=secretval"),
            "a=1&x-amz-signature=[REDACTED]&sig=[REDACTED]&key=[REDACTED]"
        );
        // Linear-time guard against pathological unredacted label chains.
        let chain = "token:".repeat(20_000);
        assert_eq!(scrub_credential_values(&chain), chain);
    }

    #[test]
    fn apple_diagnostic_scrubber_broad_query_multiline_and_preserve_headers() {
        for q in [
            "https://example.invalid/x?authToken=s1",
            "https://example.invalid/x?authtoken=s1",
            "https://example.invalid/x?private_key=s1",
            "https://example.invalid/x?subscription-key=s1",
            "https://example.invalid/x?accesskey=s1",
            "https://example.invalid/x?apiSecret=s1",
            "https://example.invalid/x?sessionKey=s1",
            "https://example.invalid/x?sharedaccesssignature=s1",
        ] {
            let clean = scrub_diagnostic_text(q, false);
            assert!(!clean.contains("=s1"), "leaked secret in {q}: {clean}");
            assert!(clean.contains("=[REDACTED]"));
        }
        assert_eq!(
            scrub_diagnostic_text("password:\n  hunter2", false),
            "password:\n  [REDACTED]"
        );
        assert_eq!(
            scrub_diagnostic_text("X-Authorization: Bearer short", true),
            "X-Authorization: [REDACTED]"
        );
        assert_eq!(
            scrub_diagnostic_text("Proxy-Authorization: Bearer abc", true),
            "Proxy-Authorization: [REDACTED]"
        );
    }

    #[test]
    fn worker_scrub_error_message_json_and_nested() {
        let ordinary = r#"{ "message": "Synthetic failure", "status": 503 }"#;
        assert_eq!(scrub_error_message(ordinary), ordinary);
        assert!(
            !scrub_error_message(r#"{"pass\u0077ord":"synthetic-secret"}"#)
                .contains("synthetic-secret")
        );

        let escaped = r#"{"password":"prefix\"synthetic-secret"}"#;
        let out = scrub_error_message(escaped);
        let parsed: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["password"], "[REDACTED]");
    }

    #[test]
    fn apple_diagnostic_scrubber_bounds_and_multiline_echo() {
        let huge = format!(
            "password=synthetic-private \"{} token=synthetic-tail-secret",
            "a\\\"b ".repeat(50_000)
        );
        let clean = scrub_diagnostic_text(&huge, false);
        assert!(!clean.contains("synthetic-private"));
        assert!(!clean.contains("synthetic-tail-secret"));
        assert!(clean.len() < DIAGNOSTIC_PATTERN_INPUT_LIMIT + 100);

        let multiline = "Failed to submit.\npayload: {\n  \"data\": [{\"value\": \"synthetic-private }\"}]\n}\nUpstream diagnostic tail.";
        let scrubbed = scrub_diagnostic_text(multiline, false);
        assert!(!scrubbed.contains("synthetic-private"));
        assert!(scrubbed.ends_with("Upstream diagnostic tail."));

        let quoted = r#"clientSecret="synthetic-secret" code_verifier=synthetic-verifier"#;
        assert!(!scrub_diagnostic_text(quoted, false).contains("synthetic-secret"));
        assert!(!scrub_diagnostic_text(quoted, false).contains("synthetic-verifier"));
        assert!(!scrub_diagnostic_text(quoted, true).contains("synthetic-verifier"));
    }
}
