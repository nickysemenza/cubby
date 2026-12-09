//! Unit-conversion exports: kind conversion, explained paths, and island/bridge
//! detection for the unit-mapping graph.

use std::{collections::HashSet, str::FromStr};

use ingredient::unit::{
    ConversionStep, Measure, MeasureConversions, MeasureKind, convert_measure_with_graph,
    convert_measure_with_qualifier_explained, find_connected_components, is_valid,
    known_aliases_for_kinds, make_graph,
};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

#[cfg(any(feature = "wasm", test))]
use crate::WMeasureOk;
use crate::{WAmount, WMeasureResult, WUnitMappings};
#[cfg(feature = "wasm")]
use crate::{from_js, to_js};

/// One hop of an explained conversion path (mirrors `ConversionStep`). Units are
/// the normalized graph nodes (cup amounts enter at `tsp`, money at `cent`).
#[derive(Serialize, Deserialize, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WConversionStep {
    pub from_unit: String,
    pub to_unit: String,
    pub factor: f64,
}

impl From<ConversionStep> for WConversionStep {
    fn from(s: ConversionStep) -> Self {
        Self {
            from_unit: s.from_unit.to_str().into_owned(),
            to_unit: s.to_unit.to_str().into_owned(),
            factor: s.factor,
        }
    }
}

/// An explained conversion: the converted amount plus the unit-graph path that
/// produced it (both null when no path exists). The conversion's "show your
/// work" — a bogus route (e.g. grams reaching money via a serving-count `whole`
/// edge) reads right off the steps.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WAmountExplained {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub result: Option<WAmount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub path: Option<Vec<WConversionStep>>,
}

// Hand-authored boundary type that can't be derived: `AmountKind`, a
// `nutrient:${string}` template-literal union. Only the wasm build has a JS
// value to carry it, so the exports that take or return it are wasm-only; their
// native cores below take the kind as a string.
#[cfg(feature = "wasm")]
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "AmountKind")]
    pub type WAmountKind;
}

#[cfg(feature = "wasm")]
#[wasm_bindgen(typescript_custom_section)]
const HAND_AUTHORED_TS: &str = r#"
type AmountKind = "weight" | "volume" | "money" | "calories" | "time" | "temperature" | "length" | "other" | `nutrient:${string}`;
"#;

/// Disconnected components (islands) of a unit-mapping graph: a list of groups,
/// each a list of unit strings. `transparent` → `type WUnitIslands = string[][]`.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WUnitIslands(pub Vec<Vec<String>>);

/// Detect disconnected components (islands) in the unit-mapping graph. Infallible
/// — `find_connected_components` always returns (an empty list when the graph is
/// fully connected or has <2 nodes).
#[cfg_attr(all(feature = "wasm", feature = "worker"), wasm_bindgen)]
pub fn detect_unit_mapping_islands(mappings: WUnitMappings) -> WUnitIslands {
    WUnitIslands(find_connected_components(&make_graph(&mappings.to_pairs())))
}

/// The built-in "native" bridge edges the unit-graph viz should draw, as
/// `[unitA, unitB]` pairs in the caller's ORIGINAL unit strings. `transparent` →
/// `type WUnitBridges = [string, string][]`.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WUnitBridges(pub Vec<(String, String)>);

/// Compute the native bridge edges for the unit-mapping graph viz.
///
/// The viz draws stored mappings as solid edges; the engine additionally knows
/// built-in same-dimension conversions (cup↔tbsp) and strips portion modifiers
/// ("tbsp, drained" ↔ cup), so two units the stored edges leave in separate
/// pieces can still be convertible. Without a bridge those pieces float apart in
/// the layout even though `conversionCoverage` reports them connected.
/// Returns the *minimal* set of edges: for each engine component the stored edges
/// split across more than one piece, one edge per extra piece (preferring a
/// same-kind endpoint pair so the bridge reads as a real conversion). A
/// genuinely-disconnected unit — its own island — gets no edge.
/// Backed directly by upstream `MeasureConversions::implicit_bridges`.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn unit_graph_bridges(mappings: WUnitMappings) -> WUnitBridges {
    if mappings.0.is_empty() {
        return WUnitBridges(Vec::new());
    }
    let pairs = mappings.to_pairs();
    let conversions = MeasureConversions::new(&pairs);
    let edges: Vec<(&str, &str)> = mappings
        .0
        .iter()
        .map(|m| (m.a.unit.as_str(), m.b.unit.as_str()))
        .collect();
    let bridges = conversions
        .implicit_bridges(&edges)
        .into_iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect();
    WUnitBridges(bridges)
}

/// The native core of `conv_amount_to_kind`: everything after the JsValue
/// `target_kind` is deserialized to `kind_str`, so the from_str + convert + error
/// logic is exercised under `cargo test` without a wasm runtime.
///
/// `from_str` is currently infallible (an unknown kind becomes `other:<s>`), so
/// the `map_err` is dead today — but keep it: it returns an error rather than
/// panicking if upstream ever makes the parse fallible. `measure_kind_from_str_contract`
/// pins the current behavior and would flag that change.
#[cfg(any(feature = "wasm", test))]
fn conv_to_kind_core(
    pairs: &[(Measure, Measure)],
    kind_str: &str,
    measure: &Measure,
) -> Result<WAmount, String> {
    let kind =
        MeasureKind::from_str(kind_str).map_err(|_| format!("Invalid amount kind: {kind_str}"))?;
    measure
        .convert_measure_via_mappings(kind.clone(), pairs)
        .ok_or_else(|| format!("Failed to convert '{measure}' to '{kind}'"))
        .map(WAmount::from)
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn conv_amount_to_kind(
    mappings: WUnitMappings,
    target_kind_w: WAmountKind,
    amount_w: WAmount,
) -> Result<WAmount, String> {
    let kind_str: String = from_js(target_kind_w, "amount kind")?;
    conv_to_kind_core(&mappings.to_pairs(), &kind_str, &amount_w.to_measure())
}

/// `WAmount[]` (`transparent` → `type WAmounts = WAmount[]`), the batched input
/// for `conv_amounts_to_kind`.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(transparent)]
pub struct WAmounts(pub Vec<WAmount>);

/// `WMeasureResult[]` (`transparent` → `type WMeasureResults = WMeasureResult[]`),
/// the batched output of `conv_amounts_to_kind`.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WMeasureResults(pub Vec<WMeasureResult>);

/// The native core of `conv_amounts_to_kind`: batched sibling of
/// `conv_to_kind_core` that builds the conversion graph ONCE (`make_graph`) and
/// converts every measure against it, instead of the per-call rebuild that
/// `conv_amount_to_kind`/`convert_measure_via_mappings` does. Exists for callers
/// re-valuing many amounts against one product's mapping graph (e.g. re-pricing
/// every inventory row for a product) — the same one-call-builds-the-graph
/// pattern `evaluate_availability` and `cost_recipes` already use.
///
/// A single unconvertible measure becomes an error result at its index (the same
/// message `conv_to_kind_core` would return for it alone) rather than aborting
/// the batch — one bad row must not blank out every other row's valuation.
#[cfg(any(feature = "wasm", test))]
fn conv_to_kind_core_batch(
    pairs: &[(Measure, Measure)],
    kind_str: &str,
    measures: &[Measure],
) -> Result<Vec<WMeasureResult>, String> {
    let kind =
        MeasureKind::from_str(kind_str).map_err(|_| format!("Invalid amount kind: {kind_str}"))?;
    let graph = make_graph(pairs);
    Ok(measures
        .iter()
        .map(
            |measure| match convert_measure_with_graph(measure, kind.clone(), &graph) {
                Some(converted) => {
                    let amount = WAmount::from(converted);
                    WMeasureResult::Ok(WMeasureOk {
                        ok: true,
                        value: amount.value,
                        unit: amount.unit,
                        upper_value: amount.upper_value,
                    })
                }
                None => WMeasureResult::err(format!("Failed to convert '{measure}' to '{kind}'")),
            },
        )
        .collect())
}

/// Batched sibling of `conv_amount_to_kind`: converts N amounts against ONE
/// unit-mapping graph, built once. Output order matches input order; see
/// `conv_to_kind_core_batch` for the per-amount error semantics. The outer
/// `Result` is only for whole-call failures (an invalid `target_kind_w`) — a
/// per-amount miss is carried in-band as an `Err` element instead.
#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn conv_amounts_to_kind(
    mappings: WUnitMappings,
    target_kind_w: WAmountKind,
    amounts: WAmounts,
) -> Result<WMeasureResults, String> {
    let kind_str: String = from_js(target_kind_w, "amount kind")?;
    let measures: Vec<Measure> = amounts.0.iter().map(WAmount::to_measure).collect();
    conv_to_kind_core_batch(&mappings.to_pairs(), &kind_str, &measures).map(WMeasureResults)
}

/// Convert an amount to a target kind AND return the conversion path traversed
/// (which unit-mapping edges, with their factors). Result/path are null when no
/// path exists. Powers the costing debug/explain surfaces.
#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn conv_amount_explain(
    mappings: WUnitMappings,
    target_kind_w: WAmountKind,
    amount_w: WAmount,
) -> Result<WAmountExplained, String> {
    let measure = amount_w.to_measure();
    let kind_str: String = from_js(target_kind_w, "amount kind")?;
    // Defensive map_err — see conv_amount_to_kind: `from_str` is infallible today.
    let kind =
        MeasureKind::from_str(&kind_str).map_err(|_| format!("Invalid amount kind: {kind_str}"))?;
    let graph = make_graph(&mappings.to_pairs());

    Ok(
        match convert_measure_with_qualifier_explained(&measure, None, kind, &graph) {
            Some((m, steps)) => WAmountExplained {
                result: Some(m.into()),
                path: Some(steps.into_iter().map(WConversionStep::from).collect()),
            },
            None => WAmountExplained {
                result: None,
                path: None,
            },
        },
    )
}

/// One base-kind directional probe result from [`unit_graph_diagnostics`].
#[derive(Serialize, Deserialize, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WCoveragePair {
    pub from: String,
    pub to: String,
    pub success: bool,
}

/// Combined conversion-coverage probes and disconnected-island detection built
/// on a single `MeasureGraph` construction (replaces 6-7 separate crossings).
#[derive(Serialize, Deserialize, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WUnitGraphDiagnostics {
    pub pairs: Vec<WCoveragePair>,
    pub islands: Vec<Vec<String>>,
}

const COVERAGE_PROBES: &[(&str, &str, &str)] = &[
    ("g", "weight", "volume"),
    ("g", "weight", "money"),
    ("g", "weight", "calories"),
    ("ml", "volume", "money"),
    ("ml", "volume", "calories"),
    ("$", "money", "calories"),
];

/// Evaluate conversion coverage across `kinds` and detect disconnected islands
/// using one `MeasureGraph` build.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn unit_graph_diagnostics(
    mappings: WUnitMappings,
    kinds: Vec<String>,
) -> WUnitGraphDiagnostics {
    let graph = make_graph(&mappings.to_pairs());
    let kind_set: HashSet<&str> = kinds.iter().map(String::as_str).collect();
    let pairs = COVERAGE_PROBES
        .iter()
        .filter(|(_, from, to)| kind_set.contains(from) && kind_set.contains(to))
        .map(|(unit, from, to)| {
            let success = MeasureKind::from_str(to).ok().is_some_and(|target| {
                convert_measure_with_graph(&Measure::new(unit, 1.0), target, &graph).is_some()
            });
            WCoveragePair {
                from: (*from).to_string(),
                to: (*to).to_string(),
                success,
            }
        })
        .collect();
    let islands = find_connected_components(&graph);
    WUnitGraphDiagnostics { pairs, islands }
}

/// One target-kind entry returned by [`conv_amount_explain_kinds`].
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WAmountExplainedKind {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub result: Option<WAmount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub path: Option<Vec<WConversionStep>>,
}

/// `WAmountExplainedKind[]` (`transparent` → `type WAmountExplainedKinds = WAmountExplainedKind[]`).
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WAmountExplainedKinds(pub Vec<WAmountExplainedKind>);

/// Explain conversions from `amount_w` to every kind in `target_kinds` using a
/// single `MeasureGraph` build (cuts `ConversionDialog` from 16 builds to 1).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn conv_amount_explain_kinds(
    mappings: WUnitMappings,
    target_kinds: Vec<String>,
    amount_w: WAmount,
) -> Result<WAmountExplainedKinds, String> {
    let measure = amount_w.to_measure();
    let graph = make_graph(&mappings.to_pairs());
    let mut out = Vec::with_capacity(target_kinds.len());
    for kind_str in target_kinds {
        let kind = MeasureKind::from_str(&kind_str)
            .map_err(|_| format!("Invalid amount kind: {kind_str}"))?;
        let (result, path) =
            match convert_measure_with_qualifier_explained(&measure, None, kind, &graph) {
                Some((m, steps)) => (
                    Some(m.into()),
                    Some(steps.into_iter().map(WConversionStep::from).collect()),
                ),
                None => (None, None),
            };
        out.push(WAmountExplainedKind {
            kind: kind_str,
            result,
            path,
        });
    }
    Ok(WAmountExplainedKinds(out))
}

/// Primitive unit classification without allocating a `{ value, unit }` serde
/// object or throwing on unknown units. Returns `None` for unclassified (`Other`)
/// units so callers get a nullable kind directly.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn unit_kind(unit: &str) -> Option<String> {
    let kind = Measure::new(unit, 1.0).kind();
    if matches!(kind, MeasureKind::Other(_)) {
        None
    } else {
        Some(kind.to_str().into_owned())
    }
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn is_valid_unit(unit: &str, extra_units: Vec<String>) -> bool {
    is_valid(&HashSet::from_iter(extra_units), unit)
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn amount_kind(amount: WAmount) -> Result<WAmountKind, String> {
    let kind = amount.to_measure().kind();
    to_js(&kind.to_str(), "amount kind").map(Into::into)
}

/// Multiply an amount by a recipe scale factor, leaving non-scalable kinds
/// (length, time, temperature, money, calories, nutrients) untouched — doubling
/// a recipe must not turn a 9-inch pan into an 18-inch one.
///
/// TS calls this instead of multiplying `value` itself: the scalable-kind rule
/// lives upstream in `Measure::scale`, and a second copy in TS is exactly the
/// layering violation AGENTS.md forbids.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn scale_amount(amount: WAmount, factor: f64) -> WAmount {
    amount.scale(factor)
}

/// Every plain-word spelling the grammar accepts for a WEIGHT or VOLUME unit,
/// longest first, derived directly from `ingredient::unit::known_aliases_for_kinds`.
///
/// Restricted to ASCII lowercase letters and spaces so callers (including the
/// Postgres `~* '...(${alternation})\M'` prefilter) can interpolate the
/// alternation verbatim with word-boundary anchors.
#[cfg_attr(all(feature = "wasm", feature = "worker"), wasm_bindgen)]
pub fn size_unit_aliases() -> Vec<String> {
    known_aliases_for_kinds(&[MeasureKind::Weight, MeasureKind::Volume])
        .into_iter()
        .filter(|alias| {
            !alias.is_empty()
                && alias
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte == b' ')
        })
        .collect()
}

// Golden tests — drift tripwires for the ingredient crate's unit-conversion
// surface (pinned by exact git rev). `detect_unit_mapping_islands` and
// `is_valid_unit` take native types and run
// directly. `amount_kind` / `conv_amount_*` round-trip through `WAmountKind` (a
// JsValue extern type, `wasm` only) and so can't run natively — instead we pin the upstream
// engine they wrap (`Measure::kind`, `MeasureKind::from_str`,
// `convert_measure_with_graph_explained`), which is the actual drift surface.
// Complementary to the food_mappings.rs graph tests, not duplicative.
#[cfg(test)]
mod tests {
    use super::*;
    use ingredient::unit::Unit;

    /// The exported vocabulary must not miss a unit the grammar knows — a gap
    /// here is invisible downstream, where it just looks like a product title
    /// nobody proposed a size for.
    ///
    /// The `match` is exhaustive ON PURPOSE: a new `Unit` variant upstream
    /// fails to COMPILE here, which is the only tripwire that fires before the
    /// gap ships. The second assertion then checks the split against
    /// `Unit::kind()` itself, so the roster below cannot claim a partition the
    /// grammar disagrees with.
    #[test]
    fn size_unit_aliases_cover_every_weight_and_volume_unit() {
        let canonical = |u: &Unit| -> Option<String> {
            match u {
                Unit::Milligram
                | Unit::Gram
                | Unit::Kilogram
                | Unit::Ounce
                | Unit::Pound
                | Unit::Milliliter
                | Unit::Centiliter
                | Unit::Deciliter
                | Unit::Liter
                | Unit::Teaspoon
                | Unit::Dessertspoon
                | Unit::Tablespoon
                | Unit::Cup
                | Unit::Pint
                | Unit::Quart
                | Unit::Gallon
                | Unit::FluidOunce
                | Unit::Stick => Some(u.to_str().into_owned()),
                Unit::Cent
                | Unit::Dollar
                | Unit::KCal
                | Unit::Second
                | Unit::Minute
                | Unit::Hour
                | Unit::Day
                | Unit::Fahrenheit
                | Unit::Celsius
                | Unit::Degree
                | Unit::Inch
                | Unit::Whole
                | Unit::Each
                | Unit::Batch
                | Unit::Other(_) => None,
            }
        };

        let all = [
            Unit::Milligram,
            Unit::Gram,
            Unit::Kilogram,
            Unit::Ounce,
            Unit::Pound,
            Unit::Milliliter,
            Unit::Centiliter,
            Unit::Deciliter,
            Unit::Liter,
            Unit::Teaspoon,
            Unit::Dessertspoon,
            Unit::Tablespoon,
            Unit::Cup,
            Unit::Pint,
            Unit::Quart,
            Unit::Gallon,
            Unit::FluidOunce,
            Unit::Stick,
            Unit::Cent,
            Unit::Dollar,
            Unit::KCal,
            Unit::Second,
            Unit::Minute,
            Unit::Hour,
            Unit::Day,
            Unit::Fahrenheit,
            Unit::Celsius,
            Unit::Degree,
            Unit::Inch,
            Unit::Whole,
            Unit::Each,
            Unit::Batch,
        ];

        let aliases = size_unit_aliases();
        for unit in &all {
            let is_size = matches!(unit.kind(), MeasureKind::Weight | MeasureKind::Volume);
            assert_eq!(
                canonical(unit).is_some(),
                is_size,
                "roster disagrees with Unit::kind() for {unit}"
            );
            if let Some(spelling) = canonical(unit) {
                assert!(
                    aliases.contains(&spelling),
                    "exported vocabulary is missing {spelling}"
                );
            }
        }
    }

    /// The exported shortlist must agree with the amount parser consumers call.
    /// Grammar upgrades can add spellings such as "litre", but a spelling still
    /// parsed as "whole" must never become a weight/volume proposal.
    #[test]
    fn size_unit_aliases_agree_with_amount_parser() {
        let aliases = size_unit_aliases();
        for spelling in aliases.iter().map(String::as_str) {
            let parsed = crate::parse::parse_amount(&format!("1 {spelling}"));
            let is_size = parsed.as_ref().is_ok_and(|amount| {
                Unit::from_str(&amount.unit).is_ok_and(|unit| {
                    matches!(unit.kind(), MeasureKind::Weight | MeasureKind::Volume)
                })
            });
            assert!(
                is_size,
                "exported vocabulary disagrees with amount parser for {spelling}"
            );
            assert_eq!(
                parsed.expect("parsed size").value,
                1.0,
                "amount for {spelling}"
            );
        }
        // Plurals are derived from `strip_plural`, not appended by the caller.
        for present in [
            "oz", "ounce", "ounces", "lb", "lbs", "pound", "pounds", "g", "grams", "kg", "ml",
            "liters", "gallons", "quarts", "fl oz",
        ] {
            assert!(
                aliases.contains(&present.to_string()),
                "expected {present} in the exported vocabulary"
            );
        }
    }

    /// Callers `join("|")` this straight into a regex alternation, where order
    /// IS semantics: with "oz" first, "12 fl oz" matches the bare ounce and the
    /// proposal comes out as a weight instead of a volume.
    #[test]
    fn size_unit_aliases_are_ordered_longest_first() {
        let aliases = size_unit_aliases();
        let position = |needle: &str| {
            aliases
                .iter()
                .position(|alias| alias == needle)
                .unwrap_or_else(|| panic!("{needle} missing"))
        };
        assert!(position("fl oz") < position("oz"));
        assert!(position("ounces") < position("ounce"));
        for pair in aliases.windows(2) {
            assert!(
                pair[0].len() >= pair[1].len(),
                "{:?} sorts before the longer {:?}",
                pair[0],
                pair[1]
            );
        }
    }
    use ingredient::unit::{
        Measure, MeasureKind, convert_measure_with_graph_explained, make_graph,
    };
    use rstest::rstest;
    use std::collections::HashSet;
    use std::str::FromStr;

    use crate::WUnitMapping;

    fn amt(value: f64, unit: &str) -> WAmount {
        WAmount {
            unit: unit.to_string(),
            value,
            upper_value: None,
        }
    }
    fn mapping(av: f64, au: &str, bv: f64, bu: &str) -> WUnitMapping {
        WUnitMapping {
            a: amt(av, au),
            b: amt(bv, bu),
            source: None,
            source_metadata: None,
        }
    }

    /// A graph whose edges all reach the standard unit graph is one component, so
    /// no product is flagged (problems.ts gates on `len >= 2`): cup→g joins the
    /// volume/weight graph and g→$ extends it.
    #[test]
    fn islands_connected_graph_is_one_component() {
        let connected = WUnitMappings(vec![
            mapping(1.0, "cup", 120.0, "g"),
            mapping(100.0, "g", 2.0, "dollar"),
        ]);
        assert_eq!(detect_unit_mapping_islands(connected).0.len(), 1);
    }

    /// Custom units unreachable from the standard graph island off into their own
    /// group — the disconnected shape problems.ts flags.
    #[test]
    fn islands_disconnected_units_form_separate_groups() {
        let two = WUnitMappings(vec![
            mapping(1.0, "cup", 120.0, "g"),
            mapping(1.0, "widget", 3.0, "gadget"),
        ]);
        let islands = detect_unit_mapping_islands(two).0;
        assert_eq!(islands.len(), 2);
        assert!(
            islands.iter().any(|g| {
                g.contains(&"widget".to_string()) && g.contains(&"gadget".to_string())
            })
        );
    }

    /// A bridge edge set as unordered `{a|b}` keys, so assertions don't depend on
    /// which endpoint the algorithm picked as `a` vs `b`.
    fn bridge_keys(b: WUnitBridges) -> HashSet<String> {
        b.0.into_iter()
            .map(|(a, b)| {
                let mut pair = [a, b];
                pair.sort();
                pair.join("|")
            })
            .collect()
    }

    /// The islanded-price bug: food edges (g↔kcal, g↔"tbsp, drained"), a cup price
    /// (cup↔$), and a drained→tbsp conversion. The engine connects cup into the
    /// food cluster via a built-in volume edge, but the stored edges leave cup/$ a
    /// separate piece — so one bridge is emitted, preferring the volume pair
    /// cup↔tbsp over an arbitrary cross-kind one.
    #[test]
    fn bridges_reconnect_islanded_price() {
        let mappings = WUnitMappings(vec![
            mapping(100.0, "g", 387.0, "kcal"),
            mapping(1.0, "g", 0.0667, "tbsp, drained"),
            mapping(1.0, "cup", 5.0, "dollar"),
            mapping(1.0, "tbsp, drained", 1.0, "tbsp"),
        ]);
        let keys = bridge_keys(unit_graph_bridges(mappings));
        assert_eq!(keys, HashSet::from(["cup|tbsp".to_string()]));
    }

    /// The gallery fixture analog: a cup→g density edge and an lb price. lb is
    /// connected to the cluster only through the built-in weight family, so the
    /// bridge is the weight pair g↔lb.
    #[test]
    fn bridges_reconnect_weight_priced_unit() {
        let mappings = WUnitMappings(vec![
            mapping(1.0, "cup", 120.0, "g"),
            mapping(2.0, "lb", 5.0, "dollar"),
        ]);
        let keys = bridge_keys(unit_graph_bridges(mappings));
        assert_eq!(keys, HashSet::from(["g|lb".to_string()]));
    }

    /// Genuinely-disconnected units (no built-in conversion bridges them) get no
    /// edge — the fix must not over-connect a real island.
    #[test]
    fn bridges_leave_true_islands_separate() {
        let mappings = WUnitMappings(vec![
            mapping(1.0, "cup", 120.0, "g"),
            mapping(1.0, "widget", 3.0, "gadget"),
        ]);
        assert!(bridge_keys(unit_graph_bridges(mappings)).is_empty());
    }

    /// `is_valid_unit`: a known unit is valid, a bogus one isn't, and one supplied
    /// only via `extra_units` becomes valid.
    #[test]
    fn is_valid_unit_known_bogus_and_extra() {
        assert!(is_valid_unit("g", vec![]));
        assert!(!is_valid_unit("zzzq", vec![]));
        assert!(is_valid_unit("zzzq", vec!["zzzq".to_string()]));
    }

    /// `amount_kind`'s underlying logic — `Measure::kind()` → `MeasureKind::to_str()`.
    /// Note an unknown unit does NOT error: it classifies as `other:<unit>` (so the
    /// public fn has no error path for unknown units), and per-nutrient units map
    /// to the `nutrient:*` template the AmountKind union carries.
    #[rstest]
    #[case("g", "weight")]
    #[case("cup", "volume")]
    #[case("dollar", "money")]
    #[case("kcal", "calories")]
    #[case("min", "time")]
    #[case("g protein", "nutrient:g protein")]
    #[case("bogusunit", "other:bogusunit")]
    fn amount_kind_classification(#[case] unit: &str, #[case] expected: &str) {
        let kind = amt(1.0, unit).to_measure().kind();
        assert_eq!(&*kind.to_str(), expected);
    }

    /// `scale_amount` takes and returns a plain `WAmount`, so unlike its
    /// `amount_kind` neighbour the exported fn itself runs natively. The kind
    /// rule it delegates to is pinned in `amount_scale_tests`; this covers the
    /// export TS actually calls, including that it leaves a pan/oven/timer alone.
    #[rstest]
    #[case("g", 200.0)]
    #[case("cup", 200.0)]
    #[case("inch", 100.0)]
    #[case("min", 100.0)]
    #[case("°F", 100.0)]
    fn scale_amount_applies_the_kind_rule(#[case] unit: &str, #[case] expected: f64) {
        let scaled = scale_amount(amt(100.0, unit), 2.0);
        assert_eq!(scaled.value, expected);
        assert_eq!(scaled.unit, unit);
    }

    /// The kind-string contract `conv_amount_to_kind` / `conv_amount_explain`
    /// depend on (via `MeasureKind::from_str`). NB it's infallible: a known kind
    /// round-trips and an unknown string falls back to `other:<s>` rather than
    /// erroring — so the public fns' `.map_err("Invalid amount kind")` branch is
    /// effectively unreachable. Pinning this means a future upstream change that
    /// makes `from_str` reject unknowns (re-arming that branch) is noticed here.
    #[test]
    fn measure_kind_from_str_contract() {
        assert_eq!(MeasureKind::from_str("weight").unwrap().to_str(), "weight");
        assert_eq!(
            MeasureKind::from_str("not-a-kind").unwrap().to_str(),
            "other:not-a-kind"
        );
    }

    /// `conv_amount_to_kind`'s own logic (from_str + convert + the documented-dead
    /// error branch), exercised natively via the extracted core: a reachable kind
    /// converts; an unreachable one returns the public fn's error (not a panic).
    #[test]
    fn conv_to_kind_core_converts_and_errors() {
        let pairs = WUnitMappings(vec![mapping(1.0, "cup", 120.0, "g")]).to_pairs();
        let ok = conv_to_kind_core(&pairs, "weight", &Measure::new("cup", 2.0)).expect("cup→g");
        assert_eq!((ok.unit.as_str(), ok.value), ("g", 240.0));
        // No volume→money edge → the public fn's error path.
        assert!(conv_to_kind_core(&pairs, "money", &Measure::new("cup", 2.0)).is_err());
    }

    /// `conv_to_kind_core_batch` must agree with N sequential `conv_to_kind_core`
    /// calls, in the same order — the whole point of building the graph once is
    /// that it must not change what any individual conversion returns.
    #[test]
    fn batch_matches_sequential_individual_calls() {
        let pairs = WUnitMappings(vec![mapping(1.0, "cup", 120.0, "g")]).to_pairs();
        let measures = vec![
            Measure::new("cup", 1.0),
            Measure::new("cup", 2.0),
            Measure::new("cup", 3.0),
        ];
        let batch = conv_to_kind_core_batch(&pairs, "weight", &measures).expect("batch converts");
        assert_eq!(batch.len(), measures.len());
        for (measure, result) in measures.iter().zip(batch.iter()) {
            let single = conv_to_kind_core(&pairs, "weight", measure).expect("single converts");
            match result {
                WMeasureResult::Ok(ok) => {
                    assert_eq!(ok.value, single.value);
                    assert_eq!(ok.unit, single.unit);
                }
                WMeasureResult::Err(e) => panic!("expected Ok, got error: {}", e.error),
            }
        }
    }

    /// An unconvertible amount in the middle of a batch must not disturb its
    /// neighbors — the whole reason per-amount failure is in-band rather than an
    /// outer `Result` is so one bad row doesn't blank out every other row.
    #[test]
    fn a_miss_at_one_index_does_not_disturb_others() {
        let pairs = WUnitMappings(vec![mapping(1.0, "cup", 120.0, "g")]).to_pairs();
        let measures = vec![
            Measure::new("cup", 1.0),    // converts
            Measure::new("dollar", 5.0), // no volume/weight->money edge
            Measure::new("cup", 3.0),    // converts
        ];
        let batch = conv_to_kind_core_batch(&pairs, "weight", &measures)
            .expect("whole call still succeeds");
        match &batch[0] {
            WMeasureResult::Ok(ok) => assert_eq!((ok.unit.as_str(), ok.value), ("g", 120.0)),
            WMeasureResult::Err(e) => panic!("expected Ok at index 0, got error: {}", e.error),
        }
        assert!(matches!(batch[1], WMeasureResult::Err(_)));
        match &batch[2] {
            WMeasureResult::Ok(ok) => assert_eq!((ok.unit.as_str(), ok.value), ("g", 360.0)),
            WMeasureResult::Err(e) => panic!("expected Ok at index 2, got error: {}", e.error),
        }
    }

    /// Empty input must return empty output without panicking (no `graph`
    /// construction edge case, no index-out-of-bounds on an empty measures slice).
    #[test]
    fn empty_amounts_yields_empty_results() {
        let pairs = WUnitMappings(vec![mapping(1.0, "cup", 120.0, "g")]).to_pairs();
        let batch = conv_to_kind_core_batch(&pairs, "weight", &[]).expect("empty batch succeeds");
        assert!(batch.is_empty());
    }

    /// A count target must keep its fraction. `MeasureKind::Other(_)` normalizes to
    /// a whole count, so while the engine rounded results to an integer this
    /// returned 0 — and every caller guarding on `value > 0` read "no path" from
    /// what was really a perfectly good conversion. That's how the equivalence
    /// report (`existingRatioFor` in routers/recipe/analysis.ts) reported
    /// "1 bunch kale = 5 cups" as a novel equivalence the graph already covered.
    #[test]
    fn conv_to_kind_core_keeps_a_fractional_count() {
        let pairs = WUnitMappings(vec![mapping(1.0, "bunch", 5.0, "cup")]).to_pairs();
        let r =
            conv_to_kind_core(&pairs, "other:bunch", &Measure::new("cup", 1.0)).expect("cup→bunch");
        assert_eq!(r.value, 0.2);
    }

    /// `conv_amount_explain`'s happy path: the engine it wraps converts 2 cup → g
    /// and returns a non-empty step path.
    #[test]
    fn conv_explain_happy_path() {
        let graph = make_graph(&WUnitMappings(vec![mapping(1.0, "cup", 120.0, "g")]).to_pairs());
        let (m, steps) = convert_measure_with_graph_explained(
            &Measure::new("cup", 2.0),
            MeasureKind::Weight,
            &graph,
        )
        .expect("cup→g path");
        assert_eq!(m.value(), 240.0);
        assert_eq!(&*m.unit().to_str(), "g");
        assert!(!steps.is_empty());
    }

    /// The no-path case: no edge bridges volume to money, so the engine returns
    /// `None` (the public fn's `{result: None, path: None}`).
    #[test]
    fn conv_explain_no_path_is_none() {
        let graph = make_graph(&WUnitMappings(vec![mapping(1.0, "cup", 120.0, "g")]).to_pairs());
        assert!(
            convert_measure_with_graph_explained(
                &Measure::new("cup", 2.0),
                MeasureKind::Money,
                &graph,
            )
            .is_none()
        );
    }

    #[test]
    fn pint_converts_to_two_cups_and_expanded_v2_units_convert() {
        let pairs = WUnitMappings(vec![mapping(1.0, "cup", 240.0, "g")]).to_pairs();
        let pint_to_weight =
            conv_to_kind_core(&pairs, "weight", &Measure::new("pint", 1.0)).expect("pint→g");
        assert!((pint_to_weight.value - 480.0).abs() < 1e-3);
        assert_eq!(pint_to_weight.unit, "g");

        use ingredient::unit::{ConversionTarget, MeasureConversions};
        let pint_to_cups = MeasureConversions::new(&[])
            .convert(
                &Measure::new("pint", 1.0),
                ConversionTarget::Unit(Unit::Cup),
            )
            .expect("pint→cup");
        assert_eq!(&*pint_to_cups.unit().to_str(), "cup");
        assert!((pint_to_cups.value() - 2.0).abs() < 1e-6);

        let pint_to_vol =
            conv_to_kind_core(&pairs, "volume", &Measure::new("pint", 1.0)).expect("pint→volume");
        assert_eq!(pint_to_vol.unit, "ml");
        assert!((pint_to_vol.value - 473.176).abs() < 0.1);

        let dl_to_ml =
            conv_to_kind_core(&pairs, "volume", &Measure::new("dl", 2.0)).expect("dl→ml");
        assert_eq!(dl_to_ml.unit, "ml");
        assert!((dl_to_ml.value - 200.0).abs() < 1e-6);

        let mg_to_g =
            conv_to_kind_core(&pairs, "weight", &Measure::new("mg", 500.0)).expect("mg→g");
        assert_eq!(mg_to_g.unit, "g");
        assert!((mg_to_g.value - 0.5).abs() < 1e-6);
    }
}
