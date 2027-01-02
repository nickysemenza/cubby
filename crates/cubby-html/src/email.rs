//! An Email's HTML boiled down for Mail triage: readable text with data tables
//! kept as `cell | cell` rows and footers demoted to the end, the preheader,
//! links ranked by purchase cues, content images (tracking pixels dropped),
//! structured data, and the purchase cues the full text carries. The caller
//! re-checks every cue against the bounded view it finally sends, reporting
//! clipped purchase evidence to the classifier without replacing its verdict.

use scraper::{ElementRef, Html, Node, Selector};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::html::{
    collapse, image_source, is_block, is_visually_hidden, link_label, resolve, select,
    style_declarations, style_value, visible_text_with_visibility,
};

const MAX_TEXT_BYTES: usize = 256 * 1024;
const MAX_LINKS: usize = 500;
const MAX_IMAGES: usize = 300;
const MAX_STRUCTURED_BLOCKS: usize = 20;
const MAX_STRUCTURED_BYTES: usize = 512 * 1024;
const MAX_MICRODATA_PROPS: usize = 60;
const MAX_CUES: usize = 200;
const MAX_PREHEADER_BYTES: usize = 1024;

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WEmailLink {
    pub href: String,
    pub text: String,
    /// The label or URL names an order, receipt, invoice, shipment or payment.
    pub cue: bool,
    /// Purchase tokens in the URL that must survive caller clipping.
    pub url_cues: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WEmailImage {
    pub src: String,
    pub alt: String,
    /// Local layout context, never an assertion that the pictured item was bought.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_text: Option<String>,
    /// The source or alt text names a purchase, or the alt text carries an amount.
    pub cue: bool,
    /// Purchase tokens in the image source that must survive caller clipping.
    pub url_cues: Vec<String>,
}

/// Purchase cues and how many distinct ones fell past the cue bound.
#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WPurchaseCues {
    pub cues: Vec<String>,
    /// Distinct cues past the bound. A caller cannot check these against its
    /// view, so any clipping must count as clipped purchase evidence.
    pub omitted: u32,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WCompactEmail {
    /// Readable body: data tables as `cell | cell` rows, layout tables
    /// flattened, footer and unsubscribe lines last.
    pub text: String,
    /// The hidden summary an inbox shows beside the subject, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preheader: Option<String>,
    /// Cue-bearing links first, then document order.
    pub links: Vec<WEmailLink>,
    /// Cue-bearing links past the link bound.
    pub cue_links_omitted: u32,
    /// Content images in document order; declared 1×1 or zero-size pixels are dropped.
    pub images: Vec<WEmailImage>,
    /// Readable labels on fixed tracking pixels, retained without content pictures.
    pub tracking_image_labels: Vec<String>,
    pub cue_images_omitted: u32,
    /// Non-tracking images whose source could not be represented.
    pub unresolved_images: u32,
    /// Bounded unresolved sources for exact MIME Content-ID matching; missing entries stay incomplete.
    pub unresolved_image_sources: Vec<String>,
    /// All content pictures past the image bound, including unlabeled pictures.
    pub images_omitted: u32,
    /// JSON-LD blocks verbatim, then each top-level microdata item as JSON.
    pub structured_data: Vec<String>,
    pub structured_data_omitted: u32,
    /// Amounts, order/invoice numbers and receipt phrases found in the
    /// preheader and the whole text, before any caller truncation.
    pub cues: Vec<String>,
    /// Distinct cues past the cue bound (see `WPurchaseCues::omitted`).
    pub cues_omitted: u32,
    /// Letters and digits outside footer lines: near zero means the content
    /// lives in images the view cannot show.
    pub readable_chars: u32,
    /// Readable purchase evidence was omitted or body/preheader text hit a bound.
    pub truncated: bool,
}

fn leading_number(raw: &str) -> Option<u32> {
    let digits: String = raw
        .trim()
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse().ok()
}

fn is_zero(value: &str) -> bool {
    value
        .trim_end_matches("px")
        .trim()
        .parse::<f32>()
        .is_ok_and(|number| number <= 0.0)
}

/// Text no mail client renders. `font-size:0` alone is not hidden: templates
/// set it on wrapper cells to kill inline-block gaps and reset it inside.
fn is_email_hidden(element: &ElementRef) -> bool {
    if is_visually_hidden(element) {
        return true;
    }
    let Some(style) = element.value().attr("style") else {
        return false;
    };
    let declarations = style_declarations(style);
    let value = |name: &str| style_value(&declarations, name);
    value("display") == Some("none")
        || value("visibility") == Some("hidden")
        || value("opacity").is_some_and(is_zero)
        || (value("overflow") == Some("hidden")
            && (value("max-height").is_some_and(is_zero) || value("height").is_some_and(is_zero)))
}

fn has_noncontent_ancestor(element: &ElementRef) -> bool {
    element
        .ancestors()
        .filter_map(ElementRef::wrap)
        .any(|ancestor| {
            matches!(
                ancestor.value().name(),
                "script" | "style" | "noscript" | "template" | "svg" | "head"
            )
        })
}

fn is_footer(element: &ElementRef) -> bool {
    let value = element.value();
    value.name() == "footer"
        || value.attr("role") == Some("contentinfo")
        || std::iter::chain(value.attr("class"), value.attr("id"))
            .any(|name| name.to_ascii_lowercase().contains("footer"))
}

const FOOTER_PHRASES: &[&str] = &[
    "unsubscribe",
    "manage preferences",
    "manage your preferences",
    "email preferences",
    "view this email in",
    "view in browser",
    "view it in your browser",
    "privacy policy",
    "you received this",
    "you are receiving this",
    "you're receiving this",
    "©",
];

fn is_footer_line(line: &str) -> bool {
    let lower = line.to_lowercase();
    FOOTER_PHRASES.iter().any(|phrase| lower.contains(phrase))
}

/// Letters and digits outside footer lines and bare URLs. Triage applies the
/// same count to an HTML body and its plain-text alternative, so footer
/// boilerplate in either cannot make an image-only receipt look readable. A
/// line with any footer phrase counts as nothing, even when it opens with
/// content: undercounting only sends an image-heavy message to review, while
/// counting footer prose would let a missed receipt stand as unrelated.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn readable_chars(text: &str) -> u32 {
    let count = text
        .lines()
        .filter(|line| !is_footer_line(line))
        .flat_map(str::split_whitespace)
        .filter(|word| {
            let scheme = word.get(..8).unwrap_or(word).to_ascii_lowercase();
            !scheme.starts_with("http://") && !scheme.starts_with("https://")
        })
        .flat_map(str::chars)
        .filter(|c| c.is_alphanumeric())
        .count();
    u32::try_from(count).unwrap_or(u32::MAX)
}

/// True when `line` contains any letter or digit outside `http://` / `https://` URLs.
fn has_non_url_alphanumeric(line: &str) -> bool {
    line.split_whitespace().any(|word| {
        let lower = word.to_ascii_lowercase();
        let before_url = std::iter::chain(lower.find("http://"), lower.find("https://"))
            .min()
            .map_or(word, |idx| &word[..idx]);
        before_url.chars().any(char::is_alphanumeric)
    })
}

/// Drop footer-boilerplate lines (letters/digits outside URLs, zero readable
/// chars, and no purchase cues) in one pass instead of per-line WASM calls.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn strip_footer_lines(body: &str) -> String {
    body.split('\n')
        .filter(|line| {
            let is_triage_footer = is_footer_line(line)
                && has_non_url_alphanumeric(line)
                && purchase_cues(line).cues.is_empty();
            !is_triage_footer
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Prints nothing: preheader padding (combining grapheme joiners, zero-width
/// characters, word joiners, soft hyphens) and text direction marks.
fn is_invisible(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}'
            | '\u{034F}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'
            | '\u{2066}'..='\u{2069}'
            | '\u{FEFF}'
    )
}

/// Drops what prints nothing; collapsed whitespace covers `&nbsp;`.
fn clean(text: &str) -> String {
    collapse(&text.replace(is_invisible, ""))
}

fn is_quantity(cell: &str) -> bool {
    let lower = cell.to_lowercase();
    let digits = lower
        .trim_start_matches(['x', '×'])
        .trim_end_matches(['x', '×'])
        .trim();
    (!digits.is_empty() && digits.len() <= 4 && digits.chars().all(|c| c.is_ascii_digit()))
        || lower.starts_with("qty")
        || lower.starts_with("quantity")
}

/// A table of records rather than layout: no nested table, at least two rows,
/// at least 80% of rows sharing one column count of two or more, and a money
/// or quantity cell. Returns its rows' non-empty cell texts.
fn data_table_rows(table: ElementRef) -> Option<Vec<Vec<String>>> {
    let nested = Selector::parse("table").ok()?;
    if table.select(&nested).any(|inner| inner.id() != table.id()) {
        return None;
    }
    let row_selector = Selector::parse("tr").ok()?;
    let rows: Vec<Vec<String>> = table
        .select(&row_selector)
        .filter(|row| !is_email_hidden(row))
        .map(|row| {
            row.children()
                .filter_map(ElementRef::wrap)
                .filter(|cell| matches!(cell.value().name(), "td" | "th") && !is_email_hidden(cell))
                .map(|cell| clean(&visible_text_with_visibility(cell, is_email_hidden)))
                .collect::<Vec<_>>()
        })
        .filter(|cells| cells.iter().any(|cell| !cell.is_empty()))
        .collect();
    if rows.len() < 2 {
        return None;
    }
    let mut counts = std::collections::BTreeMap::<usize, usize>::new();
    for row in &rows {
        *counts.entry(row.len()).or_default() += 1;
    }
    let (columns, matching) = counts.into_iter().max_by_key(|(_, rows)| *rows)?;
    let consistent = columns >= 2 && matching * 5 >= rows.len() * 4;
    let records = rows
        .iter()
        .flatten()
        .any(|cell| !currency_amounts(cell).is_empty() || is_quantity(cell));
    (consistent && records).then(|| {
        rows.into_iter()
            .map(|cells| cells.into_iter().filter(|cell| !cell.is_empty()).collect())
            .collect()
    })
}

#[derive(Default)]
struct Walk {
    main: String,
    footer: String,
    preheader: Option<String>,
    tracking_image_labels: Vec<String>,
    /// Purchase cues found only in hidden text; they count as omitted only
    /// when the visible text does not repeat them (responsive duplicates).
    hidden_cues: Vec<String>,
    visible_seen: bool,
    truncated: bool,
}

impl Walk {
    fn full(&self) -> bool {
        self.main.len() + self.footer.len() >= MAX_TEXT_BYTES
    }

    fn out(&mut self, footer: bool) -> &mut String {
        if footer {
            &mut self.footer
        } else {
            &mut self.main
        }
    }
}

fn newline(out: &mut String) {
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
}

fn walk(element: ElementRef, footer: bool, state: &mut Walk) {
    if state.full() {
        state.truncated = true;
        return;
    }
    let name = element.value().name();
    if is_email_hidden(&element) {
        if !matches!(
            name,
            "script" | "style" | "noscript" | "template" | "svg" | "head"
        ) {
            // Hidden text does not include image labels or link destinations.
            state.truncated |= element
                .descendants()
                .filter_map(ElementRef::wrap)
                .any(|node| {
                    ["alt", "src", "href"]
                        .iter()
                        // A fixed one-pixel picture cannot carry readable pixels;
                        // its label and surrounding links can still carry evidence.
                        .filter(|name| {
                            // Responsive images are retained below even inside
                            // hidden containers; failed sources and overflow have
                            // their own omission counters.
                            (!matches!(**name, "alt" | "src")
                                || node.value().name() != "img"
                                || is_tracking_pixel(&node)
                                || (**name == "src"
                                    && node.value().attr("src").is_some_and(|raw| {
                                        image_source(&node)
                                            .and_then(|source| resolve(None, source))
                                            .is_none_or(|resolved| {
                                                let retained = url_purchase_cues(&resolved);
                                                url_purchase_cues(raw)
                                                    .iter()
                                                    .any(|cue| !retained.contains(cue))
                                            })
                                    })))
                                && (**name != "src" || !is_fixed_tracking_pixel(&node))
                                && (**name != "alt"
                                    || !is_fixed_tracking_pixel(&node)
                                    || !state
                                        .tracking_image_labels
                                        .contains(&clean(node.value().attr("alt").unwrap_or(""))))
                                && (**name != "href"
                                    || node.value().name() != "a"
                                    || node
                                        .value()
                                        .attr("href")
                                        .and_then(|raw| {
                                            // URL encoding can erase an amount cue.
                                            resolve(None, raw).filter(|resolved| {
                                                let retained = url_purchase_cues(resolved);
                                                url_purchase_cues(raw)
                                                    .iter()
                                                    .all(|cue| retained.contains(cue))
                                            })
                                        })
                                        .is_none())
                        })
                        .filter_map(|name| node.value().attr(name))
                        .any(|value| cue_hits(value) > 0 || !purchase_cues(value).cues.is_empty())
                });
        }
        // The preheader is the hidden summary placed before any visible text.
        if state.preheader.is_none()
            && !state.visible_seen
            && !matches!(
                name,
                "script" | "style" | "noscript" | "template" | "svg" | "head"
            )
        {
            let mut text = clean(&element.text().collect::<String>());
            state.truncated |= text.len() > MAX_PREHEADER_BYTES;
            text.truncate(text.floor_char_boundary(MAX_PREHEADER_BYTES));
            if !text.is_empty() {
                state.preheader = Some(text);
            }
        } else if !matches!(
            name,
            "script" | "style" | "noscript" | "template" | "svg" | "head"
        ) {
            let hidden_text = clean(&element.text().collect::<String>());
            let omitted = purchase_cues(&hidden_text);
            state.truncated |= omitted.omitted > 0;
            state.hidden_cues.extend(omitted.cues);
        }
        return;
    }
    let footer = footer || is_footer(&element);
    if name == "table"
        && let Some(rows) = data_table_rows(element)
    {
        state.visible_seen = true;
        // Table extraction skips hidden descendants; retain their omission guards.
        for hidden in element
            .descendants()
            .filter_map(ElementRef::wrap)
            .filter(|node| {
                is_email_hidden(node)
                    && !node
                        .ancestors()
                        .filter_map(ElementRef::wrap)
                        .take_while(|ancestor| ancestor.id() != element.id())
                        .any(|ancestor| is_email_hidden(&ancestor))
            })
        {
            walk(hidden, footer, state);
        }
        let out = state.out(footer);
        newline(out);
        for row in rows {
            out.push_str(&row.join(" | "));
            out.push('\n');
        }
        state.visible_seen = true;
        return;
    }
    let block = is_block(name);
    if block {
        newline(state.out(footer));
    }
    for child in element.children() {
        match child.value() {
            Node::Text(text) => {
                let cleaned = clean(text);
                if cleaned.is_empty() {
                    continue;
                }
                state.visible_seen = true;
                let out = state.out(footer);
                if !out.is_empty() && !out.ends_with('\n') && !out.ends_with(' ') {
                    out.push(' ');
                }
                out.push_str(&cleaned);
            }
            Node::Element(_) if let Some(child) = ElementRef::wrap(child) => {
                walk(child, footer, state);
            }
            _ => {}
        }
        if state.full() {
            state.truncated = true;
            break;
        }
    }
    if block {
        newline(state.out(footer));
    }
}

const CURRENCY_SYMBOLS: &[char] = &['$', '€', '£', '¥', '₹', '₩'];
const CURRENCY_CODES: &[&str] = &[
    "USD", "EUR", "GBP", "CAD", "AUD", "NZD", "JPY", "CHF", "MXN", "INR", "SEK", "NOK", "DKK",
];

fn starts_word(text: &str, index: usize) -> bool {
    text[..index]
        .chars()
        .next_back()
        .is_none_or(|c| !c.is_alphanumeric())
}

fn ends_word(text: &str, index: usize) -> bool {
    text[index..]
        .chars()
        .next()
        .is_none_or(|c| !c.is_alphanumeric())
}

/// The end of a digit run with `,`/`.` separators starting at `start`, without
/// a trailing separator.
fn number_end(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    if !bytes.get(start).is_some_and(u8::is_ascii_digit) {
        return None;
    }
    let mut end = start;
    let mut last_digit = start;
    while let Some(byte) = bytes.get(end) {
        if byte.is_ascii_digit() {
            last_digit = end + 1;
        } else if !matches!(byte, b',' | b'.') {
            break;
        }
        end += 1;
    }
    Some(last_digit)
}

/// Amounts written with a currency symbol or ISO code on either side, exactly
/// as they appear (`$12.00`, `USD 12`, `12,00 €`).
fn currency_amounts(text: &str) -> Vec<&str> {
    let mut found = Vec::new();
    let mut index = 0;
    while let Some(c) = text[index..].chars().next() {
        let rest = &text[index..];
        let prefix = if CURRENCY_SYMBOLS.contains(&c) {
            Some(c.len_utf8())
        } else if starts_word(text, index) {
            CURRENCY_CODES
                .iter()
                .find(|code| rest.starts_with(**code))
                .map(|code| code.len())
        } else {
            None
        };
        if let Some(length) = prefix {
            let mut digits = index + length;
            if text[digits..].starts_with(' ') {
                digits += 1;
            }
            if let Some(end) = number_end(text, digits) {
                found.push(&text[index..end]);
                index = end;
                continue;
            }
        }
        if c.is_ascii_digit()
            && starts_word(text, index)
            && let Some(end) = number_end(text, index)
        {
            let gap = usize::from(text[end..].starts_with(' '));
            let tail = &text[end + gap..];
            // `1 $24.00` (a quantity cell, then a price) is not `1 $`.
            let suffix = tail
                .chars()
                .next()
                .filter(|symbol| {
                    CURRENCY_SYMBOLS.contains(symbol)
                        && number_end(tail.trim_start_matches(*symbol).trim_start(), 0).is_none()
                })
                .map(char::len_utf8)
                .or_else(|| {
                    CURRENCY_CODES
                        .iter()
                        .find(|code| tail.starts_with(**code) && ends_word(tail, code.len()))
                        .map(|code| code.len())
                });
            if let Some(length) = suffix {
                let stop = end + gap + length;
                found.push(&text[index..stop]);
                index = stop;
            } else {
                index = end;
            }
            continue;
        }
        index += c.len_utf8();
    }
    found
}

const ID_KEYWORDS: &[&str] = &[
    "order",
    "invoice",
    "receipt",
    "confirmation",
    "transaction",
    "booking",
    "reservation",
    "reference",
    "shipment",
    "tracking",
];
const ID_CONNECTORS: &[&str] = &[
    "", "#", "no", "number", "num", "nr", "id", "is", "code", "ref",
];
const RECEIPT_PHRASES: &[&str] = &[
    "receipt",
    "invoice",
    "order confirmation",
    "order number",
    "order total",
    "subtotal",
    "amount paid",
    "total paid",
    "amount due",
    "payment received",
    "refund",
    "tracking number",
    "has shipped",
    "booking",
    "reservation",
    "flight",
    "payout",
    "your purchase",
    "you purchased",
    "you returned",
];

fn trim_token(token: &str) -> &str {
    token.trim_matches(|c: char| {
        matches!(
            c,
            ':' | '#' | '.' | ',' | ';' | '(' | ')' | '[' | ']' | '"' | '\'' | '<' | '>'
        ) || is_invisible(c)
    })
}

/// An order, invoice or tracking identifier: 3–40 letters, digits, `-`, `_` or
/// `/`, with at least one digit.
fn is_identifier(token: &str) -> bool {
    (3..=40).contains(&token.len())
        && token.chars().any(|c| c.is_ascii_digit())
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '/'))
}

/// Words that end a street name or name a unit within an address: the number
/// after `Ave #`, `Suite #` or `Street, #` is a unit, never an order.
const ADDRESS_WORDS: &[&str] = &[
    "st",
    "street",
    "ave",
    "av",
    "avenue",
    "blvd",
    "boulevard",
    "rd",
    "road",
    "dr",
    "drive",
    "ln",
    "lane",
    "way",
    "pkwy",
    "parkway",
    "ct",
    "court",
    "pl",
    "place",
    "plz",
    "plaza",
    "hwy",
    "highway",
    "sq",
    "square",
    "ter",
    "terrace",
    "cir",
    "circle",
    "trl",
    "suite",
    "ste",
    "unit",
    "apt",
    "apartment",
    "fl",
    "floor",
    "rm",
    "room",
    "bldg",
    "building",
    "box",
];
const DIRECTIONS: &[&str] = &[
    "n", "s", "e", "w", "ne", "nw", "se", "sw", "north", "south", "east", "west",
];

fn bare_word(token: &str) -> String {
    trim_token(token).to_lowercase()
}

/// `15th`, `1st`, `22nd`, `3rd`: a numbered street.
fn is_ordinal(word: &str) -> bool {
    let digits = word.trim_end_matches(|c: char| c.is_ascii_alphabetic());
    !digits.is_empty()
        && digits.chars().all(|c| c.is_ascii_digit())
        && matches!(&word[digits.len()..], "st" | "nd" | "rd" | "th")
}

/// A house number opening a street address (`201 W 11th St`, `2221 15th St`,
/// `5800 Bristol Pkwy`): a receipt's delivery address, not its order number.
fn opens_street_address(tokens: &[&str], index: usize) -> bool {
    let number = trim_token(tokens[index]);
    if number.is_empty() || number.len() > 6 || !number.chars().all(|c| c.is_ascii_digit()) {
        return false;
    }
    let mut words = tokens[index + 1..]
        .iter()
        .filter(|token| !is_quote_mark(token))
        .map(|token| bare_word(token));
    let next = words.next();
    next.is_some_and(|next| DIRECTIONS.contains(&next.as_str()) || is_ordinal(&next))
        || words
            .next()
            .is_some_and(|suffix| ADDRESS_WORDS.contains(&suffix.as_str()))
}

/// A forwarded or replied Email's quote marker (`>`, `> >`, `|`), which splits
/// an address across what were its lines.
fn is_quote_mark(token: &str) -> bool {
    token.chars().all(|c| matches!(c, '>' | '|'))
}

/// The word before `index`, past any quote markers.
fn previous_word<'a>(tokens: &[&'a str], index: usize) -> Option<&'a str> {
    tokens[..index]
        .iter()
        .rev()
        .find(|token| !is_quote_mark(token))
        .copied()
}

/// A CSS color leaked into the text (`color: #c5c5c5;`, `solid #FF9900;`,
/// `#d6001a;`). `ref #1234;` in prose stays an identifier.
fn is_css_color(token: &str, value: &str, previous: Option<&str>) -> bool {
    let property = |word: &str| {
        let word = bare_word(word);
        word.ends_with("color")
            || word.starts_with("background")
            || word.starts_with("border")
            || matches!(word.as_str(), "fill" | "stroke" | "outline")
    };
    matches!(value.len(), 3 | 4 | 6 | 8)
        && value.chars().all(|c| c.is_ascii_hexdigit())
        && ((token.ends_with(';') && value.chars().any(|c| c.is_ascii_alphabetic()))
            || previous.is_some_and(|previous| {
                (previous.ends_with(':') && property(previous))
                    || matches!(
                        bare_word(previous).as_str(),
                        "solid" | "dashed" | "dotted" | "double"
                    )
            }))
}

/// A calendar date (`1/4`, `03/04/2014`, `2026-11-14`), never an order.
fn is_date(value: &str) -> bool {
    let parts: Vec<&str> = value.split(['/', '-']).collect();
    (2..=3).contains(&parts.len())
        && parts
            .iter()
            .all(|part| matches!(part.len(), 1 | 2 | 4) && part.chars().all(|c| c.is_ascii_digit()))
        && parts.iter().filter(|part| part.len() == 4).count() <= 1
}

/// A long hex token, as a mail system stamps on the message itself. Printed
/// booking and order references are shorter or not hex.
fn is_message_token(value: &str) -> bool {
    value.len() >= 24 && value.chars().all(|c| c.is_ascii_hexdigit())
}

/// True when the two words before `index` (ignoring quote marks and invisible
/// padding) are `reference id` (case-insensitive).
fn precedes_reference_id(tokens: &[&str], index: usize) -> bool {
    let mut prev = tokens[..index]
        .iter()
        .rev()
        .filter(|token| !is_quote_mark(token))
        .map(|token| bare_word(token))
        .filter(|word| !word.is_empty());
    prev.next().as_deref() == Some("id") && prev.next().as_deref() == Some("reference")
}

/// True when `tokens[index]` is `reference` immediately followed by `id`.
fn is_reference_id_at(tokens: &[&str], index: usize) -> bool {
    bare_word(tokens[index]) == "reference"
        && tokens[index + 1..]
            .iter()
            .map(|token| bare_word(token))
            .find(|word| !word.is_empty())
            .is_some_and(|word| word == "id")
}

/// The token value introduced by `Reference ID` at `index`, if any.
fn reference_id_value_at<'a>(tokens: &[&'a str], index: usize) -> Option<&'a str> {
    if !is_reference_id_at(tokens, index) {
        return None;
    }
    let id_at = (index + 1..tokens.len()).find(|&at| !bare_word(tokens[at]).is_empty())?;
    let connects = |at: usize| ID_CONNECTORS.contains(&bare_word(tokens[at]).as_str());
    let at = (id_at + 1..tokens.len().min(id_at + 4)).find(|&at| !connects(at))?;
    let value = trim_token(tokens[at]);
    is_message_token(value).then_some(value)
}

/// Whether `candidate` appears in `text` as a `Reference ID` message footer
/// token (for example `Reference ID: [#0a1b2c3d...#]`). Shared with
/// `purchase_cues` so no caller accepts a message identifier as an order key.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn is_message_reference_id(text: &str, candidate: &str) -> bool {
    let target = trim_token(candidate);
    if target.is_empty() {
        return false;
    }
    let tokens: Vec<&str> = text.split_whitespace().collect();
    (0..tokens.len()).any(|index| {
        reference_id_value_at(&tokens, index)
            .is_some_and(|value| value.eq_ignore_ascii_case(target))
    })
}

/// Identifiers a keyword introduces (`Order #A-123`, `Invoice no. 42`,
/// `order:123`) and bare `#`-prefixed identifiers with three or more digits.
/// Street and unit numbers of an address, CSS colors, dates and `Reference ID`
/// message tokens are not identifiers, whatever word precedes them.
fn identifiers(text: &str) -> Vec<&str> {
    let tokens: Vec<&str> = text.split_whitespace().collect();
    let mut found = Vec::new();
    for (index, token) in tokens.iter().enumerate() {
        let lower = token.to_lowercase();
        if let Some(rest) = token.strip_prefix('#') {
            let rest = trim_token(rest);
            let previous = index.checked_sub(1).map(|at| tokens[at]);
            if is_identifier(rest)
                && rest.chars().filter(char::is_ascii_digit).count() >= 3
                && !is_date(rest)
                && !is_css_color(token, rest, previous)
                && !(is_message_token(rest) && precedes_reference_id(&tokens, index))
                && !previous_word(&tokens, index)
                    .is_some_and(|word| ADDRESS_WORDS.contains(&bare_word(word).as_str()))
            {
                found.push(rest);
                continue;
            }
        }
        let Some(keyword) = ID_KEYWORDS
            .iter()
            .find(|keyword| lower.starts_with(**keyword))
        else {
            continue;
        };
        // `order#123` / `order:123` in one token.
        let attached = trim_token(token.get(keyword.len()..).unwrap_or_default());
        if is_identifier(attached) {
            if !is_date(attached) {
                found.push(attached);
            }
            continue;
        }
        if trim_token(&lower) != *keyword {
            continue;
        }
        if *keyword == "reference" && reference_id_value_at(&tokens, index).is_some() {
            continue;
        }
        let connects = |at: usize| ID_CONNECTORS.contains(&bare_word(tokens[at]).as_str());
        // `Order number | 123`: a table's label cell, then its value cell. A
        // carrier's `Purchase order number` is the shipper's own.
        let own_order = *keyword == "order"
            && previous_word(&tokens, index).is_none_or(|word| bare_word(word) != "purchase");
        let candidate = (index + 1..tokens.len().min(index + 5)).find(|&at| {
            !connects(at)
                && !(own_order
                    && tokens[at] == "|"
                    && at > index + 1
                    && (index + 1..at).all(connects))
        });
        if let Some(at) = candidate
            && let value = trim_token(tokens[at])
            && is_identifier(value)
            && !is_date(value)
            && !opens_street_address(&tokens, at)
        {
            found.push(value);
        }
    }
    found
}

/// `needle` occurs in `haystack` as a whole token: `#1234` is not inside
/// `#12345`, nor `refund` inside `non-refundable`.
fn contains_token(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    haystack.match_indices(needle).any(|(start, _)| {
        let before = haystack[..start].chars().next_back();
        let after = haystack[start + needle.len()..].chars().next();
        !before.is_some_and(char::is_alphanumeric) && !after.is_some_and(char::is_alphanumeric)
    })
}

/// Purchase cues in `text`: currency amounts and order/invoice identifiers as
/// they appear, then receipt phrases in lowercase. A caller checks each one
/// against its final view (case-insensitively) to tell whether a bound clipped
/// purchase evidence.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn purchase_cues(text: &str) -> WPurchaseCues {
    let lower = text.to_lowercase();
    let mut seen = std::collections::HashSet::new();
    let mut cues: Vec<String> = std::iter::chain(currency_amounts(text), identifiers(text))
        .map(str::to_string)
        .chain(
            RECEIPT_PHRASES
                .iter()
                .filter(|phrase| lower.contains(**phrase))
                .map(|phrase| (*phrase).to_string()),
        )
        .filter(|cue| seen.insert(cue.to_lowercase()))
        .collect();
    // Amounts come first, so an advertised price list must not hide a later
    // receipt's identifiers: the overflow is reported, never silently dropped.
    let omitted = cues.len().saturating_sub(MAX_CUES);
    cues.truncate(MAX_CUES);
    WPurchaseCues {
        cues,
        omitted: u32::try_from(omitted).unwrap_or(u32::MAX),
    }
}

const LINK_CUES: &[&str] = &[
    "order",
    "receipt",
    "invoice",
    "track",
    "shipment",
    "shipping",
    "package",
    "deliver",
    "return",
    "refund",
    "billing",
    "payment",
    "subscription",
    "purchase",
    "transaction",
];

fn cue_hits(value: &str) -> usize {
    let lower = value.to_lowercase();
    LINK_CUES.iter().filter(|cue| lower.contains(**cue)).count()
}

fn url_purchase_cues(value: &str) -> Vec<String> {
    let lower = value.to_lowercase();
    LINK_CUES
        .iter()
        .filter(|cue| lower.contains(**cue))
        .map(|cue| (*cue).to_string())
        .chain(purchase_cues(value).cues)
        .collect()
}

fn is_fixed_tracking_pixel(image: &ElementRef) -> bool {
    if image.value().name() != "img" {
        return false;
    }
    let pixel_number = |value: &str| value.trim().trim_suffix("px").parse::<f32>().ok();
    let (width, height) = image_dimensions(image, pixel_number);
    let tiny = |value| pixel_number(value).is_some_and(|value| (0.0..=1.0).contains(&value));
    // Conflicting CSS can render an attribute-sized pixel as a real picture.
    let styles = image
        .value()
        .attr("style")
        .map_or_default(style_declarations);
    width.is_some_and(|width| (0.0..=1.0).contains(&width))
        && height.is_some_and(|height| (0.0..=1.0).contains(&height))
        && styles
            .iter()
            .filter(|(name, _, _)| {
                matches!(
                    name.as_str(),
                    "width" | "height" | "min-width" | "min-height"
                )
            })
            .all(|(_, value, _)| tiny(value))
}

fn image_dimensions<T>(
    image: &ElementRef,
    parse: impl Fn(&str) -> Option<T>,
) -> (Option<T>, Option<T>) {
    let declarations = image
        .value()
        .attr("style")
        .map_or_default(style_declarations);
    let size = |name: &str| {
        image
            .value()
            .attr(name)
            .and_then(&parse)
            .or_else(|| style_value(&declarations, name).and_then(&parse))
    };
    (size("width"), size("height"))
}

fn is_tracking_pixel(image: &ElementRef) -> bool {
    let (width, height) = image_dimensions(image, leading_number);
    width == Some(0)
        || height == Some(0)
        || (width.is_some_and(|w| w <= 1) && height.is_some_and(|h| h <= 1))
}

/// Walk out of empty image-only layout cells. Never cross another image
/// or spend unbounded work scanning a wrapping table for each thumbnail.
fn image_row_text(image: ElementRef) -> Option<String> {
    let parents = image.ancestors().filter_map(ElementRef::wrap);
    if is_email_hidden(&image) || parents.clone().any(|element| is_email_hidden(&element)) {
        return None;
    }
    for ancestor in parents.take(12) {
        if !matches!(ancestor.value().name(), "tr" | "li") {
            continue;
        }
        let mut bytes = 0;
        for (index, node) in ancestor.descendants().enumerate() {
            if index >= 256 {
                return None;
            }
            match node.value() {
                Node::Element(e) if e.name() == "img" && node.id() != image.id() => return None,
                Node::Text(t) => bytes += t.len(),
                _ => {}
            }
            if bytes > 4096 {
                return None;
            }
        }
        let text = clean(&visible_text_with_visibility(ancestor, is_email_hidden));
        if !text.is_empty() {
            return (text.len() <= 320).then_some(text);
        }
    }
    None
}

fn microdata(document: &Html) -> Vec<String> {
    let Ok(property) = Selector::parse("[itemprop]") else {
        return Vec::new();
    };
    select(document, "[itemscope][itemtype]")
        .into_iter()
        .filter(|scope| {
            !scope
                .ancestors()
                .filter_map(ElementRef::wrap)
                .any(|ancestor| ancestor.value().attr("itemscope").is_some())
        })
        .map(|scope| {
            let mut item = serde_json::Map::new();
            item.insert(
                "@microdata".into(),
                scope.value().attr("itemtype").unwrap_or_default().into(),
            );
            for prop in scope.select(&property).take(MAX_MICRODATA_PROPS) {
                let value = prop.value();
                let Some(name) = value.attr("itemprop") else {
                    continue;
                };
                let content = value
                    .attr("content")
                    .or_else(|| value.attr("href"))
                    .or_else(|| value.attr("src"))
                    .map(str::to_string)
                    .unwrap_or_else(|| collapse(&prop.text().collect::<String>()));
                item.entry(name.to_string()).or_insert(content.into());
            }
            serde_json::Value::Object(item).to_string()
        })
        .collect()
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn compact_email_html(html: &str) -> WCompactEmail {
    let document = Html::parse_document(html);

    let mut state = Walk::default();
    for image in select(&document, "img").into_iter().filter(|image| {
        is_fixed_tracking_pixel(image)
            && !image.ancestors().filter_map(ElementRef::wrap).any(|node| {
                matches!(
                    node.value().name(),
                    "script" | "style" | "noscript" | "template" | "svg" | "head"
                )
            })
    }) {
        let label = clean(image.value().attr("alt").unwrap_or(""));
        if label.is_empty() || state.tracking_image_labels.contains(&label) {
            continue;
        }
        if label.len() > 512 || state.tracking_image_labels.len() >= MAX_IMAGES {
            state.truncated = true;
        } else {
            state.tracking_image_labels.push(label);
        }
    }
    if let Some(body) = select(&document, "body").into_iter().next() {
        walk(body, false, &mut state);
    }
    let mut kept = Vec::new();
    let mut demoted = Vec::new();
    for line in state
        .main
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        if is_footer_line(line) {
            demoted.push(line);
        } else {
            kept.push(line);
        }
    }
    let readable_chars = readable_chars(&state.main);
    let mut text = std::iter::chain(kept, demoted)
        .chain(
            state
                .footer
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty()),
        )
        .collect::<Vec<_>>()
        .join("\n");
    let visible = format!("{}\n{text}", state.preheader.as_deref().unwrap_or_default());
    let visible_lower = visible.to_lowercase();
    state.truncated |= state
        .hidden_cues
        .iter()
        .any(|cue| !contains_token(&visible_lower, &cue.to_lowercase()));
    let WPurchaseCues {
        cues,
        omitted: cues_omitted,
    } = purchase_cues(&visible);
    text.truncate(text.floor_char_boundary(MAX_TEXT_BYTES));

    let mut links: Vec<(usize, WEmailLink)> = Vec::new();
    for anchor in select(&document, "a[href]") {
        if anchor.ancestors().filter_map(ElementRef::wrap).any(|node| {
            matches!(
                node.value().name(),
                "script" | "style" | "noscript" | "template" | "svg" | "head"
            )
        }) {
            continue;
        }
        let Some(href) = anchor
            .value()
            .attr("href")
            .and_then(|raw| resolve(None, raw))
        else {
            continue;
        };
        let mut text = clean(&link_label(anchor));
        if text.is_empty() {
            // An image link reads as its picture's alt text.
            text = anchor
                .descendants()
                .filter_map(ElementRef::wrap)
                .find_map(|child| child.value().attr("alt").map(clean))
                .unwrap_or_default();
        }
        // A responsive copy can give one destination a different evidence label.
        if links
            .iter()
            .any(|(_, link)| link.href == href && link.text == text)
        {
            continue;
        }
        let score = cue_hits(&text) * 2 + cue_hits(&href);
        let url_cues = url_purchase_cues(&href);
        links.push((
            score,
            WEmailLink {
                href,
                text,
                cue: score > 0 || !url_cues.is_empty(),
                url_cues,
            },
        ));
    }
    // Stable: equally ranked links keep document order.
    links.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    let cue_links_omitted = links
        .iter()
        .skip(MAX_LINKS)
        .filter(|(_, link)| link.cue)
        .count();
    let links = links
        .into_iter()
        .take(MAX_LINKS)
        .map(|(_, link)| link)
        .collect();

    let mut unresolved_images = 0u32;
    let mut unresolved_image_sources = Vec::new();
    let mut retained_images = 0;
    let images: Vec<WEmailImage> = select(&document, "img")
        .into_iter()
        .filter(|image| !is_tracking_pixel(image) && !has_noncontent_ancestor(image))
        .filter_map(|image| {
            let Some(src) = image_source(&image).and_then(|source| resolve(None, source)) else {
                unresolved_images = unresolved_images.saturating_add(1);
                if let Some(source) = image_source(&image)
                    && source.len() <= 512
                    && unresolved_image_sources.len() < MAX_IMAGES
                {
                    unresolved_image_sources.push(source.to_string());
                }
                return None;
            };
            let alt = clean(image.value().attr("alt").unwrap_or_default());
            let url_cues = url_purchase_cues(&src);
            let cue =
                cue_hits(&alt) > 0 || !url_cues.is_empty() || !purchase_cues(&alt).cues.is_empty();
            retained_images += 1;
            let row_text = if retained_images <= MAX_IMAGES {
                image_row_text(image)
            } else {
                None
            };
            Some(WEmailImage {
                row_text,
                src,
                alt,
                cue,
                url_cues,
            })
        })
        .collect();
    let cue_images_omitted = images
        .iter()
        .skip(MAX_IMAGES)
        .filter(|image| image.cue)
        .count();
    let images_omitted = u32::try_from(images.len().saturating_sub(MAX_IMAGES)).unwrap_or(u32::MAX);
    let images = images.into_iter().take(MAX_IMAGES).collect();

    let mut structured_data = Vec::new();
    let mut structured_data_omitted = 0u32;
    let json_ld = select(&document, r#"script[type="application/ld+json"]"#)
        .into_iter()
        .map(|script| script.text().collect::<String>())
        .filter(|raw| !raw.trim().is_empty())
        .map(|raw| raw.trim().to_string());
    for block in json_ld.chain(microdata(&document)) {
        if block.len() > MAX_STRUCTURED_BYTES || structured_data.len() >= MAX_STRUCTURED_BLOCKS {
            structured_data_omitted += 1;
        } else {
            structured_data.push(block);
        }
    }

    WCompactEmail {
        text,
        preheader: state.preheader,
        links,
        cue_links_omitted: u32::try_from(cue_links_omitted).unwrap_or(u32::MAX),
        images,
        tracking_image_labels: state.tracking_image_labels,
        cue_images_omitted: u32::try_from(cue_images_omitted).unwrap_or(u32::MAX),
        unresolved_images,
        unresolved_image_sources,
        images_omitted,
        structured_data,
        structured_data_omitted,
        cues,
        cues_omitted,
        readable_chars,
        truncated: state.truncated,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_bounded_single_image_rows_supply_context() {
        let html = format!(
            r#"<ul>
          <li><img src="https://img.test/1">Blue <span hidden>red</span> mug</li>
          <li><img src="https://img.test/2">A<img src="https://img.test/3">B</li>
          <li><img src="https://img.test/4">{}</li>
          <li hidden><table><tr><td><img src="https://img.test/5">Secret</td></tr></table></li>
        </ul>"#,
            "x".repeat(321)
        );
        let read = compact_email_html(&html);
        assert_eq!(read.images.len(), 5);
        assert_eq!(read.images[0].row_text.as_deref(), Some("Blue mug"));
        assert!(read.images[1..].iter().all(|i| i.row_text.is_none()));
    }

    #[test]
    fn retains_responsive_hidden_image_evidence() {
        for label in [
            "Seasonal sale: shipping offers",
            "Receipt for order #SYN-12345 paid $42",
            "",
        ] {
            let email = compact_email_html(&format!(
                r#"<p>Account updates.</p><div style="display:none"><img src="https://example.test/receipt-mobile.png" alt="{label}" width="600" height="300"></div>"#,
            ));
            assert!(!email.truncated);
            assert_eq!(email.images.len(), 1);
            assert_eq!(email.images[0].alt, label);
            assert!(email.images[0].cue);
        }

        let unresolved = compact_email_html(
            r#"<p>Account updates.</p><div hidden><img src="cid:receipt" alt="Receipt"></div>"#,
        );
        assert_eq!(unresolved.unresolved_images, 1);
        assert_eq!(unresolved.unresolved_image_sources, vec!["cid:receipt"]);

        let normalized_away = compact_email_html(
            r#"<p>Community gardening news with seasonal tips and upcoming neighborhood events.</p><div hidden><img src="https://example.test/picture?amount=USD 42" alt="Garden tips" width="600" height="300"></div>"#,
        );
        assert!(normalized_away.truncated);
    }

    // Accessibility exclusion must not erase visually rendered Email evidence.
    #[test]
    fn keeps_aria_hidden_visual_email_evidence() {
        let picture = compact_email_html(
            r#"<p>Community gardening newsletter and neighborhood events with seasonal tips.</p><div aria-hidden="true"><img src="https://example.test/track/banner.png" width="600" height="200" alt="Seasonal gardening tips"></div>"#,
        );
        assert!(!picture.truncated);
        assert_eq!(picture.images.len(), 1);

        let receipt = compact_email_html(
            r#"<div aria-hidden="true">Receipt for order #SYN-12345 paid $42</div>"#,
        );
        assert!(receipt.text.contains("SYN-12345"));
        assert!(!receipt.truncated);

        let table = compact_email_html(
            r#"<table><tr><td><span aria-hidden="true">Synthetic kettle</span></td><td>$42</td></tr><tr><td>Tax</td><td>$3</td></tr></table>"#,
        );
        assert!(table.text.contains("Synthetic kettle | $42"));

        for hidden in [
            "hidden",
            "style=\"display:none\"",
            "style=\"visibility:hidden\"",
            "style=\"opacity:0\"",
        ] {
            let unavailable = compact_email_html(&format!(
                r#"<p>Community updates.</p><div aria-hidden="true" {hidden}>Receipt for order #SYN-12345 paid $42</div>"#,
            ));
            assert!(!unavailable.text.contains("SYN-12345"));
            assert!(unavailable.truncated);
        }
    }

    // Regression: retailer mail repeats its totals in a hidden mobile copy.
    // Flagging that as truncated sent the import coordinator to page ~100 KB
    // of raw HTML for evidence its compact text already held.
    #[test]
    fn hidden_duplicates_of_visible_purchase_text_are_not_truncation() {
        let duplicate = compact_email_html(
            r#"<table><tr><td>Synthetic kettle</td><td>$24.00</td></tr><tr><td>Subtotal</td><td>$24.00</td></tr><tr><td>Total</td><td>$26.10</td></tr></table><p>Order #SYN-12345</p><div style="display:none">Subtotal $24.00 Total $26.10 Order #SYN-12345</div>"#,
        );
        assert!(!duplicate.truncated);

        let hidden_only = compact_email_html(
            r#"<p>Thanks for shopping.</p><p>Order #SYN-12345</p><div style="display:none">Total $26.10</div>"#,
        );
        assert!(hidden_only.truncated);

        // A cue inside a longer visible token is not a repeat of it.
        let longer = compact_email_html(
            r#"<p>Order #SYN-12345 total $126.10, non-refundable.</p><div style="display:none">Refund for order #SYN-1234</div>"#,
        );
        assert!(longer.truncated);
    }

    #[test]
    fn accounts_for_hidden_receipt_evidence_in_data_tables() {
        let email = compact_email_html(
            r#"<p>Community updates.</p><table><tr><td>Workshop <span style="opacity:0">Receipt for order #SYN-12345 paid $42</span></td><td>Qty 2</td></tr><tr><td>Garden session</td><td>Qty 1</td></tr></table>"#,
        );
        assert!(!email.text.contains("SYN-12345"));
        assert!(email.truncated);
    }

    #[test]
    fn preserves_hidden_link_evidence_without_a_false_text_omission() {
        let email = compact_email_html(
            r#"<p>Community newsletter with gardening tips and upcoming neighborhood events.</p><a href="https://example.test/subscription" style="display:none">Manage preferences</a>"#,
        );
        assert!(!email.truncated);
        assert!(email.links.iter().any(|link| {
            link.href == "https://example.test/subscription" && link.text == "Manage preferences"
        }));

        let receipt = compact_email_html(
            r#"<p>Account updates.</p><div style="display:none"><a href="https://example.test/receipt">Receipt for order #SYN-12345 paid $42</a></div>"#,
        );
        assert!(receipt.truncated);
        assert!(
            receipt
                .links
                .iter()
                .any(|link| link.text.contains("SYN-12345"))
        );

        let malformed = compact_email_html(
            r#"<p>Account updates.</p><a style="display:none" href="receipt without a valid URL">Learn more</a>"#,
        );
        assert!(malformed.truncated);

        let normalized_away = compact_email_html(
            r#"<p>Community updates.</p><a style="display:none" href="https://example.test/pay?amount=USD 42">Learn more</a>"#,
        );
        assert!(normalized_away.truncated);

        let many = (0..MAX_LINKS + 1).map(|i| {
            format!(r#"<a style="display:none" href="https://example.test/track/{i}">Account link</a>"#)
        }).collect::<String>();
        let bounded = compact_email_html(&many);
        assert_eq!(bounded.links.len(), MAX_LINKS);
        assert_eq!(bounded.cue_links_omitted, 1);

        let duplicated = compact_email_html(
            r#"<a href="https://example.test/subscription">Preferences</a><div style="display:none"><a href="https://example.test/subscription">Account support</a></div>"#,
        );
        assert_eq!(duplicated.links.len(), 2);
        assert!(
            duplicated
                .links
                .iter()
                .any(|link| link.text == "Account support")
        );

        let inert = compact_email_html(
            r#"<p>Community updates.</p><template><a href="https://example.test/receipt">Receipt template</a></template>"#,
        );
        assert!(inert.links.is_empty());
    }

    #[test]
    fn retains_fixed_pixel_labels_without_false_omissions() {
        let email = compact_email_html(
            r#"<p>Community updates.</p><div style="display:none"><img width="1" height="1" src="https://example.test/open.gif" alt="Free shipping on orders over $50"></div>"#,
        );
        assert!(!email.truncated);
        assert!(email.images.is_empty());
        assert_eq!(
            serde_json::to_value(&email).unwrap()["tracking_image_labels"],
            serde_json::json!(["Free shipping on orders over $50"])
        );
    }

    #[test]
    fn hidden_tracking_pixels_do_not_omit_purchase_evidence() {
        let email = compact_email_html(
            r#"<p>Community updates and gardening tips.</p><div style="display:none"><img width="1" height="1" src="https://example.test/track/return/open.gif"></div>"#,
        );
        assert!(!email.truncated);
        assert!(email.images.is_empty());

        for dimensions in [
            r#"width="600" height="400""#,
            r#"width="600" height="0""#,
            r#"width="0" height="400""#,
            r#"style="width:1%;height:1em""#,
            r#"width="1" height="1" style="width:600px;height:400px""#,
            r#"width="1" height="1" style="min-width:600px;min-height:400px""#,
            r#"style="width:1px;width:600px;height:1px""#,
            "",
        ] {
            let receipt = compact_email_html(&format!(
                r#"<p>Community updates.</p><div style="display:none"><img {dimensions} src="https://example.test/receipt.png"></div>"#,
            ));
            // Either retain the actual picture or report that its purchase
            // evidence was lost; CSS conflicts must never silently erase it.
            assert!(
                receipt.truncated
                    || receipt.images.iter().any(|image| {
                        image.src == "https://example.test/receipt.png" && image.cue
                    }),
                "receipt dimensions: {dimensions}"
            );
        }
        let labeled_pixel = compact_email_html(
            r#"<p>Community updates.</p><div style="display:none"><img width="1" height="1" src="https://example.test/open.gif" alt="Receipt total $24"></div>"#,
        );
        assert!(!labeled_pixel.truncated);
        assert_eq!(labeled_pixel.tracking_image_labels, ["Receipt total $24"]);
    }

    #[test]
    fn inline_css_cascade_honors_last_and_important_declarations() {
        // Later width overrides 1px so a real image is retained rather than dropped as a pixel.
        let kept = compact_email_html(
            r#"<p>Order summary</p><img style="width:1px;width:600px;height:1px" src="https://example.test/banner.png" alt="Banner">"#,
        );
        assert_eq!(kept.images.len(), 1);
        assert_eq!(kept.images[0].src, "https://example.test/banner.png");

        // !important width beats a later non-important 1px override.
        let important_kept = compact_email_html(
            r#"<p>Order summary</p><img style="width:600px !important;width:1px;height:1px" src="https://example.test/hero.png" alt="Hero">"#,
        );
        assert_eq!(important_kept.images.len(), 1);
        assert_eq!(
            important_kept.images[0].src,
            "https://example.test/hero.png"
        );

        // Later display:block overrides display:none; uppercase DISPLAY:NONE and !important still hide.
        let visibility = compact_email_html(
            r#"<p style="display:none;display:block">Visible order #SYN-1</p><p style="DISPLAY:NONE">Hidden uppercase</p><p style="display:none !important;display:block">Hidden important</p>"#,
        );
        assert!(visibility.text.contains("Visible order #SYN-1"));
        assert!(!visibility.text.contains("Hidden uppercase"));
        assert!(!visibility.text.contains("Hidden important"));
    }

    #[test]
    fn image_source_filters_blank_and_data_uri_data_src() {
        let fallback = compact_email_html(
            r#"<img data-src="" srcset="https://example.test/from-srcset.png 1x"><img data-src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" srcset="https://example.test/from-srcset-2.png 1x">"#,
        );
        assert_eq!(fallback.unresolved_images, 0);
        assert!(fallback.unresolved_image_sources.is_empty());
        assert_eq!(
            fallback
                .images
                .iter()
                .map(|image| image.src.as_str())
                .collect::<Vec<_>>(),
            vec![
                "https://example.test/from-srcset.png",
                "https://example.test/from-srcset-2.png",
            ]
        );

        let data_only = compact_email_html(
            r#"<img data-src="" alt="Blank"><img data-src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Inline">"#,
        );
        assert!(data_only.unresolved_image_sources.is_empty());
    }

    const ORDER_TABLE: &str = include_str!("../fixtures/email/order-table.html");
    const NEWSLETTER: &str = include_str!("../fixtures/email/newsletter.html");
    const IMAGE_ONLY: &str = include_str!("../fixtures/email/image-only-receipt.html");
    const FORWARDED: &str = include_str!("../fixtures/email/forwarded.html");
    const JSON_LD_ORDER: &str = include_str!("../fixtures/email/json-ld-order.html");

    #[test]
    fn renders_an_order_confirmation_data_table_as_rows() {
        let email = compact_email_html(ORDER_TABLE);
        assert_eq!(
            email.preheader.as_deref(),
            Some("Order #SYN-40217 is confirmed")
        );
        assert!(
            email.text.contains(
                "Item | Qty | Price\nStoneware mixing bowl, 3 qt | 1 | $24.00\nBamboo spatula set | 2 | $18.50"
            ),
            "{}",
            email.text
        );
        assert!(email.text.contains("Order total | $54.20"));
        // The outer layout tables flatten to plain lines.
        assert!(
            email
                .text
                .starts_with("My account\nThanks for your order, Sam!")
        );
        // Footer lines move after the content.
        let footer = email.text.find("Unsubscribe").unwrap();
        assert!(footer > email.text.find("Track package").unwrap());
        assert!(
            email
                .text
                .ends_with("Example Shop, 100 Sample Street, Springfield")
        );
        assert!(!email.text.contains("color: #ffffff"));
        for cue in ["$24.00", "$54.20", "SYN-40217", "subtotal", "order total"] {
            assert!(
                email.cues.iter().any(|found| found == cue),
                "{cue}: {:?}",
                email.cues
            );
        }
        assert_eq!(
            email
                .links
                .iter()
                .map(|link| link.text.as_str())
                .collect::<Vec<_>>(),
            vec![
                "Track package",
                "View order",
                "Example Shop",
                "My account",
                "Shop the spring sale",
                "Unsubscribe",
                "Privacy policy"
            ]
        );
        assert!(email.links[0].cue && email.links[1].cue && !email.links[2].cue);
        // The 1×1 open pixel is dropped; the logo stays.
        assert_eq!(email.images.len(), 1);
        assert_eq!(email.images[0].alt, "Example Shop");
        assert!(!email.truncated);
    }

    #[test]
    fn keeps_a_newsletter_readable_without_purchase_cues() {
        let email = compact_email_html(NEWSLETTER);
        assert_eq!(
            email.preheader.as_deref(),
            Some("Five things to plant before the frost")
        );
        assert_eq!(email.cues, Vec::<String>::new());
        assert!(email.links.iter().all(|link| !link.cue));
        assert!(email.text.contains("Garlic, shallots and broad beans"));
        assert!(email.text.ends_with("Manage preferences | Unsubscribe"));
        // A missing alt never drops an image; the zero-size pixel is dropped.
        assert_eq!(email.images.len(), 3);
        assert_eq!(email.images[2].alt, "");
        assert!(email.readable_chars > 200);
    }

    #[test]
    fn reports_an_image_only_receipt_as_unreadable() {
        let email = compact_email_html(IMAGE_ONLY);
        assert_eq!(email.images.len(), 1);
        assert_eq!(
            email.images[0].src,
            "https://mail.example.test/receipt-body.png"
        );
        assert_eq!(email.readable_chars, 0);
        assert_eq!(email.cues, Vec::<String>::new());
    }

    #[test]
    fn reads_a_forwarded_invoice_inside_its_quote() {
        let email = compact_email_html(FORWARDED);
        assert!(
            email
                .text
                .contains("Invoice INV-20931 for the billing period")
        );
        assert!(email.text.contains("Water | 4,200 gal | $41.10"));
        assert!(email.text.contains("Amount due | $120.00"));
        for cue in ["INV-20931", "$120.00", "invoice", "amount due"] {
            assert!(
                email.cues.iter().any(|found| found == cue),
                "{cue}: {:?}",
                email.cues
            );
        }
        assert_eq!(email.links[0].text, "View invoice");
    }

    #[test]
    fn keeps_json_ld_and_microdata_orders_verbatim() {
        let email = compact_email_html(JSON_LD_ORDER);
        assert_eq!(email.structured_data.len(), 1);
        assert!(email.structured_data[0].contains(r#""orderNumber": "EB-778201""#));
        assert_eq!(
            email.text,
            "Thanks for shopping with Example Books.\nHelp centre"
        );

        let micro = compact_email_html(
            r#"<html><body>Account update<div itemscope itemtype="http://schema.org/Order"><meta itemprop="orderNumber" content="synthetic-order"><span itemprop="price">12.00</span></div></body></html>"#,
        );
        assert_eq!(
            micro.structured_data,
            vec![r#"{"@microdata":"http://schema.org/Order","orderNumber":"synthetic-order","price":"12.00"}"#.to_string()]
        );
    }

    #[test]
    fn finds_amounts_and_identifiers_in_their_written_form() {
        assert_eq!(
            purchase_cues(
                "Paid USD 12 and 12,50 € then $ 3. Order no. 55-A1; order#X99 ref #1234; total 2026 visits"
            )
            .cues,
            vec!["USD 12", "12,50 €", "$ 3", "55-A1", "X99", "1234"]
        );
        assert_eq!(
            purchase_cues("USDA grade, 3 eggs, #ff00ff").cues,
            Vec::<String>::new()
        );
        assert_eq!(purchase_cues("Bowl 1 $24.00").cues, vec!["$24.00"]);
    }

    #[test]
    fn counts_no_footer_or_url_as_readable() {
        assert_eq!(
            readable_chars(
                "Unsubscribe from these emails\nPrivacy policy · © 2026 Synthetic Shop\nhttps://example.test/a"
            ),
            0
        );
        assert_eq!(readable_chars("Order 12\nUnsubscribe"), 7);
        // A scheme in capitals is still a URL, not readable text.
        assert_eq!(
            readable_chars(&format!("HTTPS://example.test/{}", "a".repeat(100))),
            0
        );
        assert_eq!(
            readable_chars(
                "For assistance with this message please contact Synthetic Shop at 123 Sample Avenue. To stop future messages, unsubscribe."
            ),
            0
        );
    }

    #[test]
    fn reports_cues_past_its_bound() {
        let prices = (0..MAX_CUES + 5)
            .map(|cents| format!("${}.{:02}", 10 + cents / 100, cents % 100))
            .collect::<Vec<_>>()
            .join(" ");
        let found = purchase_cues(&format!("{prices} Order no. SYN-40217"));
        assert_eq!(found.cues.len(), MAX_CUES);
        assert_eq!(found.omitted, 6);
        assert!(!found.cues.iter().any(|cue| cue == "SYN-40217"));
        assert_eq!(purchase_cues("Bowl 1 $24.00").omitted, 0);
    }

    #[test]
    fn reads_no_order_from_addresses_colors_or_dates() {
        let ids = |text: &str| {
            identifiers(text)
                .into_iter()
                .map(str::to_string)
                .collect::<Vec<_>>()
        };
        for text in [
            "Sample Pet Shop Total: $29.91 Your receipt 201 W 11th St, Sampletown, NY 10014",
            "Your receipt 2221 15th St, Sampletown, CA 94114",
            "Receipt 5800 SAMPLE PKWY SAMPLETOWN CA 90230",
            "Synthetic Co 440 N Sample Ave #3955 Sampletown, CA 91723",
            "CUSTOMER COPY 200 Sample Ave, Suite #205 Sampletown, CA",
            "110 Sample Street, #6012, New York, NY 10005",
            "> > Delivery address > > 1700 Sample Street > > #201 > > Sampletown",
            "Your receipt > 201 > W 11th St",
            "a:visited { color: #d6001a; } .header a { color: #c5c5c5; }",
            "border-bottom: 6px solid #FF9900; height: 0px",
            "Reservation 03/04/2014 confirmed",
            "Order #1/4",
        ] {
            assert_eq!(ids(text), Vec::<String>::new(), "{text}");
        }
        for (text, expected) in [
            ("Order #4220 confirmed", vec!["4220", "4220"]),
            ("Invoice number 851 TRACK SHIPMENT", vec!["851"]),
            ("Confirmation: BD8DF4 Check-In", vec!["BD8DF4"]),
            ("Order 12345 shipped to St. Louis", vec!["12345"]),
            ("Order no. 113-6447960-2837002", vec!["113-6447960-2837002"]),
            ("Genius record #E79358 Sample Store", vec!["E79358"]),
        ] {
            assert_eq!(ids(text), expected, "{text}");
        }
    }

    #[test]
    fn reads_an_order_number_past_invisible_marks_and_a_cell_break() {
        for (text, expected) in [
            ("Order # \u{202B}204-5550123-0009876", "204-5550123-0009876"),
            ("Order #\u{200E}SYN-40217\u{200F}", "SYN-40217"),
            (
                "Order\u{200B} number: \u{2066}SYN-40217\u{2069}",
                "SYN-40217",
            ),
            ("Order number \u{2060} SYN-40217", "SYN-40217"),
            ("Order number | 880000000000000123", "880000000000000123"),
            ("Order # | SYN-40217", "SYN-40217"),
            ("Order ID: | SYN-40217 | Paid", "SYN-40217"),
        ] {
            let mut found = identifiers(text);
            found.dedup();
            assert_eq!(found, vec![expected], "{text:?}");
        }
        // A cell break is skipped only right after an order-number label.
        for text in [
            "Order | 5550123",
            "Your order | 94110",
            "Order details | 5550123",
            "Tracking number | 5550123",
            "Purchase order number: | 5550123",
            "Confirmation | 415-555-0123",
            "Order number | 12/03/2026",
            "Order number | Date | 5550123",
            "Order number | | 5550123",
            "Order number | 201 W 11th St",
        ] {
            assert_eq!(identifiers(text), Vec::<&str>::new(), "{text}");
        }
        let email =
            compact_email_html("<p>Order # <span>\u{202B}204-5550\u{200E}123-0009876</span></p>");
        assert_eq!(email.text, "Order # 204-5550123-0009876");
        assert_eq!(email.cues, vec!["204-5550123-0009876"]);
    }

    #[test]
    fn ignores_reference_id_message_footer_tokens() {
        for footer in [
            "Reference ID: [#0a1b2c3d4e5f60718293a4b5c6d7e8f9#]",
            "Reference ID: #0a1b2c3d4e5f60718293a4b5c6d7e8f9",
            "Reference ID: # 0a1b2c3d4e5f60718293a4b5c6d7e8f9",
            "Reference ID: 0a1b2c3d4e5f60718293a4b5c6d7e8f9",
            "reference id: [#0a1b2c3d4e5f60718293a4b5c6d7e8f9#]",
        ] {
            assert_eq!(
                identifiers(footer),
                Vec::<&str>::new(),
                "identifiers should ignore {footer}"
            );
            assert_eq!(
                purchase_cues(footer).cues,
                Vec::<String>::new(),
                "purchase_cues should ignore {footer}"
            );
            assert!(
                is_message_reference_id(footer, "0a1b2c3d4e5f60718293a4b5c6d7e8f9"),
                "is_message_reference_id should match {footer}"
            );
            assert!(
                is_message_reference_id(footer, "0A1B2C3D4E5F60718293A4B5C6D7E8F9"),
                "is_message_reference_id should match uppercase in {footer}"
            );
        }

        // Real references and IDs must still be extracted and must not match the footer check.
        for (text, expected) in [
            ("Booking reference: ABC123", "ABC123"),
            ("Reference number 12345", "12345"),
            ("Order reference: A-100", "A-100"),
            ("Reference: A-100", "A-100"),
            ("Transaction ID: TX-9001", "TX-9001"),
            ("Order ID: ORD-7001", "ORD-7001"),
            ("Booking Reference ID: AB1234", "AB1234"),
            ("Reference ID: A-4417", "A-4417"),
        ] {
            assert_eq!(identifiers(text), vec![expected], "{text}");
            assert!(!is_message_reference_id(text, expected), "{text}");
        }

        let mixed = "Order ID: ORD-7001\nReference ID: [#0a1b2c3d4e5f60718293a4b5c6d7e8f9#]";
        assert_eq!(identifiers(mixed), vec!["ORD-7001"]);
        assert!(is_message_reference_id(
            mixed,
            "0a1b2c3d4e5f60718293a4b5c6d7e8f9"
        ));
        assert!(!is_message_reference_id(mixed, "ORD-7001"));
    }

    #[test]
    fn reports_its_own_text_bound() {
        let body = "<p>Receipt line é</p>".repeat(MAX_TEXT_BYTES / 10);
        let email = compact_email_html(&format!(
            "<html><body>{body}<p>Total $9.99</p></body></html>"
        ));
        assert!(email.truncated);
        assert!(email.text.len() <= MAX_TEXT_BYTES);
        assert!(!email.text.contains("$9.99"));
    }
}
