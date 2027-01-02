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

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use ingredient::unit::{
    Measure, MeasureGraph, MeasureKind, Unit, convert_measure_with_graph, make_graph, singular,
};
use ingredient::{DensityQualifier, IngredientUsage};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::costing::{ProductGraphs, valid_measured_price};
use crate::food_mappings::{WMeasuredPrice, WProductInput, stored_money_edge};
use crate::reconcile::finite;
use crate::{WAmount, WUnitMapping};

/// Tiny tolerance so float rounding doesn't flip an exact match to "short".
/// The only copy: the shopping list re-verdicts through
/// [`availability_status_for`] rather than carrying its own.
const COVERAGE_EPSILON: f64 = 1e-6;

/// One need: an authored amount plus the index of the line that needs it, echoed
/// back in `sources` so the caller can attribute each contribution to its meal.
#[derive(Serialize, Deserialize, Default)]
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
    /// The part of this group's ingredient the need consumes, when the need was
    /// rewritten from a derived co-product (`zest`, `juice`, `yolk`, `white`).
    /// Disjoint parts come out of the same source, so the group needs the
    /// largest part total, not their sum: see [`combine_co_products`]. Absent
    /// or `whole` consumes the ingredient outright and always sums.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub co_product_part: Option<String>,
}

/// One product backing an ingredient: its synthesis input (mappings derived
/// Rust-side) plus the on-hand inventory entries for that product.
#[derive(Serialize, Deserialize, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WAvailabilityProduct {
    pub product: WProductInput,
    pub on_hand: Vec<WAmount>,
}

/// One substitutable alternate ingredient (for `"buttermilk or plain yogurt"`,
/// or quantified `"3 garlic bulbs or 180g fresh root ginger"`).
#[derive(Serialize, Deserialize, Default)]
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
    /// Which of the group's needs (by position) offer this alternate, 1:1 with
    /// `needs` when both are set. The others never move to it. Absent means
    /// every need offers it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub need_indices: Option<Vec<u32>>,
}

/// One ingredient's needs against its inventory. `key` is opaque — echoed back so
/// the caller can zip results onto its own rows (a row index for recipe
/// availability, an ingredient id for the aggregated shopping list).
#[derive(Serialize, Deserialize, Default)]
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
    /// The needs name one exact product (the only entry in `products`). Pinned
    /// groups take stock before flexible ones in the same `stock_scope`.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub pinned: bool,
    /// Groups naming the same scope draw on one shelf, so a product's stock is
    /// counted once between them. Absent: the group sees the whole shelf.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub stock_scope: Option<String>,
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

/// A quantity known only between two bounds, equal when it is exact.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WStockRange {
    pub least: f64,
    pub most: f64,
}

/// One need's turn at the group's stock, in the basis unit.
///
/// Needs take turns in the order the caller sent them. With exact figures
/// `opening = used + left` and `demand = used + unmet`, and each need opens
/// with what the one before it left. With ranges every bound is the furthest
/// the figure can be, so the bounds of two figures need not add up.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WNeedAllocation {
    /// What this need adds to the plan. Less than the source's `need_value`
    /// when an earlier need already takes the source for another part
    /// ([`combine_co_products`]).
    pub demand: WStockRange,
    pub opening: WStockRange,
    pub used: WStockRange,
    pub left: WStockRange,
    pub unmet: WStockRange,
}

/// Why a need has no allocation.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(rename_all = "camelCase")]
pub enum WUnallocatedReason {
    /// Optional lines never claim stock.
    Optional,
    /// A seasoning without a usable amount.
    Unmeasured,
    /// The group's needs have no one comparable unit.
    IncompatibleNeeds,
    /// There is stock, but none of it compares with the need.
    IncomparableStock,
}

/// One product's comparable stock as a group found and left it.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WStockQuantities {
    /// Recorded stock, before any group in the scope drew on it.
    pub on_hand: f64,
    /// What groups served earlier hold of it, such as an exact product choice.
    pub reserved: WStockRange,
    /// What they left for this one.
    pub opening: WStockRange,
    pub used: WStockRange,
    pub left: WStockRange,
}

/// One product whose stock can meet a group's needs.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WStockSource {
    pub product_id: String,
    /// Null when none of this product's stock compares with the need.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "WStockQuantities | null"))]
    pub quantities: Option<WStockQuantities>,
    /// Entries left out of `quantities` because their unit does not convert.
    pub incomparable: Vec<WAmount>,
}

/// One need's contribution, in the basis unit, tagged with its line index.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WAvailabilitySource {
    pub line_index: u32,
    /// What this need takes on its own. Co-product needs overlap, so these can
    /// sum past the group's `need_value`.
    ///
    /// Null when the group needs cannot be expressed in one comparable unit.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub need_value: Option<f64>,
    /// High bound of a ranged need. Absent when the need is exact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub need_upper_value: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub allocation: Option<WNeedAllocation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub unallocated: Option<WUnallocatedReason>,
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
    /// The whole group's need: whole-ingredient needs summed, plus the largest
    /// co-product part total ([`combine_co_products`]).
    ///
    /// Null when authored needs use incompatible units. This is deliberately
    /// distinct from `have_value: null`, which means stock cannot be compared.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub need_value: Option<f64>,
    /// High bound of the group's need when any line is a range. `status`,
    /// `covered`, and `shortfall` all read the low bound.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub need_upper_value: Option<f64>,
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
    /// The most the group could be short given a ranged need or an uncertain
    /// earlier stock draw. With `shortfall` at zero, buying is optional.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub shortfall_upper: Option<f64>,
    /// What the shortfall costs to consume, at the cheapest priced route. Prices
    /// `shortfall_upper` when present, so a range is never under-quoted. `None`
    /// when nothing is short or no price path exists.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub estimated_cost: Option<f64>,
    /// What covering the same quantity costs at the till: whole packages of
    /// `presentation.package` at its `package_price`, overage included. `None`
    /// when no package has a known price. A per-gram rate is not a package
    /// price, so this never falls back to `estimated_cost`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "number | null"))]
    pub checkout_cost: Option<f64>,
    /// How to show this group's quantities. Absent when the needs have no one
    /// comparable unit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(
        feature = "wasm",
        tsify(optional, type = "WQuantityPresentation | null")
    )]
    pub presentation: Option<WQuantityPresentation>,
    pub sources: Vec<WAvailabilitySource>,
    /// The stock behind `have_value`, one entry per product with any on hand,
    /// in the order it is drawn.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub stock: Vec<WStockSource>,
    /// Present when a substitutable alternate ingredient satisfied or improved
    /// availability for this group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub satisfied_by_alternate_id: Option<String>,
    /// Option index of the alternate that satisfied or improved availability.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub satisfied_by_option_index: Option<u32>,
    /// Needs an alternate covers while the rest of the group stays on the
    /// primary. This result's own figures leave them out.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "wasm", tsify(optional))]
    pub alternate_splits: Vec<WAlternateSplit>,
}

/// The part of a group that moved to an alternate.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WAlternateSplit {
    /// Positions in the group's `needs`.
    pub need_indices: Vec<u32>,
    /// `sources` stays 1:1 with the whole group's needs.
    #[cfg_attr(feature = "wasm", tsify(type = "WAvailabilityGroupResult"))]
    pub result: Box<WAvailabilityGroupResult>,
}

/// What a shopper reads a quantity as: a weight, a volume, or a count of things.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(rename_all = "lowercase")]
pub enum WQuantityFamily {
    Weight,
    Volume,
    Count,
}

/// Which side of the label a display unit sits on. A count belongs to neither.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(rename_all = "lowercase")]
pub enum WUnitSystem {
    Metric,
    Us,
    Count,
}

/// One unit a group's quantities can be shown in.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WDisplayUnit {
    /// The label [`crate::format_display_quantity`] takes: `oz`, `lb`, `g`,
    /// `kg`, `fl oz`, `cup`, `qt`, `gal`, `ml`, `L`, or an authored count unit.
    pub unit: String,
    /// Display units in one `basis_unit`. Any basis figure on the result (need,
    /// have, shortfall, a source's share) times this is that figure in `unit`.
    pub per_basis: f64,
    pub system: WUnitSystem,
    pub family: WQuantityFamily,
}

/// The retail package a shopper buys this ingredient in.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WPackage {
    /// The label size of one package, in the label's own unit.
    pub size: WAmount,
    /// One package in `basis_unit`. Whole packages for a shortfall is
    /// [`package_count_for`] of the two.
    pub basis_per_package: f64,
    /// `can`, `bottle`, `jar`. Null when nothing names the container, and the
    /// caller shows the count against the size (`5 × 28 oz`).
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "string | null"))]
    pub noun: Option<String>,
    /// The product whose label `size` is.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "string | null"))]
    pub product_id: Option<String>,
    /// Cheapest price of one package among the products sold in this size.
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub package_price: Option<f64>,
    /// Label sizes of the linked products sold in a different size, smallest first.
    pub other_sizes: Vec<WAmount>,
}

/// How to show one group's quantities: a headline unit, its counterpart in
/// the other system, every unit the ingredient's graph reaches, and the
/// package it is bought in.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WQuantityPresentation {
    pub family: WQuantityFamily,
    pub primary: WDisplayUnit,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "WDisplayUnit | null"))]
    pub secondary: Option<WDisplayUnit>,
    /// Every reachable unit, `primary` and `secondary` first, one entry per unit.
    pub equivalents: Vec<WDisplayUnit>,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "WPackage | null"))]
    pub package: Option<WPackage>,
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
        let fraction_short = |result: &WAvailabilityGroupResult| {
            let need = result.need_value.filter(|need| *need > 0.0)?;
            Some(result.shortfall? / need)
        };
        return match (fraction_short(candidate), fraction_short(current)) {
            (Some(candidate), Some(current)) => candidate < current,
            _ => false,
        };
    }
    false
}

/// Floating-point precision epsilon for whole-package counting (matches
/// `LADDER_SLACK`): absorbs 6-sig-fig unit conversion noise (e.g. `4.000001`
/// cans -> `4`) while enforcing a strict no-silent-underbuy policy so real
/// shortfalls like `5.03` cans or `1.04` bottles always round up.
const PACKAGE_COUNT_EPSILON: f64 = 1e-5;

/// Two labels are the same package when their sizes sit this close (800 g and
/// 28 oz, 500 ml and 16.9 fl oz), and separate sizes beyond it (15 oz, 15.5 oz).
const PACKAGE_CLUSTER_TOLERANCE: f64 = 0.03;

/// Conversions come back rounded to six significant figures, so a need of
/// exactly one liter can arrive as 999.998 ml. Ladder thresholds give that back.
const LADDER_SLACK: f64 = 1e-5;

/// The unit engine's fixed facts, repeated because it keeps them private.
/// `display_units_agree_with_the_unit_engine` pins every factor built on them.
const ML_PER_TSP: f64 = 4.92892;
const G_PER_OZ: f64 = 28.3495;

/// Container words read off a product title that the parser does not treat as
/// retail containers: a `pack` is a multipack's inner unit to it, a `pint` a volume.
const TITLE_ONLY_CONTAINERS: &[&str] = &["pack", "pint"];

/// Whole packages to buy to cover `shortfall`, both in the same basis unit.
/// The one home of the rounding slack: a caller re-totalling a shortfall with
/// some meals excluded counts packages here rather than carrying its own rule.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn package_count_for(shortfall: f64, basis_per_package: f64) -> f64 {
    let countable = shortfall.is_finite()
        && shortfall > 0.0
        && basis_per_package.is_finite()
        && basis_per_package > 0.0;
    if !countable {
        return 0.0;
    }
    (shortfall / basis_per_package - PACKAGE_COUNT_EPSILON)
        .ceil()
        .max(1.0)
}

fn positive(value: f64) -> Option<f64> {
    (value.is_finite() && value > 0.0).then_some(value)
}

/// The two kinds of quantity a label states a size in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Physical {
    Weight,
    Volume,
}

impl Physical {
    fn of(unit: &Unit) -> Option<Self> {
        match unit.kind() {
            MeasureKind::Weight => Some(Self::Weight),
            MeasureKind::Volume => Some(Self::Volume),
            _ => None,
        }
    }

    fn family(self) -> WQuantityFamily {
        match self {
            Self::Weight => WQuantityFamily::Weight,
            Self::Volume => WQuantityFamily::Volume,
        }
    }
}

/// A unit quantities are shown in, and how many grams or milliliters one is.
struct DisplaySpec {
    unit: &'static str,
    physical: Physical,
    system: WUnitSystem,
    base: f64,
}

const fn display_spec(
    unit: &'static str,
    physical: Physical,
    system: WUnitSystem,
    base: f64,
) -> DisplaySpec {
    DisplaySpec {
        unit,
        physical,
        system,
        base,
    }
}

static OZ: DisplaySpec = display_spec("oz", Physical::Weight, WUnitSystem::Us, G_PER_OZ);
static LB: DisplaySpec = display_spec("lb", Physical::Weight, WUnitSystem::Us, 16.0 * G_PER_OZ);
static G: DisplaySpec = display_spec("g", Physical::Weight, WUnitSystem::Metric, 1.0);
static KG: DisplaySpec = display_spec("kg", Physical::Weight, WUnitSystem::Metric, 1000.0);
static FL_OZ: DisplaySpec =
    display_spec("fl oz", Physical::Volume, WUnitSystem::Us, 6.0 * ML_PER_TSP);
static CUP: DisplaySpec = display_spec("cup", Physical::Volume, WUnitSystem::Us, 48.0 * ML_PER_TSP);
static QT: DisplaySpec = display_spec("qt", Physical::Volume, WUnitSystem::Us, 192.0 * ML_PER_TSP);
static GAL: DisplaySpec =
    display_spec("gal", Physical::Volume, WUnitSystem::Us, 768.0 * ML_PER_TSP);
static ML: DisplaySpec = display_spec("ml", Physical::Volume, WUnitSystem::Metric, 1.0);
static L: DisplaySpec = display_spec("L", Physical::Volume, WUnitSystem::Metric, 1000.0);

/// The unit a need of `base_need` grams or milliliters reads best in. Chosen
/// once per group from the need, so its have and shortfall share the unit.
fn laddered(physical: Physical, system: WUnitSystem, base_need: f64) -> &'static DisplaySpec {
    let reaches =
        |spec: &DisplaySpec, count: f64| base_need >= spec.base * count * (1.0 - LADDER_SLACK);
    match (physical, system) {
        (Physical::Weight, WUnitSystem::Us) if reaches(&OZ, 16.0) => &LB,
        (Physical::Weight, WUnitSystem::Us) => &OZ,
        (Physical::Weight, _) if reaches(&G, 1000.0) => &KG,
        (Physical::Weight, _) => &G,
        (Physical::Volume, WUnitSystem::Us) if reaches(&FL_OZ, 128.0) => &GAL,
        (Physical::Volume, WUnitSystem::Us) if reaches(&FL_OZ, 64.0) => &QT,
        (Physical::Volume, WUnitSystem::Us) => &FL_OZ,
        (Physical::Volume, _) if reaches(&ML, 1000.0) => &L,
        (Physical::Volume, _) => &ML,
    }
}

/// Which system a label unit belongs to. Spoons are in every kitchen, so they
/// vote for neither.
fn label_system(unit: &Unit) -> Option<WUnitSystem> {
    match unit {
        Unit::Ounce
        | Unit::Pound
        | Unit::FluidOunce
        | Unit::Cup
        | Unit::Pint
        | Unit::Quart
        | Unit::Gallon
        | Unit::Stick => Some(WUnitSystem::Us),
        Unit::Milligram
        | Unit::Gram
        | Unit::Kilogram
        | Unit::Milliliter
        | Unit::Centiliter
        | Unit::Deciliter
        | Unit::Liter => Some(WUnitSystem::Metric),
        _ => None,
    }
}

/// The value more of `votes` chose, or `None` on a tie or no votes.
fn majority<T: Copy + PartialEq>(votes: impl Iterator<Item = T>, a: T, b: T) -> Option<T> {
    let (for_a, for_b) = votes.fold((0_u32, 0_u32), |(for_a, for_b), vote| {
        (for_a + u32::from(vote == a), for_b + u32::from(vote == b))
    });
    match for_a.cmp(&for_b) {
        std::cmp::Ordering::Greater => Some(a),
        std::cmp::Ordering::Less => Some(b),
        std::cmp::Ordering::Equal => None,
    }
}

/// US and metric volumes joined by the fixed teaspoon-milliliter ratio, for a
/// group whose own graph has no volume edge to carry it.
static VOLUME_BRIDGE: LazyLock<MeasureGraph> =
    LazyLock::new(|| make_graph(&[(Measure::new("tsp", 1.0), Measure::new("ml", ML_PER_TSP))]));

fn fixed_ml(measure: &Measure) -> Option<f64> {
    convert_measure_with_graph(measure, MeasureKind::Volume, &VOLUME_BRIDGE)
        .map(|converted| converted.value())
}

fn authored_unit_factor(from: &str, to: &str) -> Option<f64> {
    let from = Measure::new(from, 1.0);
    let to = Measure::new(to, 1.0);
    if from.unit().normalize() == to.unit().normalize() {
        return Some(1.0);
    }
    Some(fixed_ml(&from)? / positive(fixed_ml(&to)?)?)
}

/// Grams and milliliters in one basis unit. `None` where this ingredient's
/// graph does not reach that kind: grams from a cup need a density.
struct BasisScale {
    grams: Option<f64>,
    ml: Option<f64>,
}

impl BasisScale {
    fn new(graphs: &ProductGraphs, basis_unit: &str) -> Self {
        let one = Measure::new(basis_unit, 1.0);
        let grams = graphs
            .weight(&one, None)
            .ok()
            .flatten()
            .map(|weight| weight.value());
        let ml = graphs
            .resolve(std::slice::from_ref(&one), None, MeasureKind::Volume)
            .map(|resolved| resolved.measure.value())
            .or_else(|| fixed_ml(&one));
        Self {
            grams: grams.and_then(positive),
            ml: ml.and_then(positive),
        }
    }

    fn per(&self, physical: Physical) -> Option<f64> {
        match physical {
            Physical::Weight => self.grams,
            Physical::Volume => self.ml,
        }
    }

    fn display(&self, spec: &DisplaySpec) -> Option<WDisplayUnit> {
        Some(WDisplayUnit {
            unit: spec.unit.to_string(),
            per_basis: positive(self.per(spec.physical)? / spec.base)?,
            system: spec.system,
            family: spec.physical.family(),
        })
    }
}

/// A container word (`Cans`, `pkg`) as the noun shown for it, if it is one.
fn container_noun(unit: &Unit) -> Option<String> {
    let word = unit.to_str();
    if word == "pkg" {
        return Some("package".to_string());
    }
    unit.is_retail_container().then(|| word.into_owned())
}

/// The first container word in a product title: `Lime Cordial Bottle - 12 Fl.
/// Oz.` is a bottle. Only the singular counts; in `Tea Bags` the bags are the
/// contents.
fn title_container(name: &str) -> Option<String> {
    name.split(|c: char| !c.is_ascii_alphanumeric())
        .map(str::to_ascii_lowercase)
        .filter(|word| !word.is_empty() && singular(word) == word.as_str())
        .find_map(|word| {
            if TITLE_ONLY_CONTAINERS.contains(&word.as_str()) {
                return Some(word);
            }
            container_noun(&Unit::Other(word))
        })
}

fn explicit_form(product: &WProductInput) -> Option<String> {
    let form = product.package_form.as_deref()?.trim().to_lowercase();
    match form.as_str() {
        "" => None,
        "pkg" => Some("package".to_string()),
        form => Some(singular(form).into_owned()),
    }
}

/// `1 each = 1 lb`, `1 kg` or `100 g` is how a store states a price per
/// weight, not a package anyone carries out.
fn is_unit_price(size: &Measure) -> bool {
    let reference = match size.unit() {
        Unit::Pound | Unit::Kilogram => 1.0,
        Unit::Gram => 100.0,
        _ => return false,
    };
    (size.value() - reference).abs() < 1e-9
}

/// What one linked product's own rows say about the thing on the shelf.
struct ProductLabel {
    index: usize,
    /// The label size of one package.
    size: WAmount,
    physical: Physical,
    system: Option<WUnitSystem>,
    /// Container nouns, by where they came from.
    form: Option<String>,
    mapped: Option<String>,
    titled: Option<String>,
    /// True when a physical row maps `each` to a multipack inner unit.
    multipack: bool,
    /// A per-weight price listing with nothing naming a container.
    unit_priced: bool,
}

impl ProductLabel {
    fn named_container(&self) -> Option<&str> {
        self.form
            .as_deref()
            .or(self.mapped.as_deref())
            .or(self.titled.as_deref())
    }

    /// Read the package off a product's stored rows: `1 each = 28 oz`, or
    /// `1 can = 15.5 oz` when the row names the container itself. A multipack
    /// (`1 each = 6 can`) states no single size and yields none.
    fn read(index: usize, product: &WProductInput) -> Option<Self> {
        let mut each: Option<Measure> = None;
        let mut container: Option<(String, Measure)> = None;
        let mut multipack = false;
        for mapping in &product.unit_mappings {
            let (a, b) = mapping.to_pair();
            for (count, size) in [(&a, &b), (&b, &a)] {
                let count_unit = count.unit().normalize();
                let is_each = count_unit == Unit::Each;
                if is_each && size.unit().normalize().is_multipack_inner_unit() {
                    multipack = true;
                }
                let noun = container_noun(&count_unit);
                if !(is_each || noun.is_some()) || Physical::of(size.unit()).is_none() {
                    continue;
                }
                let Some(per_one) = positive(size.value() / count.value()) else {
                    continue;
                };
                let per_one = Measure::new(&size.unit().to_str(), per_one);
                match noun {
                    None if each.is_none() => each = Some(per_one),
                    Some(noun) if container.is_none() => container = Some((noun, per_one)),
                    _ => {}
                }
            }
        }
        let (size, mapped) = match (each, container) {
            (Some(size), container) => {
                (size, container.filter(|_| !multipack).map(|(noun, _)| noun))
            }
            (None, Some((noun, size))) if !multipack => (size, Some(noun)),
            _ => return None,
        };
        let form = explicit_form(product);
        let titled = product.name.as_deref().and_then(title_container);
        Some(Self {
            index,
            physical: Physical::of(size.unit())?,
            system: label_system(size.unit()),
            unit_priced: is_unit_price(&size)
                && form.is_none()
                && mapped.is_none()
                && titled.is_none(),
            size: WAmount::from(size),
            form,
            mapped,
            titled,
            multipack,
        })
    }
}

/// A product whose package converts to the basis, so it can be counted.
struct Shelf<'a> {
    label: &'a ProductLabel,
    basis_per_package: f64,
    price: Option<f64>,
}

/// Products sold in the same size.
struct Cluster<'a> {
    shelves: Vec<Shelf<'a>>,
}

impl Shelf<'_> {
    fn checkout(&self, quantity: f64) -> f64 {
        self.price.map_or(f64::INFINITY, |price| {
            package_count_for(quantity, self.basis_per_package) * price
        })
    }
}

impl<'a> Cluster<'a> {
    fn lead(&self, quantity: f64) -> Option<&Shelf<'a>> {
        self.shelves.iter().min_by(|left, right| {
            left.checkout(quantity)
                .total_cmp(&right.checkout(quantity))
                .then_with(|| {
                    left.price
                        .unwrap_or(f64::INFINITY)
                        .total_cmp(&right.price.unwrap_or(f64::INFINITY))
                })
        })
    }
}

/// One package of a product in the basis unit, or `None` when its label can't
/// be compared with the need (a volume label and no density).
fn basis_per_package(
    graphs: &ProductGraphs,
    scale: &BasisScale,
    label: &ProductLabel,
) -> Option<f64> {
    let size = label.size.to_measure();
    let by_weight = || Some(graphs.product_weight(label.index, &size)?.value() / scale.grams?);
    let by_volume = || match label.physical {
        Physical::Volume => Some(fixed_ml(&size)? / scale.ml?),
        Physical::Weight => None,
    };
    by_weight().or_else(by_volume).and_then(positive)
}

/// How many `container` units one `each` holds according to this product's
/// physical rows (e.g. `1 each = 6 can` -> `Some(6.0)`).
fn each_to_container_ratio(product: &WProductInput, container: &Unit) -> Option<f64> {
    let mut ratio = None;
    for mapping in &product.unit_mappings {
        let (a, b) = mapping.to_pair();
        if a.kind() == MeasureKind::Money || b.kind() == MeasureKind::Money {
            continue;
        }
        for (each_side, container_side) in [(&a, &b), (&b, &a)] {
            if each_side.unit().normalize() == Unit::Each
                && container_side.unit().normalize() == *container
                && let Some(per_each) = positive(container_side.value() / each_side.value())
            {
                ratio = Some(per_each);
            }
        }
    }
    ratio
}

/// Dollars a price puts on one whole package: `1 each = $2`, a container unit
/// (scaled by an explicit `1 each = N <container>` row when present, or treated
/// as one package only when not a multipack and not contradicting the product's
/// container), or a price on exactly the label size. A per-gram rate prices
/// consumption, not a package.
fn package_price_for_amount(
    dollars: f64,
    per: &Measure,
    product: &WProductInput,
    label: &ProductLabel,
) -> Option<f64> {
    if !dollars.is_finite() || dollars < 0.0 {
        return None;
    }
    let size = label.size.to_measure();
    let unit = per.unit().normalize();
    let packages = if unit == Unit::Each {
        per.value()
    } else if let Some(noun) = container_noun(&unit) {
        if let Some(per_each) = each_to_container_ratio(product, &unit) {
            per.value() / per_each
        } else if let Some(named) = label.named_container() {
            if named != noun.as_str() {
                return None;
            }
            per.value()
        } else if label.multipack {
            return None;
        } else {
            per.value()
        }
    } else if unit == size.unit().normalize()
        && (per.value() - size.value()).abs() <= size.value() * PACKAGE_COUNT_EPSILON
    {
        1.0
    } else {
        return None;
    };
    finite(dollars / positive(packages)?)
}

/// Dollars a stored row puts on one whole package: `1 each = $2`, a matching
/// container, or a price on exactly the label size. A per-gram rate prices
/// consumption, not a package.
fn stored_package_price(
    mapping: &WUnitMapping,
    product: &WProductInput,
    label: &ProductLabel,
) -> Option<f64> {
    let (per, money) = stored_money_edge(mapping.to_pair())?;
    let dollars = convert_measure_with_graph(&money, MeasureKind::Money, &VOLUME_BRIDGE)?.value();
    package_price_for_amount(dollars, &per, product, label)
}

fn measured_package_price(
    mp: &WMeasuredPrice,
    product: &WProductInput,
    label: &ProductLabel,
) -> Option<f64> {
    let (per, dollars) = valid_measured_price(mp)?;
    package_price_for_amount(dollars, &per, product, label)
}

/// What one package of a product costs: the first matching measured price
/// (else the cheapest stored package price), compared against the scalar
/// per-each price, whichever is less.
fn package_price(product: &WProductInput, label: &ProductLabel) -> Option<f64> {
    let measured = product
        .measured_prices
        .iter()
        .find_map(|mp| measured_package_price(mp, product, label));
    let non_each = measured.or_else(|| {
        product
            .unit_mappings
            .iter()
            .filter_map(|mapping| stored_package_price(mapping, product, label))
            .min_by(f64::total_cmp)
    });
    non_each
        .into_iter()
        .chain(
            product
                .price
                .and_then(finite)
                .filter(|price| *price >= 0.0)
                .map(|price| if price == 0.0 { 0.0 } else { price }),
        )
        .min_by(f64::total_cmp)
}

/// The package this group is bought in, and its label's unit system.
///
/// Products are grouped by size. The cheapest known checkout for `quantity`
/// wins, so a priced size beats an unpriced one; then the least left over, then
/// the size most products are sold in, then the larger package.
fn choose_package(
    graphs: &ProductGraphs,
    scale: &BasisScale,
    products: &[WAvailabilityProduct],
    labels: &[ProductLabel],
    authored_noun: Option<String>,
    quantity: f64,
) -> Option<(WPackage, Option<WUnitSystem>)> {
    let mut shelves: Vec<Shelf<'_>> = labels
        .iter()
        .filter(|label| !label.unit_priced)
        .filter_map(|label| {
            Some(Shelf {
                label,
                basis_per_package: basis_per_package(graphs, scale, label)?,
                price: package_price(&products.get(label.index)?.product, label),
            })
        })
        .collect();
    // Stable, so products of one size stay in the order they were linked.
    shelves.sort_by(|left, right| left.basis_per_package.total_cmp(&right.basis_per_package));
    let mut clusters: Vec<Cluster<'_>> = Vec::new();
    for shelf in shelves {
        match clusters.last_mut() {
            Some(cluster)
                if cluster.shelves.first().is_some_and(|smallest| {
                    shelf.basis_per_package
                        <= smallest.basis_per_package * (1.0 + PACKAGE_CLUSTER_TOLERANCE)
                }) =>
            {
                cluster.shelves.push(shelf);
            }
            _ => clusters.push(Cluster {
                shelves: vec![shelf],
            }),
        }
    }
    let surplus = |shelf: &Shelf<'_>| {
        let size = shelf.basis_per_package;
        (package_count_for(quantity, size) * size - quantity).max(0.0)
    };
    let ranked: Vec<_> = clusters
        .iter()
        .filter_map(|cluster| Some((cluster, cluster.lead(quantity)?)))
        .collect();
    let (chosen, lead) =
        ranked
            .iter()
            .copied()
            .min_by(|(left, left_lead), (right, right_lead)| {
                left_lead
                    .checkout(quantity)
                    .total_cmp(&right_lead.checkout(quantity))
                    .then_with(|| surplus(left_lead).total_cmp(&surplus(right_lead)))
                    .then_with(|| right.shelves.len().cmp(&left.shelves.len()))
                    .then_with(|| {
                        right_lead
                            .basis_per_package
                            .total_cmp(&left_lead.basis_per_package)
                    })
            })?;
    // The lead's own evidence first, then the rest of its size.
    let labelled = || {
        std::iter::once(lead.label).chain(
            chosen
                .shelves
                .iter()
                .map(|shelf| shelf.label)
                .filter(|label| label.index != lead.label.index),
        )
    };
    let noun = labelled()
        .find_map(|label| label.form.clone())
        .or_else(|| labelled().find_map(|label| label.mapped.clone()))
        .or(authored_noun)
        .or_else(|| labelled().find_map(|label| label.titled.clone()));
    let mut other_sizes: Vec<WAmount> = Vec::new();
    for (cluster, other) in ranked {
        if !std::ptr::eq(cluster, chosen) && !other_sizes.contains(&other.label.size) {
            other_sizes.push(other.label.size.clone());
        }
    }
    let id = &products[lead.label.index].product.id;
    let product_id = (!id.is_empty()).then(|| id.clone());
    Some((
        WPackage {
            size: lead.label.size.clone(),
            basis_per_package: lead.basis_per_package,
            noun,
            product_id,
            package_price: lead.price,
            other_sizes,
        },
        lead.label.system,
    ))
}

/// How one count unit converts to the basis: itself when it is the basis, else
/// through its weight.
fn count_per_basis(
    graphs: &ProductGraphs,
    scale: &BasisScale,
    basis: &Unit,
    count: &Unit,
) -> Option<f64> {
    if count == basis {
        return Some(1.0);
    }
    let grams_per_count = graphs
        .weight(&Measure::new(&count.to_str(), 1.0), None)
        .ok()
        .flatten()?
        .value();
    positive(scale.grams? / grams_per_count)
}

/// How a group's quantities read: the family and system to lead with, every
/// unit the ingredient's graph reaches, and the package it is bought in.
///
/// `need_total` is in `basis_unit`. `shortfall` only breaks a tie between
/// package sizes; the package is reported whether or not anything is short.
fn compute_quantity_presentation(
    graphs: &ProductGraphs,
    needs: &[&WAvailabilityNeed],
    products: &[WAvailabilityProduct],
    basis_unit: &str,
    need_total: f64,
    shortfall: Option<f64>,
) -> Option<WQuantityPresentation> {
    if basis_unit.is_empty() || !need_total.is_finite() {
        return None;
    }
    let basis = Measure::new(basis_unit, 1.0).unit().normalize();
    let scale = BasisScale::new(graphs, basis_unit);
    let authored: Vec<Unit> = needs
        .iter()
        .map(|need| need.amount.to_measure().unit().normalize())
        .collect();

    // The one count unit the lines are written in, if it converts.
    let mut count_units = authored
        .iter()
        .filter(|unit| matches!(unit.kind(), MeasureKind::Other(_)) && !unit.to_str().is_empty());
    let count_unit = count_units
        .next()
        .filter(|first| count_units.all(|unit| unit == *first));
    let count = count_unit.and_then(|unit| {
        Some(WDisplayUnit {
            unit: unit.to_str().into_owned(),
            per_basis: count_per_basis(graphs, &scale, &basis, unit)?,
            system: WUnitSystem::Count,
            family: WQuantityFamily::Count,
        })
    });
    let all_count = count.is_some() && authored.iter().all(|unit| Some(unit) == count_unit);

    let labels: Vec<ProductLabel> = products
        .iter()
        .enumerate()
        .filter_map(|(index, product)| ProductLabel::read(index, &product.product))
        .collect();
    let authored_noun = authored.iter().find_map(container_noun);
    let quantity = shortfall
        .filter(|shortfall| *shortfall > 0.0)
        .unwrap_or(need_total);
    let (package, package_system) =
        match choose_package(graphs, &scale, products, &labels, authored_noun, quantity) {
            Some((package, system)) => (Some(package), system),
            None => (None, None),
        };

    // Weight or volume: what every label states its size in, else what most
    // lines are written in, else whatever the basis reaches.
    let reachable = |physical: &Physical| scale.per(*physical).is_some();
    let labelled_kind = labels
        .first()
        .map(|first| first.physical)
        .filter(|kind| labels.iter().all(|label| label.physical == *kind));
    let authored_kind = majority(
        authored.iter().filter_map(Physical::of),
        Physical::Weight,
        Physical::Volume,
    );
    let physical = labelled_kind
        .filter(reachable)
        .or(authored_kind.filter(reachable))
        .or(Some(Physical::Weight).filter(reachable))
        .or(Some(Physical::Volume).filter(reachable));

    // The system of the package on the shelf, else of the labels, else of the lines.
    let system = package_system
        .or_else(|| {
            majority(
                labels.iter().filter_map(|label| label.system),
                WUnitSystem::Us,
                WUnitSystem::Metric,
            )
        })
        .or_else(|| {
            majority(
                authored.iter().filter_map(label_system),
                WUnitSystem::Us,
                WUnitSystem::Metric,
            )
        })
        .unwrap_or(WUnitSystem::Metric);
    let other_system = match system {
        WUnitSystem::Us => WUnitSystem::Metric,
        _ => WUnitSystem::Us,
    };

    let in_base = |physical: Physical| Some(need_total * scale.per(physical)?);
    let ladder = |physical: Physical, system: WUnitSystem| {
        scale.display(laddered(physical, system, in_base(physical)?))
    };
    let (family, primary, secondary) = match (all_count, count.clone(), physical) {
        (true, Some(count), physical) => (
            WQuantityFamily::Count,
            count,
            physical.and_then(|physical| ladder(physical, system)),
        ),
        (_, _, Some(physical)) => (
            physical.family(),
            ladder(physical, system)?,
            ladder(physical, other_system),
        ),
        _ => return None,
    };

    let cup = in_base(Physical::Volume)
        .filter(|ml| *ml >= CUP.base * 0.25 * (1.0 - LADDER_SLACK))
        .and_then(|_| scale.display(&CUP));
    let mut equivalents: Vec<WDisplayUnit> = Vec::new();
    for unit in [
        Some(primary.clone()),
        secondary.clone(),
        count,
        ladder(Physical::Weight, WUnitSystem::Us),
        ladder(Physical::Weight, WUnitSystem::Metric),
        ladder(Physical::Volume, WUnitSystem::Us),
        cup,
        ladder(Physical::Volume, WUnitSystem::Metric),
    ]
    .into_iter()
    .flatten()
    {
        if !equivalents.iter().any(|seen| seen.unit == unit.unit) {
            equivalents.push(unit);
        }
    }

    Some(WQuantityPresentation {
        family,
        primary,
        secondary,
        equivalents,
        package,
    })
}

/// The part a need consumes, or `None` when it consumes the ingredient whole.
fn co_product_part(need: &WAvailabilityNeed) -> Option<&str> {
    need.co_product_part
        .as_deref()
        .map(str::trim)
        .filter(|part| !part.is_empty() && !part.eq_ignore_ascii_case("whole"))
}

#[derive(Clone, Copy, Default)]
struct Bounds {
    least: f64,
    most: f64,
}

impl Bounds {
    fn plus(self, other: Self) -> Self {
        Self {
            least: self.least + other.least,
            most: self.most + other.most,
        }
    }

    /// The same bounds without negative or float-noise remainders.
    fn settled(self) -> WStockRange {
        let settle = |value: f64| {
            if value > COVERAGE_EPSILON { value } else { 0.0 }
        };
        WStockRange {
            least: settle(self.least),
            most: settle(self.most),
        }
    }
}

/// What a group needs from its source as its needs are added one at a time.
///
/// Whole-ingredient needs sum. Needs for the same part sum too: two recipes'
/// lime juice both squeeze limes. Different parts come out of the same source
/// (one lime gives its zest and its juice), so across parts the group needs
/// only the largest part total:
///
/// `whole_sum + max over parts(part_sum)`
///
/// With no co-product parts this is the plain sum.
#[derive(Default)]
struct Demand<'a> {
    whole: Bounds,
    // A handful of parts at most; first-appearance order keeps the fold stable.
    parts: Vec<(&'a str, Bounds)>,
}

impl<'a> Demand<'a> {
    fn largest_part(&self, except: Option<usize>) -> Bounds {
        self.parts
            .iter()
            .enumerate()
            .filter(|(index, _)| Some(*index) != except)
            .fold(Bounds::default(), |largest, (_, (_, sum))| Bounds {
                least: largest.least.max(sum.least),
                most: largest.most.max(sum.most),
            })
    }

    fn total(&self) -> Bounds {
        self.whole.plus(self.largest_part(None))
    }

    /// Add one need and return how much it raises the total.
    fn add(&mut self, need: &'a WAvailabilityNeed, value: Bounds) -> Bounds {
        let Some(part) = co_product_part(need) else {
            self.whole = self.whole.plus(value);
            return value;
        };
        let index = self
            .parts
            .iter()
            .position(|(seen, _)| seen.eq_ignore_ascii_case(part))
            .unwrap_or_else(|| {
                self.parts.push((part, Bounds::default()));
                self.parts.len() - 1
            });
        let others = self.largest_part(Some(index));
        let own = self.parts[index].1;
        self.parts[index].1 = own.plus(value);
        // Only what rises past the other parts is new. The rise grows with this
        // part and shrinks with the others, so each bound pairs opposite ends.
        let raises = |own: f64, value: f64, others: f64| (own + value - others).clamp(0.0, value);
        Bounds {
            least: raises(own.least, value.least.max(0.0), others.most),
            most: raises(own.most, value.most.max(0.0), others.least),
        }
    }
}

/// A source's need as bounds, or `None` when it has no usable figure.
fn source_bounds(source: &WAvailabilitySource) -> Option<Bounds> {
    let least = source.need_value?;
    Some(Bounds {
        least,
        most: source.need_upper_value.unwrap_or(least),
    })
}

/// A group's total need from its per-need values ([`Demand`]).
fn combine_co_products(needs: &[&WAvailabilityNeed], sources: &[WAvailabilitySource]) -> Bounds {
    let mut demand = Demand::default();
    for (need, source) in needs.iter().zip(sources) {
        if let Some(value) = source_bounds(source) {
            demand.add(need, value);
        }
    }
    demand.total()
}

/// Give each need its turn at `stock`, in order, so one shelf is never promised
/// twice. Changing the order moves stock between needs; the totals stay put.
fn allocate_in_order(
    needs: &[&WAvailabilityNeed],
    sources: &mut [WAvailabilitySource],
    stock: Bounds,
) {
    let remaining = |claimed: Bounds| Bounds {
        least: (stock.least - claimed.most).max(0.0),
        most: (stock.most - claimed.least).max(0.0),
    };
    let mut demand = Demand::default();
    for (need, source) in needs.iter().zip(sources) {
        let Some(value) = source_bounds(source) else {
            continue;
        };
        let opening = remaining(demand.total());
        let added = demand.add(need, value);
        source.allocation = Some(WNeedAllocation {
            demand: added.settled(),
            opening: opening.settled(),
            used: Bounds {
                least: opening.least.min(added.least),
                most: opening.most.min(added.most),
            }
            .settled(),
            left: remaining(demand.total()).settled(),
            unmet: Bounds {
                least: added.least - opening.most,
                most: added.most - opening.least,
            }
            .settled(),
        });
    }
}

/// One on-hand entry's full amount in the basis unit, when convertible.
struct StockEntry {
    product: usize,
    entry: usize,
    value: Option<f64>,
}

/// Bounds on what is left of each entry, stored as fractions so they hold in
/// whatever unit the next group reads.
#[derive(Default)]
struct StockLedger<'a> {
    left: HashMap<(&'a str, usize), Bounds>,
}

impl<'a> StockLedger<'a> {
    fn left(&self, product_id: &str, entry: usize) -> Bounds {
        self.left
            .get(&(product_id, entry))
            .copied()
            .unwrap_or(Bounds {
                least: 1.0,
                most: 1.0,
            })
    }

    fn keep(&mut self, product_id: &'a str, entry: usize, left: Bounds) {
        // Without an id there is nothing to recognize the product by.
        if !product_id.is_empty() {
            self.left.insert((product_id, entry), left);
        }
    }

    /// Take the evaluated need out of the stock it was scored against, and
    /// record on the result which products it came from.
    fn draw(&mut self, products: &'a [WAvailabilityProduct], evaluation: &mut Evaluation) {
        let mut least_wanted = evaluation.need.least.max(0.0);
        let mut most_wanted = evaluation.need.most.max(0.0);
        let mut drawn: Vec<StockDraw> = Vec::new();
        for stock in &evaluation.stock {
            let Some(value) = stock.value.filter(|value| *value > 0.0) else {
                continue;
            };
            let id = &products[stock.product].product.id;
            let share = self.left(id, stock.entry);
            let opening = Bounds {
                least: share.least * value,
                most: share.most * value,
            };
            let used = Bounds {
                least: opening.least.min(least_wanted),
                most: opening.most.min(most_wanted),
            };
            // The most stock remains when the least demand meets the most
            // available stock. The opposite bounds give the least left.
            let left = Bounds {
                least: (opening.least - most_wanted).max(0.0),
                most: (opening.most - least_wanted).max(0.0),
            };
            most_wanted = (most_wanted - opening.least).max(0.0);
            least_wanted = (least_wanted - opening.most).max(0.0);
            self.keep(
                id,
                stock.entry,
                Bounds {
                    least: left.least / value,
                    most: left.most / value,
                },
            );
            match drawn.iter_mut().find(|draw| draw.product == stock.product) {
                Some(draw) => {
                    draw.on_hand += value;
                    draw.opening = draw.opening.plus(opening);
                    draw.used = draw.used.plus(used);
                    draw.left = draw.left.plus(left);
                }
                None => drawn.push(StockDraw {
                    product: stock.product,
                    on_hand: value,
                    opening,
                    used,
                    left,
                }),
            }
        }
        // After drawing comparable stock, any remaining demand could use
        // some or all of an entry that could not be converted.
        if most_wanted > COVERAGE_EPSILON || evaluation.unresolved_positive_need {
            for stock in evaluation
                .stock
                .iter()
                .filter(|stock| stock.value.is_none())
            {
                let id = &products[stock.product].product.id;
                let most = self.left(id, stock.entry).most;
                self.keep(id, stock.entry, Bounds { least: 0.0, most });
            }
        }
        evaluation.result.stock = stock_sources(products, &evaluation.stock, &drawn);
    }
}

/// What one group took from one product, in the basis unit.
struct StockDraw {
    product: usize,
    on_hand: f64,
    opening: Bounds,
    used: Bounds,
    left: Bounds,
}

fn stock_sources(
    products: &[WAvailabilityProduct],
    entries: &[StockEntry],
    drawn: &[StockDraw],
) -> Vec<WStockSource> {
    products
        .iter()
        .enumerate()
        .filter_map(|(index, product)| {
            let quantities =
                drawn
                    .iter()
                    .find(|draw| draw.product == index)
                    .map(|draw| WStockQuantities {
                        on_hand: draw.on_hand,
                        reserved: Bounds {
                            least: draw.on_hand - draw.opening.most,
                            most: draw.on_hand - draw.opening.least,
                        }
                        .settled(),
                        opening: draw.opening.settled(),
                        used: draw.used.settled(),
                        left: draw.left.settled(),
                    });
            let incomparable: Vec<WAmount> = entries
                .iter()
                .filter(|stock| stock.product == index && stock.value.is_none())
                .filter_map(|stock| product.on_hand.get(stock.entry).cloned())
                .collect();
            (quantities.is_some() || !incomparable.is_empty()).then(|| WStockSource {
                product_id: product.product.id.clone(),
                quantities,
                incomparable,
            })
        })
        .collect()
}

struct Evaluation {
    result: WAvailabilityGroupResult,
    unresolved_positive_need: bool,
    need: Bounds,
    stock: Vec<StockEntry>,
}

fn evaluate_against(
    key: &str,
    needs: &[&WAvailabilityNeed],
    products: &[WAvailabilityProduct],
    usually_on_hand: bool,
    satisfied_by_alternate_id: Option<String>,
    satisfied_by_option_index: Option<u32>,
    ledger: &StockLedger<'_>,
) -> Evaluation {
    // Needs may use shared density/food edges, but may not stitch together
    // package edges belonging to different products. Inventory retains its
    // known product identity through the same graph owner.
    let graphs = ProductGraphs::new(products.iter().map(|product| &product.product));

    // Convert each need to weight. Gram basis only when EVERY need converts, so
    // contributions are summable in one unit (the gram-first rule).
    let weights: Vec<_> = needs
        .iter()
        .map(|n| graphs.weight(&n.amount.to_measure(), n.density_qualifier))
        .collect();
    let ambiguous = weights.iter().any(Result::is_err);
    let first_weight = if !ambiguous && weights.iter().all(|w| matches!(w, Ok(Some(_)))) {
        weights
            .first()
            .and_then(|w| w.as_ref().ok().and_then(Option::as_ref))
    } else {
        None
    };

    let basis = if ambiguous {
        Basis::Incoherent
    } else if let Some(m) = first_weight {
        Basis::Weight(m.unit().to_str().into_owned())
    } else {
        match needs.first() {
            None => Basis::Unit(String::new()),
            Some(first) => {
                if needs
                    .iter()
                    .all(|n| authored_unit_factor(&n.amount.unit, &first.amount.unit).is_some())
                {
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
            let (low, high) = match (&basis, weight) {
                (Basis::Weight(_), Ok(Some(weight))) => (weight.value(), weight.upper_value()),
                (Basis::Unit(unit), _) => {
                    let factor = authored_unit_factor(&n.amount.unit, unit).unwrap_or(f64::NAN);
                    (
                        n.amount.value * factor,
                        n.amount.upper_value.map(|v| v * factor),
                    )
                }
                _ => (n.amount.value, n.amount.upper_value),
            };
            let need_value = finite(low);
            WAvailabilitySource {
                line_index: n.line_index,
                need_value,
                need_upper_value: high
                    .and_then(finite)
                    .filter(|high| need_value.is_some_and(|low| *high > low)),
                allocation: None,
                unallocated: None,
            }
        })
        .collect();
    let Bounds {
        least: need_total,
        most: need_upper_total,
    } = if matches!(basis, Basis::Incoherent) {
        Bounds {
            least: 0.0,
            most: 0.0,
        }
    } else {
        combine_co_products(needs, &sources)
    };

    let any_entries = products.iter().any(|p| !p.on_hand.is_empty());
    // Only the stock that could remain can rule out a mandatory purchase.
    // The least stock that could remain determines the high shortfall.
    let mut have = Bounds {
        least: 0.0,
        most: 0.0,
    };
    let mut any_convertible = false;
    let mut stock = Vec::new();
    for (i, p) in products.iter().enumerate() {
        for (entry, on_hand) in p.on_hand.iter().enumerate() {
            let value = match &basis {
                Basis::Weight(_) => graphs
                    .product_weight(i, &on_hand.to_measure())
                    .map(|g| g.value()),
                Basis::Unit(unit) => {
                    authored_unit_factor(&on_hand.unit, unit).map(|factor| on_hand.value * factor)
                }
                Basis::Incoherent => None,
            };
            let value = value.and_then(finite);
            if let Some(value) = value {
                let left = ledger.left(&p.product.id, entry);
                let a = value * left.least;
                let b = value * left.most;
                have.least += a.min(b);
                have.most += a.max(b);
                any_convertible = true;
            }
            if value.is_some() || (on_hand.value.is_finite() && on_hand.value > 0.0) {
                stock.push(StockEntry {
                    product: i,
                    entry,
                    value,
                });
            }
        }
    }

    let unresolved_positive_need = matches!(basis, Basis::Incoherent)
        && needs.iter().any(|need| {
            [Some(need.amount.value), need.amount.upper_value]
                .into_iter()
                .flatten()
                .any(|amount| amount.is_finite() && amount > 0.0)
        });
    let mut sources = sources;
    let (status, basis_unit, need_value, have_value) = match &basis {
        Basis::Incoherent => {
            for s in &mut sources {
                s.need_value = None;
                s.need_upper_value = None;
                s.unallocated = Some(WUnallocatedReason::IncompatibleNeeds);
            }
            (
                WAvailabilityStatus::Unconvertible,
                needs.first().map_or_default(|n| n.amount.unit.clone()),
                None,
                None,
            )
        }
        Basis::Weight(unit) | Basis::Unit(unit) => (
            resolve_status(need_total, have.most, any_entries, any_convertible),
            unit.clone(),
            Some(need_total),
            any_convertible.then_some(have.most),
        ),
    };

    if need_value.is_some() {
        if status == WAvailabilityStatus::Unconvertible {
            for s in &mut sources {
                s.unallocated = Some(WUnallocatedReason::IncomparableStock);
            }
        } else {
            allocate_in_order(needs, &mut sources, have);
        }
    }

    let covered_by_inventory = status == WAvailabilityStatus::Ok;
    let covered = covered_by_inventory || usually_on_hand;
    let shortfall = need_value.and_then(|need| shortfall_for(need, have_value, status));
    let need_upper_value = need_value
        .filter(|need| need_upper_total > need + COVERAGE_EPSILON)
        .map(|_| need_upper_total);
    let shortfall_upper = need_value
        .and_then(|need| {
            shortfall_for(
                need_upper_value.unwrap_or(need),
                have_value.map(|_| have.least),
                status,
            )
        })
        .filter(|most| shortfall.is_some_and(|least| *most > least + COVERAGE_EPSILON));
    let to_buy = shortfall_upper.or(shortfall);
    let prices: Vec<Option<f64>> = products.iter().map(|p| p.product.price).collect();
    let estimated_cost = to_buy
        .filter(|sf| *sf > 0.0 && !basis_unit.is_empty())
        .and_then(|sf| {
            let target = [Measure::new(&basis_unit, sf)];
            graphs
                .cheapest_money(&prices, &target, None)
                .map(|resolved| resolved.measure.value())
                .and_then(finite)
        });
    let presentation = need_value.and_then(|need| {
        compute_quantity_presentation(&graphs, needs, products, &basis_unit, need, to_buy)
    });
    // Whole packages at the package's price, or unknown.
    let checkout_cost = to_buy.filter(|sf| *sf > 0.0).and_then(|sf| {
        let package = presentation.as_ref()?.package.as_ref()?;
        finite(package_count_for(sf, package.basis_per_package) * package.package_price?)
    });
    let result = WAvailabilityGroupResult {
        key: key.to_string(),
        basis_unit,
        need_value,
        need_upper_value,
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
        shortfall_upper,
        estimated_cost,
        checkout_cost,
        presentation,
        sources,
        stock: Vec::new(),
        satisfied_by_alternate_id,
        satisfied_by_option_index,
        alternate_splits: Vec::new(),
    };
    Evaluation {
        result,
        unresolved_positive_need,
        need: Bounds {
            least: need_total,
            most: need_upper_value.or(need_value).unwrap_or(need_upper_total),
        },
        stock,
    }
}

fn is_required_need(n: &WAvailabilityNeed) -> bool {
    if n.optional {
        return false;
    }
    if n.usage == Some(IngredientUsage::Seasoning)
        && !(n.amount.value.is_finite() && n.amount.value > 0.0)
    {
        return false;
    }
    true
}

/// A need and its position in the group.
type IndexedNeed<'a> = (usize, &'a WAvailabilityNeed);

/// Put evaluated sources back at their needs' positions, so the result stays
/// 1:1 with the group's needs and the ones left out keep an empty entry.
fn align_sources(
    group: &WAvailabilityGroup,
    evaluated: &[IndexedNeed<'_>],
    sources: Vec<WAvailabilitySource>,
) -> Vec<WAvailabilitySource> {
    let mut by_index: HashMap<usize, WAvailabilitySource> = evaluated
        .iter()
        .map(|(index, _)| *index)
        .zip(sources)
        .collect();
    group
        .needs
        .iter()
        .enumerate()
        .map(|(index, need)| {
            by_index.remove(&index).unwrap_or(WAvailabilitySource {
                line_index: need.line_index,
                need_value: None,
                need_upper_value: None,
                allocation: None,
                // A required need left out here moved to an alternate, whose
                // own result carries its allocation.
                unallocated: if need.optional {
                    Some(WUnallocatedReason::Optional)
                } else if is_required_need(need) {
                    None
                } else {
                    Some(WUnallocatedReason::Unmeasured)
                },
            })
        })
        .collect()
}

/// The still-unassigned needs whose lines offer this alternate, each in the
/// alternate's own quantity.
fn eligible_needs<'a>(
    group: &'a WAvailabilityGroup,
    alternate: &'a WAvailabilityAlternate,
    remaining: &[IndexedNeed<'_>],
) -> Vec<IndexedNeed<'a>> {
    let offered: Vec<IndexedNeed<'a>> = match (&alternate.needs, &alternate.need_indices) {
        (needs, Some(indices)) => indices
            .iter()
            .enumerate()
            .filter_map(|(position, index)| {
                let index = usize::try_from(*index).ok()?;
                let need = match needs {
                    Some(needs) => needs.get(position)?,
                    None => group.needs.get(index)?,
                };
                Some((index, need))
            })
            .collect(),
        (Some(needs), None) => needs.iter().enumerate().collect(),
        (None, None) => group.needs.iter().enumerate().collect(),
    };
    let mut seen = HashSet::new();
    offered
        .into_iter()
        .filter(|(index, need)| {
            is_required_need(need)
                && remaining.iter().any(|(left, _)| left == index)
                && seen.insert(*index)
        })
        .collect()
}

fn evaluate_group<'a>(
    group: &'a WAvailabilityGroup,
    ledger: &mut StockLedger<'a>,
) -> WAvailabilityGroupResult {
    // Optional lines never trigger required shortfalls, and unmeasured
    // seasonings (`usage = Seasoning` with non-positive amount) must not poison
    // salt groups.
    let mut remaining: Vec<IndexedNeed<'_>> = group
        .needs
        .iter()
        .enumerate()
        .filter(|(_, need)| is_required_need(need))
        .collect();

    if remaining.is_empty() {
        return WAvailabilityGroupResult {
            key: group.key.clone(),
            basis_unit: String::new(),
            need_value: Some(0.0),
            need_upper_value: None,
            have_value: None,
            status: WAvailabilityStatus::Ok,
            covered: true,
            availability_source: None,
            shortfall: None,
            shortfall_upper: None,
            estimated_cost: None,
            checkout_cost: None,
            presentation: None,
            sources: align_sources(group, &[], Vec::new()),
            stock: Vec::new(),
            satisfied_by_alternate_id: None,
            satisfied_by_option_index: None,
            alternate_splits: Vec::new(),
        };
    }

    let evaluate = |needs: &[IndexedNeed<'_>],
                    alternate: Option<&WAvailabilityAlternate>,
                    ledger: &StockLedger<'_>| {
        let only: Vec<&WAvailabilityNeed> = needs.iter().map(|(_, need)| *need).collect();
        let mut evaluation = evaluate_against(
            &group.key,
            &only,
            alternate.map_or(&group.products, |alt| &alt.products),
            alternate.map_or(group.usually_on_hand, |alt| alt.usually_on_hand),
            alternate.map(|alt| alt.ingredient_id.clone()),
            alternate.map(|alt| alt.option_index),
            ledger,
        );
        let sources = std::mem::take(&mut evaluation.result.sources);
        evaluation.result.sources = align_sources(group, needs, sources);
        evaluation
    };

    let mut best = evaluate(&remaining, None, ledger);
    let mut best_products = &group.products;
    let mut splits: Vec<WAlternateSplit> = Vec::new();
    for alternate in &group.alternates {
        if best.result.status == WAvailabilityStatus::Ok {
            break;
        }
        let eligible = eligible_needs(group, alternate, &remaining);
        if eligible.is_empty() {
            continue;
        }
        let mut candidate = evaluate(&eligible, Some(alternate), ledger);
        if eligible.len() == remaining.len() {
            if is_better_candidate(&candidate.result, &best.result) {
                best = candidate;
                best_products = &alternate.products;
            }
            continue;
        }
        // Only some lines offer it. Move them when it covers them outright, so
        // a purchase is never split across two partly short ingredients.
        let covers = candidate.result.status == WAvailabilityStatus::Ok
            || (candidate.result.covered && !best.result.covered);
        if covers && best.result.satisfied_by_alternate_id.is_none() {
            ledger.draw(&alternate.products, &mut candidate);
            remaining.retain(|(index, _)| !eligible.iter().any(|(moved, _)| moved == index));
            splits.push(WAlternateSplit {
                need_indices: eligible
                    .iter()
                    .filter_map(|(index, _)| u32::try_from(*index).ok())
                    .collect(),
                result: Box::new(candidate.result),
            });
            best = evaluate(&remaining, None, ledger);
        }
    }
    ledger.draw(best_products, &mut best);
    best.result.alternate_splits = splits;
    best.result
}

/// Evaluate availability for a batch of ingredient groups in one call. The
/// caller shapes the results into `IngredientAvailability` / `AggregatedNeed`.
///
/// Groups in one `stock_scope` draw on the same shelf in this order: exact
/// product choices, then groups with a single ingredient, then groups that can
/// fall back to an alternate. Results keep the input order. Within a group,
/// needs draw in the order sent, so a plan sends them in meal order.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn evaluate_availability(input: WAvailabilityInput) -> WAvailabilityResult {
    let mut order: Vec<(usize, &WAvailabilityGroup)> = input.groups.iter().enumerate().collect();
    order.sort_by_key(
        |(_, group)| match (group.pinned, group.alternates.is_empty()) {
            (true, _) => 0_u8,
            (false, true) => 1,
            (false, false) => 2,
        },
    );
    let mut shelves: HashMap<&str, StockLedger<'_>> = HashMap::new();
    let mut results: Vec<(usize, WAvailabilityGroupResult)> = order
        .into_iter()
        .map(|(index, group)| {
            let result = match group.stock_scope.as_deref() {
                Some(scope) => evaluate_group(group, shelves.entry(scope).or_default()),
                None => evaluate_group(group, &mut StockLedger::default()),
            };
            (index, result)
        })
        .collect();
    results.sort_by_key(|(index, _)| *index);
    WAvailabilityResult {
        groups: results.into_iter().map(|(_, result)| result).collect(),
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
            if cooked_lo == 0.0 && item.amount.value == 0.0 && item.amount.upper_value.is_none() {
                // A zero counterpart follows the same derived source as its
                // measured parts, without creating a positive stock claim.
                return Some(WAmount::from(Measure::new("g", 0.0)));
            }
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
    use crate::conversion::test_fixtures::{amt, mapping};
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
        use WAvailabilityStatus::*;
        let eval_status = |need_val: f64, on_hand: f64| {
            let out = evaluate_availability(WAvailabilityInput {
                groups: vec![group(
                    "eps",
                    false,
                    vec![need(need_val, "clove", 0)],
                    vec![product("p1", vec![], vec![amt(on_hand, "clove")])],
                )],
            });
            out.groups[0].status
        };

        // An exact match must not flip to Short on float noise — even with an opposing prior.
        assert_eq!(availability_status_for(0.1 + 0.2, Some(0.3), Short), Ok);
        assert_eq!(eval_status(0.1 + 0.2, 0.3), Ok);

        // Just within the 1e-6 epsilon: both entry points return Ok even when prior is Short.
        assert_eq!(availability_status_for(1.0 + 5e-7, Some(1.0), Short), Ok);
        assert_eq!(eval_status(1.0 + 5e-7, 1.0), Ok);

        // Just beyond the 1e-6 epsilon: both entry points return Short even when prior is Ok.
        assert_eq!(availability_status_for(1.0 + 2e-6, Some(1.0), Ok), Short);
        assert_eq!(eval_status(1.0 + 2e-6, 1.0), Short);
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

    /// A product whose only edges are stored mappings (no food/price).
    fn product(
        id: &str,
        mappings: Vec<WUnitMapping>,
        on_hand: Vec<WAmount>,
    ) -> WAvailabilityProduct {
        WAvailabilityProduct {
            product: WProductInput {
                id: id.to_string(),
                unit_mappings: mappings,
                ..Default::default()
            },
            on_hand,
        }
    }

    fn need(value: f64, unit: &str, line_index: u32) -> WAvailabilityNeed {
        WAvailabilityNeed {
            amount: amt(value, unit),
            line_index,
            ..Default::default()
        }
    }

    /// A need for one part of the group's ingredient (`zest`, `juice`).
    fn part_need(value: f64, unit: &str, line_index: u32, part: &str) -> WAvailabilityNeed {
        WAvailabilityNeed {
            co_product_part: Some(part.to_string()),
            ..need(value, unit, line_index)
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
            ..Default::default()
        }
    }

    fn eval(group: WAvailabilityGroup) -> WAvailabilityGroupResult {
        evaluate_group(&group, &mut StockLedger::default())
    }

    /// A product as a store lists it: a title, a price, and its stored rows.
    fn listed(
        id: &str,
        name: &str,
        price: Option<f64>,
        mappings: Vec<WUnitMapping>,
    ) -> WAvailabilityProduct {
        WAvailabilityProduct {
            product: WProductInput {
                name: Some(name.to_string()),
                id: id.to_string(),
                price,
                unit_mappings: mappings,
                ..Default::default()
            },
            on_hand: vec![],
        }
    }

    fn presentation(result: &WAvailabilityGroupResult) -> &WQuantityPresentation {
        result.presentation.as_ref().expect("presentation")
    }

    fn package(result: &WAvailabilityGroupResult) -> &WPackage {
        presentation(result).package.as_ref().expect("package")
    }

    fn units(result: &WAvailabilityGroupResult) -> Vec<&str> {
        presentation(result)
            .equivalents
            .iter()
            .map(|unit| unit.unit.as_str())
            .collect()
    }

    /// A basis figure as the UI shows it in one display unit.
    fn shown(basis_value: f64, unit: &WDisplayUnit) -> String {
        crate::format_display_quantity(basis_value * unit.per_basis, unit.unit.clone())
    }

    #[test]
    fn clustered_package_selection_uses_checkout_and_the_winning_label() {
        let result = eval(group(
            "test",
            false,
            vec![need(100.0, "g", 0)],
            vec![
                listed(
                    "smaller",
                    "Synthetic 99 g",
                    Some(1.0),
                    vec![mapping(1.0, "each", 99.0, "g")],
                ),
                listed(
                    "larger",
                    "Synthetic 101 g",
                    Some(1.10),
                    vec![mapping(1.0, "each", 101.0, "g")],
                ),
            ],
        ));
        assert_eq!(package(&result).product_id.as_deref(), Some("larger"));
        assert_eq!(package(&result).basis_per_package, 101.0);
        assert_eq!(result.checkout_cost, Some(1.10));
    }

    #[test]
    fn density_free_volume_stock_and_needs_share_an_authored_basis() {
        let result = eval(group(
            "test",
            false,
            vec![need(1.0, "cup", 0), need(15.0, "ml", 1)],
            vec![product("volume", vec![], vec![amt(260.0, "ml")])],
        ));
        assert_eq!(result.basis_unit, "cup");
        assert_eq!(result.status, WAvailabilityStatus::Ok);
        assert!(close(result.need_value, 1.0634));
        assert!(close(result.have_value, 1.099));
    }

    #[test]
    fn short_alternates_rank_by_fraction_across_different_units() {
        for (amount, available, unit) in [(2.0, 1.0, "cup"), (96.0, 48.0, "tsp")] {
            let result = eval(WAvailabilityGroup {
                alternates: vec![alternate(
                    "alternative",
                    vec![product("alt-stock", vec![], vec![amt(8.0, "g")])],
                    vec![need(10.0, "g", 0)],
                    vec![0],
                )],
                ..group(
                    "test",
                    false,
                    vec![need(amount, unit, 0)],
                    vec![product("primary-stock", vec![], vec![amt(available, unit)])],
                )
            });
            assert_eq!(result.status, WAvailabilityStatus::Short);
            assert_eq!(
                result.satisfied_by_alternate_id.as_deref(),
                Some("alternative")
            );
        }
    }

    #[test]
    fn incomparable_negative_amount_cannot_cancel_possible_stock_claim() {
        let stock = || product("shared", vec![], vec![amt(1.0, "each")]);
        let results = evaluate_availability(WAvailabilityInput {
            groups: vec![
                scoped(group(
                    "first",
                    false,
                    vec![need(1.0, "cup", 0), need(-3.0, "pinch", 0)],
                    vec![stock()],
                )),
                scoped(group(
                    "second",
                    false,
                    vec![need(1.0, "each", 1)],
                    vec![stock()],
                )),
            ],
        })
        .groups;
        assert_eq!(results[0].status, WAvailabilityStatus::Unconvertible);
        assert_eq!(results[1].shortfall, Some(0.0));
        assert_eq!(results[1].shortfall_upper, Some(1.0));
    }

    fn packages_to_buy(result: &WAvailabilityGroupResult) -> f64 {
        package_count_for(
            result.shortfall.expect("shortfall"),
            package(result).basis_per_package,
        )
    }

    fn close(actual: Option<f64>, expected: f64) -> bool {
        actual.is_some_and(|actual| (actual - expected).abs() < 0.005)
    }

    #[rstest]
    #[case(5.000001, 5.0)] // float-precision conversion noise stays 5
    #[case(5.03, 6.0)] // real 3% shortfall rounds up (no silent underbuy)
    #[case(1.04, 2.0)] // real 4% shortfall on a single package rounds up
    #[case(3.6, 4.0)]
    #[case(0.2, 1.0)] // any shortfall buys at least one
    #[case(0.0, 0.0)]
    #[case(-1.0, 0.0)]
    #[case(f64::NAN, 0.0)]
    fn package_count_rounds_up_past_epsilon(#[case] packages: f64, #[case] expected: f64) {
        assert_eq!(package_count_for(packages * 400.0, 400.0), expected);
        assert_eq!(package_count_for(packages, 0.0), 0.0);
    }

    /// The display table repeats the unit engine's private factors. Each label
    /// must parse as the unit it claims and weigh what the engine says.
    #[test]
    fn display_units_agree_with_the_unit_engine() {
        for spec in [&OZ, &LB, &G, &KG, &FL_OZ, &CUP, &QT, &GAL, &ML, &L] {
            let one = Measure::new(spec.unit, 1.0);
            assert_eq!(
                Physical::of(one.unit()),
                Some(spec.physical),
                "{}",
                spec.unit
            );
            assert_eq!(label_system(one.unit()), Some(spec.system), "{}", spec.unit);
            let kind = match spec.physical {
                Physical::Weight => MeasureKind::Weight,
                Physical::Volume => MeasureKind::Volume,
            };
            let base = convert_measure_with_graph(&one, kind, &VOLUME_BRIDGE)
                .expect("fixed conversion")
                .value();
            assert!(
                (base - spec.base).abs() <= spec.base * 1e-6,
                "{}: table {} vs engine {base}",
                spec.unit,
                spec.base
            );
        }
    }

    #[rstest]
    #[case("Lime Cordial Bottle - 12 Fl. Oz.", Some("bottle"))]
    #[case("Chickpeas, 15.5 oz Can", Some("can"))]
    #[case("Basmati Rice BAG 2 lb", Some("bag"))]
    #[case("Oat Milk Carton", Some("carton"))]
    #[case("Salsa Jar", Some("jar"))]
    #[case("Cereal Box", Some("box"))]
    #[case("Yogurt Tub", Some("tub"))]
    #[case("Tuna Pouch", Some("pouch"))]
    #[case("Tortillas Pkg", Some("package"))]
    #[case("Bacon Family Pack", Some("pack"))]
    #[case("Ice Cream Pint", Some("pint"))]
    // Plural words are the contents, and a word inside another is not a word.
    #[case("Black Tea Bags", None)]
    #[case("Canola Oil", None)]
    #[case("Boneless Skinless Chicken Thighs", None)]
    fn title_names_the_container(#[case] title: &str, #[case] expected: Option<&str>) {
        assert_eq!(title_container(title).as_deref(), expected);
    }

    /// Four 800 g cans and one 28 oz can in the recipes; 28 oz and 800 g cans
    /// on the shelf. They cluster as one size, and 5.0313 of a 28 oz can rounds
    /// up to six cans under the no-silent-underbuy policy (`checkout >= used`).
    #[test]
    fn tomatoes_cluster_near_sizes_and_buy_whole_cans() {
        let needs = || {
            let mut needs: Vec<_> = (0..4).map(|line| need(800.0, "g", line)).collect();
            needs.push(need(28.0, "oz", 4));
            needs
        };
        let products = || {
            vec![
                listed(
                    "p-14",
                    "Diced Tomatoes",
                    None,
                    vec![mapping(1.0, "each", 14.5, "oz")],
                ),
                listed(
                    "p-800",
                    "Pomodori Pelati",
                    Some(3.1),
                    vec![mapping(1.0, "each", 800.0, "g")],
                ),
                listed(
                    "p-28",
                    "Crushed Tomatoes Can",
                    Some(2.5),
                    vec![mapping(1.0, "each", 28.0, "oz")],
                ),
            ]
        };
        let g = eval(group("tomatoes", false, needs(), products()));
        assert_eq!(g.basis_unit, "g");
        assert!(close(g.need_value, 3993.786));

        // The cheapest product of the size most products are sold in leads.
        let can = package(&g);
        assert_eq!(can.size, amt(28.0, "oz"));
        assert_eq!(can.product_id.as_deref(), Some("p-28"));
        assert_eq!(can.noun.as_deref(), Some("can"));
        assert_eq!(can.package_price, Some(2.5));
        assert_eq!(can.other_sizes, vec![amt(14.5, "oz")]);
        assert!((can.basis_per_package - 793.786).abs() < 1e-3);
        assert_eq!(packages_to_buy(&g), 6.0);

        // Consumption is 5.0313 cans' worth; whole-package till charges six cans
        // so checkout never silently underbuys or drops below used cost.
        assert!(close(g.estimated_cost, 5.0313 * 2.5));
        assert_eq!(g.checkout_cost, Some(15.0));

        let shown_in = presentation(&g);
        assert_eq!(shown_in.family, WQuantityFamily::Weight);
        assert_eq!(shown_in.primary.system, WUnitSystem::Us);
        assert_eq!(shown(3993.786, &shown_in.primary), "8.8 lb");
        assert_eq!(
            shown(3993.786, shown_in.secondary.as_ref().expect("secondary")),
            "4 kg"
        );

        // Two cans in the pantry: the shortfall is 3.0313 cans -> buy 4 cans
        // under the explicit no-silent-underbuy policy.
        let mut stocked = products();
        stocked[2].on_hand = vec![amt(2.0, "each")];
        let g = eval(group("tomatoes", false, needs(), stocked));
        assert_eq!(g.status, WAvailabilityStatus::Short);
        assert_eq!(packages_to_buy(&g), 4.0);
        assert_eq!(g.checkout_cost, Some(10.0));
    }

    /// 3.6 cans of chickpeas is four cans at the till. The title says nothing
    /// about a can; the recipe line does.
    #[test]
    fn chickpeas_checkout_costs_more_than_consumption() {
        let g = eval(group(
            "chickpeas",
            false,
            vec![need(2.0, "can", 0), need(703.0, "g", 1)],
            vec![listed(
                "p-chickpeas",
                "Chickpeas",
                Some(1.29),
                vec![mapping(1.0, "each", 15.5, "oz")],
            )],
        ));
        let can = package(&g);
        assert_eq!(can.size, amt(15.5, "oz"));
        assert_eq!(can.noun.as_deref(), Some("can"));
        assert_eq!(packages_to_buy(&g), 4.0);
        assert!(close(g.estimated_cost, 3.59985 * 1.29));
        assert_eq!(g.checkout_cost, Some(4.0 * 1.29));
        assert!(g.checkout_cost > g.estimated_cost);

        // Mixed lines read as a weight, with the can as one more equivalent.
        let shown_in = presentation(&g);
        assert_eq!(shown_in.family, WQuantityFamily::Weight);
        assert_eq!(shown(1581.83, &shown_in.primary), "3.5 lb");
        let cans = shown_in
            .equivalents
            .iter()
            .find(|unit| unit.unit == "can")
            .expect("can equivalent");
        assert_eq!(cans.system, WUnitSystem::Count);
        assert_eq!(shown(1581.83, cans), "3.6 cans");
    }

    /// Every line written in cans: the count leads, the weight follows.
    #[test]
    fn lines_all_in_one_count_unit_lead_with_the_count() {
        let g = eval(group(
            "chickpeas",
            false,
            vec![need(1.0, "can", 0), need(1.0, "can", 1)],
            vec![listed(
                "p-chickpeas",
                "Chickpeas",
                Some(1.29),
                vec![mapping(1.0, "each", 15.5, "oz")],
            )],
        ));
        let shown_in = presentation(&g);
        assert_eq!(shown_in.family, WQuantityFamily::Count);
        assert_eq!(shown_in.primary.system, WUnitSystem::Count);
        let total = g.need_value.expect("need");
        assert_eq!(shown(total, &shown_in.primary), "2 cans");
        assert_eq!(
            shown(total, shown_in.secondary.as_ref().expect("secondary")),
            "1.94 lb"
        );
        assert_eq!(packages_to_buy(&g), 2.0);
        assert_eq!(g.checkout_cost, Some(2.58));

        // No product, no weight: the count is all there is to show.
        let g = eval(group("garlic", false, vec![need(2.0, "clove", 0)], vec![]));
        let shown_in = presentation(&g);
        assert_eq!(shown_in.family, WQuantityFamily::Count);
        assert_eq!(shown(2.0, &shown_in.primary), "2 cloves");
        assert_eq!(shown_in.secondary, None);
        assert_eq!(units(&g), vec!["clove"]);
        assert_eq!(shown_in.package, None);
    }

    /// A fluid-ounce label with a density reads as a volume, in the label's
    /// system, and still reaches weight.
    #[test]
    fn lime_cordial_is_a_volume_bought_by_the_bottle() {
        let g = eval(group(
            "lime cordial",
            false,
            vec![need(25.0, "fl oz", 0)],
            vec![listed(
                "p-cordial",
                "Lime Cordial Bottle - 12 Fl. Oz.",
                Some(4.99),
                vec![
                    mapping(1.0, "each", 12.0, "fl oz"),
                    mapping(1.0, "cup", 300.0, "g"),
                ],
            )],
        ));
        assert_eq!(g.basis_unit, "g");
        let need = g.need_value.expect("need");
        assert!((need - 937.5).abs() < 1e-3);

        let shown_in = presentation(&g);
        assert_eq!(shown_in.family, WQuantityFamily::Volume);
        assert_eq!(shown(need, &shown_in.primary), "25 fl oz");
        assert_eq!(
            shown(need, shown_in.secondary.as_ref().expect("secondary")),
            "739 ml"
        );
        assert_eq!(units(&g), vec!["fl oz", "ml", "lb", "g", "cup"]);

        let bottle = package(&g);
        assert_eq!(bottle.noun.as_deref(), Some("bottle"));
        assert_eq!(bottle.size, amt(12.0, "fl oz"));
        assert_eq!(packages_to_buy(&g), 3.0);
        assert_eq!(g.checkout_cost, Some(3.0 * 4.99));
        assert!(close(g.estimated_cost, 25.0 / 12.0 * 4.99));
    }

    /// A metric label leads in metric: a liter of gin is `1 L`, then fluid
    /// ounces, and two 750 ml bottles.
    #[test]
    fn gin_follows_its_metric_label() {
        let g = eval(group(
            "gin",
            false,
            vec![need(1.0, "l", 0)],
            vec![listed(
                "p-gin",
                "London Dry Gin Bottle, 750 ml",
                Some(24.99),
                vec![
                    mapping(1.0, "each", 750.0, "ml"),
                    mapping(1.0, "cup", 222.0, "g"),
                ],
            )],
        ));
        let need = g.need_value.expect("need");
        let shown_in = presentation(&g);
        assert_eq!(shown_in.family, WQuantityFamily::Volume);
        assert_eq!(shown_in.primary.system, WUnitSystem::Metric);
        assert_eq!(shown(need, &shown_in.primary), "1 L");
        assert_eq!(
            shown(need, shown_in.secondary.as_ref().expect("secondary")),
            "33.8 fl oz"
        );
        assert_eq!(package(&g).size, amt(750.0, "ml"));
        assert_eq!(package(&g).noun.as_deref(), Some("bottle"));
        assert_eq!(packages_to_buy(&g), 2.0);
        assert_eq!(g.checkout_cost, Some(2.0 * 24.99));
    }

    /// A cup of oil from a 32 fl oz bottle: one bottle, and every way to read
    /// a cup.
    #[test]
    fn neutral_oil_reaches_every_system() {
        let g = eval(group(
            "neutral oil",
            false,
            vec![need(1.0, "cup", 0)],
            vec![listed(
                "p-oil",
                "Neutral Oil Bottle - 32 Fl Oz",
                Some(6.49),
                vec![
                    mapping(1.0, "each", 32.0, "fl oz"),
                    mapping(1.0, "cup", 218.0, "g"),
                ],
            )],
        ));
        let need = g.need_value.expect("need");
        assert_eq!(units(&g), vec!["fl oz", "ml", "oz", "g", "cup"]);
        let labels: Vec<String> = presentation(&g)
            .equivalents
            .iter()
            .map(|unit| shown(need, unit))
            .collect();
        assert_eq!(labels, ["8 fl oz", "237 ml", "7.7 oz", "218 g", "1 cup"]);
        assert_eq!(packages_to_buy(&g), 1.0);
        assert_eq!(g.checkout_cost, Some(6.49));
        assert!(close(g.estimated_cost, 6.49 / 4.0));
    }

    /// `1 each = 1 lb` is a price per pound, not a package: nothing to round up
    /// to, so checkout is unknown. Naming a container makes it one.
    #[test]
    fn chicken_thighs_by_the_pound_have_no_package() {
        let thighs = |package_form: Option<&str>| {
            let mut product = listed(
                "p-thighs",
                "Boneless Skinless Chicken Thighs",
                Some(3.99),
                vec![mapping(1.0, "each", 1.0, "lb")],
            );
            product.product.package_form = package_form.map(str::to_string);
            eval(group(
                "chicken thighs",
                false,
                vec![need(2000.0, "g", 0), need(1254.0, "g", 1)],
                vec![product],
            ))
        };

        let g = thighs(None);
        let shown_in = presentation(&g);
        assert_eq!(shown_in.package, None);
        assert_eq!(shown_in.family, WQuantityFamily::Weight);
        assert_eq!(shown(3254.0, &shown_in.primary), "7.2 lb");
        assert_eq!(
            shown(3254.0, shown_in.secondary.as_ref().expect("secondary")),
            "3.25 kg"
        );
        assert_eq!(
            crate::format_display_quantity(3254.0, g.basis_unit.clone()),
            "3254 g"
        );
        assert!(close(g.estimated_cost, 3254.0 / 453.592 * 3.99));
        assert_eq!(g.checkout_cost, None);

        let g = thighs(Some("tray"));
        assert_eq!(package(&g).noun.as_deref(), Some("tray"));
        assert_eq!(package(&g).size, amt(1.0, "lb"));
        assert_eq!(packages_to_buy(&g), 8.0);
        assert_eq!(g.checkout_cost, Some(8.0 * 3.99));
    }

    /// Where the container noun comes from, strongest first: the product's
    /// explicit form, a stored row naming the container, the recipe line, the
    /// title, and nothing.
    #[test]
    fn package_noun_precedence() {
        let noun = |name: &str,
                    package_form: Option<&str>,
                    mappings: Vec<WUnitMapping>,
                    authored: &str| {
            let mut product = listed("p-sauce", name, None, mappings);
            product.product.package_form = package_form.map(str::to_string);
            let g = eval(group(
                "sauce",
                false,
                vec![need(1.0, authored, 0)],
                vec![product],
            ));
            package(&g).noun.clone()
        };
        let each = || vec![mapping(1.0, "each", 24.0, "oz")];

        assert_eq!(
            noun("Marinara Bottle", Some("Jar"), each(), "can").as_deref(),
            Some("jar")
        );
        assert_eq!(
            noun(
                "Marinara Bottle",
                None,
                vec![mapping(1.0, "can", 24.0, "oz")],
                "g"
            )
            .as_deref(),
            Some("can")
        );
        assert_eq!(
            noun("Marinara Bottle", None, each(), "can").as_deref(),
            Some("can")
        );
        assert_eq!(
            noun("Marinara Bottle", None, each(), "g").as_deref(),
            Some("bottle")
        );
        assert_eq!(noun("Marinara", None, each(), "g"), None);
    }

    /// No density: the need stays in milliliters, and a volume label still
    /// counts cartons through the fixed volume ratios.
    #[test]
    fn volume_basis_counts_packages_without_a_density() {
        let g = eval(group(
            "stock",
            false,
            vec![need(500.0, "ml", 0)],
            vec![listed(
                "p-stock",
                "Chicken Stock Carton",
                Some(3.0),
                vec![mapping(1.0, "each", 946.0, "ml")],
            )],
        ));
        assert_eq!(g.basis_unit, "ml");
        let shown_in = presentation(&g);
        assert_eq!(shown_in.family, WQuantityFamily::Volume);
        assert_eq!(shown(500.0, &shown_in.primary), "500 ml");
        assert_eq!(
            shown(500.0, shown_in.secondary.as_ref().expect("secondary")),
            "16.9 fl oz"
        );
        assert_eq!(units(&g), vec!["ml", "fl oz", "cup"]);
        assert_eq!(package(&g).basis_per_package, 946.0);
        assert_eq!(package(&g).noun.as_deref(), Some("carton"));
        assert_eq!(g.checkout_cost, Some(3.0));
    }

    #[test]
    fn presentation_is_absent_without_a_comparable_unit() {
        let incoherent = eval(group(
            "ing",
            false,
            vec![need(2.0, "cup", 0), need(300.0, "g", 1)],
            vec![product("p", vec![], vec![])],
        ));
        assert_eq!(incoherent.presentation, None);
        assert_eq!(incoherent.checkout_cost, None);

        // Covered from stock: the package is still reported, and nothing is owed.
        let covered = eval(group(
            "rice",
            false,
            vec![need(200.0, "g", 0)],
            vec![WAvailabilityProduct {
                on_hand: vec![amt(1.0, "each")],
                ..listed(
                    "p-rice",
                    "Basmati Rice Bag",
                    Some(4.0),
                    vec![mapping(1.0, "each", 2.0, "lb")],
                )
            }],
        ));
        assert_eq!(covered.status, WAvailabilityStatus::Ok);
        assert_eq!(package(&covered).noun.as_deref(), Some("bag"));
        assert_eq!(covered.estimated_cost, None);
        assert_eq!(covered.checkout_cost, None);
    }

    #[test]
    fn presentation_serde_matches_the_zod_contract() {
        let g = eval(group(
            "chickpeas",
            false,
            vec![need(2.0, "can", 0)],
            vec![listed(
                "p-chickpeas",
                "Chickpeas",
                Some(1.29),
                vec![mapping(1.0, "each", 15.5, "oz")],
            )],
        ));
        let json = serde_json::to_value(&g).unwrap();
        assert_eq!(json["checkout_cost"], serde_json::json!(2.58));
        let shown_in = &json["presentation"];
        assert_eq!(shown_in["family"], "count");
        assert_eq!(shown_in["primary"]["unit"], "can");
        assert_eq!(shown_in["primary"]["system"], "count");
        assert_eq!(shown_in["secondary"]["system"], "us");
        assert_eq!(shown_in["secondary"]["family"], "weight");
        assert_eq!(
            shown_in["package"],
            serde_json::json!({
                "size": {"unit": "oz", "value": 15.5},
                "basis_per_package": 439.417,
                "noun": "can",
                "product_id": "p-chickpeas",
                "package_price": 1.29,
                "other_sizes": [],
            })
        );

        // Nothing to show: both keys are omitted rather than null.
        let empty = serde_json::to_value(eval(group("empty", false, vec![], vec![]))).unwrap();
        assert!(empty.get("presentation").is_none());
        assert!(empty.get("checkout_cost").is_none());
    }

    /// A product weighing 120 g per cup, with `on_hand` on the shelf.
    fn cup_120g(on_hand: Vec<WAmount>) -> WAvailabilityProduct {
        product("p", vec![mapping(1.0, "cup", 120.0, "g")], on_hand)
    }

    #[rstest]
    #[case::enough_on_hand(
        vec![need(100.0, "g", 0)], vec![cup_120g(vec![amt(1.0, "cup")])],
        ("g", 100.0, 120.0), WAvailabilityStatus::Ok)]
    // A sub-gram need must survive the conversion to the weight basis. When the
    // unit engine rounded to whole grams, a 1 pinch need became 0 g — and
    // `have_total + EPSILON >= 0` reported `Ok` no matter how little was on hand,
    // so an empty shelf read as "you have enough".
    // 1 cup = 120 g ⇒ 1 tsp = 2.5 g ⇒ 1 pinch (1/16 tsp) = 0.15625 g.
    #[case::sub_gram_need_keeps_its_weight(
        vec![need(1.0, "pinch", 0)], vec![cup_120g(vec![amt(0.05, "g")])],
        ("g", 0.15625, 0.05), WAvailabilityStatus::Short)]
    #[case::some_but_not_enough(
        vec![need(200.0, "g", 0)], vec![cup_120g(vec![amt(1.0, "cup")])],
        ("g", 200.0, 120.0), WAvailabilityStatus::Short)]
    // No mappings: need "2 clove", on hand "5 clove" → same-unit compare, ok.
    #[case::authored_unit_without_a_weight_path(
        vec![need(2.0, "clove", 0)], vec![product("p", vec![], vec![amt(5.0, "clove")])],
        ("clove", 2.0, 5.0), WAvailabilityStatus::Ok)]
    // Two lines needing 60 g each (120 total), 120 g on hand → exactly ok.
    // Summing inventory per-line would double it to 240 and wrongly pass big.
    #[case::inventory_counted_once_across_lines(
        vec![need(60.0, "g", 0), need(60.0, "g", 1)], vec![cup_120g(vec![amt(1.0, "cup")])],
        ("g", 120.0, 120.0), WAvailabilityStatus::Ok)]
    // A's density also completes B's inventory conversion.
    #[case::another_product_completes_the_weight_path(
        vec![need(100.0, "g", 0)],
        vec![cup_120g(vec![]), product("b", vec![], vec![amt(1.0, "cup")])],
        ("g", 100.0, 120.0), WAvailabilityStatus::Ok)]
    fn compares_need_and_stock_in_one_basis(
        #[case] needs: Vec<WAvailabilityNeed>,
        #[case] products: Vec<WAvailabilityProduct>,
        #[case] (basis, need_value, have_value): (&str, f64, f64),
        #[case] status: WAvailabilityStatus,
    ) {
        let g = eval(group("k", false, needs, products));
        assert_eq!(g.basis_unit, basis);
        assert_eq!(g.need_value, Some(need_value));
        assert_eq!(g.have_value, Some(have_value));
        assert_eq!(g.status, status);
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

    /// A lime product: 1 lime = 67 g, with `on_hand` on the shelf.
    fn limes(on_hand: Vec<WAmount>) -> WAvailabilityProduct {
        product("limes", vec![mapping(1.0, "lime", 67.0, "g")], on_hand)
    }

    #[test]
    fn disjoint_co_products_share_one_source() {
        // Zest needing 400 g of limes and juice needing 520 g come out of the
        // same fruit: 520 g of limes, not 920.
        let g = eval(group(
            "limes",
            false,
            vec![
                part_need(400.0, "g", 0, "zest"),
                part_need(520.0, "g", 1, "juice"),
            ],
            vec![limes(vec![amt(500.0, "g")])],
        ));
        assert_eq!(g.need_value, Some(520.0));
        assert_eq!(g.status, WAvailabilityStatus::Short);
        assert_eq!(g.shortfall, Some(20.0));
        // Each line still reports what it takes on its own.
        assert_eq!(g.sources[0].need_value, Some(400.0));
        assert_eq!(g.sources[1].need_value, Some(520.0));

        // Yolks and whites of the same eggs, in an authored count basis.
        let eggs = eval(group(
            "eggs",
            false,
            vec![
                part_need(4.0, "egg", 0, "yolk"),
                part_need(6.0, "egg", 1, "white"),
            ],
            vec![product("eggs", vec![], vec![amt(6.0, "egg")])],
        ));
        assert_eq!(eggs.basis_unit, "egg");
        assert_eq!(eggs.need_value, Some(6.0));
        assert_eq!(eggs.status, WAvailabilityStatus::Ok);
    }

    #[test]
    fn same_co_product_part_sums_across_lines() {
        // Two recipes both squeeze limes: 200 g + 300 g of limes for juice.
        let g = eval(group(
            "limes",
            false,
            vec![
                part_need(200.0, "g", 0, "juice"),
                part_need(300.0, "g", 1, "juice"),
            ],
            vec![limes(vec![])],
        ));
        assert_eq!(g.need_value, Some(500.0));
        assert_eq!(g.shortfall, Some(500.0));
    }

    #[test]
    fn whole_needs_add_to_the_largest_co_product_part() {
        // Wedges eat whole limes (250 g); juice (400 g) and zest (150 g) share
        // the rest: 250 + max(400, 150) = 650 g.
        let g = eval(group(
            "limes",
            false,
            vec![
                need(250.0, "g", 0),
                part_need(400.0, "g", 1, "juice"),
                part_need(150.0, "g", 2, "zest"),
            ],
            vec![limes(vec![amt(650.0, "g")])],
        ));
        assert_eq!(g.need_value, Some(650.0));
        assert_eq!(g.have_value, Some(650.0));
        assert_eq!(g.status, WAvailabilityStatus::Ok);

        // Needs convert to the gram basis before they combine: 3 limes of
        // wedges (201 g) + max(juice 2 limes = 134 g, zest 150 g).
        let mixed_units = eval(group(
            "limes",
            false,
            vec![
                need(3.0, "lime", 0),
                part_need(2.0, "lime", 1, "juice"),
                part_need(150.0, "g", 2, "zest"),
            ],
            vec![limes(vec![])],
        ));
        assert_eq!(mixed_units.basis_unit, "g");
        assert!(close(mixed_units.need_value, 351.0));
    }

    #[rstest]
    #[case::unset(None)]
    #[case::whole(Some("whole"))]
    #[case::blank(Some(" "))]
    fn whole_and_unset_parts_stay_additive(#[case] part: Option<&str>) {
        // Cooked rice rewritten onto raw rice next to a raw-rice line: both
        // consume the rice outright, exactly as before co-product parts.
        let tagged = |value: f64, line_index: u32| WAvailabilityNeed {
            co_product_part: part.map(str::to_string),
            ..need(value, "g", line_index)
        };
        let g = eval(group(
            "rice",
            false,
            vec![tagged(400.0, 0), need(520.0, "g", 1), tagged(80.0, 2)],
            vec![product("rice", vec![], vec![])],
        ));
        assert_eq!(g.need_value, Some(1000.0));
    }

    #[test]
    fn co_product_ranges_combine_each_bound_independently() {
        // Zest and juice win different bounds.
        let ranged = |lo: f64, hi: f64, line_index: u32, part: &str| WAvailabilityNeed {
            amount: WAmount {
                value: lo,
                upper_value: Some(hi),
                unit: "g".to_string(),
            },
            ..part_need(lo, "g", line_index, part)
        };
        let g = eval(group(
            "limes",
            false,
            vec![
                ranged(100.0, 600.0, 0, "zest"),
                ranged(300.0, 350.0, 1, "juice"),
            ],
            vec![limes(vec![])],
        ));
        assert_eq!(g.need_value, Some(300.0));
        assert_eq!(g.need_upper_value, Some(600.0));
    }

    #[test]
    fn co_products_keep_incoherent_and_optional_semantics() {
        // No weight path and two authored units: still unconvertible, never a
        // max over values in different units.
        let incoherent = eval(group(
            "limes",
            false,
            vec![
                part_need(2.0, "cup", 0, "juice"),
                part_need(300.0, "g", 1, "zest"),
            ],
            vec![product("p", vec![], vec![amt(5.0, "cup")])],
        ));
        assert_eq!(incoherent.status, WAvailabilityStatus::Unconvertible);
        assert_eq!(incoherent.need_value, None);

        // An optional part never raises the requirement.
        let optional = eval(group(
            "limes",
            false,
            vec![
                part_need(200.0, "g", 0, "juice"),
                WAvailabilityNeed {
                    optional: true,
                    ..part_need(900.0, "g", 1, "zest")
                },
            ],
            vec![limes(vec![])],
        ));
        assert_eq!(optional.need_value, Some(200.0));
        // Sources stay 1:1 with input needs even when optional needs are skipped.
        assert_eq!(optional.sources.len(), 2);
        assert_eq!(optional.sources[0].need_value, Some(200.0));
        assert_eq!(optional.sources[1].need_value, None);
    }

    #[test]
    fn optional_need_before_required_need_preserves_source_alignment() {
        let mut opt = need(50.0, "g", 0);
        opt.optional = true;
        let req = need(100.0, "g", 1);
        let g = eval(group(
            "ing",
            false,
            vec![opt, req],
            vec![product("p", vec![], vec![])],
        ));
        assert_eq!(g.need_value, Some(100.0));
        assert_eq!(g.sources.len(), 2);
        assert_eq!(g.sources[0].line_index, 0);
        assert_eq!(g.sources[0].need_value, None);
        assert_eq!(g.sources[1].line_index, 1);
        assert_eq!(g.sources[1].need_value, Some(100.0));

        // All-optional group still aligns 1:1 with input needs.
        let mut only_opt = need(30.0, "g", 2);
        only_opt.optional = true;
        let g_opt = eval(group(
            "ing",
            false,
            vec![only_opt],
            vec![product("p", vec![], vec![])],
        ));
        assert_eq!(g_opt.need_value, Some(0.0));
        assert_eq!(g_opt.sources.len(), 1);
        assert_eq!(g_opt.sources[0].line_index, 2);
        assert_eq!(g_opt.sources[0].need_value, None);
    }

    #[test]
    fn co_product_part_serde_is_optional_on_the_wire() {
        let bare: WAvailabilityNeed =
            serde_json::from_str(r#"{"amount":{"value":1,"unit":"g"},"line_index":0}"#).unwrap();
        assert_eq!(bare.co_product_part, None);
        assert!(
            serde_json::to_value(&bare)
                .unwrap()
                .get("co_product_part")
                .is_none()
        );
        let tagged: WAvailabilityNeed = serde_json::from_str(
            r#"{"amount":{"value":1,"unit":"g"},"line_index":0,"co_product_part":"zest"}"#,
        )
        .unwrap();
        assert_eq!(tagged.co_product_part.as_deref(), Some("zest"));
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
            let result = evaluate_group(&group, &mut StockLedger::default());
            assert_eq!(result.need_value, Some(100.0));
            assert_eq!(result.have_value, Some(100.0));
            assert_eq!(result.status, WAvailabilityStatus::Ok);

            // No ingredient-level interpretation of one package is justified.
            group.needs = vec![need(2.0, "each", 0)];
            let result = evaluate_group(&group, &mut StockLedger::default());
            assert_eq!(result.need_value, None);
            assert_eq!(result.status, WAvailabilityStatus::Unconvertible);

            group.needs = vec![need(1.0, "each", 0), need(100.0, "g", 1)];
            let result = evaluate_group(&group, &mut StockLedger::default());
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
                ..Default::default()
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
                    ..Default::default()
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
                    usage: Some(IngredientUsage::Seasoning),
                    ..Default::default()
                },
            ],
            vec![product("p", vec![], vec![amt(50.0, "g")])],
        ));
        assert_eq!(salt.status, WAvailabilityStatus::Ok);
        assert_eq!(salt.need_value, Some(5.0));

        // Alternates: buttermilk missing, plain yogurt in stock -> satisfied by yogurt!
        let alt_satisfied = eval(WAvailabilityGroup {
            key: "buttermilk".into(),
            needs: vec![need(1.0, "cup", 0)],
            products: vec![product("bm", vec![], vec![])],
            alternates: vec![WAvailabilityAlternate {
                ingredient_id: "plain-yogurt".into(),
                option_index: 1,
                products: vec![product("yogurt", vec![], vec![amt(2.0, "cup")])],
                ..Default::default()
            }],
            ..Default::default()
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
            unit_mappings: vec![mapping(1.0, "cup", 158.0, "g")],
            ..Default::default()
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
                ..Default::default()
            },
            on_hand: vec![],
        };
        let density_sibling = WAvailabilityProduct {
            product: WProductInput {
                id: "p-density".into(),
                unit_mappings: vec![mapping(1.0, "cup", 200.0, "g")],
                ..Default::default()
            },
            on_hand: vec![],
        };
        let result = eval(WAvailabilityGroup {
            key: "flour".into(),
            products: vec![priced_bag, density_sibling],
            needs: vec![need(1.0, "cup", 0)],
            ..Default::default()
        });
        assert_eq!(result.status, WAvailabilityStatus::Missing);
        let cost = result
            .estimated_cost
            .expect("shortfall cost bridged via sibling density");
        assert!((cost - 4.0).abs() < 1e-6, "expected $4.00, got {cost}");
    }

    fn ranged(low: f64, high: f64, unit: &str, line_index: u32) -> WAvailabilityNeed {
        WAvailabilityNeed {
            amount: WAmount {
                upper_value: Some(high),
                ..amt(low, unit)
            },
            ..need(low, unit, line_index)
        }
    }

    fn alternate(
        ingredient_id: &str,
        products: Vec<WAvailabilityProduct>,
        needs: Vec<WAvailabilityNeed>,
        need_indices: Vec<u32>,
    ) -> WAvailabilityAlternate {
        WAvailabilityAlternate {
            ingredient_id: ingredient_id.into(),
            option_index: 1,
            usually_on_hand: false,
            products,
            needs: Some(needs),
            need_indices: Some(need_indices),
        }
    }

    /// 200 g packs at $2, or the same pack known only by a $0.01/g rate.
    fn tomato_pack(price: Option<f64>, on_hand: f64) -> WAvailabilityProduct {
        WAvailabilityProduct {
            on_hand: vec![amt(on_hand, "g")],
            ..listed(
                "p-tomato",
                "Tomatoes",
                price,
                vec![
                    mapping(1.0, "each", 200.0, "g"),
                    mapping(0.01, "dollar", 1.0, "g"),
                ],
            )
        }
    }

    #[test]
    fn a_ranged_need_keeps_both_bounds_of_the_shortfall() {
        let tomatoes = |on_hand: f64| {
            eval(group(
                "tomatoes",
                false,
                vec![ranged(100.0, 200.0, "g", 0)],
                vec![tomato_pack(Some(2.0), on_hand)],
            ))
        };
        // The low bound is covered, so the pack is optional.
        let g = tomatoes(120.0);
        assert_eq!(g.status, WAvailabilityStatus::Ok);
        assert!(g.covered);
        assert_eq!(
            (g.need_value, g.need_upper_value),
            (Some(100.0), Some(200.0))
        );
        assert_eq!((g.shortfall, g.shortfall_upper), (Some(0.0), Some(80.0)));
        assert!(close(g.estimated_cost, 0.8));
        assert_eq!(g.checkout_cost, Some(2.0));

        let g = tomatoes(40.0);
        assert_eq!(g.status, WAvailabilityStatus::Short);
        assert_eq!((g.shortfall, g.shortfall_upper), (Some(60.0), Some(160.0)));

        let g = tomatoes(200.0);
        assert_eq!((g.shortfall, g.shortfall_upper), (Some(0.0), None));
        assert_eq!(g.estimated_cost, None);
    }

    #[test]
    fn checkout_needs_a_price_for_the_package() {
        let short_150 = |price: Option<f64>| {
            eval(group(
                "tomatoes",
                false,
                vec![need(150.0, "g", 0)],
                vec![tomato_pack(price, 0.0)],
            ))
        };
        let rate_only = short_150(None);
        assert!(close(rate_only.estimated_cost, 1.5));
        assert_eq!(package(&rate_only).package_price, None);
        assert_eq!(rate_only.checkout_cost, None);

        assert_eq!(short_150(Some(2.0)).checkout_cost, Some(2.0));

        // A price stored on the package itself is a package price too.
        for priced in [
            mapping(2.0, "dollar", 1.0, "each"),
            mapping(2.0, "dollar", 200.0, "g"),
        ] {
            let mut pack = tomato_pack(None, 0.0);
            pack.product.unit_mappings[1] = priced;
            let g = eval(group(
                "tomatoes",
                false,
                vec![need(150.0, "g", 0)],
                vec![pack],
            ));
            assert!(close(g.checkout_cost, 2.0));
        }
    }

    #[test]
    fn package_choice_is_cheapest_checkout_then_least_surplus() {
        let pack = |id: &str, grams: f64, price: f64| {
            listed(id, id, Some(price), vec![mapping(1.0, "each", grams, "g")])
        };
        let chosen = |products| {
            let g = eval(group("rice", false, vec![need(450.0, "g", 0)], products));
            package(&g).product_id.clone().expect("product")
        };
        // Two products come in 200 g, but three of those cost more than one 500 g.
        let products = vec![
            pack("a", 200.0, 2.0),
            pack("b", 200.0, 2.1),
            pack("c", 500.0, 4.0),
        ];
        assert_eq!(chosen(products), "c");
        // $4 either way: 500 g leaves less behind than 1000 g.
        let products = vec![pack("big", 1000.0, 4.0), pack("small", 500.0, 4.0)];
        assert_eq!(chosen(products), "small");
    }

    fn scoped(group: WAvailabilityGroup) -> WAvailabilityGroup {
        WAvailabilityGroup {
            stock_scope: Some("plan".into()),
            ..group
        }
    }

    #[test]
    fn an_exact_product_takes_its_stock_before_flexible_needs() {
        let flour = |id: &str, on_hand: f64| product(id, vec![], vec![amt(on_hand, "g")]);
        let out = evaluate_availability(WAvailabilityInput {
            groups: vec![
                scoped(group(
                    "flour",
                    false,
                    vec![need(100.0, "g", 0)],
                    vec![flour("brand-a", 100.0), flour("brand-b", 30.0)],
                )),
                WAvailabilityGroup {
                    pinned: true,
                    ..scoped(group(
                        "flour|brand-a",
                        false,
                        vec![need(80.0, "g", 1)],
                        vec![flour("brand-a", 100.0)],
                    ))
                },
            ],
        });
        let [flexible, pinned] = out.groups.as_slice() else {
            panic!("two groups in input order");
        };
        assert_eq!(pinned.key, "flour|brand-a");
        assert_eq!(pinned.status, WAvailabilityStatus::Ok);
        assert!(close(flexible.have_value, 50.0));
        assert!(close(flexible.shortfall, 50.0));
    }

    #[rstest]
    #[case(None, None, 0.0, Some(100.0))]
    #[case(Some(80.0), Some(0.0), 80.0, None)]
    #[case(Some(120.0), Some(20.0), 100.0, None)]
    fn pinned_cup_consumes_shared_stock(
        #[case] grams_per_cup: Option<f64>,
        #[case] pinned_shortfall: Option<f64>,
        #[case] flexible_shortfall: f64,
        #[case] flexible_upper: Option<f64>,
    ) {
        let tomatoes = || {
            let mut item = tomato_pack(Some(2.0), 100.0);
            if let Some(grams) = grams_per_cup {
                item.product
                    .unit_mappings
                    .push(mapping(1.0, "cup", grams, "g"));
            }
            item
        };
        let flexible = || {
            group(
                "flexible",
                false,
                vec![need(100.0, "g", 0)],
                vec![tomatoes()],
            )
        };
        let out = evaluate_availability(WAvailabilityInput {
            groups: vec![
                scoped(flexible()),
                WAvailabilityGroup {
                    pinned: true,
                    ..scoped(group(
                        "pinned",
                        false,
                        vec![need(1.0, "cup", 1)],
                        vec![tomatoes()],
                    ))
                },
                WAvailabilityGroup {
                    stock_scope: Some("other-plan".into()),
                    ..flexible()
                },
                scoped(group(
                    "other-product",
                    false,
                    vec![need(100.0, "g", 2)],
                    vec![product("other-product", vec![], vec![amt(100.0, "g")])],
                )),
            ],
        });
        let [flexible, pinned, other_scope, other_product] = out.groups.as_slice() else {
            panic!("four groups in input order");
        };
        match pinned_shortfall {
            Some(expected) => assert!(close(pinned.shortfall, expected)),
            None => assert_eq!(pinned.shortfall, None),
        }
        assert!(close(flexible.shortfall, flexible_shortfall));
        assert_eq!(flexible.shortfall_upper, flexible_upper);
        assert_eq!(flexible.need_upper_value, None);
        assert!(close(
            flexible.estimated_cost,
            flexible_upper.unwrap_or(flexible_shortfall) * 0.01,
        ));
        assert_eq!(flexible.checkout_cost, Some(2.0));
        if grams_per_cup.is_none() {
            assert_eq!(pinned.status, WAvailabilityStatus::Unconvertible);
            assert_eq!(flexible.status, WAvailabilityStatus::Ok);
            assert!(flexible.covered);
        }
        for independent in [other_scope, other_product] {
            assert_eq!(independent.shortfall, Some(0.0));
            assert_eq!(independent.shortfall_upper, None);
            assert_eq!(independent.checkout_cost, None);
        }
    }

    #[test]
    fn a_ranged_draw_preserves_both_bounds_for_later_groups() {
        let stock = || product("a", vec![], vec![amt(100.0, "g")]);
        let out = evaluate_availability(WAvailabilityInput {
            groups: vec![
                WAvailabilityGroup {
                    pinned: true,
                    ..scoped(group(
                        "pinned",
                        false,
                        vec![ranged(20.0, 80.0, "g", 0)],
                        vec![stock()],
                    ))
                },
                scoped(group(
                    "first",
                    false,
                    vec![need(40.0, "g", 1)],
                    vec![stock()],
                )),
                scoped(group(
                    "second",
                    false,
                    vec![need(50.0, "g", 2)],
                    vec![stock()],
                )),
            ],
        });
        let [pinned, first, second] = out.groups.as_slice() else {
            panic!("three groups in input order");
        };
        assert_eq!(
            (pinned.shortfall, pinned.shortfall_upper),
            (Some(0.0), None)
        );
        assert_eq!(first.status, WAvailabilityStatus::Ok);
        assert_eq!(first.shortfall, Some(0.0));
        assert!(close(first.shortfall_upper, 20.0));
        assert_eq!(second.status, WAvailabilityStatus::Short);
        assert!(close(second.shortfall, 10.0));
        assert!(close(second.shortfall_upper, 50.0));
    }

    fn allocations(result: &WAvailabilityGroupResult) -> Vec<WNeedAllocation> {
        result
            .sources
            .iter()
            .filter_map(|source| source.allocation)
            .collect()
    }

    fn exactly(value: f64) -> WStockRange {
        WStockRange {
            least: value,
            most: value,
        }
    }

    fn near(actual: WStockRange, expected: WStockRange) -> bool {
        (actual.least - expected.least).abs() < 1e-6 && (actual.most - expected.most).abs() < 1e-6
    }

    /// Exact figures balance, and each need opens with what the last one left.
    fn assert_conserved(result: &WAvailabilityGroupResult, opening: f64) {
        let mut open = opening;
        for turn in allocations(result) {
            assert!(near(turn.opening, exactly(open)), "{turn:?}");
            assert!(near(
                exactly(turn.used.least + turn.left.least),
                turn.opening
            ));
            assert!(near(
                exactly(turn.used.least + turn.unmet.least),
                turn.demand
            ));
            open = turn.left.least;
        }
    }

    #[test]
    fn needs_draw_one_shelf_in_the_order_sent() {
        let plan = |needs: [(f64, u32); 3]| {
            eval(group(
                "flour",
                false,
                needs
                    .into_iter()
                    .map(|(grams, line)| need(grams, "g", line))
                    .collect(),
                vec![
                    product("brand-a", vec![], vec![amt(100.0, "g"), amt(50.0, "g")]),
                    product("brand-b", vec![], vec![amt(150.0, "g")]),
                ],
            ))
        };
        let g = plan([(200.0, 0), (150.0, 1), (80.0, 2)]);
        let turns = allocations(&g);
        assert_eq!(
            turns
                .iter()
                .map(|t| (t.opening.most, t.used.most, t.left.most, t.unmet.most))
                .collect::<Vec<_>>(),
            [
                (300.0, 200.0, 100.0, 0.0),
                (100.0, 100.0, 0.0, 50.0),
                (0.0, 0.0, 0.0, 80.0),
            ]
        );
        assert_conserved(&g, 300.0);
        assert_eq!(g.shortfall, Some(130.0));

        // Reordering moves who goes short, never how much stock there is.
        for order in [
            [(80.0, 2), (200.0, 0), (150.0, 1)],
            [(150.0, 1), (80.0, 2), (200.0, 0)],
            [(80.0, 2), (150.0, 1), (200.0, 0)],
        ] {
            let moved = plan(order);
            assert_conserved(&moved, 300.0);
            let total = |pick: fn(&WNeedAllocation) -> f64| {
                allocations(&moved).iter().map(pick).sum::<f64>()
            };
            assert!((total(|t| t.used.most) - 300.0).abs() < 1e-6);
            assert!((total(|t| t.unmet.most) - 130.0).abs() < 1e-6);
            assert_eq!(moved.shortfall, g.shortfall);
            assert_eq!(moved.stock, g.stock);
        }

        // Equal needs keep the order they were sent in.
        let tied = plan([(200.0, 7), (200.0, 3), (200.0, 5)]);
        assert_eq!(
            tied.sources
                .iter()
                .map(|s| (s.line_index, s.allocation.expect("turn").used.most))
                .collect::<Vec<_>>(),
            [(7, 200.0), (3, 100.0), (5, 0.0)]
        );
    }

    #[test]
    fn stock_lists_each_product_and_what_other_rows_hold() {
        let flour = |id: &str, on_hand: Vec<WAmount>| product(id, vec![], on_hand);
        let out = evaluate_availability(WAvailabilityInput {
            groups: vec![
                scoped(group(
                    "flour",
                    false,
                    vec![need(60.0, "g", 0), need(60.0, "g", 2)],
                    vec![
                        flour("brand-a", vec![amt(100.0, "g")]),
                        flour("brand-b", vec![amt(50.0, "g"), amt(1.0, "bag")]),
                        flour("brand-c", vec![]),
                    ],
                )),
                WAvailabilityGroup {
                    pinned: true,
                    ..scoped(group(
                        "flour|brand-a",
                        false,
                        vec![need(80.0, "g", 1)],
                        vec![flour("brand-a", vec![amt(100.0, "g")])],
                    ))
                },
            ],
        });
        let [flexible, pinned] = out.groups.as_slice() else {
            panic!("two groups in input order");
        };
        let quantities =
            |result: &WAvailabilityGroupResult, at: usize| result.stock[at].quantities.expect("g");
        // The exact choice holds 80 g even though its meal comes second.
        assert_eq!(quantities(pinned, 0).used, exactly(80.0));
        let a = quantities(flexible, 0);
        assert_eq!(a.on_hand, 100.0);
        assert!(near(a.reserved, exactly(80.0)));
        assert!(near(a.opening, exactly(20.0)));
        assert!(near(a.left, exactly(0.0)));
        let b = quantities(flexible, 1);
        assert!(near(b.used, exactly(50.0)));
        assert_eq!(b.reserved, exactly(0.0));
        assert_eq!(flexible.stock[1].incomparable, vec![amt(1.0, "bag")]);
        assert_eq!(flexible.stock.len(), 2);
        assert_conserved(flexible, 70.0);
        // Across both rows, each product gives out no more than it holds.
        assert!(quantities(pinned, 0).used.most + a.used.most <= 100.0 + 1e-6);
        assert!(close(flexible.shortfall, 50.0));
    }

    #[test]
    fn ranged_needs_allocate_between_honest_bounds() {
        let g = eval(group(
            "tomatoes",
            false,
            vec![ranged(20.0, 80.0, "g", 0), need(50.0, "g", 1)],
            vec![product("a", vec![], vec![amt(100.0, "g")])],
        ));
        let turns = allocations(&g);
        let range = |least: f64, most: f64| WStockRange { least, most };
        assert_eq!(turns[0].used, range(20.0, 80.0));
        assert_eq!(turns[0].left, range(20.0, 80.0));
        assert_eq!(turns[0].unmet, exactly(0.0));
        assert_eq!(turns[1].opening, range(20.0, 80.0));
        assert_eq!(turns[1].used, range(20.0, 50.0));
        assert_eq!(turns[1].left, range(0.0, 30.0));
        assert_eq!(turns[1].unmet, range(0.0, 30.0));
        assert_eq!((g.shortfall, g.shortfall_upper), (Some(0.0), Some(30.0)));
        assert_eq!(g.stock[0].quantities.expect("g").left, range(0.0, 30.0));
    }

    #[test]
    fn co_product_parts_claim_the_source_once() {
        let g = eval(group(
            "limes",
            false,
            vec![
                part_need(400.0, "g", 0, "zest"),
                part_need(520.0, "g", 1, "juice"),
                part_need(100.0, "g", 2, "zest"),
                need(50.0, "g", 3),
            ],
            vec![product("limes", vec![], vec![amt(500.0, "g")])],
        ));
        let demands: Vec<f64> = allocations(&g).iter().map(|t| t.demand.most).collect();
        // Juice only adds what the zested limes cannot give.
        assert_eq!(demands, [400.0, 120.0, 0.0, 50.0]);
        assert_eq!(g.need_value, Some(570.0));
        assert_conserved(&g, 500.0);
        assert_eq!(g.shortfall, Some(70.0));

        // Ranged parts overlap by an unknown amount, so the bounds stay wide.
        let g = eval(group(
            "limes",
            false,
            vec![
                WAvailabilityNeed {
                    co_product_part: Some("zest".into()),
                    ..ranged(1.0, 10.0, "g", 0)
                },
                WAvailabilityNeed {
                    co_product_part: Some("juice".into()),
                    ..ranged(5.0, 6.0, "g", 1)
                },
            ],
            vec![],
        ));
        let juice = allocations(&g)[1].demand;
        assert_eq!((juice.least, juice.most), (0.0, 5.0));
    }

    #[test]
    fn needs_without_an_allocation_say_why() {
        let reasons = |result: WAvailabilityGroupResult| -> Vec<_> {
            assert!(allocations(&result).len() < result.sources.len());
            result.sources.iter().map(|s| s.unallocated).collect()
        };
        let stock = |unit: &str| vec![product("a", vec![], vec![amt(1.0, unit)])];
        let optional = WAvailabilityNeed {
            optional: true,
            ..need(5.0, "g", 0)
        };
        let pinch = WAvailabilityNeed {
            usage: Some(IngredientUsage::Seasoning),
            ..need(0.0, "g", 1)
        };
        assert_eq!(
            reasons(eval(group(
                "salt",
                false,
                vec![optional, pinch, need(1.0, "g", 2)],
                stock("g"),
            ))),
            [
                Some(WUnallocatedReason::Optional),
                Some(WUnallocatedReason::Unmeasured),
                None,
            ]
        );
        assert_eq!(
            reasons(eval(group(
                "mixed",
                false,
                vec![need(2.0, "cup", 0), need(3.0, "g", 1)],
                stock("g"),
            ))),
            [Some(WUnallocatedReason::IncompatibleNeeds); 2]
        );
        let unknown = eval(group(
            "greens",
            false,
            vec![need(3.0, "g", 0)],
            stock("bunch"),
        ));
        assert_eq!(unknown.stock[0].quantities, None);
        assert_eq!(unknown.stock[0].incomparable, vec![amt(1.0, "bunch")]);
        assert_eq!(
            reasons(unknown),
            [Some(WUnallocatedReason::IncomparableStock)]
        );
        // Nothing on the shelf is knowledge: the whole need is unmet.
        let none = eval(group("rice", false, vec![need(3.0, "g", 0)], vec![]));
        assert_eq!(allocations(&none)[0].unmet, exactly(3.0));
        assert!(none.stock.is_empty());
    }

    #[test]
    fn only_lines_offering_an_alternate_move_to_it() {
        // Line 0 takes butter or margarine; line 1 takes butter only.
        let out = eval(WAvailabilityGroup {
            alternates: vec![alternate(
                "margarine",
                vec![product("margarine", vec![], vec![amt(500.0, "g")])],
                vec![need(90.0, "g", 0)],
                vec![0],
            )],
            ..group(
                "butter",
                false,
                vec![need(100.0, "g", 0), need(100.0, "g", 1)],
                vec![product("butter", vec![], vec![amt(60.0, "g")])],
            )
        });
        assert_eq!(out.satisfied_by_alternate_id, None);
        assert_eq!(out.need_value, Some(100.0));
        assert_eq!(out.shortfall, Some(40.0));
        assert_eq!(out.sources[0].need_value, None);
        assert_eq!(out.sources[1].need_value, Some(100.0));
        let split = &out.alternate_splits[0];
        assert_eq!(split.need_indices, vec![0]);
        assert_eq!(split.result.status, WAvailabilityStatus::Ok);
        assert_eq!(split.result.need_value, Some(90.0));
        assert_eq!(
            split.result.satisfied_by_alternate_id.as_deref(),
            Some("margarine")
        );
    }

    #[test]
    fn an_alternate_cannot_use_stock_another_row_needs() {
        let margarine = || product("margarine", vec![], vec![amt(100.0, "g")]);
        let groups = |scope: fn(WAvailabilityGroup) -> WAvailabilityGroup| {
            evaluate_availability(WAvailabilityInput {
                groups: vec![
                    scope(WAvailabilityGroup {
                        alternates: vec![alternate(
                            "margarine",
                            vec![margarine()],
                            vec![need(80.0, "g", 0)],
                            vec![0],
                        )],
                        ..group("butter", false, vec![need(80.0, "g", 0)], vec![])
                    }),
                    scope(group(
                        "margarine",
                        false,
                        vec![need(80.0, "g", 1)],
                        vec![margarine()],
                    )),
                ],
            })
            .groups
        };
        let shared = groups(scoped);
        assert_ne!(shared[0].status, WAvailabilityStatus::Ok);
        assert_eq!(shared[1].status, WAvailabilityStatus::Ok);
        // Independent recipes each see the whole shelf.
        let independent = groups(|group| group);
        assert!(
            independent
                .iter()
                .all(|g| g.status == WAvailabilityStatus::Ok)
        );
    }

    #[test]
    fn measured_prices_drive_availability_consumption_and_package_price() {
        let mp = |value: f64, unit: &str, price: f64| WMeasuredPrice {
            amount: amt(value, unit),
            price,
        };

        // 1. Rate-only measured price: prices consumption, not a whole package.
        let mut rate_pack = tomato_pack(None, 0.0);
        rate_pack.product.unit_mappings.truncate(1); // keep only `1 each = 200 g`
        rate_pack.product.measured_prices = vec![mp(1.0, "lb", 4.53592)];
        let rate_out = eval(group(
            "tomatoes",
            false,
            vec![need(150.0, "g", 0)],
            vec![rate_pack],
        ));
        assert!(close(rate_out.estimated_cost, 1.5));
        assert_eq!(package(&rate_out).package_price, None);
        assert_eq!(rate_out.checkout_cost, None);

        // 2. Exact label size, container, or each measured price sets package_price & checkout_cost.
        for (measured_price, expected_pkg) in [
            (mp(200.0, "g", 2.50), 2.50),
            (mp(1.0, "bag", 2.75), 2.75),
            (mp(2.0, "can", 6.00), 3.00),
            (mp(1.0, "each", 2.25), 2.25),
            (mp(1.0, "bag", 0.0), 0.0),
        ] {
            let mut pack = tomato_pack(None, 0.0);
            pack.product.unit_mappings.truncate(1);
            pack.product.measured_prices = vec![measured_price];
            let g = eval(group(
                "tomatoes",
                false,
                vec![need(150.0, "g", 0)],
                vec![pack],
            ));
            assert_eq!(package(&g).package_price, Some(expected_pkg));
            assert_eq!(g.checkout_cost, Some(expected_pkg));
        }

        // 3. First matching measured price beats later saved measured prices and stored rows,
        //    then compares against per-each (taking cheaper).
        let make_preceded = |each_price: Option<f64>| {
            let mut preceded = tomato_pack(each_price, 0.0);
            preceded.product.unit_mappings[1] = mapping(1.0, "each", 1.0, "dollar");
            preceded.product.measured_prices = vec![
                mp(1.0, "lb", 9.0),  // rate only -> skipped for package_price
                mp(1.0, "bag", 4.0), // first package match -> beats stored $1 and saved $3
                mp(200.0, "g", 3.0),
            ];
            preceded
        };
        let g = eval(group(
            "tomatoes",
            false,
            vec![need(150.0, "g", 0)],
            vec![make_preceded(None)],
        ));
        assert_eq!(package(&g).package_price, Some(4.0));

        let g_each = eval(group(
            "tomatoes",
            false,
            vec![need(150.0, "g", 0)],
            vec![make_preceded(Some(3.5))],
        ));
        assert_eq!(package(&g_each).package_price, Some(3.5));

        // 4. Sibling products with different $/lb pick the cheaper product without leaking a
        //    superseded stored money row across siblings.
        let expensive_with_stale_stored = WAvailabilityProduct {
            product: WProductInput {
                id: "p-expensive".into(),
                unit_mappings: vec![mapping(1.0, "lb", 1.0, "dollar")],
                measured_prices: vec![mp(1.0, "lb", 6.0)],
                ..Default::default()
            },
            on_hand: vec![],
        };
        let cheaper_measured = WAvailabilityProduct {
            product: WProductInput {
                id: "p-cheap".into(),
                measured_prices: vec![mp(1.0, "lb", 4.0)],
                ..Default::default()
            },
            on_hand: vec![],
        };
        let siblings = eval(group(
            "produce",
            false,
            vec![need(1.0, "lb", 0)],
            vec![expensive_with_stale_stored, cheaper_measured],
        ));
        assert!(close(siblings.estimated_cost, 4.0));
    }

    #[test]
    fn availability_never_bridges_cup_to_grams_through_stored_money_rows() {
        let product = WAvailabilityProduct {
            product: WProductInput {
                id: "p-no-density".into(),
                unit_mappings: vec![
                    mapping(1.0, "cup", 5.0, "dollar"),
                    mapping(100.0, "g", 3.0, "dollar"),
                ],
                measured_prices: vec![WMeasuredPrice {
                    amount: amt(100.0, "g"),
                    price: 1.0,
                }],
                ..Default::default()
            },
            on_hand: vec![amt(100.0, "g")],
        };

        let graphs = ProductGraphs::new([&product.product]);
        assert!(
            graphs
                .weight(&Measure::new("cup", 1.0), None)
                .unwrap()
                .is_none()
        );

        let result = eval(group(
            "dry-item",
            false,
            vec![need(1.0, "cup", 0)],
            vec![product],
        ));
        assert_eq!(result.basis_unit, "cup");
        assert_eq!(result.status, WAvailabilityStatus::Unconvertible);
        assert_eq!(result.have_value, None);
    }

    #[test]
    fn multipack_and_mismatched_container_package_prices_apply_to_measured_and_stored() {
        let mp = |value: f64, unit: &str, price: f64| WMeasuredPrice {
            amount: amt(value, unit),
            price,
        };

        for stored in [false, true] {
            let with_price = |mut product: WProductInput, unit: &str, dollars: f64| {
                if stored {
                    product
                        .unit_mappings
                        .push(mapping(1.0, unit, dollars, "dollar"));
                } else {
                    product.measured_prices.push(mp(1.0, unit, dollars));
                }
                WAvailabilityProduct {
                    product,
                    on_hand: vec![],
                }
            };

            // 1 each = 6 can, 1 each = 1200 g, $3/can => checkout for 1200 g is $18, not $3.
            let six_pack = with_price(
                WProductInput {
                    id: "p-6pk".into(),
                    unit_mappings: vec![
                        mapping(1.0, "each", 6.0, "can"),
                        mapping(1.0, "each", 1200.0, "g"),
                    ],
                    ..Default::default()
                },
                "can",
                3.0,
            );
            let out = eval(group(
                "beans",
                false,
                vec![need(1200.0, "g", 0)],
                vec![six_pack],
            ));
            assert_eq!(
                package(&out).package_price,
                Some(18.0),
                "stored={stored}: 6-pack package price"
            );
            assert_eq!(
                out.checkout_cost,
                Some(18.0),
                "stored={stored}: 6-pack checkout cost"
            );

            // Multipack of cans must not accept an unmapped bag price as the package price.
            let six_pack_bag = with_price(
                WProductInput {
                    id: "p-6pk-bag".into(),
                    unit_mappings: vec![
                        mapping(1.0, "each", 6.0, "can"),
                        mapping(1.0, "each", 1200.0, "g"),
                    ],
                    ..Default::default()
                },
                "bag",
                3.0,
            );
            let out_six_bag = eval(group(
                "beans",
                false,
                vec![need(1200.0, "g", 0)],
                vec![six_pack_bag],
            ));
            assert_eq!(
                package(&out_six_bag).package_price,
                None,
                "stored={stored}: multipack ignores unrelated bag price"
            );
            assert_eq!(out_six_bag.checkout_cost, None);

            // A bag price is not used for a product whose package_form, mapped label, or title
            // names a different container.
            for (case_name, prod) in [
                (
                    "package_form=can",
                    WProductInput {
                        id: "p-form".into(),
                        package_form: Some("can".into()),
                        unit_mappings: vec![mapping(1.0, "each", 400.0, "g")],
                        ..Default::default()
                    },
                ),
                (
                    "mapped can label",
                    WProductInput {
                        id: "p-mapped".into(),
                        unit_mappings: vec![mapping(1.0, "can", 400.0, "g")],
                        ..Default::default()
                    },
                ),
                (
                    "titled jar",
                    WProductInput {
                        id: "p-titled".into(),
                        name: Some("Synthetic Sauce Jar".into()),
                        unit_mappings: vec![mapping(1.0, "each", 400.0, "g")],
                        ..Default::default()
                    },
                ),
            ] {
                let g = eval(group(
                    "item",
                    false,
                    vec![need(400.0, "g", 0)],
                    vec![with_price(prod, "bag", 3.0)],
                ));
                assert_eq!(
                    package(&g).package_price,
                    None,
                    "stored={stored}, {case_name}: bag price must not apply"
                );
                assert_eq!(g.checkout_cost, None);
            }

            // Matching container package_form accepts the bag price.
            let matching_bag = with_price(
                WProductInput {
                    id: "p-bag".into(),
                    package_form: Some("bag".into()),
                    unit_mappings: vec![mapping(1.0, "each", 400.0, "g")],
                    ..Default::default()
                },
                "bag",
                3.0,
            );
            let out_bag = eval(group(
                "item",
                false,
                vec![need(400.0, "g", 0)],
                vec![matching_bag],
            ));
            assert_eq!(
                package(&out_bag).package_price,
                Some(3.0),
                "stored={stored}: matching bag form"
            );
            assert_eq!(out_bag.checkout_cost, Some(3.0));
        }
    }

    #[test]
    fn exact_200g_measured_price_matches_200g_package_at_checkout_while_estimated_cost_averages() {
        use crate::food_mappings::WAveragePrice;

        let prod = WAvailabilityProduct {
            product: WProductInput {
                id: "p-200g".into(),
                price: None,
                measured_prices: vec![WMeasuredPrice {
                    amount: WAmount {
                        value: 200.0,
                        unit: "g".into(),
                        upper_value: None,
                    },
                    price: 2.5,
                }],
                average_prices: Some(vec![WAveragePrice {
                    unit: "lb".into(),
                    // Average rate of $2.50/200g ($5.6699/lb) and $3.50/200g ($7.9379/lb) -> $3.00 per 200g.
                    price: 3.0 * (453.59237 / 200.0),
                    count: 2,
                    estimated: false,
                }]),
                unit_mappings: vec![mapping(1.0, "each", 200.0, "g")],
                ..Default::default()
            },
            on_hand: vec![],
        };
        let out = eval(group("item", false, vec![need(200.0, "g", 0)], vec![prod]));
        // Checkout package price stays on measured_prices ($2.50 for exact 200 g package).
        assert_eq!(package(&out).package_price, Some(2.5));
        assert_eq!(out.checkout_cost, Some(2.5));
        // Estimated consumption cost uses average_prices ($3.00 for 200 g).
        let est = out.estimated_cost.expect("estimated cost present");
        assert!((est - 3.0).abs() < 1e-3, "expected ~$3.00, got {est}");
    }

    #[test]
    fn negative_scalar_product_price_is_ignored_for_package_and_checkout_cost() {
        let prod = WAvailabilityProduct {
            product: WProductInput {
                id: "p-neg".into(),
                price: Some(-5.0),
                measured_prices: vec![WMeasuredPrice {
                    amount: WAmount {
                        value: 1.0,
                        unit: "each".into(),
                        upper_value: None,
                    },
                    price: 4.25,
                }],
                unit_mappings: vec![mapping(1.0, "each", 400.0, "g")],
                ..Default::default()
            },
            on_hand: vec![],
        };
        let out = eval(group("item", false, vec![need(400.0, "g", 0)], vec![prod]));
        assert_eq!(package(&out).package_price, Some(4.25));
        assert_eq!(out.checkout_cost, Some(4.25));
        assert_eq!(out.estimated_cost, Some(4.25));
    }

    #[test]
    fn duplicate_alternate_need_indices_cannot_claim_whole_group_coverage() {
        let mut g = group(
            "item",
            false,
            vec![need(100.0, "g", 0), need(100.0, "g", 1)],
            vec![],
        );
        g.alternates.push(WAvailabilityAlternate {
            ingredient_id: "alt-1".into(),
            option_index: 0,
            usually_on_hand: true,
            products: vec![],
            needs: None,
            need_indices: Some(vec![0, 0]),
        });
        let out = eval(g);
        // Only need 0 was offered (twice); need 1 remains uncovered so the alternate
        // must split off need 0 instead of claiming whole-group satisfaction.
        assert_eq!(out.satisfied_by_alternate_id, None);
        assert_eq!(out.alternate_splits.len(), 1);
        assert_eq!(out.alternate_splits[0].need_indices, vec![0]);
        assert_ne!(out.status, WAvailabilityStatus::Ok);
    }
}
