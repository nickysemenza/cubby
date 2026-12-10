//! Availability evaluator: "do I have what this needs, and what am I short?".
//!
//! The shared engine behind "what can I make?", the `find_cookable_recipes`
//! agent tool, and the meal-planning shopping list. Reconciliation runs on the
//! same product graph kernel as costing, so package isolation has one home
//! instead of a parallel TS copy.
//!
//! A group is one ingredient's needs (one need for recipe availability, many for
//! the aggregated shopping list) against its products' on-hand inventory. The
//! caller (TS) owns the DB loads and shapes the result into the zod output
//! types; this owns the unit math and the status verdict.
//!
//! Hardening that TS couldn't express: the `Basis` coherence enum makes a
//! mixed-unit aggregate ("2 cup" + "300 g") return `Incoherent` → `unconvertible`
//! instead of silently summing into a meaningless total, and non-finite values
//! are dropped before they can poison a sum.

use ingredient::unit::{Measure, MeasureKind};
use ingredient::{DensityQualifier, IngredientUsage};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::WAmount;
use crate::costing::ProductGraphs;
use crate::food_mappings::WProductInput;
use crate::reconcile::finite;

/// Tiny tolerance so float rounding doesn't flip an exact match to "short".
/// The only copy: the shopping list re-verdicts through
/// [`availability_status_for`] rather than carrying its own.
const COVERAGE_EPSILON: f64 = 1e-6;

/// One need: an authored amount plus the index of the line that needs it, echoed
/// back in `sources` so the caller can attribute each contribution to its meal.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WAvailabilityNeed {
    pub amount: WAmount,
    pub line_index: u32,
    /// Optional lines do not trigger required shortfalls.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub optional: bool,
    /// Optional persisted v2 usage role (e.g. `seasoning`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "IngredientUsage | null"))]
    pub usage: Option<IngredientUsage>,
    /// Optional volume-to-weight density qualifier (e.g. `chopped`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "DensityQualifier | null"))]
    pub density_qualifier: Option<DensityQualifier>,
}

/// One product backing an ingredient: its synthesis input (mappings derived
/// Rust-side) plus the on-hand inventory entries for that product.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WAvailabilityProduct {
    pub product: WProductInput,
    pub on_hand: Vec<WAmount>,
}

/// One substitutable alternate ingredient (for `"buttermilk or plain yogurt"`,
/// or quantified `"3 garlic bulbs or 180g fresh root ginger"`).
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WAvailabilityAlternate {
    pub ingredient_id: String,
    #[serde(default)]
    pub option_index: u32,
    #[serde(default)]
    pub usually_on_hand: bool,
    pub products: Vec<WAvailabilityProduct>,
    /// Optional per-option needs when the alternate has its own quantity
    /// (falls back to the primary group's required needs when absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub needs: Option<Vec<WAvailabilityNeed>>,
}

/// One ingredient's needs against its inventory. `key` is opaque — echoed back so
/// the caller can zip results onto its own rows (a row index for recipe
/// availability, an ingredient id for the aggregated shopping list).
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WAvailabilityGroup {
    pub key: String,
    /// Household planning metadata. This never changes the inventory verdict:
    /// it only marks the group covered for recipe planning when stock is not
    /// known to cover it.
    #[serde(default)]
    pub usually_on_hand: bool,
    pub needs: Vec<WAvailabilityNeed>,
    pub products: Vec<WAvailabilityProduct>,
    /// Substitutable alternate ingredients: availability is satisfied if the
    /// primary OR ANY alternate covers the need.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub alternates: Vec<WAvailabilityAlternate>,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WAvailabilityInput {
    pub groups: Vec<WAvailabilityGroup>,
}

/// Status verdict. Mirrors the zod `ingredientAvailabilityStatus` minus
/// `subrecipe` (sub-recipes never reach the evaluator — the caller handles them).
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
// `from_wasm_abi` too: `availability_status_for` takes a prior verdict back in.
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(rename_all = "lowercase")]
pub enum WAvailabilityStatus {
    /// Enough on hand.
    Ok,
    /// Some on hand, but not enough.
    Short,
    /// None on hand.
    Missing,
    /// On hand, but its unit can't be reconciled with the need.
    Unconvertible,
}

/// One need's contribution, in the basis unit, tagged with its line index.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WAvailabilitySource {
    pub line_index: u32,
    /// Null when the group needs cannot be expressed in one comparable unit.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub need_value: Option<f64>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(rename_all = "lowercase")]
pub enum WAvailabilitySourceKind {
    Inventory,
    Assumed,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WAvailabilityGroupResult {
    pub key: String,
    pub basis_unit: String,
    /// Null when authored needs use incompatible units. This is deliberately
    /// distinct from `have_value: null`, which means stock cannot be compared.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub need_value: Option<f64>,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub have_value: Option<f64>,
    pub status: WAvailabilityStatus,
    /// Planning coverage, which may be satisfied by `usually_on_hand` while
    /// `status` still records missing or uncertain actual stock.
    pub covered: bool,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "WAvailabilitySourceKind | null"))]
    pub availability_source: Option<WAvailabilitySourceKind>,
    /// `need - have`, floored at zero. `None` when on-hand isn't known — see
    /// `shortfall_for`.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub shortfall: Option<f64>,
    /// Cheapest estimated cost to buy `shortfall` across priced products for this
    /// group, or `None` when `shortfall` is zero/unknown or no price path exists.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub estimated_cost: Option<f64>,
    pub sources: Vec<WAvailabilitySource>,
    /// Present when a substitutable alternate ingredient satisfied or improved
    /// availability for this group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub satisfied_by_alternate_id: Option<String>,
    /// Option index of the alternate that satisfied or improved availability.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub satisfied_by_option_index: Option<u32>,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WAvailabilityResult {
    pub groups: Vec<WAvailabilityGroupResult>,
}

/// The unit a group's need/have are compared in. Prefer a grams basis (every
/// need converts to weight); else the needs' shared authored unit. `Incoherent`
/// — needs span multiple authored units with no common weight basis — is the
/// type-level guard against summing apples and oranges: an exhaustive match must
/// handle it, so it can't silently become a bogus total the way the old TS sum
/// did.
enum Basis {
    Weight(String),
    Unit(String),
    Incoherent,
}

/// Does a known on-hand total cover a need? The one home of the epsilon.
fn compare_coverage(need_value: f64, have_total: f64) -> WAvailabilityStatus {
    use WAvailabilityStatus::*;
    if have_total + COVERAGE_EPSILON >= need_value {
        Ok
    } else if have_total > 0.0 {
        Short
    } else {
        Missing
    }
}

fn resolve_status(
    need_value: f64,
    have_total: f64,
    any_entries: bool,
    any_convertible: bool,
) -> WAvailabilityStatus {
    if !any_entries {
        WAvailabilityStatus::Missing
    } else if !any_convertible {
        WAvailabilityStatus::Unconvertible
    } else {
        compare_coverage(need_value, have_total)
    }
}

/// How much of a need the on-hand total doesn't cover, or `None` when that
/// genuinely can't be known.
///
/// Keyed on the status, not on `have_value`, because a `None` on-hand means two
/// different things. `Missing` — no stock — is *knowledge*: you need all of it.
/// `Unconvertible` — stock exists but its units don't reconcile — is ignorance,
/// and reporting the full need there would invent a quantity and sort it to the
/// top of a buy list.
fn shortfall_for(
    need_value: f64,
    have_value: Option<f64>,
    status: WAvailabilityStatus,
) -> Option<f64> {
    match status {
        WAvailabilityStatus::Unconvertible => None,
        WAvailabilityStatus::Missing => Some(need_value),
        _ => Some((need_value - have_value.unwrap_or(0.0)).max(0.0)),
    }
}

/// Re-verdict an item against a reduced need — the shopping list excluding some
/// planned meals client-side, where re-sending the whole inventory to
/// [`evaluate_availability`] would be absurd.
///
/// A `None` on-hand means either "no inventory" or "units don't reconcile", and
/// only the original evaluation knows which, so `prior` stands. Everything else
/// goes through the same comparison the evaluator uses.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn availability_status_for(
    need_value: f64,
    have_value: Option<f64>,
    prior: WAvailabilityStatus,
) -> WAvailabilityStatus {
    match have_value {
        Some(have) => compare_coverage(need_value, have),
        None => prior,
    }
}

fn candidate_rank(result: &WAvailabilityGroupResult) -> u8 {
    if result.status == WAvailabilityStatus::Ok {
        3
    } else if result.covered {
        2
    } else if result.status == WAvailabilityStatus::Short {
        1
    } else {
        0
    }
}

fn is_better_candidate(
    candidate: &WAvailabilityGroupResult,
    current: &WAvailabilityGroupResult,
) -> bool {
    let cand_rank = candidate_rank(candidate);
    let curr_rank = candidate_rank(current);
    if cand_rank != curr_rank {
        return cand_rank > curr_rank;
    }
    if cand_rank == 1 {
        return match (candidate.shortfall, current.shortfall) {
            (Some(c), Some(cur)) => c < cur,
            _ => false,
        };
    }
    false
}

fn evaluate_against(
    key: &str,
    needs: &[&WAvailabilityNeed],
    products: &[WAvailabilityProduct],
    usually_on_hand: bool,
    satisfied_by_alternate_id: Option<String>,
    satisfied_by_option_index: Option<u32>,
) -> WAvailabilityGroupResult {
    // Needs may use shared density/food edges, but may not stitch together
    // package edges belonging to different products. Inventory retains its
    // known product identity through the same graph owner.
    let graphs = ProductGraphs::new(products.iter().map(|product| &product.product));

    // Convert each need to weight. Gram basis only when EVERY need converts, so
    // contributions are summable in one unit (the gram-first rule).
    let weight_results: Vec<_> = needs
        .iter()
        .map(|n| graphs.weight(&n.amount.to_measure(), n.density_qualifier))
        .collect();
    let ambiguous = weight_results.iter().any(Result::is_err);
    let weights: Vec<Option<Measure>> = weight_results
        .into_iter()
        .map(Result::ok)
        .map(Option::flatten)
        .collect();
    let all_weight = !weights.is_empty() && weights.iter().all(Option::is_some);

    let basis = if ambiguous {
        Basis::Incoherent
    } else if all_weight {
        match weights.iter().flatten().next() {
            Some(m) => Basis::Weight(m.unit().to_str().into_owned()),
            None => Basis::Incoherent,
        }
    } else {
        match needs.first() {
            None => Basis::Unit(String::new()),
            Some(first) => {
                if needs.iter().all(|n| n.amount.unit == first.amount.unit) {
                    Basis::Unit(first.amount.unit.clone())
                } else {
                    Basis::Incoherent
                }
            }
        }
    };

    let sources: Vec<WAvailabilitySource> = needs
        .iter()
        .zip(&weights)
        .map(|(n, weight)| {
            let need_value = match &basis {
                Basis::Weight(_) => weight.as_ref().map_or(n.amount.value, Measure::value),
                _ => n.amount.value,
            };
            WAvailabilitySource {
                line_index: n.line_index,
                need_value: finite(need_value),
            }
        })
        .collect();
    let need_total: f64 = sources.iter().filter_map(|s| s.need_value).sum();

    let any_entries = products.iter().any(|p| !p.on_hand.is_empty());
    let mut have_total = 0.0_f64;
    let mut any_convertible = false;
    for (i, p) in products.iter().enumerate() {
        for on_hand in &p.on_hand {
            let value = match &basis {
                Basis::Weight(_) => graphs
                    .product_weight(i, &on_hand.to_measure())
                    .map(|g| g.value()),
                Basis::Unit(unit) => (on_hand.unit == *unit).then_some(on_hand.value),
                Basis::Incoherent => None,
            };
            if let Some(v) = value.and_then(finite) {
                have_total += v;
                any_convertible = true;
            }
        }
    }

    let mut sources = sources;
    let (status, basis_unit, need_value, have_value) = match &basis {
        Basis::Incoherent => {
            for s in &mut sources {
                s.need_value = None;
            }
            (
                WAvailabilityStatus::Unconvertible,
                needs
                    .first()
                    .map(|n| n.amount.unit.clone())
                    .unwrap_or_default(),
                None,
                None,
            )
        }
        Basis::Weight(unit) | Basis::Unit(unit) => (
            resolve_status(need_total, have_total, any_entries, any_convertible),
            unit.clone(),
            Some(need_total),
            any_convertible.then_some(have_total),
        ),
    };

    let covered_by_inventory = status == WAvailabilityStatus::Ok;
    let covered = covered_by_inventory || usually_on_hand;
    let shortfall = need_value.and_then(|need| shortfall_for(need, have_value, status));
    let prices: Vec<Option<f64>> = products.iter().map(|p| p.product.price).collect();
    let estimated_cost = shortfall
        .filter(|sf| *sf > 0.0 && !basis_unit.is_empty())
        .and_then(|sf| {
            let target = [Measure::new(&basis_unit, sf)];
            graphs
                .cheapest_money(&prices, &target, None)
                .map(|resolved| resolved.measure.value())
                .and_then(finite)
        });
    WAvailabilityGroupResult {
        key: key.to_string(),
        basis_unit,
        need_value,
        have_value,
        status,
        covered,
        availability_source: if covered_by_inventory {
            Some(WAvailabilitySourceKind::Inventory)
        } else if usually_on_hand {
            Some(WAvailabilitySourceKind::Assumed)
        } else {
            None
        },
        shortfall,
        estimated_cost,
        sources,
        satisfied_by_alternate_id,
        satisfied_by_option_index,
    }
}

fn filter_required_needs(needs: &[WAvailabilityNeed]) -> Vec<&WAvailabilityNeed> {
    needs
        .iter()
        .filter(|n| {
            if n.optional {
                return false;
            }
            if n.usage == Some(IngredientUsage::Seasoning)
                && !(n.amount.value.is_finite() && n.amount.value > 0.0)
            {
                return false;
            }
            true
        })
        .collect()
}

fn evaluate_group(group: &WAvailabilityGroup) -> WAvailabilityGroupResult {
    // Optional lines never trigger required shortfalls, and unmeasured
    // seasonings (`usage = Seasoning` with non-positive amount) must not poison
    // salt groups.
    let required_needs = filter_required_needs(&group.needs);

    if required_needs.is_empty() {
        return WAvailabilityGroupResult {
            key: group.key.clone(),
            basis_unit: String::new(),
            need_value: Some(0.0),
            have_value: None,
            status: WAvailabilityStatus::Ok,
            covered: true,
            availability_source: None,
            shortfall: None,
            estimated_cost: None,
            sources: Vec::new(),
            satisfied_by_alternate_id: None,
            satisfied_by_option_index: None,
        };
    }

    let mut best = evaluate_against(
        &group.key,
        &required_needs,
        &group.products,
        group.usually_on_hand,
        None,
        None,
    );

    if best.status != WAvailabilityStatus::Ok {
        for alt in &group.alternates {
            let alt_filtered = alt.needs.as_deref().map(filter_required_needs);
            let alt_needs = match alt_filtered.as_deref() {
                Some(needs) if !needs.is_empty() => needs,
                _ => &required_needs,
            };
            let candidate = evaluate_against(
                &group.key,
                alt_needs,
                &alt.products,
                alt.usually_on_hand,
                Some(alt.ingredient_id.clone()),
                Some(alt.option_index),
            );
            if is_better_candidate(&candidate, &best) {
                best = candidate;
                if best.status == WAvailabilityStatus::Ok {
                    break;
                }
            }
        }
    }

    best
}

/// Evaluate availability for a batch of ingredient groups in one call. Each
/// group is resolved independently; the caller shapes the results into
/// `IngredientAvailability` / `AggregatedNeed`.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn evaluate_availability(input: WAvailabilityInput) -> WAvailabilityResult {
    WAvailabilityResult {
        groups: input.groups.iter().map(evaluate_group).collect(),
    }
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WDerivedNeedItem {
    pub amount: WAmount,
    pub products: Vec<WProductInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "DensityQualifier | null"))]
    pub density_qualifier: Option<DensityQualifier>,
    pub yield_factor: f64,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WDerivedNeedsInput {
    pub items: Vec<WDerivedNeedItem>,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WDerivedNeedsResult {
    /// Equivalent source-ingredient gram amounts (`cooked_g / yield_factor`),
    /// or `null` when the need cannot convert to grams on the derived ingredient's
    /// own product graph.
    pub source_amounts: Vec<Option<WAmount>>,
}

/// Convert derived-ingredient needs to raw source-ingredient gram amounts using
/// ONLY each derived ingredient's own product graph (never borrowing raw source
/// volume densities).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn convert_derived_needs(input: WDerivedNeedsInput) -> WDerivedNeedsResult {
    let source_amounts = input
        .items
        .iter()
        .map(|item| {
            if !item.yield_factor.is_finite() || item.yield_factor <= 0.0 {
                return None;
            }
            let graphs = ProductGraphs::new(&item.products);
            let measures = [item.amount.to_measure()];
            let weight = graphs.resolve(&measures, item.density_qualifier, MeasureKind::Weight)?;
            let cooked_lo = weight.measure.value();
            if !cooked_lo.is_finite() || cooked_lo <= 0.0 {
                return None;
            }
            let inv = 1.0 / item.yield_factor;
            let raw_lo = cooked_lo * inv;
            if !raw_lo.is_finite() || raw_lo <= 0.0 {
                return None;
            }
            let raw_hi = weight
                .measure
                .upper_value()
                .map(|u| u * inv)
                .filter(|u| u.is_finite() && *u > raw_lo);
            Some(WAmount {
                value: raw_lo,
                upper_value: raw_hi,
                unit: "g".to_string(),
            })
        })
        .collect();
    WDerivedNeedsResult { source_amounts }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::WUnitMapping;
    use rstest::rstest;

    #[test]
    fn status_for_reverdicts_against_a_reduced_need() {
        use WAvailabilityStatus::*;
        // The shopping-list case: excluding a meal lowers the need, and a row
        // that was short becomes ok without re-sending any inventory.
        assert_eq!(availability_status_for(100.0, Some(500.0), Short), Ok);
        assert_eq!(availability_status_for(600.0, Some(500.0), Ok), Short);
        assert_eq!(availability_status_for(600.0, Some(0.0), Ok), Missing);
    }

    #[test]
    fn status_for_keeps_the_prior_verdict_when_on_hand_is_unknown() {
        use WAvailabilityStatus::*;
        // None means "no inventory" OR "units don't reconcile"; only the
        // original evaluation knows which, so it must not be re-derived.
        assert_eq!(
            availability_status_for(5.0, None, Unconvertible),
            Unconvertible
        );
        assert_eq!(availability_status_for(5.0, None, Missing), Missing);
    }

    #[test]
    fn status_for_shares_the_evaluator_epsilon() {
        // An exact match must not flip to Short on float noise — the same
        // tolerance `resolve_status` applies, because it's the same function.
        assert_eq!(
            availability_status_for(0.1 + 0.2, Some(0.3), WAvailabilityStatus::Ok),
            WAvailabilityStatus::Ok
        );
    }

    #[test]
    fn shortfall_is_unknown_only_when_units_dont_reconcile() {
        use WAvailabilityStatus::*;
        // Stock exists but can't be compared — claiming the full need would
        // invent a quantity and sort it to the top of the buy list.
        assert_eq!(shortfall_for(500.0, None, Unconvertible), None);
        // Having none of something is knowledge, not ignorance: buy all of it.
        assert_eq!(shortfall_for(500.0, None, Missing), Some(500.0));
        assert_eq!(shortfall_for(500.0, Some(0.0), Missing), Some(500.0));
        assert_eq!(shortfall_for(500.0, Some(200.0), Short), Some(300.0));
        assert_eq!(shortfall_for(200.0, Some(500.0), Ok), Some(0.0));
    }

    fn amt(value: f64, unit: &str) -> WAmount {
        WAmount {
            unit: unit.to_string(),
            value,
            upper_value: None,
        }
    }

    /// A product whose only edges are stored mappings (no food/price).
    fn product(
        id: &str,
        mappings: Vec<WUnitMapping>,
        on_hand: Vec<WAmount>,
    ) -> WAvailabilityProduct {
        WAvailabilityProduct {
            product: WProductInput {
                id: id.to_string(),
                price: None,
                unit_mappings: mappings,
                food: None,
            },
            on_hand,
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

    fn need(value: f64, unit: &str, line_index: u32) -> WAvailabilityNeed {
        WAvailabilityNeed {
            amount: amt(value, unit),
            line_index,
            optional: false,
            usage: None,
            density_qualifier: None,
        }
    }

    fn group(
        key: &str,
        usually_on_hand: bool,
        needs: Vec<WAvailabilityNeed>,
        products: Vec<WAvailabilityProduct>,
    ) -> WAvailabilityGroup {
        WAvailabilityGroup {
            key: key.into(),
            usually_on_hand,
            needs,
            products,
            alternates: vec![],
        }
    }

    fn eval(group: WAvailabilityGroup) -> WAvailabilityGroupResult {
        evaluate_group(&group)
    }

    #[test]
    fn gram_basis_ok_when_enough_on_hand() {
        // need 100 g, have 1 cup = 120 g → ok.
        let g = eval(group(
            "k",
            false,
            vec![need(100.0, "g", 0)],
            vec![product(
                "p",
                vec![mapping(1.0, "cup", 120.0, "g")],
                vec![amt(1.0, "cup")],
            )],
        ));
        assert_eq!(g.basis_unit, "g");
        assert_eq!(g.need_value, Some(100.0));
        assert_eq!(g.have_value, Some(120.0));
        assert_eq!(g.status, WAvailabilityStatus::Ok);
    }

    /// A sub-gram need must survive the conversion to the weight basis. When the
    /// unit engine rounded to whole grams, a 1 pinch need became 0 g — and
    /// `have_total + EPSILON >= 0` reported `Ok` no matter how little was on hand,
    /// so an empty shelf read as "you have enough".
    #[test]
    fn sub_gram_need_keeps_its_weight() {
        // 1 cup = 120 g ⇒ 1 tsp = 2.5 g ⇒ 1 pinch (1/16 tsp) = 0.15625 g.
        let g = eval(group(
            "k",
            false,
            vec![need(1.0, "pinch", 0)],
            vec![product(
                "p",
                vec![mapping(1.0, "cup", 120.0, "g")],
                vec![amt(0.05, "g")],
            )],
        ));
        assert_eq!(g.basis_unit, "g");
        assert_eq!(g.need_value, Some(0.15625));
        // 0.05 g on hand against a 0.15625 g need is short, not satisfied.
        assert_eq!(g.status, WAvailabilityStatus::Short);
    }

    #[test]
    fn short_when_some_but_not_enough() {
        let g = eval(group(
            "k",
            false,
            vec![need(200.0, "g", 0)],
            vec![product(
                "p",
                vec![mapping(1.0, "cup", 120.0, "g")],
                vec![amt(1.0, "cup")],
            )],
        ));
        assert_eq!(g.status, WAvailabilityStatus::Short);
        assert_eq!(g.have_value, Some(120.0));
    }

    #[test]
    fn missing_when_no_inventory() {
        let g = eval(group(
            "k",
            false,
            vec![need(100.0, "g", 0)],
            vec![product("p", vec![mapping(1.0, "cup", 120.0, "g")], vec![])],
        ));
        assert_eq!(g.status, WAvailabilityStatus::Missing);
        assert_eq!(g.have_value, None);
    }

    #[test]
    fn staple_assumption_covers_missing_stock_without_mutating_stock_verdict() {
        let g = eval(group(
            "salt",
            true,
            vec![need(1.0, "tsp", 0)],
            vec![product("p", vec![], vec![])],
        ));

        assert_eq!(g.status, WAvailabilityStatus::Missing);
        assert_eq!(g.have_value, None);
        assert_eq!(g.shortfall, Some(1.0));
        assert!(g.covered);
        assert_eq!(
            g.availability_source,
            Some(WAvailabilitySourceKind::Assumed)
        );
    }

    #[test]
    fn staple_assumption_covers_unconvertible_stock_but_keeps_uncertainty() {
        let g = eval(group(
            "salt",
            true,
            vec![need(100.0, "g", 0)],
            vec![product("p", vec![], vec![amt(1.0, "cup")])],
        ));

        assert_eq!(g.status, WAvailabilityStatus::Unconvertible);
        assert_eq!(g.have_value, None);
        assert_eq!(g.shortfall, None);
        assert!(g.covered);
        assert_eq!(
            g.availability_source,
            Some(WAvailabilitySourceKind::Assumed)
        );
    }

    #[test]
    fn unconvertible_when_on_hand_unit_has_no_path() {
        // need grams, on hand in an unrelated unit with no weight path.
        let g = eval(group(
            "k",
            false,
            vec![need(100.0, "g", 0)],
            vec![product("p", vec![], vec![amt(2.0, "clove")])],
        ));
        // need has no weight path either → authored-unit basis "g"; the clove
        // on-hand doesn't match "g" → nothing convertible.
        assert_eq!(g.status, WAvailabilityStatus::Unconvertible);
    }

    #[test]
    fn authored_unit_basis_when_no_weight_path() {
        // No mappings: need "2 clove", on hand "5 clove" → same-unit compare, ok.
        let g = eval(group(
            "k",
            false,
            vec![need(2.0, "clove", 0)],
            vec![product("p", vec![], vec![amt(5.0, "clove")])],
        ));
        assert_eq!(g.basis_unit, "clove");
        assert_eq!(g.need_value, Some(2.0));
        assert_eq!(g.have_value, Some(5.0));
        assert_eq!(g.status, WAvailabilityStatus::Ok);
    }

    #[test]
    fn aggregated_needs_sum_in_grams_with_sources() {
        // two lines, 50 g + 100 g, have 1 cup = 120 g → need 150 > 120 → short.
        let g = eval(group(
            "ing",
            false,
            vec![need(50.0, "g", 0), need(100.0, "g", 3)],
            vec![product(
                "p",
                vec![mapping(1.0, "cup", 120.0, "g")],
                vec![amt(1.0, "cup")],
            )],
        ));
        assert_eq!(g.need_value, Some(150.0));
        assert_eq!(g.have_value, Some(120.0));
        assert_eq!(g.status, WAvailabilityStatus::Short);
        assert_eq!(g.sources.len(), 2);
        assert_eq!(g.sources[0].line_index, 0);
        assert_eq!(g.sources[0].need_value, Some(50.0));
        assert_eq!(g.sources[1].line_index, 3);
        assert_eq!(g.sources[1].need_value, Some(100.0));
    }

    #[test]
    fn inventory_counted_once_across_lines_not_per_line() {
        // Two lines needing 60 g each (120 total), 120 g on hand → exactly ok.
        // Summing inventory per-line would double it to 240 and wrongly pass big.
        let g = eval(group(
            "ing",
            false,
            vec![need(60.0, "g", 0), need(60.0, "g", 1)],
            vec![product(
                "p",
                vec![mapping(1.0, "cup", 120.0, "g")],
                vec![amt(1.0, "cup")],
            )],
        ));
        assert_eq!(g.need_value, Some(120.0));
        assert_eq!(g.have_value, Some(120.0));
        assert_eq!(g.status, WAvailabilityStatus::Ok);
    }

    #[test]
    fn mixed_units_are_incoherent_not_a_bogus_total() {
        // "2 cup" + "300 g" with no shared weight basis: the old TS summed
        // 2 + 300 = 302 "cup". Now → unconvertible, inventory not trusted, and
        // the meaningless sum is represented as null (total AND per-source) so nothing
        // downstream can render "302" as a quantity.
        let g = eval(group(
            "ing",
            false,
            vec![need(2.0, "cup", 0), need(300.0, "g", 1)],
            vec![product("p", vec![], vec![amt(2.0, "cup")])],
        ));
        assert_eq!(g.status, WAvailabilityStatus::Unconvertible);
        assert_eq!(g.have_value, None);
        assert_eq!(g.need_value, None); // not the bogus 302
        assert!(g.sources.iter().all(|s| s.need_value.is_none()));
        // line indices are preserved so the UI still knows which lines contributed.
        assert_eq!(g.sources.len(), 2);
        assert_eq!(g.sources[1].line_index, 1);
    }

    #[test]
    fn multi_product_completes_the_weight_path() {
        // A's density also completes B's inventory conversion.
        let g = eval(group(
            "ing",
            false,
            vec![need(100.0, "g", 0)],
            vec![
                product("a", vec![mapping(1.0, "cup", 120.0, "g")], vec![]),
                product("b", vec![], vec![amt(1.0, "cup")]),
            ],
        ));
        assert_eq!(g.have_value, Some(120.0));
        assert_eq!(g.status, WAvailabilityStatus::Ok);
    }

    #[test]
    fn product_package_routes_do_not_cross_and_ambiguous_counts_stay_unconvertible() {
        let a = || {
            product(
                "a",
                vec![
                    mapping(1.0, "cup", 1.0, "each"),
                    mapping(1.0, "each", 100.0, "g"),
                ],
                vec![amt(1.0, "cup")],
            )
        };
        let b = || product("b", vec![mapping(1.0, "each", 200.0, "g")], vec![]);
        for products in [vec![a(), b()], vec![b(), a()]] {
            let mut group = group("food", false, vec![need(1.0, "cup", 0)], products);
            let result = evaluate_group(&group);
            assert_eq!(result.need_value, Some(100.0));
            assert_eq!(result.have_value, Some(100.0));
            assert_eq!(result.status, WAvailabilityStatus::Ok);

            // No ingredient-level interpretation of one package is justified.
            group.needs = vec![need(2.0, "each", 0)];
            let result = evaluate_group(&group);
            assert_eq!(result.need_value, None);
            assert_eq!(result.status, WAvailabilityStatus::Unconvertible);

            group.needs = vec![need(1.0, "each", 0), need(100.0, "g", 1)];
            let result = evaluate_group(&group);
            assert_eq!(result.need_value, None);
            assert_eq!(result.status, WAvailabilityStatus::Unconvertible);
        }
    }

    /// Status monotonicity: across a grid of (need, have), status is never `Ok`
    /// when have < need (beyond epsilon), and more on-hand never downgrades the
    /// verdict. The invariant-style check the plan called out, table-driven so it
    /// needs no proptest dependency.
    #[rstest]
    #[case(100.0)]
    #[case(50.0)]
    #[case(0.5)]
    fn status_monotonic_in_on_hand(#[case] need_g: f64) {
        let rank = |s: WAvailabilityStatus| match s {
            WAvailabilityStatus::Missing | WAvailabilityStatus::Unconvertible => 0,
            WAvailabilityStatus::Short => 1,
            WAvailabilityStatus::Ok => 2,
        };
        let mut prev_rank = -1;
        let mut steps = 0;
        while steps <= 20 {
            let have_g = need_g * (steps as f64) / 10.0;
            let g = eval(group(
                "k",
                false,
                vec![need(need_g, "g", 0)],
                vec![product(
                    "p",
                    vec![mapping(1.0, "g", 1.0, "g")],
                    vec![amt(have_g, "g")],
                )],
            ));
            // never Ok when strictly short of the need
            if have_g + COVERAGE_EPSILON < need_g {
                assert_ne!(
                    g.status,
                    WAvailabilityStatus::Ok,
                    "ok at have={have_g} need={need_g}"
                );
            }
            assert!(
                rank(g.status) >= prev_rank,
                "status downgraded as on-hand grew"
            );
            prev_rank = rank(g.status);
            steps += 1;
        }
    }

    #[test]
    fn status_serde_matches_the_zod_contract() {
        // zod ingredientAvailabilityStatus (minus "subrecipe", caller-handled).
        assert_eq!(
            serde_json::to_value(WAvailabilityStatus::Ok).unwrap(),
            serde_json::json!("ok")
        );
        assert_eq!(
            serde_json::to_value(WAvailabilityStatus::Short).unwrap(),
            serde_json::json!("short")
        );
        assert_eq!(
            serde_json::to_value(WAvailabilityStatus::Missing).unwrap(),
            serde_json::json!("missing")
        );
        assert_eq!(
            serde_json::to_value(WAvailabilityStatus::Unconvertible).unwrap(),
            serde_json::json!("unconvertible")
        );
    }

    #[test]
    fn export_batches_groups_and_tolerates_an_empty_group() {
        // Drives the public `evaluate_availability` wrapper (not just
        // `evaluate_group`) and the defensive empty-needs basis.
        let result = evaluate_availability(WAvailabilityInput {
            groups: vec![
                group(
                    "a",
                    false,
                    vec![need(100.0, "g", 0)],
                    vec![product(
                        "p",
                        vec![mapping(1.0, "cup", 120.0, "g")],
                        vec![amt(1.0, "cup")],
                    )],
                ),
                // No needs, no inventory — the empty-needs guard yields an inert
                // `Ok` (a zero requirement is satisfied) rather than panicking.
                group("empty", false, vec![], vec![]),
            ],
        });
        assert_eq!(result.groups.len(), 2);
        assert_eq!(result.groups[0].key, "a");
        assert_eq!(result.groups[0].status, WAvailabilityStatus::Ok);
        assert_eq!(result.groups[1].key, "empty");
        assert_eq!(result.groups[1].need_value, Some(0.0));
        assert_eq!(result.groups[1].status, WAvailabilityStatus::Ok);
    }

    #[test]
    fn non_finite_values_are_dropped_not_propagated() {
        // A non-finite need/on-hand (e.g. Inf from broken data) must be dropped
        // before it poisons the total to Inf/NaN — the hardening guard. Use an
        // authored-unit basis so the raw f64 reaches the finite() filter without
        // going through the rational graph (which can't represent Inf).
        let g = eval(group(
            "k",
            false,
            vec![need(50.0, "clove", 0), need(f64::INFINITY, "clove", 1)],
            vec![product(
                "p",
                vec![],
                vec![amt(10.0, "clove"), amt(f64::INFINITY, "clove")],
            )],
        ));
        assert!(g.need_value.is_some_and(f64::is_finite));
        assert_eq!(g.need_value, Some(50.0)); // infinite need contribution dropped
        assert_eq!(g.have_value, Some(10.0)); // infinite on-hand dropped
        assert_eq!(g.sources[0].need_value, Some(50.0));
        assert_eq!(g.sources[1].need_value, None);
        assert_eq!(
            serde_json::to_value(&g).unwrap()["sources"][1]["need_value"],
            serde_json::Value::Null
        );
    }

    #[test]
    fn optional_and_unmeasured_seasoning_and_alternates_in_availability() {
        // Optional-only need triggers no shortfall even with zero stock.
        let opt_only = eval(group(
            "walnuts",
            false,
            vec![WAvailabilityNeed {
                amount: amt(0.5, "cup"),
                line_index: 0,
                optional: true,
                usage: None,
                density_qualifier: None,
            }],
            vec![],
        ));
        assert_eq!(opt_only.status, WAvailabilityStatus::Ok);
        assert!(opt_only.covered);
        assert_eq!(opt_only.shortfall, None);

        // Mixed required (100 g) + optional (50 g) with 100 g on hand -> Ok, shortfall 0.
        let mixed = eval(group(
            "walnuts",
            false,
            vec![
                need(100.0, "g", 0),
                WAvailabilityNeed {
                    amount: amt(50.0, "g"),
                    line_index: 1,
                    optional: true,
                    usage: None,
                    density_qualifier: None,
                },
            ],
            vec![product("p", vec![], vec![amt(100.0, "g")])],
        ));
        assert_eq!(mixed.status, WAvailabilityStatus::Ok);
        assert_eq!(mixed.need_value, Some(100.0));
        assert_eq!(mixed.shortfall, Some(0.0));

        // Unmeasured seasoning (value 0) does not poison salt group.
        let salt = eval(group(
            "salt",
            false,
            vec![
                need(5.0, "g", 0),
                WAvailabilityNeed {
                    amount: amt(0.0, "whole"),
                    line_index: 1,
                    optional: false,
                    usage: Some(IngredientUsage::Seasoning),
                    density_qualifier: None,
                },
            ],
            vec![product("p", vec![], vec![amt(50.0, "g")])],
        ));
        assert_eq!(salt.status, WAvailabilityStatus::Ok);
        assert_eq!(salt.need_value, Some(5.0));

        // Alternates: buttermilk missing, plain yogurt in stock -> satisfied by yogurt!
        let alt_satisfied = eval(WAvailabilityGroup {
            key: "buttermilk".into(),
            usually_on_hand: false,
            needs: vec![need(1.0, "cup", 0)],
            products: vec![product("bm", vec![], vec![])],
            alternates: vec![WAvailabilityAlternate {
                ingredient_id: "plain-yogurt".into(),
                option_index: 1,
                usually_on_hand: false,
                products: vec![product("yogurt", vec![], vec![amt(2.0, "cup")])],
                needs: None,
            }],
        });
        assert_eq!(alt_satisfied.status, WAvailabilityStatus::Ok);
        assert!(alt_satisfied.covered);
        assert_eq!(
            alt_satisfied.satisfied_by_alternate_id.as_deref(),
            Some("plain-yogurt")
        );
        assert_eq!(alt_satisfied.satisfied_by_option_index, Some(1));
    }

    #[test]
    fn convert_derived_needs_uses_only_derived_product_graph() {
        let cooked_cup_product = WProductInput {
            id: "p-cooked-rice".to_string(),
            price: None,
            unit_mappings: vec![mapping(1.0, "cup", 158.0, "g")],
            food: None,
        };
        let out = convert_derived_needs(WDerivedNeedsInput {
            items: vec![
                // Weight converts directly even with 0 products: 230 g / 2.3 = 100 g
                WDerivedNeedItem {
                    amount: amt(230.0, "g"),
                    products: vec![],
                    density_qualifier: None,
                    yield_factor: 2.3,
                },
                // Volume with cooked cup mapping: 158 g / 2.3
                WDerivedNeedItem {
                    amount: amt(1.0, "cup"),
                    products: vec![cooked_cup_product],
                    density_qualifier: None,
                    yield_factor: 2.3,
                },
                // Volume with NO mapping on derived ingredient -> None (never borrows raw density)
                WDerivedNeedItem {
                    amount: amt(1.0, "cup"),
                    products: vec![],
                    density_qualifier: None,
                    yield_factor: 2.3,
                },
            ],
        });
        assert_eq!(out.source_amounts.len(), 3);
        let first = out.source_amounts[0].as_ref().unwrap();
        assert_eq!(first.unit, "g");
        assert!((first.value - 100.0).abs() < 1e-6);

        let second = out.source_amounts[1].as_ref().unwrap();
        assert_eq!(second.unit, "g");
        assert!((second.value - 158.0 / 2.3).abs() < 1e-4);

        assert!(out.source_amounts[2].is_none());
    }

    #[test]
    fn shortfall_cost_bridges_density_across_sibling_products() {
        let priced_bag = WAvailabilityProduct {
            product: WProductInput {
                id: "p-bag".into(),
                price: Some(10.0),
                unit_mappings: vec![mapping(1.0, "each", 500.0, "g")],
                food: None,
            },
            on_hand: vec![],
        };
        let density_sibling = WAvailabilityProduct {
            product: WProductInput {
                id: "p-density".into(),
                price: None,
                unit_mappings: vec![mapping(1.0, "cup", 200.0, "g")],
                food: None,
            },
            on_hand: vec![],
        };
        let result = evaluate_group(&WAvailabilityGroup {
            key: "flour".into(),
            usually_on_hand: false,
            products: vec![priced_bag, density_sibling],
            needs: vec![need(1.0, "cup", 0)],
            alternates: vec![],
        });
        assert_eq!(result.status, WAvailabilityStatus::Missing);
        let cost = result
            .estimated_cost
            .expect("shortfall cost bridged via sibling density");
        assert!((cost - 4.0).abs() < 1e-6, "expected $4.00, got {cost}");
    }
}
