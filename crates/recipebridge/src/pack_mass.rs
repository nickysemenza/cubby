use std::sync::LazyLock;

use ingredient::fraction::VULGAR_FRACTIONS;
use ingredient::unit::{ConversionTarget, Measure, MeasureConversions, MeasureKind, Unit};
use regex::Regex;
use serde::Serialize;
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

static MASS_LABEL: LazyLock<Regex> = LazyLock::new(|| {
    pattern(&format!(
        r"^(.*?[0-9{VULGAR_FRACTIONS}])[[:space:]]*((?i-u:[a-z]+(?:[[:space:]]+[a-z]+)*))\.?$"
    ))
});
static COUNT_LABEL: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r"(?i-u)^[[:space:]]*([0-9]+)[[:space:]]*-?[[:space:]]*(?:count|ct)\.?[[:space:]]*$")
});
static PER_PIECE: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i-u)[[:space:]]+(?:each|patt(?:y|ies)|pieces?|portions?)$"));
static TOTAL: LazyLock<Regex> = LazyLock::new(|| pattern(r"(?i-u)[[:space:]]+total$"));
static MULTIPACK: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^([0-9]+)[[:space:]]*[xX×][[:space:]]*(.+)$"));
static CONVERSIONS: LazyLock<MeasureConversions> = LazyLock::new(|| MeasureConversions::new(&[]));

fn pattern(source: &str) -> Regex {
    Regex::new(source).unwrap_or_else(|_| unreachable!())
}

fn positive(value: f64) -> Option<f64> {
    (value.is_finite() && value > 0.0).then_some(value)
}

/// Convert a positive, explicitly weighed quantity to pounds.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn mass_to_lb(value: f64, unit: &str) -> Option<f64> {
    let measure = Measure::new(unit, positive(value)?);
    match measure.unit() {
        Unit::Pound => Some(value),
        Unit::Ounce => positive(value / 16.0),
        _ if measure.kind() == MeasureKind::Weight => {
            let converted = CONVERSIONS.convert(&measure, ConversionTarget::Unit(Unit::Pound))?;
            positive(converted.value())
        }
        _ => None,
    }
}

/// Parse one exact mass label, with a weight unit and no trailing qualifiers.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn parse_mass_lb(label: &str) -> Option<f64> {
    let captures = MASS_LABEL.captures(label.trim())?;
    let quantity = ingredient::parse_quantity(&captures[1]).ok()?;
    if quantity.upper_value().is_some() {
        return None;
    }
    mass_to_lb(quantity.value(), &captures[2])
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WPackMass {
    pub total_lb: f64,
    pub piece_lb: Option<f64>,
}

/// Read the mass of one package from a verified size label. A comma count
/// pairs with a per-piece label unless the mass is explicitly marked as total.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn parse_pack_mass(size: &str) -> Option<WPackMass> {
    let size = size.trim();
    let (mass, count) = if let Some((mass, count)) = size.split_once(',') {
        let count = COUNT_LABEL.captures(count)?[1].parse::<u32>().ok()?;
        if count == 0 {
            return None;
        }
        if let Some(total) = TOTAL.find(mass.trim()) {
            return Some(WPackMass {
                total_lb: parse_mass_lb(&mass.trim()[..total.start()])?,
                piece_lb: None,
            });
        }
        (PER_PIECE.replace(mass.trim(), ""), count)
    } else if let Some(parts) = MULTIPACK.captures(size) {
        let count = parts[1].parse::<u32>().ok()?;
        (parts.get(2)?.as_str().into(), count)
    } else {
        return Some(WPackMass {
            total_lb: parse_mass_lb(size)?,
            piece_lb: None,
        });
    };
    let piece_lb = parse_mass_lb(&mass)?;
    Some(WPackMass {
        total_lb: positive(piece_lb * f64::from(count))?,
        piece_lb: Some(piece_lb),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_verified_pack_mass() {
        for (label, expected) in [
            ("5 pounds", 5.0),
            ("24 oz", 1.5),
            ("1.25 lb, 4-count", 5.0),
            ("2 lb total, 3-count", 2.0),
            ("1/4 lb Patty, 12-count", 3.0),
            ("8 × ½ lb", 4.0),
            ("1 1/2 lbs", 1.5),
        ] {
            assert_eq!(
                parse_pack_mass(label).unwrap().total_lb,
                expected,
                "{label}"
            );
        }
        assert!((parse_pack_mass("2x500g").unwrap().total_lb - 2.204_622_62).abs() < 1e-5);
    }

    #[test]
    fn rejects_unverified_or_ambiguous_pack_mass() {
        for label in [
            "2",
            "1/4",
            "1/0 lb",
            "0 lb",
            "-2 lb",
            "2-3 lb",
            "$3.49/lb",
            "$3.49 / 1 lb",
            "12 fl oz",
            "2 lb, 0-count",
            "2 lb, 1.5-count",
            "2 lb, 3-count, 4-count",
            "2 lb, 1 lb",
            "2 lb total, 0-count",
            "2 lb, 3-count, 6 lb total",
            "2 lb capacity",
            "3 × 4 × 1 lb",
        ] {
            assert_eq!(parse_pack_mass(label), None, "{label}");
        }
    }
}
