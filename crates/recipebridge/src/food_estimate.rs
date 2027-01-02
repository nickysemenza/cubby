//! Heuristic voice and freeform-text food estimate parser, shared by the web
//! fast-log sheet (WASM) and native Apple `FoodEstimateEngine` (UniFFI).
//!
//! Intentionally never fabricates calories or macros that were not stated —
//! it splits multi-item phrases, extracts any stated quantity (including
//! fractions and known culinary units) and inline macros (`450 kcal`,
//! `30g protein`, `40c`, `15f`, `8g fiber`), and hands structured drafts to
//! the correction UI so the member confirms or adjusts before saving.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

/// Quantity + canonical unit extracted from the start of a food estimate phrase.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WFoodEstimateAmount {
    pub value: f64,
    pub unit: String,
}

/// One structured editable draft item parsed from a spoken or typed food phrase.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(rename_all = "camelCase")]
pub struct WFoodEstimateDraft {
    pub id: String,
    pub name: String,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "WFoodEstimateAmount | null"))]
    pub amount: Option<WFoodEstimateAmount>,
    pub kcal: String,
    pub protein: String,
    pub carbs: String,
    pub fat: String,
    pub fiber: String,
    pub is_estimate: bool,
    /// True when the user stated at least one macro in the phrase.
    pub has_parsed_macros: bool,
}

/// `WFoodEstimateDraft[]` as a single wasm return value (`wasm-bindgen` cannot
/// return a bare `Vec<TsifyStruct>` directly).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(transparent)]
pub struct WFoodEstimateDrafts(pub Vec<WFoodEstimateDraft>);

static SEGMENT_DELIM_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)(?:\n|;|,|\band\b|\bplus\b|\bwith\b)").ok());

static LEADING_FILLER_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:i\s+(?:had|ate|logged)\s+|about\s+|roughly\s+|around\s+)").ok()
});

static KCAL_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:~|about\s+)?(\d+(?:\.\d+)?)\s*(?:kcal|calories?|cals?)\b").ok()
});

static PROTEIN_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:~|about\s+)?(\d+(?:\.\d+)?)\s*(?:g(?:rams?)?\s*(?:of\s+)?protein\b|p\b)")
        .ok()
});

static CARBS_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:~|about\s+)?(\d+(?:\.\d+)?)\s*(?:(?:g(?:rams?)?\s*(?:of\s+)?)?(?:carbs?|carbohydrates?)\b|c\b)",
    )
    .ok()
});

static FAT_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:~|about\s+)?(\d+(?:\.\d+)?)\s*(?:g(?:rams?)?\s*(?:of\s+)?fat\b|f\b)").ok()
});

static FIBER_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:~|about\s+)?(\d+(?:\.\d+)?)\s*(?:g(?:rams?)?\s*(?:of\s+)?fiber\b)").ok()
});

static QTY_UNIT_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"^(\d+\s+\d+/\d+|\d+/\d+|\d+(?:\.\d+)?)\s*([a-zA-Z]+)\b\s*(?:(?i:of)\s+)?(.*)$")
        .ok()
});

/// Canonical known-unit lookup and normalization. Returns `Some(canonical_unit)`
/// for all recognized culinary and countable units (`"egg"`/`"eggs"` stay as
/// `"egg"` so the caller can preserve `"Eggs ..."` in the item name).
fn normalize_known_unit(lower: &str) -> Option<&'static str> {
    match lower {
        "g" | "gram" | "grams" => Some("g"),
        "kg" => Some("kg"),
        "oz" | "ounce" | "ounces" => Some("oz"),
        "lb" | "lbs" => Some("lb"),
        "ml" => Some("ml"),
        "l" => Some("l"),
        "cup" | "cups" => Some("cup"),
        "tbsp" | "tablespoon" | "tablespoons" => Some("tbsp"),
        "tsp" | "teaspoon" | "teaspoons" => Some("tsp"),
        "serving" | "servings" => Some("serving"),
        "slice" | "slices" => Some("slice"),
        "piece" | "pieces" => Some("piece"),
        "scoop" | "scoops" => Some("scoop"),
        "bowl" | "bowls" => Some("bowl"),
        "plate" => Some("plate"),
        "can" => Some("can"),
        "bottle" => Some("bottle"),
        "bar" => Some("bar"),
        "egg" | "eggs" => Some("egg"),
        _ => None,
    }
}

fn parse_number_token(text: &str) -> Option<f64> {
    let n = if let Some((left, den_str)) = text.split_once('/') {
        let den: f64 = den_str.trim().parse().ok()?;
        if den == 0.0 {
            return None;
        }
        let mut parts = left.split_whitespace();
        let first = parts.next()?;
        match parts.next() {
            Some(second) => {
                if parts.next().is_some() {
                    return None;
                }
                let whole: f64 = first.parse().ok()?;
                let num: f64 = second.parse().ok()?;
                whole + num / den
            }
            None => {
                let num: f64 = first.parse().ok()?;
                num / den
            }
        }
    } else {
        text.trim().parse::<f64>().ok()?
    };
    (n.is_finite() && n > 0.0).then_some(n)
}

fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for word in text.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

/// Split a phrase on newlines, semicolons, non-numeric commas (`1,200` stays
/// intact), `"and"`, `"plus"`, or `"with <digit>"`.
fn split_segments(cleaned: &str) -> Vec<&str> {
    let Some(re) = SEGMENT_DELIM_RE.as_ref() else {
        return vec![cleaned];
    };
    let mut out = Vec::new();
    let mut last = 0;
    for m in re.find_iter(cleaned) {
        let tok = m.as_str();
        let after = &cleaned[m.end()..];
        if tok == "," && after.as_bytes().first().is_some_and(u8::is_ascii_digit) {
            continue;
        }
        if tok.eq_ignore_ascii_case("with") {
            let trimmed_ws = after.trim_start_matches(char::is_whitespace);
            let has_ws = trimmed_ws.len() < after.len();
            let followed_by_digit = trimmed_ws
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_digit);
            if !(has_ws && followed_by_digit) {
                continue;
            }
        }
        let part = cleaned[last..m.start()].trim();
        if !part.is_empty() {
            out.push(part);
        }
        last = m.end();
    }
    let tail = cleaned[last..].trim();
    if !tail.is_empty() {
        out.push(tail);
    }
    out
}

/// Extract the first matching macro number and remove its token from `working`.
/// When `disallow_trailing_hyphen` is true, hyphenated adjectives such as
/// `20g fat-free yogurt` are skipped instead of being misparsed as a macro.
fn extract_macro(
    working: &mut String,
    re: &Option<Regex>,
    disallow_trailing_hyphen: bool,
) -> String {
    let Some(re) = re.as_ref() else {
        return String::new();
    };
    let found = re.captures_iter(working).find_map(|caps| {
        let full = caps.get(0)?;
        let val = caps.get(1)?;
        if disallow_trailing_hyphen && working[full.end()..].starts_with('-') {
            return None;
        }
        Some((full.start(), full.end(), val.as_str().to_string()))
    });
    if let Some((start, end, value)) = found {
        let mut rebuilt = String::with_capacity(working.len());
        rebuilt.push_str(&working[..start]);
        rebuilt.push(' ');
        rebuilt.push_str(&working[end..]);
        *working = collapse_whitespace(&rebuilt);
        value
    } else {
        String::new()
    }
}

/// Parse a spoken or typed food phrase into structured editable draft entries.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn parse_food_estimate_heuristic(transcript: &str) -> WFoodEstimateDrafts {
    let cleaned = transcript.trim();
    if cleaned.is_empty() {
        return WFoodEstimateDrafts(Vec::new());
    }

    let segments = split_segments(cleaned);
    let drafts = segments
        .into_iter()
        .enumerate()
        .map(|(index, segment)| {
            let mut working = match LEADING_FILLER_RE.as_ref() {
                Some(re) => re.replace(segment, "").trim().to_string(),
                None => segment.to_string(),
            };

            let kcal = extract_macro(&mut working, &KCAL_RE, false);
            let protein = extract_macro(&mut working, &PROTEIN_RE, true);
            let carbs = extract_macro(&mut working, &CARBS_RE, true);
            let fat = extract_macro(&mut working, &FAT_RE, true);
            let fiber = extract_macro(&mut working, &FIBER_RE, true);

            let mut amount = None;
            if let Some(re) = QTY_UNIT_RE.as_ref()
                && let Some(caps) = re.captures(&working)
                && let (Some(num_m), Some(unit_m)) = (caps.get(1), caps.get(2))
            {
                let value = parse_number_token(num_m.as_str());
                let raw_unit = unit_m.as_str().to_string();
                let rest = caps.get(3).map_or("", |m| m.as_str()).trim().to_string();
                if let Some(value) = value {
                    let lower_unit = raw_unit.to_ascii_lowercase();
                    if let Some(unit) = normalize_known_unit(&lower_unit) {
                        if unit == "egg" {
                            amount = Some(WFoodEstimateAmount {
                                value,
                                unit: "each".to_string(),
                            });
                            working = if rest.is_empty() {
                                "Eggs".to_string()
                            } else {
                                format!("Eggs {rest}")
                            };
                        } else {
                            amount = Some(WFoodEstimateAmount {
                                value,
                                unit: unit.to_string(),
                            });
                            working = if rest.is_empty() {
                                segment.to_string()
                            } else {
                                rest
                            };
                        }
                    } else {
                        amount = Some(WFoodEstimateAmount {
                            value,
                            unit: "each".to_string(),
                        });
                        working = if rest.is_empty() {
                            raw_unit
                        } else {
                            format!("{raw_unit} {rest}")
                        };
                    }
                }
            }

            let trimmed = working.trim_matches(|c| matches!(c, '-' | '·' | ':' | ','));
            let name = collapse_whitespace(trimmed);
            let mut chars = name.chars();
            let formatted_name = match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => format!("Food item {}", index + 1),
            };

            let has_parsed_macros = !kcal.is_empty()
                || !protein.is_empty()
                || !carbs.is_empty()
                || !fat.is_empty()
                || !fiber.is_empty();

            WFoodEstimateDraft {
                id: format!("draft-{index}"),
                name: formatted_name,
                amount,
                kcal,
                protein,
                carbs,
                fat,
                fiber,
                is_estimate: true,
                has_parsed_macros,
            }
        })
        .collect();

    WFoodEstimateDrafts(drafts)
}

/// Macro-implied calories (`4*P + 4*C + 9*F`) rounded to the nearest whole
/// kilocalorie (half toward +∞, matching JS `Math.round`). Returns `None` when
/// no positive finite macro is present.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn implied_macro_kcal(
    protein: Option<f64>,
    carbs: Option<f64>,
    fat: Option<f64>,
) -> Option<f64> {
    let p = protein.unwrap_or(0.0);
    let c = carbs.unwrap_or(0.0);
    let f = fat.unwrap_or(0.0);
    if !p.is_finite() || !c.is_finite() || !f.is_finite() {
        return None;
    }
    if p <= 0.0 && c <= 0.0 && f <= 0.0 {
        return None;
    }
    let total = p * 4.0 + c * 4.0 + f * 9.0;
    total.is_finite().then(|| (total + 0.5).floor())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_compiled_regexes_are_valid() {
        assert!(SEGMENT_DELIM_RE.is_some());
        assert!(LEADING_FILLER_RE.is_some());
        assert!(KCAL_RE.is_some());
        assert!(PROTEIN_RE.is_some());
        assert!(CARBS_RE.is_some());
        assert!(FAT_RE.is_some());
        assert!(FIBER_RE.is_some());
        assert!(QTY_UNIT_RE.is_some());
    }

    #[test]
    fn keeps_compound_food_names_and_parses_full_macro_unit_phrases() {
        let parsed = parse_food_estimate_heuristic(
            "20g fat-free yogurt and 0/4 cups oatmeal 20g carbohydrates",
        )
        .0;
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "Fat-free yogurt");
        assert_eq!(
            parsed[0].amount,
            Some(WFoodEstimateAmount {
                value: 20.0,
                unit: "g".to_string(),
            })
        );
        assert_eq!(parsed[0].fat, "");
        assert_eq!(parsed[1].amount, None);
        assert_eq!(parsed[1].carbs, "20");
    }

    #[test]
    fn parses_spoken_notes_without_inventing_unstated_macros() {
        let parsed =
            parse_food_estimate_heuristic("200g Greek yogurt 180 kcal 18p 10c 5f and 1 banana").0;
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "draft-0");
        assert_eq!(parsed[0].name, "Greek yogurt");
        assert_eq!(
            parsed[0].amount,
            Some(WFoodEstimateAmount {
                value: 200.0,
                unit: "g".to_string(),
            })
        );
        assert_eq!(parsed[0].kcal, "180");
        assert_eq!(parsed[0].protein, "18");
        assert_eq!(parsed[0].carbs, "10");
        assert_eq!(parsed[0].fat, "5");
        assert!(parsed[0].has_parsed_macros);
        assert!(parsed[0].is_estimate);

        assert_eq!(parsed[1].id, "draft-1");
        assert_eq!(parsed[1].name, "Banana");
        assert_eq!(
            parsed[1].amount,
            Some(WFoodEstimateAmount {
                value: 1.0,
                unit: "each".to_string(),
            })
        );
        assert_eq!(parsed[1].kcal, "");
        assert_eq!(parsed[1].protein, "");
        assert!(!parsed[1].has_parsed_macros);
        assert!(parsed[1].is_estimate);
    }

    #[test]
    fn large_spoken_numbers_and_stated_fiber_survive() {
        let parsed =
            parse_food_estimate_heuristic("Synthetic food 100000000000000000000 kcal 3 g fiber").0;
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].name, "Synthetic food");
        assert_eq!(parsed[0].kcal, "100000000000000000000");
        assert_eq!(parsed[0].fiber, "3");
        assert_eq!(parsed[0].amount, None);
    }

    #[test]
    fn parses_mixed_and_simple_fractions_and_all_known_units() {
        let parsed = parse_food_estimate_heuristic(
            "I had 1 1/2 cups of oats, 1/2 tbsp peanut butter plus 2 eggs scrambled with 2 scoops whey",
        )
        .0;
        assert_eq!(parsed.len(), 4);
        assert_eq!(
            parsed[0].amount,
            Some(WFoodEstimateAmount {
                value: 1.5,
                unit: "cup".to_string(),
            })
        );
        assert_eq!(parsed[0].name, "Oats");
        assert_eq!(
            parsed[1].amount,
            Some(WFoodEstimateAmount {
                value: 0.5,
                unit: "tbsp".to_string(),
            })
        );
        assert_eq!(parsed[1].name, "Peanut butter");
        assert_eq!(
            parsed[2].amount,
            Some(WFoodEstimateAmount {
                value: 2.0,
                unit: "each".to_string(),
            })
        );
        assert_eq!(parsed[2].name, "Eggs scrambled");
        assert_eq!(
            parsed[3].amount,
            Some(WFoodEstimateAmount {
                value: 2.0,
                unit: "scoop".to_string(),
            })
        );
        assert_eq!(parsed[3].name, "Whey");

        // All 35 canonical unit spellings normalize as expected.
        let cases = [
            ("g", "g"),
            ("gram", "g"),
            ("grams", "g"),
            ("kg", "kg"),
            ("oz", "oz"),
            ("ounce", "oz"),
            ("ounces", "oz"),
            ("lb", "lb"),
            ("lbs", "lb"),
            ("ml", "ml"),
            ("l", "l"),
            ("cup", "cup"),
            ("cups", "cup"),
            ("tbsp", "tbsp"),
            ("tablespoon", "tbsp"),
            ("tablespoons", "tbsp"),
            ("tsp", "tsp"),
            ("teaspoon", "tsp"),
            ("teaspoons", "tsp"),
            ("serving", "serving"),
            ("servings", "serving"),
            ("slice", "slice"),
            ("slices", "slice"),
            ("piece", "piece"),
            ("pieces", "piece"),
            ("scoop", "scoop"),
            ("scoops", "scoop"),
            ("bowl", "bowl"),
            ("bowls", "bowl"),
            ("plate", "plate"),
            ("can", "can"),
            ("bottle", "bottle"),
            ("bar", "bar"),
            ("egg", "egg"),
            ("eggs", "egg"),
        ];
        for (raw, expected) in cases {
            assert_eq!(normalize_known_unit(raw), Some(expected), "unit {raw}");
        }
    }

    #[test]
    fn with_without_quantity_stays_together_and_empty_returns_empty() {
        assert!(parse_food_estimate_heuristic("   ").0.is_empty());
        let parsed = parse_food_estimate_heuristic("Oatmeal with berries ~350 calories").0;
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].name, "Oatmeal with berries");
        assert_eq!(parsed[0].kcal, "350");
    }

    #[test]
    fn skips_hyphenated_macro_adjective_and_still_extracts_later_macro() {
        let parsed = parse_food_estimate_heuristic("20g fat-free yogurt 2g fat").0;
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].name, "Fat-free yogurt");
        assert_eq!(parsed[0].fat, "2");
        assert_eq!(
            parsed[0].amount,
            Some(WFoodEstimateAmount {
                value: 20.0,
                unit: "g".to_string(),
            })
        );
    }

    #[test]
    fn implied_macro_kcal_matches_web_and_edge_cases() {
        assert_eq!(
            implied_macro_kcal(Some(30.0), Some(50.0), Some(15.0)),
            Some(455.0)
        );
        assert_eq!(implied_macro_kcal(None, None, None), None);
        assert_eq!(implied_macro_kcal(Some(0.0), Some(0.0), Some(0.0)), None);
        assert_eq!(
            implied_macro_kcal(Some(f64::INFINITY), Some(10.0), Some(5.0)),
            None
        );
        assert_eq!(implied_macro_kcal(Some(0.125), None, None), Some(1.0));
    }
}
