//! The two-pass recipe costing engine. Port of `calculateTotals` (+ the per-row
//! view helpers) from the old apps/web/src/lib/recipe-costing.ts.
//!
//! Parity notes (the TS engine's observable behavior, preserved deliberately):
//! - All unit *conversions* run through the same `ingredient` graph code the TS
//!   engine called via WASM (which rounds a result to 6 significant figures at
//!   the normalized unit); fraction scaling, basis accumulation, and totals sum
//!   in f64, in the same order (pass-1 rows in input order, then pass-2 rows).
//! - Error strings are verbatim ("ingredient {id} has no amounts",
//!   "no basis for estimate", …) — diagnostics consumers match on them.
//! - Sub-recipe totals are memoized per engine (per `cost_recipes` call) —
//!   identical results to the TS per-encounter recursion, minus the redundant
//!   recomputes. Only cycle-free computations are cached: a result produced
//!   under a fired cycle guard depends on the visited set, not just the id.
//!
//! - Each linked product is evaluated alone (`ProductAlternatives`), then the
//!   results are compared. Weight and each nutrient span the lowest to highest
//!   product that resolves; cost takes the cheapest single product. No step
//!   combines one product's package, serving, or density with another's food.
//!
//!   Scalar price resolves `each` through the priced product's own package.
//!   That `each` is fractional — 825 g of a 5 lb bag is 0.363763 bags. It relies
//!   on `ingredient` NOT rounding a conversion to a whole count; when it did, every
//!   sub-package amount priced at exactly $0 while still reporting as covered.
//!   `fractional_count_target_keeps_its_fraction` upstream pins that, and
//!   `scalar_priced_product_costs_a_fraction_of_a_package` below pins this end.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use ingredient::unit::{ConversionStep, Measure, MeasureKind, Unit, make_graph};
use ingredient::usage::IngredientUsage;
use ingredient::{DensityQualifier, FULL_RECIPE_UNIT, classify_usage, yield_mappings};

use super::alternatives::{Alternative, ProductAlternatives};
use super::consumption::{ComponentSource, PlanTrio, plan_for};
use super::graphs::{ProductGraphs, ResolvedConversion, resolve_on_graph};
use super::types::{
    WBakerPct, WCostingInput, WDerivedFrom, WDerivedNutritionMode, WMeasureOk, WMeasureResult,
    WMissingByType, WNutrientAmount, WNutrientCoverage, WNutrientTarget, WNutrientsOk,
    WNutrientsResult, WRecipe, WRecipeCosting, WRecipeRow, WRowKind, WRowMissing, WRowPaths,
    WRowResult, WRowWarning, WRowWarningCode,
};
use crate::WConversionStep;
use crate::decisions::{
    ResolvedLine, WRecipeDecisions, has_scoped_decisions, join_path, resolve_line,
};
use crate::estimates::{AlternativeEvidence, contributed_mean};
use crate::food_calculation::WFoodDerivedFrom;
use crate::food_mappings::{WFoodState, WProductInput};
use crate::reconcile::finite;
use crate::{
    WAmount, WEstimateCoverage, WMeasureEstimate, WNamedEstimate, WNutritionTotals,
    WUnavailableReason, aggregate_estimates_impl,
};

/// One recipe row paired with its resolved decision state, usage, and the
/// consumption plan that usage implies. Built up front (before the two
/// resolution passes) so each pass reads a stable per-row plan.
struct Planned<'r, 'a> {
    row: &'r WRecipeRow,
    line_path: String,
    resolved: ResolvedLine,
    /// The ingredient restricted to this line's chosen product, when it has one.
    pinned: Option<IngredientCtx<'a>>,
    measures: Vec<Measure>,
    /// Residual cross-dimension quantified `plus_extra` measures that need the
    /// ingredient's unit graph to combine with `measures` (e.g. `"200 g flour, plus 2 tbsp"`).
    extra_measures: Vec<Measure>,
    usage: IngredientUsage,
    plan: PlanTrio,
    /// Whether this row is a flour (the baker's-percentage base), classified
    /// from the resolved row name — see `is_flour`.
    is_flour: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum SaltClass {
    DiamondCrystal,
    MortonKosher,
    FineOrTable,
    Flaky,
    CoarseSea,
}

fn detect_salt_class(text: &str) -> Option<SaltClass> {
    let lower = text.to_ascii_lowercase();
    if !has_word(&lower, "salt") {
        return None;
    }
    if lower.contains("diamond crystal") {
        return Some(SaltClass::DiamondCrystal);
    }
    if lower.contains("morton") {
        return Some(SaltClass::MortonKosher);
    }
    if has_word(&lower, "flaky") || has_word(&lower, "flaked") || has_word(&lower, "maldon") {
        return Some(SaltClass::Flaky);
    }
    if has_word(&lower, "fine") || has_word(&lower, "table") || has_word(&lower, "iodized") {
        return Some(SaltClass::FineOrTable);
    }
    if has_word(&lower, "coarse") {
        return Some(SaltClass::CoarseSea);
    }
    None
}

fn line_specifies_drained_container_weight(p: &Planned<'_, '_>) -> bool {
    if p.resolved.retained_fraction.is_some() {
        return false;
    }
    let raw = p.row.raw_line.as_deref().unwrap_or("");
    let modifier = p.resolved.modifier.as_deref().unwrap_or("");
    let combined = format!("{raw} {modifier}").to_ascii_lowercase();
    if !has_word(&combined, "drained")
        || has_word(&combined, "undrained")
        || combined.contains("do not drain")
        || combined.contains("without draining")
        || combined.contains("with liquid")
        || combined.contains("liquid reserved")
    {
        return false;
    }
    let has_container_word = has_word(&combined, "can")
        || has_word(&combined, "cans")
        || has_word(&combined, "tin")
        || has_word(&combined, "tins")
        || has_word(&combined, "jar")
        || has_word(&combined, "jars");
    let has_per_unit_container = p
        .resolved
        .quantity
        .as_ref()
        .and_then(|q| q.as_measured())
        .is_some_and(|mq| {
            mq.equivalents
                .iter()
                .any(|eq| eq.terms.iter().any(|t| t.per_unit.is_some()))
        });
    let canonical_is_weight = crate::quantity::canonical_measure(&p.measures)
        .is_some_and(|m| matches!(m.kind(), MeasureKind::Weight));
    canonical_is_weight && (has_container_word || has_per_unit_container)
}

fn has_word(haystack: &str, word: &str) -> bool {
    let mut start = 0;
    while let Some(rel) = haystack[start..].find(word) {
        let pos = start + rel;
        let before_ok = pos == 0
            || !haystack[..pos]
                .chars()
                .next_back()
                .is_some_and(char::is_alphanumeric);
        let end = pos + word.len();
        let after_ok = end == haystack.len()
            || !haystack[end..]
                .chars()
                .next()
                .is_some_and(char::is_alphanumeric);
        if before_ok && after_ok {
            return true;
        }
        start = pos + 1;
    }
    false
}

fn infer_row_state(p: &Planned<'_, '_>) -> Option<WFoodState> {
    if p.resolved.active_option_index == Some(0)
        && let Some(form) = p.row.form.as_deref()
    {
        match form.trim().to_ascii_lowercase().as_str() {
            "cooked" => return Some(WFoodState::Cooked),
            "raw" | "uncooked" => return Some(WFoodState::Raw),
            _ => {}
        }
    }
    let mut saw_cooked = false;
    let mut saw_raw = false;
    for text in [
        Some(p.resolved.name.as_str()),
        p.resolved.modifier.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        let lower = text.to_ascii_lowercase();
        if has_word(&lower, "uncooked") || has_word(&lower, "raw") {
            saw_raw = true;
        }
        if (has_word(&lower, "cooked") && !has_word(&lower, "uncooked"))
            || has_word(&lower, "steamed")
            || has_word(&lower, "hard-boiled")
            || has_word(&lower, "soft-boiled")
            || has_word(&lower, "precooked")
            || has_word(&lower, "pre-cooked")
        {
            saw_cooked = true;
        }
    }
    match (saw_raw, saw_cooked) {
        (true, false) => Some(WFoodState::Raw),
        (false, true) => Some(WFoodState::Cooked),
        _ => None,
    }
}

/// The flour that forms a baker's-percentage base. Word-anchored so words like
/// "ciabatta" never match "atta", and explicitly excludes "cauliflower".
fn is_flour(name: &str) -> bool {
    let n = name.to_lowercase();
    if n.contains("cauliflower") {
        return false;
    }
    has_word(&n, "flour")
        || has_word(&n, "flours")
        || has_word(&n, "cornflour")
        || has_word(&n, "semolina")
        || has_word(&n, "atta")
        || has_word(&n, "masa harina")
        || has_word(&n, "farina")
}

fn has_positive_batch_measure(measures: &[Measure]) -> bool {
    measures
        .iter()
        .any(|m| m.unit().normalize() == Unit::Batch && m.value().is_finite() && m.value() > 0.0)
}

fn usable_yield_measures(recipe: &WRecipe) -> Vec<Measure> {
    recipe
        .recipe_yield
        .iter()
        .chain(recipe.recipe_yield_equivalents.iter())
        .filter(|y| y.value.is_finite() && y.value > 0.0)
        .map(WAmount::to_measure)
        .collect()
}

/// A resolved measure's f64 view (value extracted immediately after the
/// rational conversion, like the old WASM boundary did).
#[derive(Clone, Debug)]
struct MeasureVal {
    value: f64,
    unit: String,
    upper: Option<f64>,
    /// Route of the lower endpoint.
    steps: Vec<ConversionStep>,
    /// Routes other products took, so an implausible sibling is still flagged.
    sibling_steps: Vec<ConversionStep>,
    /// Products behind each endpoint, only when products disagree.
    alternatives: AlternativeEvidence,
}

impl From<ResolvedConversion> for MeasureVal {
    fn from(resolved: ResolvedConversion) -> Self {
        let m = resolved.measure;
        Self {
            value: m.value(),
            unit: m.unit().to_str().into_owned(),
            upper: m.upper_value(),
            steps: resolved.steps,
            sibling_steps: Vec::new(),
            alternatives: AlternativeEvidence::default(),
        }
    }
}

type MeasureRes = Result<MeasureVal, String>;

/// One nutrient's bounds. `upper` is `Some` only when products, the written
/// amount, or a sub-recipe rate made it a range.
#[derive(Clone, Debug)]
struct NutrientVal {
    code: String,
    lower: f64,
    upper: Option<f64>,
    alternatives: AlternativeEvidence,
}

type NutrientsRes = Result<Vec<NutrientVal>, String>;

/// Price, weight, and nutrient results for one row (the old IngredientPriceInfo).
#[derive(Clone, Debug)]
struct Trio {
    price: MeasureRes,
    gram: MeasureRes,
    nutrients: NutrientsRes,
    /// Alternative counts for targets `nutrients` does not carry.
    unresolved_alternatives: HashMap<String, AlternativeEvidence>,
    calorie_steps: Option<Vec<ConversionStep>>,
    /// Highest kcal/g any one product implies. Dividing the combined bounds
    /// instead would pair one product's calories with another's weight.
    energy_density: Option<f64>,
    supplements: HashMap<String, Vec<u32>>,
    inferred_nutrient_codes: HashSet<String>,
    opted_out_nutrient_codes: HashSet<String>,
    /// True when a sub-recipe row's reported weight fell back to summing raw
    /// ingredients because the sub-recipe declares no cooked weight yield.
    used_raw_weight_fallback: bool,
}

impl Trio {
    fn all_err(e: impl Into<String>) -> Self {
        let e = e.into();
        Self {
            price: Err(e.clone()),
            gram: Err(e.clone()),
            nutrients: Err(e),
            unresolved_alternatives: HashMap::new(),
            calorie_steps: None,
            energy_density: None,
            supplements: HashMap::new(),
            inferred_nutrient_codes: HashSet::new(),
            opted_out_nutrient_codes: HashSet::new(),
            used_raw_weight_fallback: false,
        }
    }
}

/// Add one product's results for the additive parts of a quantity (`200 g, plus
/// 2 tbsp`). `None` unless every part resolved: a partial sum is not an amount.
fn sum_parts(parts: impl Iterator<Item = Option<MeasureVal>>) -> Option<MeasureVal> {
    parts
        .reduce(|sum, part| {
            let (sum, part) = (sum?, part?);
            let value = sum.value + part.value;
            let upper = (sum.upper.is_some() || part.upper.is_some())
                .then(|| sum.upper.unwrap_or(sum.value) + part.upper.unwrap_or(part.value))
                .filter(|upper| *upper > value);
            // A sequential conversion chain cannot encode addition. Keep
            // every route for diagnostics without presenting the first path
            // as a derivation of the combined quantity.
            let mut routes = sum.sibling_steps;
            routes.extend(sum.steps);
            routes.extend(part.steps);
            routes.extend(part.sibling_steps);
            Some(MeasureVal {
                value,
                upper,
                steps: Vec::new(),
                sibling_steps: routes,
                ..sum
            })
        })
        .flatten()
        .filter(|sum| sum.value.is_finite() && sum.upper.is_none_or(f64::is_finite))
}

/// The lowest and highest of several products' results for one measure.
struct ProductSpan<'v> {
    lower: &'v MeasureVal,
    lower_id: &'v str,
    upper: f64,
    upper_id: &'v str,
}

impl<'v> ProductSpan<'v> {
    /// Equal endpoints go to the smallest id, so input order never shows.
    fn over(values: impl Iterator<Item = (&'v str, &'v MeasureVal)>) -> Option<Self> {
        values.fold(None, |span: Option<Self>, (id, value)| {
            let top = value.upper.unwrap_or(value.value);
            let Some(mut span) = span else {
                return Some(Self {
                    lower: value,
                    lower_id: id,
                    upper: top,
                    upper_id: id,
                });
            };
            if (value.value, id) < (span.lower.value, span.lower_id) {
                span.lower = value;
                span.lower_id = id;
            }
            if top > span.upper || (top == span.upper && id < span.upper_id) {
                span.upper = top;
                span.upper_id = id;
            }
            Some(span)
        })
    }

    fn range_upper(&self) -> Option<f64> {
        (self.upper > self.lower.value).then_some(self.upper)
    }
}

/// Everything one product says about an amount. `nutrients` parallels the
/// engine's targets.
struct ProductMeasures<'c> {
    product: &'c Alternative,
    gram: Option<MeasureVal>,
    nutrients: Vec<Option<MeasureVal>>,
}

#[derive(Clone, Debug)]
struct TrioWithMissing {
    trio: Trio,
    missing: WRowMissing,
    /// Exact targets that are incomplete even if a numeric partial total can
    /// still be carried through a sub-recipe mapping.
    missing_nutrient_codes: HashSet<String>,
}

fn measure_is_missing(r: &MeasureRes) -> bool {
    !matches!(r, Ok(v) if v.value.is_finite())
}

fn trio_missing(trio: &Trio) -> WRowMissing {
    WRowMissing {
        price: measure_is_missing(&trio.price),
        weight: measure_is_missing(&trio.gram),
        nutrients: trio.nutrients.is_err(),
    }
}

fn scale_measure(r: &MeasureRes, fraction: f64) -> MeasureRes {
    match r {
        Ok(v) => Ok(MeasureVal {
            value: v.value * fraction,
            unit: v.unit.clone(),
            upper: v.upper.map(|u| u * fraction),
            steps: scaled_steps(&v.steps, &v.unit, fraction),
            sibling_steps: v.sibling_steps.clone(),
            alternatives: v.alternatives.scaled(fraction),
        }),
        Err(e) => Err(e.clone()),
    }
}

fn scaled_steps(steps: &[ConversionStep], unit: &str, fraction: f64) -> Vec<ConversionStep> {
    let mut steps = steps.to_vec();
    if fraction != 1.0 {
        let unit = ingredient::unit::mapping_graph_unit(unit);
        steps.push(ConversionStep {
            from_unit: unit.clone(),
            to_unit: unit,
            factor: fraction,
        });
    }
    steps
}

fn scale_nutrients(r: &NutrientsRes, fraction: f64) -> NutrientsRes {
    match r {
        Ok(entries) => Ok(entries
            .iter()
            .map(|entry| NutrientVal {
                code: entry.code.clone(),
                lower: entry.lower * fraction,
                upper: entry.upper.map(|upper| upper * fraction),
                alternatives: entry.alternatives.scaled(fraction),
            })
            .collect()),
        Err(e) => Err(e.clone()),
    }
}

/// Running ranged accumulator: lower sum, upper sum, and whether any
/// contributor was ranged (else the upper is dropped on output).
#[derive(Default)]
struct RangeAcc {
    lo: f64,
    hi: f64,
    any_upper: bool,
}

impl RangeAcc {
    fn add(&mut self, lo: f64, hi: Option<f64>) {
        let hi = hi.and_then(finite);
        self.lo += lo;
        self.hi += hi.unwrap_or(lo);
        self.any_upper |= hi.is_some();
    }

    fn upper(&self) -> Option<f64> {
        self.any_upper.then_some(self.hi)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SubrecipeYieldStatus {
    Compatible,
    NoYields,
    WeightYieldMissing,
    UnitMismatch,
}

/// Build a measure carrying an optional range upper bound (the sub-recipe rate
/// edges and any ranged total). Collapses a degenerate/absent upper to a point.
fn measure_with_optional_upper(unit: &str, value: f64, upper: Option<f64>) -> Measure {
    match upper {
        Some(u) if u > value => Measure::with_range(unit, value, u),
        _ => Measure::new(unit, value),
    }
}

fn to_measure_result(r: &MeasureRes) -> WMeasureResult {
    match r {
        Ok(v) => WMeasureResult::Ok(WMeasureOk {
            ok: true,
            value: v.value,
            unit: v.unit.clone(),
            upper_value: v.upper,
        }),
        Err(e) => WMeasureResult::err(e.clone()),
    }
}

fn to_nutrients_result(r: &NutrientsRes) -> WNutrientsResult {
    match r {
        Ok(entries) => WNutrientsResult::Ok(WNutrientsOk {
            ok: true,
            entries: entries
                .iter()
                .map(|entry| WNutrientAmount {
                    code: entry.code.clone(),
                    value: entry.lower,
                    upper_value: entry.upper,
                })
                .collect(),
        }),
        Err(e) => WNutrientsResult::err(e.clone()),
    }
}

/// One nutrient conversion target, kcal pre-resolved to `Calories`
/// (Unit::KCal ≠ Unit::Other("kcal") in the graph).
struct Target {
    code: String,
    unit: String,
    kind: MeasureKind,
}

/// Conversions round to significant figures while a mean does not, so keep it
/// from landing a rounding error outside the bounds it summarizes.
fn within(mean: f64, value: &MeasureVal) -> f64 {
    mean.max(value.value)
        .min(value.upper.unwrap_or(value.value))
}

fn targets_from(inputs: &[WNutrientTarget]) -> Vec<Target> {
    inputs
        .iter()
        .map(|target| Target {
            code: target.code.clone(),
            unit: target.unit.clone(),
            kind: if target.unit == "kcal" {
                MeasureKind::Calories
            } else {
                MeasureKind::Nutrient(target.unit.clone())
            },
        })
        .collect()
}

/// One ingredient's products, each with mappings synthesized once.
struct IngredientCtx<'a> {
    /// Source records, kept to re-resolve a line that pins one product.
    products: &'a [WProductInput],
    alternatives: ProductAlternatives,
    opted_out_nutrient_codes: HashSet<String>,
    /// Unambiguous USDA thermal state across nutrient-bearing products (None if mixed/absent/label-only).
    food_state: Option<WFoodState>,
    /// Optional single-hop derivation from a raw/dry source ingredient.
    derived_from: Option<WDerivedFrom>,
}

fn food_state_across<'p>(products: impl Iterator<Item = &'p WProductInput>) -> Option<WFoodState> {
    let mut saw_raw = false;
    let mut saw_cooked = false;
    for food in products
        .filter_map(|product| product.food.as_ref())
        .filter(|food| !food.nutrients_per_100.is_empty())
    {
        match food.food_state {
            Some(WFoodState::Raw) => saw_raw = true,
            Some(WFoodState::Cooked) => saw_cooked = true,
            None => {}
        }
    }
    match (saw_raw, saw_cooked) {
        (true, false) => Some(WFoodState::Raw),
        (false, true) => Some(WFoodState::Cooked),
        _ => None,
    }
}

impl<'a> IngredientCtx<'a> {
    fn new(products: &'a [WProductInput]) -> Self {
        Self {
            products,
            alternatives: ProductAlternatives::new(products),
            opted_out_nutrient_codes: HashSet::new(),
            food_state: food_state_across(products.iter()),
            derived_from: None,
        }
    }

    /// The same ingredient with one product eligible. The product must be linked
    /// here directly. Otherwise the line has no known food at all, so a derived
    /// ingredient's source cannot answer for it either.
    fn restricted_to(&self, product_id: &str) -> Self {
        let chosen = || {
            self.products
                .iter()
                .filter(|product| product.id == product_id)
        };
        Self {
            products: self.products,
            alternatives: ProductAlternatives::pinned(self.products, product_id),
            opted_out_nutrient_codes: self.opted_out_nutrient_codes.clone(),
            food_state: food_state_across(chosen()),
            derived_from: self
                .derived_from
                .clone()
                .filter(|_| chosen().next().is_some()),
        }
    }

    fn has_conversions(&self) -> bool {
        self.alternatives.has_mappings() || self.alternatives.has_price()
    }
}

/// A costed sub-recipe's totals, the inputs to its yield mappings. Uppers are
/// `Some` only when the sub-recipe itself contains a ranged amount, in which
/// case the yield mapping edge becomes a range and the parent's conversion
/// rolls it up scaled (the unit graph multiplies the interval by the factor).
#[derive(Clone)]
struct SubTotals {
    price: f64,
    price_upper: Option<f64>,
    price_has_known: bool,
    weight: f64,
    weight_upper: Option<f64>,
    nutrients: Vec<NutrientVal>,
    unresolved_alternatives: HashMap<String, AlternativeEvidence>,
    missing: WRowMissing,
    missing_nutrient_codes: HashSet<String>,
    supplements: HashMap<String, Vec<u32>>,
    inferred_nutrient_codes: HashSet<String>,
    opted_out_nutrient_codes: HashSet<String>,
}

struct SubRecipePairs {
    /// Batch totals behind `pairs`, for the evidence an edge cannot carry.
    nutrients: Vec<NutrientVal>,
    unresolved_alternatives: HashMap<String, AlternativeEvidence>,
    supplements: HashMap<String, Vec<u32>>,
    inferred_nutrient_codes: HashSet<String>,
    opted_out_nutrient_codes: HashSet<String>,
    pairs: Vec<(Measure, Measure)>,
    /// Output-only raw ingredient weight per batch when the sub-recipe has no
    /// declared weight yield. Used strictly to report grams for volume/batch
    /// parent references — never as a reverse `g -> batch` denominator.
    fallback_batch_weight: Option<(f64, Option<f64>)>,
    missing: WRowMissing,
    missing_nutrient_codes: HashSet<String>,
}

pub(crate) struct Engine<'a> {
    recipes: HashMap<&'a str, &'a WRecipe>,
    ingredients: HashMap<&'a str, IngredientCtx<'a>>,
    targets: Vec<Target>,
    /// Fallback for rows referencing an ingredient that wasn't provided —
    /// conversions fail exactly like the TS `mappings = []` path.
    empty_ctx: IngredientCtx<'a>,
    /// Sub-recipe totals memo. Cycle-tainted computations are never cached
    /// (their value depends on where in the recursion they were observed).
    sub_totals: RefCell<HashMap<String, SubTotals>>,
}

impl<'a> Engine<'a> {
    pub fn new(input: &'a WCostingInput) -> Self {
        Self {
            recipes: input.recipes.iter().map(|r| (r.id.as_str(), r)).collect(),
            ingredients: input
                .ingredients
                .iter()
                .map(|i| {
                    let mut ctx = IngredientCtx::new(&i.products);
                    ctx.opted_out_nutrient_codes
                        .extend(i.nutrient_opt_out_codes.iter().cloned());
                    ctx.derived_from = i.derived_from.clone();
                    (i.id.as_str(), ctx)
                })
                .collect(),
            targets: targets_from(&input.nutrient_targets),
            empty_ctx: IngredientCtx::new(&[]),
            sub_totals: RefCell::new(HashMap::new()),
        }
    }

    pub fn recipe(&self, id: &str) -> Option<&'a WRecipe> {
        self.recipes.get(id).copied()
    }

    fn ctx_for(&self, ingredient_id: &str) -> &IngredientCtx<'a> {
        self.ingredients
            .get(ingredient_id)
            .unwrap_or(&self.empty_ctx)
    }

    /// The products eligible on one line: every linked one, or only its pin.
    fn line_ctx<'p>(&'p self, p: &'p Planned<'_, 'a>) -> &'p IngredientCtx<'a> {
        p.pinned
            .as_ref()
            .unwrap_or_else(|| self.ctx_for(&p.resolved.target_id))
    }

    /// Max depth 1: never chain the source's own `derived_from`.
    fn source_ctx(&self, ctx: &IngredientCtx<'a>) -> Option<&IngredientCtx<'a>> {
        let derived = ctx.derived_from.as_ref()?;
        self.ingredients.get(derived.source_ingredient_id.as_str())
    }

    /// Requested targets absent from a resolved nutrient result. This is
    /// intentionally target-aware: `WNutrientsResult::Ok` means *some*
    /// nutrients resolved, not that all requested nutrients did.
    fn missing_nutrient_codes(&self, nutrients: &NutrientsRes) -> HashSet<String> {
        self.targets
            .iter()
            .filter(|target| {
                !matches!(nutrients, Ok(entries) if entries.iter().any(|entry| {
                    entry.code == target.code && entry.lower.is_finite()
                }))
            })
            .map(|target| target.code.clone())
            .collect()
    }

    /// Resolve decisions/defaults and classify every row's usage + consumption
    /// plan, in input order. Sub-recipe rows are always Normal (their internals
    /// already applied their own model); ingredient rows prefer persisted v2
    /// `usage` when kept on Option 0 (falling back to `classify_usage` so
    /// section-level marinade rules still apply).
    fn classify_planned_rows<'r>(
        &self,
        recipe: &'r WRecipe,
        path_prefix: &str,
        decisions: &WRecipeDecisions,
    ) -> Vec<Planned<'r, 'a>> {
        recipe
            .rows
            .iter()
            .map(|row| {
                let line_path = join_path(path_prefix, &row.id);
                let default_sub = (row.kind == WRowKind::Recipe)
                    .then(|| self.recipe(&row.target_id))
                    .flatten()
                    .and_then(WRecipe::default_substitute);
                let resolved = resolve_line(&row.into(), &line_path, decisions, default_sub);
                let resolved_qty = resolved.effective_quantity();
                let measures = resolved_qty.primary;
                let extra_measures = resolved_qty.extra;
                let usage = match resolved.kind {
                    WRowKind::Recipe => {
                        if row.section_name.as_deref().is_some_and(|sec| {
                            classify_usage("", None, None, Some(sec)) == IngredientUsage::Marinade
                        }) {
                            IngredientUsage::Marinade
                        } else {
                            IngredientUsage::Normal
                        }
                    }
                    WRowKind::Ingredient => resolved.effective_ingredient_usage(row),
                };
                let mut plan = plan_for(usage, !measures.is_empty());
                if !measures.is_empty()
                    && let Some(fraction) = resolved
                        .retained_fraction
                        .filter(|f| f.is_finite() && *f > 0.0 && *f <= 1.0)
                {
                    let eaten = if (fraction - 1.0).abs() < f64::EPSILON {
                        ComponentSource::OwnFull
                    } else {
                        ComponentSource::OwnFraction { fraction }
                    };
                    plan = PlanTrio::full_cost_eaten(eaten);
                }
                let flour = !resolved.excluded && is_flour(&resolved.name);
                let pinned = resolved
                    .product_id
                    .as_deref()
                    .map(|id| self.ctx_for(&resolved.target_id).restricted_to(id));
                Planned {
                    row,
                    line_path,
                    resolved,
                    pinned,
                    measures,
                    extra_measures,
                    usage,
                    plan,
                    is_flour: flour,
                }
            })
            .collect()
    }

    fn subrecipe_yield_status(&self, p: &Planned<'_, '_>) -> SubrecipeYieldStatus {
        if p.resolved.kind != WRowKind::Recipe {
            return SubrecipeYieldStatus::Compatible;
        }
        let has_batch = has_positive_batch_measure(&p.measures);
        if has_batch && p.extra_measures.is_empty() {
            return SubrecipeYieldStatus::Compatible;
        }
        let Some(recipe) = self.recipe(&p.resolved.target_id) else {
            return SubrecipeYieldStatus::Compatible;
        };
        let yields = usable_yield_measures(recipe);
        if yields.is_empty() {
            return SubrecipeYieldStatus::NoYields;
        }
        if p.measures.is_empty() {
            return SubrecipeYieldStatus::Compatible;
        }
        if !has_batch
            && p.measures
                .iter()
                .all(|m| matches!(m.kind(), MeasureKind::Weight))
            && !yields
                .iter()
                .any(|y| matches!(y.kind(), MeasureKind::Weight))
        {
            return SubrecipeYieldStatus::WeightYieldMissing;
        }
        let pairs = yield_mappings(&yields);
        let graph = make_graph(&pairs);
        let qualifier = p.resolved.effective_density_qualifier();
        let any_mismatch = std::iter::once(p.measures.as_slice())
            .chain(p.extra_measures.iter().map(std::slice::from_ref))
            .any(|part| {
                resolve_on_graph(
                    part,
                    qualifier,
                    &graph,
                    MeasureKind::Other(FULL_RECIPE_UNIT.to_string()),
                )
                .is_none()
            });
        if any_mismatch {
            SubrecipeYieldStatus::UnitMismatch
        } else {
            SubrecipeYieldStatus::Compatible
        }
    }

    fn warnings_for_row(
        &self,
        p: &Planned<'_, 'a>,
        trio: &Trio,
        yield_status: SubrecipeYieldStatus,
    ) -> Vec<WRowWarning> {
        let mut warnings = Vec::new();
        match p.resolved.kind {
            WRowKind::Recipe => match yield_status {
                SubrecipeYieldStatus::WeightYieldMissing => {
                    warnings.push(WRowWarning {
                        code: WRowWarningCode::SubrecipeWeightYieldMissing,
                        message: "Sub-recipe has no weight yield; add a gram/weight yield to scale by weight."
                            .to_string(),
                    });
                }
                SubrecipeYieldStatus::UnitMismatch => {
                    warnings.push(WRowWarning {
                        code: WRowWarningCode::SubrecipeYieldUnitMismatch,
                        message: "Sub-recipe yield unit cannot convert to this line's unit; add a matching yield equivalent or use a matching unit."
                            .to_string(),
                    });
                }
                SubrecipeYieldStatus::Compatible | SubrecipeYieldStatus::NoYields => {
                    if trio.used_raw_weight_fallback {
                        warnings.push(WRowWarning {
                            code: WRowWarningCode::SubrecipeRawWeightFallback,
                            message: "Sub-recipe has no declared cooked weight yield; reported weight sums raw inputs before cooking reduction or evaporation."
                                .to_string(),
                        });
                    }
                }
            },
            WRowKind::Ingredient => {
                if line_specifies_drained_container_weight(p) {
                    warnings.push(WRowWarning {
                        code: WRowWarningCode::DrainedWeightMismatch,
                        message: "Line specifies a drained canned/jarred weight without an explicit retained fraction; nutrition may include discarded packing liquid. Set retainedFraction or measure drained weight."
                            .to_string(),
                    });
                }
                if crate::quantity::canonical_measure(&p.measures)
                    .is_some_and(|m| matches!(m.kind(), MeasureKind::Volume))
                    && let Some(line_salt) = p.row.raw_line.as_deref().and_then(detect_salt_class)
                    && let Some(target_salt) = detect_salt_class(&p.resolved.name)
                    && line_salt != target_salt
                {
                    warnings.push(WRowWarning {
                        code: WRowWarningCode::SaltDensityMismatch,
                        message: format!(
                            "Volume-measured line names a different salt crystal class than \"{}\" (volume-to-weight density differs significantly across salt grinds).",
                            p.resolved.name
                        ),
                    });
                }
                let ctx = self.line_ctx(p);
                let skip_raw_cooked = ctx
                    .derived_from
                    .as_ref()
                    .is_some_and(|d| d.nutrition_mode == WDerivedNutritionMode::Conserved);
                if !skip_raw_cooked
                    && let (Some(line_state), Some(food_state)) =
                        (infer_row_state(p), ctx.food_state)
                {
                    let message = match (line_state, food_state) {
                        (WFoodState::Cooked, WFoodState::Raw) => {
                            Some("Line specifies cooked state, but linked USDA food is raw.")
                        }
                        (WFoodState::Raw, WFoodState::Cooked) => Some(
                            "Line specifies raw/uncooked state, but linked USDA food is cooked.",
                        ),
                        (WFoodState::Cooked, WFoodState::Cooked)
                        | (WFoodState::Raw, WFoodState::Raw) => None,
                    };
                    if let Some(message) = message {
                        warnings.push(WRowWarning {
                            code: WRowWarningCode::RawCookedMismatch,
                            message: message.to_string(),
                        });
                    }
                }
                if let Ok(gram) = &trio.gram {
                    let lower_name = p.resolved.name.to_ascii_lowercase();
                    const SMALL_PIECE_SPICE_WORDS: &[&str] = &[
                        "bay leaf",
                        "bay leaves",
                        "cardamom",
                        "clove",
                        "cloves",
                        "peppercorn",
                        "peppercorns",
                        "seed",
                        "seeds",
                        "star anise",
                        "cinnamon stick",
                        "mace",
                        "saffron",
                        "rose petal",
                        "sprig",
                        "leaf",
                        "leaves",
                        "pod",
                        "pods",
                    ];
                    let is_small_piece_spice = SMALL_PIECE_SPICE_WORDS
                        .iter()
                        .any(|w| has_word(&lower_name, w));
                    let exceeds_unit_threshold = |unit: &Unit, grams: f64| match unit {
                        Unit::Whole if is_small_piece_spice => grams >= 10.0,
                        Unit::Teaspoon => grams > 40.0,
                        Unit::Tablespoon => grams > 120.0,
                        Unit::Other(u)
                            if matches!(
                                u.as_str(),
                                "pinch" | "dash" | "sprig" | "leaf" | "pod"
                            ) =>
                        {
                            grams > 25.0
                        }
                        _ => false,
                    };
                    let suspicious_step =
                        gram.steps.iter().chain(&gram.sibling_steps).any(|step| {
                            let grams_factor = match &step.to_unit {
                                Unit::Gram => Some(step.factor),
                                Unit::Kilogram => Some(step.factor * 1000.0),
                                Unit::Ounce => Some(step.factor * 28.349523125),
                                Unit::Pound => Some(step.factor * 453.59237),
                                _ => None,
                            };
                            grams_factor.is_some_and(|g| {
                                g.is_finite() && exceeds_unit_threshold(&step.from_unit, g)
                            })
                        });
                    let suspicious_input_ratio = p.measures.iter().any(|m| {
                        let qty = m.value();
                        qty.is_finite()
                            && qty > 0.0
                            && gram.value.is_finite()
                            && exceeds_unit_threshold(m.unit(), gram.value / qty)
                    });
                    if suspicious_step || suspicious_input_ratio {
                        warnings.push(WRowWarning {
                            code: WRowWarningCode::SuspiciousUnitConversion,
                            message: "Unit conversion resolved an unusually large weight per piece/measure (check for a package size mapped to `whole` instead of `each`)."
                                .to_string(),
                        });
                    }
                    if gram.value.is_finite()
                        && gram.value > 0.1
                        && let Ok(entries) = &trio.nutrients
                        && entries.iter().any(|entry| {
                            entry.code == "208" && entry.upper.unwrap_or(entry.lower) > 1.0
                        })
                        && let Some(density) = trio.energy_density
                        && density > 9.5
                    {
                        warnings.push(WRowWarning {
                            code: WRowWarningCode::ImprobableEnergyDensity,
                            message: format!(
"Resolved energy density ({density:.1} kcal/g) exceeds 9.5 kcal/g (pure fat is 9 kcal/g); check unit mappings or nutrition data."
),
                        });
                    }
                }
            }
        }
        warnings
    }

    fn estimate_for_measure(
        &self,
        measure: &MeasureRes,
        missing: bool,
        unavailable_reason: WUnavailableReason,
    ) -> WMeasureEstimate {
        match measure {
            Ok(value) if value.value.is_finite() => {
                WMeasureEstimate::known(value.value, value.upper.and_then(finite), !missing, 1)
                    .with_alternatives(value.alternatives.clone())
            }
            _ => WMeasureEstimate::Unavailable {
                reason: unavailable_reason,
                coverage: None,
            },
        }
    }

    fn nutrition_estimates_for_row(
        &self,
        trio: &Trio,
        missing_nutrient_codes: &HashSet<String>,
        unavailable_reason: WUnavailableReason,
    ) -> Vec<WNamedEstimate> {
        self.targets
            .iter()
            .map(|target| {
                let resolved = match &trio.nutrients {
                    Ok(entries) => entries
                        .iter()
                        .find(|entry| entry.code == target.code && entry.lower.is_finite()),
                    Err(_) => None,
                };
                let estimate = if trio.opted_out_nutrient_codes.contains(&target.code) {
                    WMeasureEstimate::Unavailable {
                        reason: WUnavailableReason::NotApplicable,
                        coverage: None,
                    }
                } else {
                    match resolved {
                        Some(entry) => WMeasureEstimate::known(
                            entry.lower,
                            entry.upper.and_then(finite),
                            !missing_nutrient_codes.contains(&target.code),
                            1,
                        )
                        .with_alternatives(entry.alternatives.clone())
                        .with_supplements(trio.supplements.get(&target.code))
                        .with_inferred_zero(u32::from(
                            trio.inferred_nutrient_codes.contains(&target.code),
                        )),
                        None => WMeasureEstimate::Unavailable {
                            reason: unavailable_reason,
                            coverage: trio.unresolved_alternatives.get(&target.code).map(
                                |evidence| {
                                    WEstimateCoverage {
                                        total: 1,
                                        ..Default::default()
                                    }
                                    .with_alternatives(evidence.clone())
                                },
                            ),
                        },
                    }
                };
                WNamedEstimate {
                    code: target.code.clone(),
                    estimate,
                }
            })
            .collect()
    }

    /// A sub-recipe's measures through its own yield graph, every measure from
    /// one canonical amount so weight, cost, and nutrients share a basis (a row
    /// is one physical quantity). Per-target failures simply drop that nutrient.
    fn sub_recipe_measures(
        &self,
        parts: &[&[Measure]],
        qualifier: Option<DensityQualifier>,
        sub: &SubRecipePairs,
        graph: &ingredient::unit::MeasureGraph,
    ) -> Trio {
        let conv = |kind: MeasureKind| {
            sum_parts(parts.iter().map(|amounts| {
                resolve_on_graph(amounts, qualifier, graph, kind.clone()).map(MeasureVal::from)
            }))
        };
        // A mean survives only an exact share of the batch.
        let batches = conv(MeasureKind::Other(FULL_RECIPE_UNIT.to_string()))
            .filter(|share| share.upper.is_none())
            .map(|share| share.value);
        let resolved = self.targets.iter().map(|target| {
            let value = conv(target.kind.clone())?;
            let totals = sub.nutrients.iter().find(|n| n.code == target.code)?;
            let mut alternatives = totals.alternatives.clone();
            alternatives.mean = alternatives
                .mean
                .zip(batches)
                .map(|(mean, batches)| within(mean * batches, &value));
            Some((value, alternatives))
        });
        let (nutrients, calorie_steps) = self.nutrient_entries(resolved);
        Trio {
            price: conv(MeasureKind::Money).ok_or_else(|| "Error converting to money".to_string()),
            gram: conv(MeasureKind::Weight).ok_or_else(|| "Error converting to weight".to_string()),
            nutrients,
            unresolved_alternatives: sub.unresolved_alternatives.clone(),
            calorie_steps,
            energy_density: None,
            supplements: sub.supplements.clone(),
            inferred_nutrient_codes: sub.inferred_nutrient_codes.clone(),
            opted_out_nutrient_codes: sub.opted_out_nutrient_codes.clone(),
            used_raw_weight_fallback: false,
        }
    }

    /// Per-target results (parallel to `self.targets`) as output entries plus the
    /// calorie route. kcal is appended last (TS insertion order).
    fn nutrient_entries(
        &self,
        resolved: impl Iterator<Item = Option<(MeasureVal, AlternativeEvidence)>>,
    ) -> (NutrientsRes, Option<Vec<ConversionStep>>) {
        let mut entries = Vec::new();
        let mut calories = None;
        for (target, value) in self.targets.iter().zip(resolved) {
            let Some((value, alternatives)) = value else {
                continue;
            };
            let entry = NutrientVal {
                code: target.code.clone(),
                lower: value.value,
                upper: value.upper,
                alternatives,
            };
            if target.kind == MeasureKind::Calories {
                calories = Some((entry, value.steps));
            } else {
                entries.push(entry);
            }
        }
        let calorie_steps = calories.map(|(entry, steps)| {
            entries.push(entry);
            steps
        });
        if entries.is_empty() {
            (
                Err("No nutrient conversions succeeded".to_string()),
                calorie_steps,
            )
        } else {
            (Ok(entries), calorie_steps)
        }
    }

    /// One product's weight and nutrients for a quantity, from its own facts.
    fn product_measures<'c>(
        &self,
        product: &'c Alternative,
        parts: &[&[Measure]],
        qualifier: Option<DensityQualifier>,
    ) -> ProductMeasures<'c> {
        let graphs = &product.graphs;
        let weights: Vec<_> = parts
            .iter()
            .map(|amounts| graphs.resolve(amounts, qualifier, MeasureKind::Weight))
            .collect();
        let nutrient =
            |amounts: &[Measure], weight: Option<&ResolvedConversion>, kind: &MeasureKind| {
                // Only prefer mass-basis nutrition when a direct per-gram edge
                // exists (e.g. SR Legacy 100 g = 884 kcal), avoiding FDA-rounded
                // per-mL Branded shortcuts on volume lines while keeping pure
                // per-mL beverages untouched.
                weight
                    .and_then(|weight| {
                        let by_mass = graphs
                            .resolve(std::slice::from_ref(&weight.measure), None, kind.clone())
                            .filter(|resolved| resolved.steps.len() == 1)?;
                        Some(ResolvedConversion {
                            measure: by_mass.measure,
                            steps: weight.steps.iter().cloned().chain(by_mass.steps).collect(),
                        })
                    })
                    .or_else(|| graphs.resolve(amounts, qualifier, kind.clone()))
                    .map(MeasureVal::from)
            };
        let nutrients =
            self.targets
                .iter()
                .map(|target| {
                    sum_parts(
                        parts.iter().zip(&weights).map(|(amounts, weight)| {
                            nutrient(amounts, weight.as_ref(), &target.kind)
                        }),
                    )
                })
                .collect();
        ProductMeasures {
            product,
            gram: sum_parts(
                weights
                    .into_iter()
                    .map(|weight| weight.map(MeasureVal::from)),
            ),
            nutrients,
        }
    }

    /// One target across products: the span of those that resolve, and the mean
    /// over distinct formulations. Two packages of one food get one vote. When
    /// a formulation is itself a range (a ranged amount, or two package sizes
    /// behind `1 each`) it has no single value to average.
    fn nutrient_across(
        index: usize,
        unit: &str,
        formulation_count: usize,
        measured: &[ProductMeasures<'_>],
    ) -> Option<(MeasureVal, AlternativeEvidence)> {
        let known = || {
            measured.iter().filter_map(|m| {
                let value = m.nutrients.get(index)?.as_ref()?;
                Some((m.product, value))
            })
        };
        let span = ProductSpan::over(known().map(|(product, value)| {
            let supplier = product.supplied_by.get(unit).unwrap_or(&product.id);
            (supplier.as_str(), value)
        }))?;
        let mut by_formulation: Vec<Vec<(&str, &MeasureVal)>> = vec![Vec::new(); formulation_count];
        for (product, value) in known() {
            if let Some(bucket) = by_formulation.get_mut(product.formulation) {
                bucket.push((product.id.as_str(), value));
            }
        }
        let formulations: Vec<Option<f64>> = by_formulation
            .into_iter()
            .filter_map(|entries| {
                let one = ProductSpan::over(entries.into_iter())?;
                Some(contributed_mean(one.lower.value, one.range_upper(), None))
            })
            .collect();
        let value = MeasureVal {
            upper: span.range_upper(),
            ..span.lower.clone()
        };
        let mean = formulations
            .iter()
            .copied()
            .sum::<Option<f64>>()
            .map(|sum| within(sum / formulations.len() as f64, &value));
        let alternatives = AlternativeEvidence {
            covered: u32::try_from(formulations.len()).ok(),
            total: u32::try_from(formulation_count).ok(),
            mean,
            lower_product_id: Some(span.lower_id.to_string()),
            upper_product_id: Some(span.upper_id.to_string()),
        };
        Some((value, alternatives))
    }

    fn weight_across(measured: &[ProductMeasures<'_>]) -> Option<MeasureVal> {
        let span = ProductSpan::over(
            measured
                .iter()
                .filter_map(|m| Some((m.product.id.as_str(), m.gram.as_ref()?))),
        )?;
        // Package counts are not formulation counts, so a weight names the
        // products behind a disagreement and claims nothing more.
        let alternatives = if span.lower_id == span.upper_id {
            AlternativeEvidence::default()
        } else {
            AlternativeEvidence {
                lower_product_id: Some(span.lower_id.to_string()),
                upper_product_id: Some(span.upper_id.to_string()),
                ..Default::default()
            }
        };
        Some(MeasureVal {
            upper: span.range_upper(),
            sibling_steps: measured
                .iter()
                .filter_map(|m| m.gram.as_ref())
                .flat_map(|gram| {
                    gram.steps
                        .iter()
                        .filter(|_| !std::ptr::eq(gram, span.lower))
                        .chain(&gram.sibling_steps)
                        .cloned()
                })
                .collect(),
            alternatives,
            ..span.lower.clone()
        })
    }

    /// `parts` are additive; each part lists equivalent spellings of one amount.
    fn direct_ingredient_measures(
        &self,
        parts: &[&[Measure]],
        qualifier: Option<DensityQualifier>,
        ctx: &IngredientCtx<'_>,
    ) -> Trio {
        let alternatives = &ctx.alternatives;
        let measured: Vec<_> = alternatives
            .products
            .iter()
            .map(|product| self.product_measures(product, parts, qualifier))
            .collect();
        let gram = if measured.is_empty() {
            // A written mass needs no product.
            let unlinked = ProductGraphs::single(Vec::new(), Vec::new(), Vec::new());
            sum_parts(parts.iter().map(|amounts| {
                unlinked
                    .resolve(amounts, qualifier, MeasureKind::Weight)
                    .map(MeasureVal::from)
            }))
        } else {
            Self::weight_across(&measured)
        };

        let opted_out = &ctx.opted_out_nutrient_codes;
        let (nutrients, calorie_steps) =
            self.nutrient_entries(self.targets.iter().enumerate().map(|(index, target)| {
                if opted_out.contains(&target.code) {
                    return None;
                }
                Self::nutrient_across(
                    index,
                    &target.unit,
                    alternatives.formulation_count,
                    &measured,
                )
            }));
        let resolved = |code: &str| matches!(&nutrients, Ok(entries) if entries.iter().any(|entry| entry.code == code));
        let unresolved_alternatives = self
            .targets
            .iter()
            .filter(|target| alternatives.formulation_count > 0 && !resolved(&target.code))
            .map(|target| {
                (
                    target.code.clone(),
                    AlternativeEvidence {
                        covered: Some(0),
                        total: u32::try_from(alternatives.formulation_count).ok(),
                        ..Default::default()
                    },
                )
            })
            .collect();
        let supplements = self
            .targets
            .iter()
            .enumerate()
            .filter_map(|(index, target)| {
                let mut ids: Vec<_> = measured
                    .iter()
                    .filter_map(|m| {
                        m.nutrients.get(index)?.as_ref()?;
                        m.product.supplements.get(&target.unit).copied()
                    })
                    .collect();
                ids.sort_unstable();
                ids.dedup();
                (!ids.is_empty()).then(|| (target.code.clone(), ids))
            })
            .collect();
        let inferred_nutrient_codes = self
            .targets
            .iter()
            .enumerate()
            .filter(|(index, target)| {
                measured.iter().any(|m| {
                    m.product.inferred_units.contains(&target.unit)
                        && m.nutrients.get(*index).is_some_and(Option::is_some)
                })
            })
            .map(|(_, target)| target.code.clone())
            .collect();
        let energy_density = self
            .targets
            .iter()
            .position(|target| target.kind == MeasureKind::Calories)
            .and_then(|index| {
                measured
                    .iter()
                    .filter_map(|m| {
                        let kcal = m.nutrients.get(index)?.as_ref()?.value;
                        Some(kcal / m.gram.as_ref()?.value).filter(|density| density.is_finite())
                    })
                    .reduce(f64::max)
            });
        Trio {
            price: alternatives
                .cheapest_money(parts, qualifier)
                .and_then(|priced| {
                    sum_parts(priced.into_iter().map(|part| Some(MeasureVal::from(part))))
                })
                .ok_or_else(|| "Error converting to money".to_string()),
            gram: gram.ok_or_else(|| "Error converting to weight".to_string()),
            nutrients,
            unresolved_alternatives,
            calorie_steps,
            energy_density,
            supplements,
            inferred_nutrient_codes,
            opted_out_nutrient_codes: opted_out.clone(),
            used_raw_weight_fallback: false,
        }
    }

    fn prepend_measure_steps(prefix: &[ConversionStep], mut res: MeasureRes) -> MeasureRes {
        if let Ok(val) = &mut res {
            let mut steps = Vec::with_capacity(prefix.len() + val.steps.len());
            steps.extend_from_slice(prefix);
            steps.append(&mut val.steps);
            val.steps = steps;
        }
        res
    }

    fn derived_ingredient_measures(
        &self,
        parts: &[&[Measure]],
        qualifier: Option<DensityQualifier>,
        ctx: &IngredientCtx<'_>,
        source: Option<&IngredientCtx<'_>>,
        derived: &WDerivedFrom,
    ) -> Trio {
        // Cooked weight comes strictly from D's own products (never borrow raw
        // source volume densities).
        let own = self.direct_ingredient_measures(parts, qualifier, ctx);
        if !derived.yield_factor.is_finite() || derived.yield_factor <= 0.0 {
            return own;
        }
        let inv = 1.0 / derived.yield_factor;
        let raw_conversion = own.gram.as_ref().ok().and_then(|cooked| {
            let raw_lo = cooked.value * inv;
            if !raw_lo.is_finite() || raw_lo <= 0.0 {
                return None;
            }
            let raw_hi = cooked
                .upper
                .map(|u| u * inv)
                .filter(|u| u.is_finite() && *u > raw_lo);
            let mut prefix_steps = cooked.steps.clone();
            prefix_steps.push(ConversionStep {
                from_unit: Unit::Gram,
                to_unit: Unit::Gram,
                factor: inv,
            });
            Some((
                measure_with_optional_upper("g", raw_lo, raw_hi),
                prefix_steps,
            ))
        });
        let source = source
            .zip(raw_conversion)
            .map(|(source, (raw_measure, prefix))| {
                let trio = self.direct_ingredient_measures(
                    &[std::slice::from_ref(&raw_measure)],
                    None,
                    source,
                );
                (trio, prefix)
            });
        let Some((source, prefix)) = source else {
            let price = Err("Error converting to money".to_string());
            return match derived.nutrition_mode {
                WDerivedNutritionMode::Override => Trio { price, ..own },
                WDerivedNutritionMode::Conserved => Trio {
                    price,
                    gram: own.gram,
                    opted_out_nutrient_codes: own.opted_out_nutrient_codes,
                    ..Trio::all_err("No nutrient conversions succeeded")
                },
            };
        };
        let price = Self::prepend_measure_steps(&prefix, source.price);
        match derived.nutrition_mode {
            WDerivedNutritionMode::Override => Trio { price, ..own },
            WDerivedNutritionMode::Conserved => {
                let mut opted_out_nutrient_codes = source.opted_out_nutrient_codes;
                opted_out_nutrient_codes.extend(own.opted_out_nutrient_codes);
                let mut nutrients = source.nutrients;
                if let Ok(entries) = &mut nutrients {
                    entries.retain(|entry| !opted_out_nutrient_codes.contains(&entry.code));
                    if entries.is_empty() {
                        nutrients = Err("No nutrient conversions succeeded".to_string());
                    }
                }
                Trio {
                    price,
                    gram: own.gram,
                    nutrients,
                    unresolved_alternatives: source.unresolved_alternatives,
                    calorie_steps: source
                        .calorie_steps
                        .map(|steps| prefix.into_iter().chain(steps).collect()),
                    energy_density: source.energy_density.map(|density| density * inv),
                    supplements: source.supplements,
                    inferred_nutrient_codes: source.inferred_nutrient_codes,
                    opted_out_nutrient_codes,
                    used_raw_weight_fallback: false,
                }
            }
        }
    }

    fn ingredient_measures(
        &self,
        parts: &[&[Measure]],
        qualifier: Option<DensityQualifier>,
        ctx: &IngredientCtx<'a>,
    ) -> Trio {
        match &ctx.derived_from {
            Some(derived) => self.derived_ingredient_measures(
                parts,
                qualifier,
                ctx,
                self.source_ctx(ctx),
                derived,
            ),
            None => self.direct_ingredient_measures(parts, qualifier, ctx),
        }
    }

    /// The row's own-amount trio (the old `getIngredientMeasures`): sub-recipe
    /// rows roll up their own totals scaled by yield; ingredient rows convert
    /// through their product mappings.
    fn own_trio(
        &self,
        p: &Planned<'_, 'a>,
        visited: &mut HashSet<String>,
        taint: &mut bool,
        decisions: &WRecipeDecisions,
    ) -> TrioWithMissing {
        let measures = &p.measures;
        if measures.is_empty() {
            let trio = Trio::all_err(format!("ingredient {} has no amounts", p.row.id));
            return TrioWithMissing {
                trio,
                missing: WRowMissing {
                    price: true,
                    weight: true,
                    nutrients: true,
                },
                missing_nutrient_codes: self
                    .targets
                    .iter()
                    .map(|target| target.code.clone())
                    .collect(),
            };
        }
        let qualifier = p.resolved.effective_density_qualifier();
        let parts: Vec<&[Measure]> = std::iter::once(measures.as_slice())
            .chain(p.extra_measures.iter().map(std::slice::from_ref))
            .collect();
        let (trio, propagated, propagated_nutrient_codes) = match p.resolved.kind {
            WRowKind::Recipe => {
                let allow_batch_without_yield = has_positive_batch_measure(measures);
                match self.sub_recipe_pairs(
                    &p.resolved.target_id,
                    allow_batch_without_yield,
                    visited,
                    taint,
                    &p.line_path,
                    decisions,
                ) {
                    Some(sub) => {
                        let graph = make_graph(&sub.pairs);
                        let mut trio = self.sub_recipe_measures(&parts, qualifier, &sub, &graph);
                        if trio.gram.is_err()
                            && let Some((w_lo, w_hi)) = sub.fallback_batch_weight
                            && let Some(batch_res) = sum_parts(parts.iter().map(|amounts| {
                                resolve_on_graph(
                                    amounts,
                                    qualifier,
                                    &graph,
                                    MeasureKind::Other(FULL_RECIPE_UNIT.to_string()),
                                )
                                .map(MeasureVal::from)
                            }))
                        {
                            let b_lo = batch_res.value;
                            let b_hi = batch_res.upper;
                            let lo = b_lo * w_lo;
                            if lo.is_finite() {
                                let hi = match (b_hi, w_hi) {
                                    (Some(bh), Some(wh)) => Some(bh * wh),
                                    (Some(bh), None) => Some(bh * w_lo),
                                    (None, Some(wh)) => Some(b_lo * wh),
                                    (None, None) => None,
                                }
                                .filter(|u| u.is_finite() && *u > lo);
                                let mut steps = batch_res.steps;
                                steps.push(ConversionStep {
                                    from_unit: Unit::Other(FULL_RECIPE_UNIT.to_string()),
                                    to_unit: Unit::Gram,
                                    factor: w_lo,
                                });
                                trio.gram = Ok(MeasureVal {
                                    value: lo,
                                    unit: "g".to_string(),
                                    upper: hi,
                                    steps,
                                    sibling_steps: batch_res.sibling_steps,
                                    alternatives: AlternativeEvidence::default(),
                                });
                                trio.used_raw_weight_fallback = true;
                            }
                        }
                        (trio, sub.missing, sub.missing_nutrient_codes)
                    }
                    None => (
                        Trio::all_err(format!(
                            "sub-recipe {} could not be costed",
                            p.resolved.target_id
                        )),
                        WRowMissing {
                            price: true,
                            weight: true,
                            nutrients: true,
                        },
                        self.targets
                            .iter()
                            .map(|target| target.code.clone())
                            .collect(),
                    ),
                }
            }
            WRowKind::Ingredient => {
                let trio = self.ingredient_measures(&parts, qualifier, self.line_ctx(p));
                (trio, WRowMissing::default(), HashSet::new())
            }
        };
        let direct = trio_missing(&trio);
        let mut missing_nutrient_codes = self.missing_nutrient_codes(&trio.nutrients);
        missing_nutrient_codes.extend(propagated_nutrient_codes);
        TrioWithMissing {
            trio,
            missing: WRowMissing {
                price: direct.price || propagated.price,
                weight: direct.weight || propagated.weight,
                nutrients: direct.nutrients || propagated.nutrients,
            },
            missing_nutrient_codes,
        }
    }

    /// A sub-recipe's computed totals expressed as yield-relative mappings
    /// ("1 batch = $C = W g = N g protein = M kcal") — feeding the parent's
    /// amount through them yields the yield-scaled contribution. None when the
    /// sub-recipe wasn't provided, has no yield, or a cycle was detected
    /// (which also taints the enclosing computation against memoization).
    fn sub_recipe_pairs(
        &self,
        sub_id: &str,
        allow_batch_without_yield: bool,
        visited: &mut HashSet<String>,
        taint: &mut bool,
        line_path: &str,
        decisions: &WRecipeDecisions,
    ) -> Option<SubRecipePairs> {
        if visited.contains(sub_id) {
            // Cycle guard. The enclosing result now depends on the visited
            // set, not just recipe ids — never cache it.
            *taint = true;
            return None;
        }
        let sub = self.recipe(sub_id)?;
        let declared_yields = usable_yield_measures(sub);
        if declared_yields.is_empty() && !allow_batch_without_yield {
            return None;
        }

        // Bypass sub_totals cache whenever decisions exist under this path
        // prefix so sibling occurrences with differing overrides never poison
        // each other. Keep O(1) caching when no scoped decisions apply.
        let scoped = has_scoped_decisions(decisions, line_path);
        let cached = if scoped {
            None
        } else {
            self.sub_totals.borrow().get(sub_id).cloned()
        };
        let totals = match cached {
            Some(t) => t,
            None => {
                visited.insert(sub_id.to_string());
                let mut visited = std::mem::DropGuard::new(visited, |v| {
                    v.remove(sub_id);
                });
                let mut sub_taint = false;
                let out = self.cost_recipe_inner(
                    sub,
                    &mut visited,
                    false,
                    &mut sub_taint,
                    line_path,
                    decisions,
                );
                let price_has_known = matches!(
                    out.estimates.cost,
                    WMeasureEstimate::Complete { .. } | WMeasureEstimate::Partial { .. }
                );
                let supplements = out
                    .estimates
                    .nutrition
                    .iter()
                    .filter(|entry| !entry.estimate.supplements().is_empty())
                    .map(|entry| (entry.code.clone(), entry.estimate.supplements().to_vec()))
                    .collect();
                let inferred_nutrient_codes = out
                    .estimates
                    .nutrition
                    .iter()
                    .filter(|entry| entry.estimate.inferred_zero_count() > 0)
                    .map(|entry| entry.code.clone())
                    .collect();
                let opted_out_nutrient_codes = out
                    .estimates
                    .nutrition
                    .iter()
                    .filter(|entry| {
                        matches!(
                            entry.estimate,
                            WMeasureEstimate::Unavailable {
                                reason: WUnavailableReason::NotApplicable,
                                ..
                            }
                        )
                    })
                    .map(|entry| entry.code.clone())
                    .collect();
                let coverage: HashMap<&str, &WEstimateCoverage> = out
                    .estimates
                    .nutrition
                    .iter()
                    .filter_map(|entry| match &entry.estimate {
                        WMeasureEstimate::Complete { coverage, .. }
                        | WMeasureEstimate::Partial { coverage, .. }
                        | WMeasureEstimate::Unavailable {
                            coverage: Some(coverage),
                            ..
                        } => Some((entry.code.as_str(), coverage)),
                        _ => None,
                    })
                    .collect();
                let nutrients: Vec<_> = out
                    .nutrients
                    .iter()
                    .map(|n| {
                        let mut alternatives = coverage
                            .get(n.code.as_str())
                            .map_or_default(|coverage| coverage.alternatives());
                        alternatives.mean =
                            contributed_mean(n.value, n.upper_value, alternatives.mean);
                        NutrientVal {
                            code: n.code.clone(),
                            lower: n.value,
                            upper: n.upper_value,
                            alternatives,
                        }
                    })
                    .collect();
                let unresolved_alternatives = coverage
                    .iter()
                    .filter(|(code, coverage)| {
                        coverage.alternatives_total.is_some()
                            && !nutrients.iter().any(|n| n.code == **code)
                    })
                    .map(|(code, coverage)| ((*code).to_string(), coverage.alternatives()))
                    .collect();
                let t = SubTotals {
                    supplements,
                    inferred_nutrient_codes,
                    opted_out_nutrient_codes,
                    price: out.price,
                    price_upper: out.price_upper,
                    price_has_known,
                    weight: out.weight,
                    weight_upper: out.weight_upper,
                    nutrients,
                    unresolved_alternatives,
                    missing: WRowMissing {
                        price: !out.missing_by_type.price.is_empty(),
                        weight: !out.missing_by_type.weight.is_empty(),
                        nutrients: !out.missing_by_type.nutrients.is_empty(),
                    },
                    missing_nutrient_codes: self
                        .targets
                        .iter()
                        .filter(|target| {
                            out.estimates
                                .nutrition
                                .iter()
                                .find(|entry| entry.code == target.code)
                                .is_none_or(|entry| {
                                    matches!(
                                        entry.estimate,
                                        WMeasureEstimate::Partial { .. }
                                            | WMeasureEstimate::Pending { .. }
                                            | WMeasureEstimate::Unavailable {
                                                reason: WUnavailableReason::NoData
                                                    | WUnavailableReason::YieldMissing
                                                    | WUnavailableReason::Empty,
                                                ..
                                            }
                                    )
                                })
                        })
                        .map(|target| target.code.clone())
                        .collect(),
                };
                if sub_taint {
                    *taint = true;
                } else if !scoped {
                    self.sub_totals
                        .borrow_mut()
                        .insert(sub_id.to_string(), t.clone());
                }
                t
            }
        };

        let batch_anchor = Measure::new(FULL_RECIPE_UNIT, 1.0);
        let has_weight_yield = declared_yields
            .iter()
            .any(|y| matches!(y.kind(), MeasureKind::Weight));
        let mut pairs = yield_mappings(&declared_yields);
        if totals.price_has_known {
            pairs.push((
                batch_anchor.clone(),
                measure_with_optional_upper("dollar", totals.price, totals.price_upper),
            ));
        }
        let fallback_batch_weight = (totals.weight > 0.0 && !has_weight_yield)
            .then_some((totals.weight, totals.weight_upper));
        // One mapping per nutrient present in the sub totals, in target order
        // (the kcal target's unit is "kcal", matching the calories path). A
        // ranged sub total makes the edge a range, which the parent conversion
        // scales and propagates.
        for t in &self.targets {
            if let Some(n) = totals.nutrients.iter().find(|n| n.code == t.code) {
                pairs.push((
                    batch_anchor.clone(),
                    measure_with_optional_upper(&t.unit, n.lower, n.upper),
                ));
            }
        }
        Some(SubRecipePairs {
            nutrients: totals.nutrients,
            unresolved_alternatives: totals.unresolved_alternatives,
            supplements: totals.supplements,
            inferred_nutrient_codes: totals.inferred_nutrient_codes,
            opted_out_nutrient_codes: totals.opted_out_nutrient_codes,
            pairs,
            fallback_batch_weight,
            missing: totals.missing,
            missing_nutrient_codes: totals.missing_nutrient_codes,
        })
    }

    /// Measures for an estimated gram weight, converted through the
    /// ingredient's own mappings — calories, sodium, and (tiny) cost all come
    /// from the linked food with no hardcoded per-food constants. Errors when
    /// there's no estimable basis (renders as "—").
    fn estimated_trio(&self, grams: f64, p: &Planned<'_, 'a>) -> Trio {
        if p.resolved.kind != WRowKind::Ingredient || !grams.is_finite() || grams <= 0.0 {
            return Trio::all_err("no basis for estimate");
        }
        let amounts = [Measure::new("g", grams)];
        self.ingredient_measures(&[&amounts], None, self.line_ctx(p))
    }

    /// Resolve a row's three measures per its plan. Returns the resolved trio
    /// plus the own trio when it was computed (own-gram feeds baker %).
    fn resolve_row(
        &self,
        p: &Planned<'_, 'a>,
        basis_grams: f64,
        visited: &mut HashSet<String>,
        taint: &mut bool,
        decisions: &WRecipeDecisions,
    ) -> (Trio, Option<Trio>, WRowMissing, HashSet<String>) {
        use ComponentSource::{BasisFraction, FlatGrams, Missing, OwnFraction, OwnFull};

        struct SourceCache<'s, 'a, 'p, 'v, 't, 'd> {
            engine: &'s Engine<'a>,
            p: &'p Planned<'p, 'a>,
            basis_grams: f64,
            visited: &'v mut HashSet<String>,
            taint: &'t mut bool,
            decisions: &'d WRecipeDecisions,
            own: Option<TrioWithMissing>,
            // One estimate trio per distinct gram value (in practice: one). Keyed by
            // the f64's bit pattern: lookups re-derive the grams from the same
            // expression, so bitwise equality is exact.
            est: HashMap<u64, Trio>,
        }

        impl<'a> SourceCache<'_, 'a, '_, '_, '_, '_> {
            fn resolve<R>(
                &mut self,
                source: ComponentSource,
                map: impl FnOnce(&Trio, Option<f64>) -> R,
            ) -> Option<R> {
                match source {
                    OwnFull => {
                        let o = self.own.get_or_insert_with(|| {
                            self.engine
                                .own_trio(self.p, self.visited, self.taint, self.decisions)
                        });
                        Some(map(&o.trio, None))
                    }
                    OwnFraction { fraction } => {
                        let o = self.own.get_or_insert_with(|| {
                            self.engine
                                .own_trio(self.p, self.visited, self.taint, self.decisions)
                        });
                        Some(map(&o.trio, Some(fraction)))
                    }
                    BasisFraction { fraction } => {
                        let grams = fraction * self.basis_grams;
                        let t = self
                            .est
                            .entry(grams.to_bits())
                            .or_insert_with(|| self.engine.estimated_trio(grams, self.p));
                        Some(map(t, None))
                    }
                    FlatGrams { grams } => {
                        let t = self
                            .est
                            .entry(grams.to_bits())
                            .or_insert_with(|| self.engine.estimated_trio(grams, self.p));
                        Some(map(t, None))
                    }
                    Missing => None,
                }
            }
        }

        let plan = &p.plan;
        let mut cache = SourceCache {
            engine: self,
            p,
            basis_grams,
            visited,
            taint,
            decisions,
            own: None,
            est: HashMap::new(),
        };
        let missing_err = || format!("ingredient {} has no amounts", p.row.id);
        let scale_or_clone = |measure: &MeasureRes, fraction: Option<f64>| match fraction {
            Some(fraction) => scale_measure(measure, fraction),
            None => measure.clone(),
        };
        let price = cache
            .resolve(plan.cost, |t, f| scale_or_clone(&t.price, f))
            .unwrap_or_else(|| Err(missing_err()));
        let gram = cache
            .resolve(plan.weight, |t, f| scale_or_clone(&t.gram, f))
            .unwrap_or_else(|| Err(missing_err()));
        let (
            calorie_steps,
            unresolved_alternatives,
            energy_density,
            supplements,
            inferred_nutrient_codes,
            opted_out_nutrient_codes,
            nutrients,
        ) = cache
            .resolve(plan.nutrients, |t, f| {
                (
                    t.calorie_steps.as_ref().map(|steps| match f {
                        Some(fraction) => scaled_steps(steps, "kcal", fraction),
                        None => steps.clone(),
                    }),
                    t.unresolved_alternatives.clone(),
                    t.energy_density,
                    t.supplements.clone(),
                    t.inferred_nutrient_codes.clone(),
                    t.opted_out_nutrient_codes.clone(),
                    match f {
                        Some(fraction) => scale_nutrients(&t.nutrients, fraction),
                        None => t.nutrients.clone(),
                    },
                )
            })
            .unwrap_or_else(|| {
                (
                    None,
                    Default::default(),
                    None,
                    Default::default(),
                    Default::default(),
                    Default::default(),
                    Err(missing_err()),
                )
            });

        let own = cache.own;
        let mut trio = Trio {
            calorie_steps,
            unresolved_alternatives,
            energy_density,
            supplements,
            inferred_nutrient_codes,
            opted_out_nutrient_codes,
            price,
            gram,
            nutrients,
            used_raw_weight_fallback: own
                .as_ref()
                .is_some_and(|o| o.trio.used_raw_weight_fallback),
        };
        if p.resolved.kind == WRowKind::Ingredient {
            trio.opted_out_nutrient_codes
                .extend(self.line_ctx(p).opted_out_nutrient_codes.iter().cloned());
        }
        let own_missing = own.as_ref().map_or_default(|o| o.missing);
        let own_missing_nutrient_codes = own
            .as_ref()
            .map_or_default(|o| o.missing_nutrient_codes.clone());
        let uses_own = |source: ComponentSource| {
            matches!(
                source,
                ComponentSource::OwnFull | ComponentSource::OwnFraction { .. }
            )
        };
        let missing = WRowMissing {
            price: measure_is_missing(&trio.price) || (uses_own(plan.cost) && own_missing.price),
            weight: measure_is_missing(&trio.gram) || (uses_own(plan.weight) && own_missing.weight),
            nutrients: trio.nutrients.is_err()
                || (uses_own(plan.nutrients) && own_missing.nutrients),
        };
        let mut missing_nutrient_codes = self.missing_nutrient_codes(&trio.nutrients);
        if uses_own(plan.nutrients) {
            missing_nutrient_codes.extend(own_missing_nutrient_codes);
        }
        (trio, own.map(|o| o.trio), missing, missing_nutrient_codes)
    }

    /// Two-pass totals for one recipe (the old `calculateTotals`): pass 1
    /// resolves own-amount rows and accumulates the basis weight from own-full
    /// rows only — a deferred row (incl. a MEASURED frying medium, whose
    /// written amount is the pot volume) never feeds the basis, so pass 2 is
    /// order-independent.
    #[cfg(test)]
    pub fn cost_recipe(&self, recipe: &WRecipe, explain: bool) -> WRecipeCosting {
        self.cost_recipe_with_decisions(recipe, explain, &WRecipeDecisions::new())
    }

    pub fn cost_recipe_with_decisions(
        &self,
        recipe: &WRecipe,
        explain: bool,
        decisions: &WRecipeDecisions,
    ) -> WRecipeCosting {
        let mut taint = false;
        let mut visited = HashSet::from([recipe.id.clone()]);
        self.cost_recipe_inner(recipe, &mut visited, explain, &mut taint, "", decisions)
    }

    /// `cost_recipe` with cycle-taint propagation (`taint` flips to true when
    /// any descendant lookup hit the cycle guard — see `sub_totals`).
    fn cost_recipe_inner(
        &self,
        recipe: &WRecipe,
        visited: &mut HashSet<String>,
        explain: bool,
        taint: &mut bool,
        path_prefix: &str,
        decisions: &WRecipeDecisions,
    ) -> WRecipeCosting {
        let planned = self.classify_planned_rows(recipe, path_prefix, decisions);

        let mut total_price = RangeAcc::default();
        let mut total_weight = RangeAcc::default();
        // Per nutrient, in first-appearance order: the upper sum adds (upper ?? lower)
        // so a partially-ranged recipe gives [Σlower, Σupper]; `any_upper` marks
        // whether any contributor was ranged (else the upper is dropped on output).
        let mut total_nutrients: Vec<(String, RangeAcc)> = Vec::new();
        let mut missing = WMissingByType {
            price: Vec::new(),
            weight: Vec::new(),
            nutrients: Vec::new(),
        };

        // Collect a trio into the running totals, routing failures to
        // missingByType (display names, in resolution order).
        // `resolve_row` already marks failed, non-finite, and propagated-partial
        // measures in `missing_flags`, so finite partial values still accumulate
        // while `missing` records each flagged row once.
        let mut fold = |trio: &Trio, missing_flags: WRowMissing, name: &str| {
            if let Ok(v) = &trio.price
                && v.value.is_finite()
            {
                total_price.add(v.value, v.upper);
            }
            if missing_flags.price {
                missing.price.push(name.to_string());
            }

            if let Ok(v) = &trio.gram
                && v.value.is_finite()
            {
                total_weight.add(v.value, v.upper);
            }
            if missing_flags.weight {
                missing.weight.push(name.to_string());
            }

            if let Ok(entries) = &trio.nutrients {
                for entry in entries {
                    let Some(lo) = finite(entry.lower) else {
                        continue;
                    };
                    match total_nutrients.iter_mut().find(|(c, _)| c == &entry.code) {
                        Some((_, acc)) => acc.add(lo, entry.upper),
                        None => {
                            let mut acc = RangeAcc::default();
                            acc.add(lo, entry.upper);
                            total_nutrients.push((entry.code.clone(), acc));
                        }
                    }
                }
            }
            if missing_flags.nutrients {
                missing.nutrients.push(name.to_string());
            }
        };

        /// (resolved trio, own trio if computed, basis the row drew from).
        type RowOutcome = (
            Trio,
            Option<Trio>,
            Option<f64>,
            WRowMissing,
            HashSet<String>,
        );
        let n = planned.len();
        let mut outcomes: Vec<Option<RowOutcome>> = (0..n).map(|_| None).collect();

        // Pass 1: rows whose measures resolve from their own amounts.
        let mut basis_grams = 0.0_f64;
        let mut section_basis_grams: HashMap<Option<&str>, f64> = HashMap::new();
        let distinct_sections: HashSet<Option<&str>> = planned
            .iter()
            .filter(|p| !p.resolved.excluded)
            .map(|p| p.row.section_name.as_deref())
            .collect();
        let has_multiple_sections = distinct_sections.len() > 1;
        let mut deferred: Vec<usize> = Vec::new();
        for (idx, p) in planned.iter().enumerate() {
            if p.resolved.excluded {
                continue;
            }
            if p.plan.is_deferred() {
                deferred.push(idx);
                continue;
            }
            let (trio, own, missing_flags, missing_nutrient_codes) =
                self.resolve_row(p, 0.0, visited, taint, decisions);
            fold(&trio, missing_flags, &p.resolved.name);
            if p.plan.contributes_to_basis()
                && let Ok(g) = &trio.gram
            {
                basis_grams += g.value;
                *section_basis_grams
                    .entry(p.row.section_name.as_deref())
                    .or_insert(0.0) += g.value;
            }
            outcomes[idx] = Some((trio, own, None, missing_flags, missing_nutrient_codes));
        }

        // Pass 2: basis-dependent and flat estimates, now that the basis is known.
        // Frying medium and dredging scope to their enclosing section in
        // multi-section recipes (when that section has own-full mass) so
        // sibling sauces/broths do not inflate absorbed oil or coating.
        for idx in deferred {
            let p = &planned[idx];
            let effective_basis = if has_multiple_sections
                && matches!(
                    p.usage,
                    IngredientUsage::FryingMedium | IngredientUsage::Dredging
                ) {
                let sec = section_basis_grams
                    .get(&p.row.section_name.as_deref())
                    .copied()
                    .unwrap_or(0.0);
                if sec > 0.0 { sec } else { basis_grams }
            } else {
                basis_grams
            };
            let (trio, own, missing_flags, missing_nutrient_codes) =
                self.resolve_row(p, effective_basis, visited, taint, decisions);
            fold(&trio, missing_flags, &p.resolved.name);
            outcomes[idx] = Some((
                trio,
                own,
                Some(effective_basis),
                missing_flags,
                missing_nutrient_codes,
            ));
        }

        let nutrient_coverage = self
            .targets
            .iter()
            .map(|target| WNutrientCoverage {
                code: target.code.clone(),
                covered: u32::try_from(
                    outcomes
                        .iter()
                        .filter(|outcome| {
                            outcome.as_ref().is_some_and(
                                |(trio, _, _, _, missing_nutrient_codes)| {
                                    !missing_nutrient_codes.contains(&target.code)
                                        && matches!(&trio.nutrients, Ok(entries) if entries.iter().any(|entry| {
                                            entry.code == target.code && entry.lower.is_finite()
                                        }))
                                },
                            )
                        })
                        .count(),
                )
                .unwrap_or(u32::MAX),
            })
            .collect();

        // Per-row output, in input order. own_gram (pre-estimate) feeds baker %.
        let mut own_grams: Vec<Option<f64>> = Vec::with_capacity(n);
        let mut flour_grams = 0.0_f64;
        let mut rows_out: Vec<WRowResult> = Vec::with_capacity(n);
        let mut cost_estimates = Vec::with_capacity(n);
        let mut nutrient_estimates = self
            .targets
            .iter()
            .map(|target| (target.code.clone(), Vec::with_capacity(n)))
            .collect::<Vec<_>>();
        let mut active_count = 0usize;
        for (idx, p) in planned.iter().enumerate() {
            if p.resolved.excluded {
                own_grams.push(None);
                rows_out.push(WRowResult {
                    id: p.row.id.clone(),
                    name: p.resolved.name.clone(),
                    section_name: p.row.section_name.clone(),
                    kind: p.resolved.kind,
                    usage: p.usage,
                    measured: !p.measures.is_empty(),
                    plan: p.plan,
                    basis_grams: None,
                    price: WMeasureResult::err("excluded"),
                    gram: WMeasureResult::err("excluded"),
                    nutrients: WNutrientsResult::err("excluded"),
                    nutrition: Vec::new(),
                    missing: WRowMissing::default(),
                    own_gram: None,
                    estimated: false,
                    is_flour: false,
                    paths: None,
                    excluded: true,
                    active_option_index: p.resolved.active_option_index,
                    effective_target_id: p.resolved.target_id.clone(),
                    warnings: Vec::new(),
                });
                continue;
            }
            active_count += 1;
            // Every active row is filled by pass 1 (non-deferred) or pass 2 (deferred),
            // so this is always Some. Degrade an unfilled row to an error outcome
            // rather than panic — keeps own_grams / rows_out index-aligned.
            let (trio, own, basis, missing_flags, missing_nutrient_codes) =
                outcomes[idx].take().unwrap_or_else(|| {
                    (
                        Trio::all_err(format!("internal: row {idx} not resolved")),
                        None,
                        None,
                        WRowMissing {
                            price: true,
                            weight: true,
                            nutrients: true,
                        },
                        self.targets
                            .iter()
                            .map(|target| target.code.clone())
                            .collect(),
                    )
                });
            let yield_status = self.subrecipe_yield_status(p);
            let unavailable_reason = if yield_status != SubrecipeYieldStatus::Compatible {
                WUnavailableReason::YieldMissing
            } else {
                WUnavailableReason::NoData
            };
            cost_estimates.push(self.estimate_for_measure(
                &trio.price,
                missing_flags.price,
                unavailable_reason,
            ));
            let row_nutrition = self.nutrition_estimates_for_row(
                &trio,
                &missing_nutrient_codes,
                unavailable_reason,
            );
            for entry in &row_nutrition {
                if let Some((_, estimates)) = nutrient_estimates
                    .iter_mut()
                    .find(|(code, _)| code == &entry.code)
                {
                    estimates.push(entry.estimate.clone());
                }
            }
            let own_gram = own
                .as_ref()
                .and_then(|o| o.gram.as_ref().ok().map(|g| g.value));
            if p.is_flour
                && let Some(g) = own_gram
            {
                flour_grams += g;
            }
            own_grams.push(own_gram);

            rows_out.push(WRowResult {
                id: p.row.id.clone(),
                name: p.resolved.name.clone(),
                section_name: p.row.section_name.clone(),
                kind: p.resolved.kind,
                usage: p.usage,
                measured: !p.measures.is_empty(),
                plan: p.plan,
                basis_grams: basis,
                price: to_measure_result(&trio.price),
                gram: to_measure_result(&trio.gram),
                nutrients: to_nutrients_result(&trio.nutrients),
                nutrition: row_nutrition,
                missing: missing_flags,
                own_gram,
                estimated: p.plan.is_estimated(),
                is_flour: p.is_flour,
                paths: if explain
                    && p.resolved.kind == WRowKind::Ingredient
                    && {
                        let ctx = self.line_ctx(p);
                        ctx.has_conversions()
                            || self.source_ctx(ctx).is_some_and(|s| s.has_conversions())
                    }
                    && (!p.measures.is_empty() || p.plan.is_estimated())
                {
                    let path = |steps: &[ConversionStep]| {
                        steps.iter().cloned().map(WConversionStep::from).collect()
                    };
                    Some(WRowPaths {
                        money: trio.price.as_ref().ok().map(|value| path(&value.steps)),
                        weight: trio.gram.as_ref().ok().map(|value| path(&value.steps)),
                        calories: trio.calorie_steps.as_deref().map(path),
                    })
                } else {
                    None
                },
                excluded: false,
                active_option_index: p.resolved.active_option_index,
                effective_target_id: p.resolved.target_id.clone(),
                warnings: self.warnings_for_row(p, &trio, yield_status),
            });
        }

        // Baker's percentage: own grams ÷ total flour grams (flour = 100%).
        let baker_percentages = planned
            .iter()
            .zip(&own_grams)
            .map(|(p, og)| WBakerPct {
                row_id: p.row.id.clone(),
                pct: match (flour_grams > 0.0, og) {
                    (true, Some(g)) => Some(g / flour_grams * 100.0),
                    _ => None,
                },
            })
            .collect();

        let estimates = WNutritionTotals {
            cost: aggregate_estimates_impl(&cost_estimates),
            nutrition: nutrient_estimates
                .into_iter()
                .map(|(code, entries)| WNamedEstimate {
                    code,
                    estimate: aggregate_estimates_impl(&entries),
                })
                .collect(),
        };

        WRecipeCosting {
            recipe_id: recipe.id.clone(),
            price: total_price.lo,
            price_upper: total_price.upper(),
            weight: total_weight.lo,
            weight_upper: total_weight.upper(),
            nutrients: total_nutrients
                .into_iter()
                .map(|(code, acc)| WNutrientAmount {
                    code,
                    value: acc.lo,
                    upper_value: acc.upper(),
                })
                .collect(),
            nutrient_coverage,
            total_ingredients: u32::try_from(active_count).unwrap_or(u32::MAX),
            estimates,
            missing_by_type: missing,
            rows: rows_out,
            baker_percentages,
        }
    }
}

/// Direct one-amount resolution through the same ingredient context as recipe
/// rows. Meal food entries are not recipes: this seam deliberately bypasses
/// row classification and the consumption model while sharing per-product
/// evaluation, nutrient evidence, and cheapest-price selection.
pub(crate) fn resolve_mapped_food(
    amount: &WAmount,
    products: &[WProductInput],
    nutrient_targets: &[WNutrientTarget],
    nutrient_opt_out_codes: &[String],
    derived_from: Option<&WFoodDerivedFrom>,
) -> (WNutritionTotals, WMeasureEstimate) {
    let mut ingredients = HashMap::new();
    let mut ctx = IngredientCtx::new(products);
    ctx.opted_out_nutrient_codes
        .extend(nutrient_opt_out_codes.iter().cloned());
    if let Some(df) = derived_from {
        let mut src_ctx = IngredientCtx::new(&df.source_products);
        src_ctx
            .opted_out_nutrient_codes
            .extend(df.source_nutrient_opt_out_codes.iter().cloned());
        ingredients.insert("__derived_source__", src_ctx);
        ctx.derived_from = Some(WDerivedFrom {
            source_ingredient_id: "__derived_source__".to_string(),
            yield_factor: df.yield_factor,
            nutrition_mode: df.nutrition_mode,
        });
    }
    let engine = Engine {
        recipes: HashMap::new(),
        ingredients,
        targets: targets_from(nutrient_targets),
        empty_ctx: IngredientCtx::new(&[]),
        sub_totals: RefCell::new(HashMap::new()),
    };
    let amounts = [amount.to_measure()];
    let trio = engine.ingredient_measures(&[&amounts], None, &ctx);
    let missing_nutrient_codes = engine.missing_nutrient_codes(&trio.nutrients);
    let totals = WNutritionTotals {
        cost: engine.estimate_for_measure(
            &trio.price,
            measure_is_missing(&trio.price),
            WUnavailableReason::NoData,
        ),
        nutrition: engine.nutrition_estimates_for_row(
            &trio,
            &missing_nutrient_codes,
            WUnavailableReason::NoData,
        ),
    };
    let weight = engine.estimate_for_measure(
        &trio.gram,
        measure_is_missing(&trio.gram),
        WUnavailableReason::NoData,
    );
    (totals, weight)
}

#[cfg(test)]
mod tests {
    use std::assert_matches;

    use super::*;
    use crate::WCostingIngredient;

    fn product(id: &str, price: Option<f64>) -> WProductInput {
        WProductInput {
            id: id.to_string(),
            price,
            ..Default::default()
        }
    }

    fn input_with(ingredients: Vec<WCostingIngredient>) -> WCostingInput {
        WCostingInput {
            ingredients,
            ..Default::default()
        }
    }

    #[test]
    fn multi_priced_ingredients_select_the_cheapest_price() {
        let input = input_with(vec![WCostingIngredient {
            nutrient_opt_out_codes: vec![],
            derived_from: None,
            id: "ingredient".to_string(),
            products: vec![product("premium", Some(5.0)), product("value", Some(2.0))],
        }]);
        let engine = Engine::new(&input);
        let ctx = engine.ctx_for("ingredient");
        let amounts = [Measure::new("each", 3.0)];
        let price = ctx
            .alternatives
            .cheapest_money(&[&amounts], None)
            .expect("priced each amount");
        assert_eq!(price[0].measure.value(), 6.0);
    }

    #[test]
    fn is_flour_excludes_cauliflower_and_ciabatta_and_includes_v2_flours() {
        assert!(!is_flour("cauliflower"));
        assert!(!is_flour("Roasted Cauliflower"));
        assert!(!is_flour("ciabatta"));
        assert!(is_flour("all-purpose flour"));
        assert!(is_flour("semolina"));
        assert!(is_flour("atta"));
        assert!(is_flour("chakki atta"));
        assert!(is_flour("masa harina"));
        assert!(is_flour("farina"));
    }

    #[test]
    fn typed_quantity_per_unit_container_multiplies_in_costing() {
        // "2 (14.5 oz) cans" -> 29 oz = ~822.136 g, priced at $1 per 100 g -> ~$8.22
        let parsed = crate::parse_ingredient("2 (14.5 oz) cans diced tomatoes");
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [{
                "id": "tomatoes",
                "products": [{
                    "id": "prod-tomato",
                    "price": null,
                    "measured_prices": [],
                    "food": null,
                    "unit_mappings": [
                        {"a": {"value": 100, "unit": "g"}, "b": {"value": 1.0, "unit": "dollar"}},
                        {"a": {"value": 100, "unit": "g"}, "b": {"value": 25.0, "unit": "kcal"}}
                    ]
                }]
            }],
            "recipes": [{
                "id": "root",
                "rows": [{
                    "id": "r1",
                    "kind": "ingredient",
                    "target_id": "tomatoes",
                    "name": "diced tomatoes",
                    "quantity": parsed.quantity
                }]
            }]
        }))
        .unwrap();
        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("root").unwrap(), false);
        let expected_g = 29.0 * 28.349523125;
        assert!(
            (result.weight - expected_g).abs() < 1.0,
            "expected ~{expected_g} g, got {}",
            result.weight
        );
        assert!(
            (result.price - expected_g / 100.0).abs() < 0.05,
            "expected ~{}, got {}",
            expected_g / 100.0,
            result.price
        );
    }

    #[test]
    fn qualifier_aware_usda_portion_matching_in_costing() {
        // Food has both bare cup (122 g) and cup chopped (128 g).
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [],
            "ingredients": [{
                "id": "carrot",
                "products": [{
                    "id": "prod-carrot",
                    "price": null,
                    "measured_prices": [],
                    "unit_mappings": [],
                    "food": {
                        "fdc_id": 170393,
                        "portions": [
                            {"amount": 1, "modifier": "cup", "gram_weight": 122},
                            {"amount": 1, "modifier": "cup, chopped", "gram_weight": 128}
                        ],
                        "serving": null,
                        "nutrients_per_100": []
                    }
                }]
            }],
            "recipes": [{
                "id": "root",
                "rows": [{
                    "id": "r1",
                    "kind": "ingredient",
                    "target_id": "carrot",
                    "name": "carrots",
                    "amounts": [{"value": 1, "unit": "cup"}],
                    "density_qualifier": "chopped"
                }]
            }]
        }))
        .unwrap();
        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("root").unwrap(), false);
        assert!(
            (result.weight - 128.0).abs() < 0.5,
            "expected chopped 128 g, got {}",
            result.weight
        );
    }

    #[test]
    fn sub_recipe_batch_unit_and_multi_equivalent_yield_in_costing() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["parent-batch", "parent-weight"],
            "explain": false,
            "nutrient_targets": [],
            "ingredients": [{
                "id": "flour",
                "products": [{
                    "id": "p1",
                    "price": null,
                    "measured_prices": [],
                    "food": null,
                    "unit_mappings": [
                        {"a": {"value": 100, "unit": "g"}, "b": {"value": 2.0, "unit": "dollar"}}
                    ]
                }]
            }],
            "recipes": [
                {
                    "id": "sauce",
                    "recipe_yield": {"value": 2, "unit": "cup"},
                    "recipe_yield_equivalents": [{"value": 480, "unit": "g"}],
                    "rows": [
                        {"id": "s1", "kind": "ingredient", "target_id": "flour", "name": "flour", "amounts": [{"value": 500, "unit": "g"}]}
                    ]
                },
                {
                    "id": "parent-batch",
                    "rows": [
                        {"id": "p1", "kind": "recipe", "target_id": "sauce", "name": "sauce", "amounts": [{"value": 1, "unit": "batch"}]}
                    ]
                },
                {
                    "id": "parent-weight",
                    "rows": [
                        {"id": "p2", "kind": "recipe", "target_id": "sauce", "name": "sauce", "amounts": [{"value": 240, "unit": "g"}]}
                    ]
                }
            ]
        }))
        .unwrap();
        let engine = Engine::new(&input);
        let batch_res = engine.cost_recipe(engine.recipe("parent-batch").unwrap(), false);
        assert!(
            (batch_res.price - 10.0).abs() < 1e-3,
            "1 batch = full $10, got {}",
            batch_res.price
        );
        let weight_res = engine.cost_recipe(engine.recipe("parent-weight").unwrap(), false);
        assert!(
            (weight_res.price - 5.0).abs() < 1e-3,
            "240 g of 480 g equivalent yield = $5, got {}",
            weight_res.price
        );
    }

    #[test]
    fn whole_carrot_never_prices_as_retail_bag_in_costing() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [],
            "ingredients": [{
                "id": "carrot",
                "products": [{
                    "id": "bag-of-carrots",
                    "price": 3.99,
                    "measured_prices": [],
                    "food": null,
                    "unit_mappings": [
                        {"a": {"value": 1, "unit": "each"}, "b": {"value": 2, "unit": "lb"}}
                    ]
                }]
            }],
            "recipes": [{
                "id": "root",
                "rows": [{
                    "id": "r1",
                    "kind": "ingredient",
                    "target_id": "carrot",
                    "name": "carrots",
                    "amounts": [{"value": 2, "unit": "whole"}]
                }]
            }]
        }))
        .unwrap();
        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("root").unwrap(), false);
        assert_eq!(result.price, 0.0);
        assert_eq!(result.missing_by_type.price, vec!["carrots"]);
    }

    #[test]
    fn single_loose_each_produce_prices_and_weighs_whole_count() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [{ "code": "208", "unit": "kcal" }],
            "ingredients": [{
                "id": "onion",
                "products": [{
                    "id": "loose-onion",
                    "name": "Synthetic Yellow Onion, 1 Each",
                    "price": 0.99,
                    "measured_prices": [],
                    "food": {
                        "fdc_id": 170000,
                        "portions": [
                            { "amount": 1.0, "modifier": "medium", "gram_weight": 110.0 }
                        ],
                        "serving": null,
                        "nutrients_per_100": [
                            { "unit": "kcal", "amount": 40.0 }
                        ]
                    },
                    "unit_mappings": []
                }]
            }],
            "recipes": [{
                "id": "root",
                "rows": [{
                    "id": "r1",
                    "kind": "ingredient",
                    "target_id": "onion",
                    "name": "yellow onion",
                    "amounts": [{ "value": 1, "unit": "whole" }]
                }]
            }]
        }))
        .unwrap();
        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("root").unwrap(), false);
        assert!(
            (result.price - 0.99).abs() < 1e-6,
            "1 whole loose onion = $0.99, got {}",
            result.price
        );
        assert!(result.missing_by_type.price.is_empty());
        let kcal = result
            .nutrients
            .iter()
            .find(|n| n.code == "208")
            .map_or_default(|n| n.value);
        assert!(
            (kcal - 44.0).abs() < 1e-3,
            "110 g @ 40 kcal/100 g = 44 kcal, got {kcal}"
        );
    }
    #[test]
    fn printed_zero_and_supplement_keep_distinct_sources() {
        let products: Vec<WProductInput> = serde_json::from_value(serde_json::json!([{
            "id":"synthetic-product", "price":null, "measured_prices":[], "food":{
                "fdc_id":1234, "data_type":"foundation_food", "portions":[],
                "nutrients_per_100":[{"unit":"g fat","amount":5.0},{"unit":"g protein","amount":10.0}]
            },
            "unit_mappings":[{"a":{"value":100.0,"unit":"g"},"b":{"value":0.0,"unit":"g fat"},"source":"label nutrition"}]
        }])).unwrap();
        let (totals, _) = resolve_mapped_food(
            &crate::WAmount {
                value: 50.0,
                upper_value: None,
                unit: "g".into(),
            },
            &products,
            &[
                WNutrientTarget {
                    code: "204".into(),
                    unit: "g fat".into(),
                },
                WNutrientTarget {
                    code: "203".into(),
                    unit: "g protein".into(),
                },
            ],
            &[],
            None,
        );
        let fat = &totals.nutrition[0].estimate;
        assert_eq!(serde_json::to_value(fat).unwrap()["lower"], 0.0);
        assert!(fat.supplements().is_empty());
        let protein = &totals.nutrition[1].estimate;
        assert_eq!(serde_json::to_value(protein).unwrap()["lower"], 5.0);
        let total = crate::estimates::aggregate_estimates_impl(&[protein.clone(), protein.clone()]);
        assert_eq!(total.supplements(), &[1234]);
    }

    #[test]
    fn mapped_label_inferred_zero_retains_provenance() {
        let products: Vec<WProductInput> = serde_json::from_value(serde_json::json!([{
            "id": "synthetic-product", "price": null, "measured_prices": [], "food": null,
            "unit_mappings": [{
                "a": { "value": 100.0, "unit": "g" },
                "b": { "value": 0.0, "unit": "g fat" },
                "sourceMetadata": { "type": "product", "productId": "synthetic-product", "inferredZero": true }
            }]
        }])).unwrap();
        let (totals, _) = resolve_mapped_food(
            &crate::WAmount {
                value: 40.0,
                upper_value: None,
                unit: "g".to_string(),
            },
            &products,
            &[WNutrientTarget {
                code: "204".to_string(),
                unit: "g fat".to_string(),
            }],
            &[],
            None,
        );
        let value = serde_json::to_value(&totals.nutrition[0].estimate).unwrap();
        assert_eq!(value["coverage"]["inferredZero"], 1);
        assert_eq!(value["lower"], 0.0);
    }

    #[test]
    fn inferred_zero_measured_override_and_nested_opt_out() {
        let inferred = serde_json::json!({
            "id":"synthetic-product", "price":null,"measured_prices":[],"food":null,"unit_mappings":[{
              "a":{"value":100,"unit":"g"},"b":{"value":0,"unit":"g fat"},
              "sourceMetadata":{"type":"product","productId":"synthetic-product","inferredZero":true}
            }]
        });
        let measured = serde_json::json!({
            "id":"synthetic-measured", "price":null,"measured_prices":[],"food":null,"unit_mappings":[{
              "a":{"value":100,"unit":"g"},"b":{"value":10,"unit":"g fat"},
              "sourceMetadata":{"type":"product","productId":"synthetic-measured"}
            }]
        });
        let targets = [WNutrientTarget {
            code: "204".into(),
            unit: "g fat".into(),
        }];
        for products in [
            vec![inferred.clone(), measured.clone()],
            vec![measured, inferred.clone()],
        ] {
            let products: Vec<WProductInput> =
                serde_json::from_value(serde_json::json!(products)).unwrap();
            let (totals, _) = resolve_mapped_food(
                &crate::WAmount {
                    value: 40.0,
                    upper_value: None,
                    unit: "g".into(),
                },
                &products,
                &targets,
                &[],
                None,
            );
            let value = serde_json::to_value(&totals.nutrition[0].estimate).unwrap();
            assert_eq!(value["lower"], 4.0);
            assert!(value["coverage"]["inferredZero"].is_null());
        }
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids":["parent"],"explain":false,"nutrient_targets":[{"code":"204","unit":"g fat"}],
            "ingredients":[
              {"id":"known","products":[inferred]},
              {"id":"optout","products":[],"nutrient_opt_out_codes":["204"]}
            ],
            "recipes":[
              {"id":"sub","recipe_yield":{"value":1,"unit":"batch"},"rows":[
                {"id":"first","kind":"ingredient","target_id":"known","name":"synthetic food","amounts":[{"value":100,"unit":"g"}]},
                {"id":"second","kind":"ingredient","target_id":"optout","name":"synthetic optout","amounts":[{"value":10,"unit":"g"}]}
              ]},
              {"id":"parent","rows":[{"id":"third","kind":"recipe","target_id":"sub","name":"synthetic subrecipe","amounts":[{"value":0.5,"unit":"batch"}]}]}
            ]
        })).unwrap();
        let engine = Engine::new(&input);
        let sub = engine.cost_recipe(engine.recipe("sub").unwrap(), false);
        let opt_out = serde_json::to_value(&sub.rows[1].nutrition[0].estimate).unwrap();
        assert_eq!(opt_out["reason"], "not_applicable");
        let result = engine.cost_recipe(engine.recipe("parent").unwrap(), false);
        let value = serde_json::to_value(&result.estimates.nutrition[0].estimate).unwrap();
        assert_eq!(value["status"], "complete");
        assert_eq!(value["coverage"]["inferredZero"], 1);
    }

    #[test]
    fn subrecipe_without_weight_yield_does_not_divide_gram_line_by_raw_weight() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["parent-gram", "parent-volume"],
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [{
                "id": "dry-rice",
                "products": [{
                    "id": "bag-rice",
                    "price": null,
                    "measured_prices": [],
                    "food": null,
                    "unit_mappings": [
                        {"a": {"value": 100, "unit": "g"}, "b": {"value": 0.5, "unit": "dollar"}},
                        {"a": {"value": 100, "unit": "g"}, "b": {"value": 360.0, "unit": "kcal"}}
                    ]
                }]
            }],
            "recipes": [
                {
                    "id": "steamed-rice",
                    "recipe_yield": {"value": 2, "unit": "cup"},
                    "rows": [
                        {"id": "r1", "kind": "ingredient", "target_id": "dry-rice", "name": "short-grain rice", "amounts": [{"value": 150, "unit": "g"}]}
                    ]
                },
                {
                    "id": "parent-gram",
                    "rows": [
                        {"id": "p1", "kind": "recipe", "target_id": "steamed-rice", "name": "steamed rice", "amounts": [{"value": 200, "unit": "g"}]}
                    ]
                },
                {
                    "id": "parent-volume",
                    "rows": [
                        {"id": "p2", "kind": "recipe", "target_id": "steamed-rice", "name": "steamed rice", "amounts": [{"value": 1, "unit": "cup"}]}
                    ]
                }
            ]
        }))
        .unwrap();
        let engine = Engine::new(&input);

        // Gram-based parent line must NOT divide 200 g by 150 g dry raw weight.
        let gram_res = engine.cost_recipe(engine.recipe("parent-gram").unwrap(), false);
        assert_eq!(gram_res.price, 0.0);
        assert!(gram_res.nutrients.is_empty());
        assert_matches!(
            gram_res.estimates.cost,
            WMeasureEstimate::Unavailable {
                reason: WUnavailableReason::YieldMissing,
                ..
            }
        );
        assert_eq!(gram_res.rows[0].warnings.len(), 1);
        assert_eq!(
            gram_res.rows[0].warnings[0].code,
            WRowWarningCode::SubrecipeWeightYieldMissing
        );

        // Volume-based parent line still scales cleanly, reports raw fallback
        // weight, and discloses that the sub-recipe lacks a cooked weight yield.
        let vol_res = engine.cost_recipe(engine.recipe("parent-volume").unwrap(), false);
        assert!((vol_res.price - 0.375).abs() < 1e-3);
        assert!((vol_res.weight - 75.0).abs() < 1e-3);
        assert_eq!(vol_res.rows[0].warnings.len(), 1);
        assert_eq!(
            vol_res.rows[0].warnings[0].code,
            WRowWarningCode::SubrecipeRawWeightFallback
        );
    }

    #[test]
    fn frying_medium_scopes_basis_to_its_section_in_multi_section_recipes() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [
                {"id": "chicken", "products": [{"id": "p1", "price": null, "measured_prices": [], "food": null, "unit_mappings": []}]},
                {"id": "sauce", "products": [{"id": "p2", "price": null, "measured_prices": [], "food": null, "unit_mappings": []}]},
                {"id": "oil", "products": [{"id": "p3", "price": null, "measured_prices": [], "food": null, "unit_mappings": [
                    {"a": {"value": 100, "unit": "g"}, "b": {"value": 884.0, "unit": "kcal"}}
                ]}]}
            ],
            "recipes": [{
                "id": "root",
                "rows": [
                    {"id": "r1", "kind": "ingredient", "target_id": "chicken", "name": "chicken", "section_name": "For the chicken", "amounts": [{"value": 400, "unit": "g"}]},
                    {"id": "r2", "kind": "ingredient", "target_id": "oil", "name": "neutral oil", "modifier": "for frying", "section_name": "For the chicken", "amounts": []},
                    {"id": "r3", "kind": "ingredient", "target_id": "sauce", "name": "dipping sauce", "section_name": "For the sauce", "amounts": [{"value": 300, "unit": "g"}]}
                ]
            }]
        }))
        .unwrap();
        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("root").unwrap(), false);
        // Oil basis is 400 g (chicken section), not 700 g (whole recipe): 400 * 0.15 = 60 g.
        assert_eq!(result.rows[1].basis_grams, Some(400.0));
        assert_matches!(
            &result.rows[1].gram,
            WMeasureResult::Ok(m) if (m.value - 60.0).abs() < 1e-3
        );
    }

    #[test]
    fn raw_cooked_mismatch_warns_when_line_state_conflicts_with_usda_food_state() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [{
                "id": "rice",
                "products": [{
                    "id": "p-rice",
                    "price": null,
                    "measured_prices": [],
                    "unit_mappings": [],
                    "food": {
                        "fdc_id": 168881,
                        "portions": [],
                        "serving": null,
                        "nutrients_per_100": [{"unit": "kcal", "amount": 358}],
                        "food_state": "raw"
                    }
                }]
            }],
            "recipes": [{
                "id": "root",
                "rows": [
                    {"id": "r-mismatch", "kind": "ingredient", "target_id": "rice", "name": "cooked short-grain rice", "form": "cooked", "amounts": [{"value": 200, "unit": "g"}]},
                    {"id": "r-match", "kind": "ingredient", "target_id": "rice", "name": "short-grain rice", "form": "raw", "amounts": [{"value": 150, "unit": "g"}]},
                    {"id": "r-plain", "kind": "ingredient", "target_id": "rice", "name": "short-grain rice", "amounts": [{"value": 150, "unit": "g"}]}
                ]
            }]
        }))
        .unwrap();
        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("root").unwrap(), false);
        assert_eq!(result.rows[0].warnings.len(), 1);
        assert_eq!(
            result.rows[0].warnings[0].code,
            WRowWarningCode::RawCookedMismatch
        );
        assert!(result.rows[1].warnings.is_empty());
        assert!(result.rows[2].warnings.is_empty());
    }

    #[test]
    fn derived_conserved_ingredient_scales_source_cost_and_nutrition_without_borrowing_raw_cup_density()
     {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": true,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [
                {
                    "id": "dry-rice",
                    "products": [{
                        "id": "p-dry-rice",
                        "price": 5.0,
                        "measured_prices": [],
                        "unit_mappings": [
                            {"a": {"value": 1, "unit": "each"}, "b": {"value": 1000, "unit": "g"}},
                            {"a": {"value": 1, "unit": "cup"}, "b": {"value": 200, "unit": "g"}}
                        ],
                        "food": {
                            "fdc_id": 168881,
                            "portions": [],
                            "serving": null,
                            "nutrients_per_100": [{"unit": "kcal", "amount": 358}],
                            "food_state": "raw"
                        }
                    }]
                },
                {
                    "id": "cooked-rice-no-cup",
                    "products": [],
                    "derived_from": {
                        "source_ingredient_id": "dry-rice",
                        "yield_factor": 2.3,
                        "nutrition_mode": "conserved"
                    }
                },
                {
                    "id": "cooked-rice-with-cup",
                    "products": [{
                        "id": "p-cooked-rice-density",
                        "price": null,
                        "measured_prices": [],
                        "unit_mappings": [
                            {"a": {"value": 1, "unit": "cup"}, "b": {"value": 158, "unit": "g"}}
                        ],
                        "food": null
                    }],
                    "derived_from": {
                        "source_ingredient_id": "dry-rice",
                        "yield_factor": 2.3,
                        "nutrition_mode": "conserved"
                    }
                }
            ],
            "recipes": [{
                "id": "root",
                "rows": [
                    {"id": "r-grams", "kind": "ingredient", "target_id": "cooked-rice-no-cup", "name": "cooked white rice", "form": "cooked", "amounts": [{"value": 230, "unit": "g"}]},
                    {"id": "r-cup-missing", "kind": "ingredient", "target_id": "cooked-rice-no-cup", "name": "cooked white rice", "amounts": [{"value": 1, "unit": "cup"}]},
                    {"id": "r-cup-cooked", "kind": "ingredient", "target_id": "cooked-rice-with-cup", "name": "cooked white rice", "amounts": [{"value": 1, "unit": "cup"}]}
                ]
            }]
        }))
        .unwrap();
        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("root").unwrap(), true);

        // Row 0: 230 g cooked at 2.3x -> 100 g dry -> $0.50, 358 kcal, 230 g cooked weight, no mismatch warning
        assert_matches!(
            &result.rows[0].gram,
            WMeasureResult::Ok(m) if (m.value - 230.0).abs() < 1e-3
        );
        assert_matches!(
            &result.rows[0].price,
            WMeasureResult::Ok(m) if (m.value - 0.50).abs() < 1e-3
        );
        assert_matches!(
            &result.rows[0].nutrients,
            WNutrientsResult::Ok(n) if (n.entries[0].value - 358.0).abs() < 0.5
        );
        assert!(result.rows[0].warnings.is_empty());
        assert!(result.rows[0].paths.is_some());

        // Row 1: 1 cup on cooked-rice-no-cup MUST NOT borrow dry-rice's 200 g/cup density.
        assert_matches!(&result.rows[1].gram, WMeasureResult::Err(_));
        assert_matches!(&result.rows[1].price, WMeasureResult::Err(_));
        assert_matches!(&result.rows[1].nutrients, WNutrientsResult::Err(_));

        // Row 2: 1 cup on cooked-rice-with-cup uses 158 g cooked / 2.3 = 68.6957 g dry.
        let expected_raw_g = 158.0 / 2.3;
        assert_matches!(
            &result.rows[2].gram,
            WMeasureResult::Ok(m) if (m.value - 158.0).abs() < 1e-2
        );
        assert_matches!(
            &result.rows[2].price,
            WMeasureResult::Ok(m) if (m.value - expected_raw_g * 0.005).abs() < 1e-3
        );
        assert_matches!(
            &result.rows[2].nutrients,
            WNutrientsResult::Ok(n) if (n.entries[0].value - expected_raw_g * 3.58).abs() < 0.5
        );
    }

    #[test]
    fn derived_override_ingredient_uses_source_cost_and_own_cooked_nutrition() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [
                {
                    "id": "raw-bacon",
                    "products": [{
                        "id": "p-raw-bacon",
                        "price": 8.0,
                        "measured_prices": [],
                        "unit_mappings": [
                            {"a": {"value": 1, "unit": "each"}, "b": {"value": 454, "unit": "g"}}
                        ],
                        "food": {
                            "fdc_id": 168322,
                            "portions": [],
                            "serving": null,
                            "nutrients_per_100": [{"unit": "kcal", "amount": 417}],
                            "food_state": "raw"
                        }
                    }]
                },
                {
                    "id": "cooked-bacon",
                    "products": [{
                        "id": "p-cooked-bacon",
                        "price": null,
                        "measured_prices": [],
                        "unit_mappings": [],
                        "food": {
                            "fdc_id": 168323,
                            "portions": [],
                            "serving": null,
                            "nutrients_per_100": [{"unit": "kcal", "amount": 541}],
                            "food_state": "cooked"
                        }
                    }],
                    "derived_from": {
                        "source_ingredient_id": "raw-bacon",
                        "yield_factor": 0.30,
                        "nutrition_mode": "override"
                    }
                }
            ],
            "recipes": [{
                "id": "root",
                "rows": [
                    {"id": "r-bacon", "kind": "ingredient", "target_id": "cooked-bacon", "name": "cooked bacon", "form": "cooked", "amounts": [{"value": 30, "unit": "g"}]}
                ]
            }]
        }))
        .unwrap();
        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("root").unwrap(), false);

        // 30 g cooked bacon / 0.30 = 100 g raw bacon -> $8 * (100 / 454) = $1.762
        assert_matches!(
            &result.rows[0].price,
            WMeasureResult::Ok(m) if (m.value - (8.0 * 100.0 / 454.0)).abs() < 1e-2
        );
        // Nutrition comes from cooked bacon override (30 g * 5.41 kcal/g = 162.3 kcal), NOT raw 417 kcal!
        assert_matches!(
            &result.rows[0].nutrients,
            WNutrientsResult::Ok(n) if (n.entries[0].value - 162.3).abs() < 0.5
        );
        assert!(result.rows[0].warnings.is_empty());
    }

    #[test]
    fn retained_fraction_overrides_eaten_weight_and_nutrients_while_keeping_full_cost() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [{
                "id": "chicken",
                "products": [{
                    "id": "p-chicken",
                    "price": 10.0,
                    "measured_prices": [],
                    "unit_mappings": [
                        {"a": {"value": 1, "unit": "each"}, "b": {"value": 1000, "unit": "g"}}
                    ],
                    "food": {
                        "fdc_id": 171477,
                        "portions": [],
                        "serving": null,
                        "nutrients_per_100": [{"unit": "kcal", "amount": 200}],
                        "food_state": "raw"
                    }
                }]
            }],
            "recipes": [{
                "id": "root",
                "rows": [
                    {
                        "id": "r-bone-in",
                        "kind": "ingredient",
                        "target_id": "chicken",
                        "name": "bone-in chicken thighs",
                        "amounts": [{"value": 500, "unit": "g"}],
                        "retained_fraction": 0.72
                    },
                    {
                        "id": "r-marinade-glaze",
                        "kind": "ingredient",
                        "target_id": "chicken",
                        "name": "marinade base",
                        "section_name": "For the marinade",
                        "amounts": [{"value": 100, "unit": "g"}],
                        "retained_fraction": 1.0
                    }
                ]
            }]
        }))
        .unwrap();
        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("root").unwrap(), false);

        // Row 0: 500 g purchased -> cost $5.00 (100%), weight 360 g (72%), kcal 720 (72%)
        assert_matches!(
            &result.rows[0].price,
            WMeasureResult::Ok(m) if (m.value - 5.0).abs() < 1e-3
        );
        assert_matches!(
            &result.rows[0].gram,
            WMeasureResult::Ok(m) if (m.value - 360.0).abs() < 1e-2
        );
        assert_matches!(
            &result.rows[0].nutrients,
            WNutrientsResult::Ok(n) if (n.entries[0].value - 720.0).abs() < 0.5
        );

        // Row 1: marinade section would default to 20%, but retained_fraction: 1.0 overrides to 100%
        assert_matches!(
            &result.rows[1].gram,
            WMeasureResult::Ok(m) if (m.value - 100.0).abs() < 1e-2
        );

        // Per-cook decision retained_fraction overrides the authored row retained_fraction
        let decisions: WRecipeDecisions = serde_json::from_value(serde_json::json!({
            "r-bone-in": {"retained_fraction": 0.5}
        }))
        .unwrap();
        let overridden =
            engine.cost_recipe_with_decisions(engine.recipe("root").unwrap(), false, &decisions);
        assert_matches!(
            &overridden.rows[0].gram,
            WMeasureResult::Ok(m) if (m.value - 250.0).abs() < 1e-2
        );
    }

    #[test]
    fn optional_rows_excluded_by_default_and_opted_in_via_decision() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [
                {
                    "id": "rice",
                    "products": [{
                        "id": "p-rice",
                        "price": 4.0,
                        "measured_prices": [],
                        "unit_mappings": [
                            {"a": {"value": 1, "unit": "each"}, "b": {"value": 1000, "unit": "g"}}
                        ],
                        "food": {
                            "fdc_id": 1,
                            "portions": [],
                            "serving": null,
                            "nutrients_per_100": [{"unit": "kcal", "amount": 360}]
                        }
                    }]
                },
                {
                    "id": "optional-butter",
                    "products": []
                }
            ],
            "recipes": [{
                "id": "root",
                "rows": [
                    {
                        "id": "r-rice",
                        "kind": "ingredient",
                        "target_id": "rice",
                        "name": "rice",
                        "amounts": [{"value": 250, "unit": "g"}]
                    },
                    {
                        "id": "r-opt",
                        "kind": "ingredient",
                        "target_id": "optional-butter",
                        "name": "butter",
                        "amounts": [{"value": 1, "unit": "tbsp"}],
                        "optional": true
                    }
                ]
            }]
        }))
        .unwrap();

        let engine = Engine::new(&input);
        let base = engine.cost_recipe(engine.recipe("root").unwrap(), false);
        assert!(base.rows[1].excluded);
        assert_matches!(
            base.estimates.cost,
            WMeasureEstimate::Complete { lower, .. } if (lower - 1.0).abs() < 1e-3
        );

        let opt_in: WRecipeDecisions = serde_json::from_value(serde_json::json!({
            "r-opt": {"excluded": false}
        }))
        .unwrap();
        let included =
            engine.cost_recipe_with_decisions(engine.recipe("root").unwrap(), false, &opt_in);
        assert!(!included.rows[1].excluded);
        assert_matches!(included.estimates.cost, WMeasureEstimate::Partial { .. });
    }

    #[test]
    fn subrecipe_in_marinade_section_inherits_marinade_usage_and_emits_yield_mismatch_warning() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [
                {
                    "id": "spice",
                    "products": [{
                        "id": "p-spice",
                        "price": 5.0,
                        "measured_prices": [],
                        "unit_mappings": [
                            {"a": {"value": 1, "unit": "each"}, "b": {"value": 100, "unit": "g"}}
                        ],
                        "food": {
                            "fdc_id": 2,
                            "portions": [],
                            "serving": null,
                            "nutrients_per_100": [{"unit": "kcal", "amount": 300}]
                        }
                    }]
                }
            ],
            "recipes": [
                {
                    "id": "mix",
                    "recipe_yield": {"value": 50, "unit": "g"},
                    "rows": [{
                        "id": "m-spice",
                        "kind": "ingredient",
                        "target_id": "spice",
                        "name": "spice",
                        "amounts": [{"value": 50, "unit": "g"}]
                    }]
                },
                {
                    "id": "parent",
                    "rows": [
                        {
                            "id": "p-marinade",
                            "kind": "recipe",
                            "target_id": "mix",
                            "name": "spice mix",
                            "section_name": "For the marinade",
                            "amounts": [{"value": 50, "unit": "g"}]
                        },
                        {
                            "id": "p-mismatch",
                            "kind": "recipe",
                            "target_id": "mix",
                            "name": "spice mix",
                            "amounts": [{"value": 1, "unit": "tsp"}]
                        }
                    ]
                }
            ]
        }))
        .unwrap();

        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("parent").unwrap(), false);
        assert_eq!(result.rows[0].usage, IngredientUsage::Marinade);
        // Marinade retains 15% weight & kcal while charging 100% cost
        assert_matches!(
            &result.rows[0].price,
            WMeasureResult::Ok(m) if (m.value - 2.5).abs() < 1e-3
        );
        assert_matches!(
            &result.rows[0].gram,
            WMeasureResult::Ok(m) if (m.value - 7.5).abs() < 1e-2
        );
        assert!(
            result.rows[1]
                .warnings
                .iter()
                .any(|w| w.code == WRowWarningCode::SubrecipeYieldUnitMismatch),
            "expected SubrecipeYieldUnitMismatch warning, got {:?}",
            result.rows[1].warnings
        );
    }

    #[test]
    fn suspicious_unit_conversion_and_improbable_energy_density_emit_warnings() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [
                {
                    "id": "bay-leaf",
                    "products": [{
                        "id": "p-bay",
                        "price": 6.0,
                        "measured_prices": [],
                        "unit_mappings": [
                            {"a": {"value": 1, "unit": "whole"}, "b": {"value": 2, "unit": "oz"}}
                        ],
                        "food": {
                            "fdc_id": 3,
                            "portions": [],
                            "serving": null,
                            "nutrients_per_100": [{"unit": "kcal", "amount": 313}]
                        }
                    }]
                },
                {
                    "id": "bad-kcal-item",
                    "products": [{
                        "id": "p-bad",
                        "price": 2.0,
                        "measured_prices": [],
                        "unit_mappings": [
                            {"a": {"value": 1, "unit": "g"}, "b": {"value": 50, "unit": "kcal"}}
                        ]
                    }]
                }
            ],
            "recipes": [{
                "id": "root",
                "rows": [
                    {
                        "id": "r-bay",
                        "kind": "ingredient",
                        "target_id": "bay-leaf",
                        "name": "bay leaves",
                        "amounts": [{"value": 2, "unit": "whole"}]
                    },
                    {
                        "id": "r-bad",
                        "kind": "ingredient",
                        "target_id": "bad-kcal-item",
                        "name": "weird powder",
                        "amounts": [{"value": 10, "unit": "g"}]
                    }
                ]
            }]
        }))
        .unwrap();

        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("root").unwrap(), false);
        assert!(
            result.rows[0]
                .warnings
                .iter()
                .any(|w| w.code == WRowWarningCode::SuspiciousUnitConversion),
            "expected SuspiciousUnitConversion, got {:?}",
            result.rows[0].warnings
        );
        assert!(
            result.rows[1]
                .warnings
                .iter()
                .any(|w| w.code == WRowWarningCode::ImprobableEnergyDensity),
            "expected ImprobableEnergyDensity, got {:?}",
            result.rows[1].warnings
        );
    }

    #[test]
    fn volume_line_prefers_a_products_mass_basis_over_its_rounded_ml_figure() {
        let input: WCostingInput = serde_json::from_value(serde_json::json!({
            "root_ids": ["root"],
            "explain": false,
            "nutrient_targets": [{"code": "208", "unit": "kcal"}],
            "ingredients": [{
                "id": "olive-oil",
                "products": [
                    {
                        "id": "p-sr-legacy",
                        "price": null,
                        "measured_prices": [],
                        "unit_mappings": [
                            {"a": {"value": 100, "unit": "ml"}, "b": {"value": 867, "unit": "kcal"}},
                            {"a": {"value": 1, "unit": "ml"}, "b": {"value": 0.9, "unit": "g"}}
                        ],
                        "food": {
                            "fdc_id": 101,
                            "portions": [],
                            "serving": null,
                            "nutrients_per_100": [{"unit": "kcal", "amount": 884}]
                        }
                    }
                ]
            }],
            "recipes": [{
                "id": "root",
                "rows": [{
                    "id": "r-oil",
                    "kind": "ingredient",
                    "target_id": "olive-oil",
                    "name": "olive oil",
                    "amounts": [{"value": 2, "unit": "tbsp"}]
                }]
            }]
        }))
        .unwrap();

        let engine = Engine::new(&input);
        let result = engine.cost_recipe(engine.recipe("root").unwrap(), false);
        let grams = match &result.rows[0].gram {
            WMeasureResult::Ok(m) => m.value,
            other => panic!("expected weight, got {other:?}"),
        };
        let kcal = match &result.rows[0].nutrients {
            WNutrientsResult::Ok(n) => n.entries[0].value,
            other => panic!("expected kcal, got {other:?}"),
        };
        assert!(
            (kcal / grams - 8.84).abs() < 0.05,
            "expected ~8.84 kcal/g from mass-basis SR Legacy, got {:.2} kcal/g ({kcal} kcal / {grams} g)",
            kcal / grams
        );
        assert!(result.rows[0].warnings.is_empty());
    }

    fn cost_single_row(
        product: WProductInput,
        amounts: Vec<WAmount>,
        qualifier: Option<DensityQualifier>,
    ) -> (WMeasureResult, f64, Option<f64>) {
        let input = WCostingInput {
            root_ids: vec!["root".into()],
            ingredients: vec![crate::costing::WCostingIngredient {
                id: "ing".into(),
                products: vec![product],
                ..Default::default()
            }],
            recipes: vec![WRecipe {
                id: "root".into(),
                name: "Test".into(),
                rows: vec![WRecipeRow {
                    id: "r1".into(),
                    kind: WRowKind::Ingredient,
                    target_id: "ing".into(),
                    name: "synthetic item".into(),
                    density_qualifier: qualifier,
                    amounts,
                    ..Default::default()
                }],
                ..Default::default()
            }],
            ..Default::default()
        };
        let result = crate::costing::cost_recipes_impl(&input).expect("cost_recipes_impl");
        let recipe = &result.recipes[0];
        (
            recipe.rows[0].price.clone(),
            recipe.price,
            recipe.price_upper,
        )
    }

    fn price_tuple(result: &WMeasureResult) -> Result<(f64, &str, Option<f64>), &str> {
        match result {
            WMeasureResult::Ok(m) => Ok((m.value, m.unit.as_str(), m.upper_value)),
            WMeasureResult::Err(e) => Err(e.error.as_str()),
        }
    }

    fn ok_price(result: WMeasureResult, ctx: &str) -> (f64, Option<f64>) {
        match result {
            WMeasureResult::Ok(m) => (m.value, m.upper_value),
            other => panic!("{ctx}: expected Ok price, got {other:?}"),
        }
    }

    fn wamt(value: f64, unit: &str) -> WAmount {
        WAmount {
            value,
            unit: unit.into(),
            upper_value: None,
        }
    }

    fn wrange(value: f64, upper: f64, unit: &str) -> WAmount {
        WAmount {
            value,
            unit: unit.into(),
            upper_value: Some(upper),
        }
    }

    fn wmap(a_val: f64, a_unit: &str, b_val: f64, b_unit: &str) -> crate::WUnitMapping {
        crate::WUnitMapping {
            a: wamt(a_val, a_unit),
            b: wamt(b_val, b_unit),
            source: None,
            source_metadata: None,
        }
    }

    fn wmp(value: f64, unit: &str, price: f64) -> crate::food_mappings::WMeasuredPrice {
        crate::food_mappings::WMeasuredPrice {
            amount: wamt(value, unit),
            price,
        }
    }

    #[test]
    fn measured_price_matches_time_tiny_volume_and_custom_units() {
        for (priced_unit, need_unit) in [
            ("seconds", "second"),
            ("pinch", "pinch"),
            ("dash", "dash"),
            ("leaves", "leaves"),
            ("leaves", "leaf"),
            ("bean", "bean"),
            ("stick", "stick"),
        ] {
            let product = WProductInput {
                id: "p1".into(),
                measured_prices: vec![wmp(1.0, priced_unit, 2.0)],
                ..Default::default()
            };
            let (value, upper) = ok_price(
                cost_single_row(product, vec![wamt(1.0, need_unit)], None).0,
                priced_unit,
            );
            assert_eq!(value, 2.0, "priced={priced_unit}, need={need_unit}");
            assert_eq!(upper, None);
        }
    }

    #[test]
    fn measured_qualified_cup_matches_unqualified_volume_like_stored() {
        let measured_product = WProductInput {
            id: "p1".into(),
            measured_prices: vec![wmp(1.0, "cup, whole", 2.0)],
            ..Default::default()
        };
        let stored_product = WProductInput {
            id: "p1".into(),
            unit_mappings: vec![wmap(1.0, "cup, whole", 2.0, "dollar")],
            ..Default::default()
        };
        for need in [wamt(1.0, "cup"), wamt(16.0, "tbsp")] {
            let (measured, m_total, m_upper) = cost_single_row(
                WProductInput {
                    id: measured_product.id.clone(),
                    measured_prices: measured_product.measured_prices.clone(),
                    ..Default::default()
                },
                vec![need.clone()],
                None,
            );
            let (stored, s_total, s_upper) = cost_single_row(
                WProductInput {
                    id: stored_product.id.clone(),
                    unit_mappings: stored_product.unit_mappings.clone(),
                    ..Default::default()
                },
                vec![need.clone()],
                None,
            );
            assert_eq!(
                price_tuple(&measured),
                price_tuple(&stored),
                "parity mismatch for {need:?}"
            );
            assert_eq!((m_total, m_upper), (s_total, s_upper));
            let (value, upper) = ok_price(measured, "cup, whole");
            assert_eq!(value, 2.0, "expected $2 for {need:?}");
            assert_eq!(upper, None);
        }
    }

    #[test]
    fn measured_cup_price_respects_product_cup_to_ml_override() {
        let product = WProductInput {
            id: "p1".into(),
            unit_mappings: vec![wmap(1.0, "cup", 250.0, "ml")],
            measured_prices: vec![wmp(1.0, "cup", 2.0)],
            ..Default::default()
        };
        let (value, upper) = ok_price(
            cost_single_row(product, vec![wamt(1.0, "cup")], None).0,
            "cup",
        );
        assert_eq!(value, 2.0);
        assert_eq!(upper, None);
    }

    #[test]
    fn measured_cup_price_for_seven_tbsp_matches_stored_exactly() {
        let (measured, m_total, m_upper) = cost_single_row(
            WProductInput {
                id: "p1".into(),
                measured_prices: vec![wmp(1.0, "cup", 2.0)],
                ..Default::default()
            },
            vec![wamt(7.0, "tbsp")],
            None,
        );
        let (stored, s_total, s_upper) = cost_single_row(
            WProductInput {
                id: "p1".into(),
                unit_mappings: vec![wmap(1.0, "cup", 2.0, "dollar")],
                ..Default::default()
            },
            vec![wamt(7.0, "tbsp")],
            None,
        );
        assert_eq!(price_tuple(&measured), price_tuple(&stored));
        assert_eq!((m_total, m_upper), (s_total, s_upper));
    }

    #[test]
    fn measured_price_follows_physical_chain_without_stored_money_interference() {
        let product = WProductInput {
            id: "p1".into(),
            unit_mappings: vec![
                wmap(1.0, "cup", 1.0, "piece"),
                wmap(1.0, "piece", 1.0, "each"),
                wmap(1.0, "each", 100.0, "g"),
                wmap(1.0, "cup", 5.0, "dollar"),
                wmap(100.0, "g", 3.0, "dollar"),
            ],
            measured_prices: vec![wmp(100.0, "g", 1.0)],
            ..Default::default()
        };
        let (value, upper) = ok_price(
            cost_single_row(product, vec![wamt(1.0, "cup")], None).0,
            "physical chain",
        );
        assert_eq!(value, 1.0);
        assert_eq!(upper, None);
    }

    /// A price per whole or serving must not read as the size of one, or the
    /// stored row would hide the USDA size an equal measured price still uses.
    #[test]
    fn stored_price_per_whole_or_serving_keeps_the_usda_size() {
        use crate::food_mappings::{WFoodInput, WFoodPortion, WFoodServing};
        let medium = || WFoodInput {
            fdc_id: 1,
            portions: vec![WFoodPortion {
                amount: 1.0,
                gram_weight: 110.0,
                modifier: Some("medium".into()),
            }],
            ..Default::default()
        };
        let serving = || WFoodInput {
            fdc_id: 2,
            serving: Some(WFoodServing {
                serving_size: Some(50.0),
                serving_size_unit: Some("g".into()),
                household_serving_fulltext: None,
            }),
            ..Default::default()
        };
        let cases: [(&str, f64, fn() -> WFoodInput); 2] =
            [("whole", 110.0, medium), ("serving", 50.0, serving)];
        for (unit, grams, food) in cases {
            let base = || WProductInput {
                id: "p1".into(),
                food: Some(food()),
                ..Default::default()
            };
            let mut stored = base();
            stored.unit_mappings = vec![wmap(1.0, unit, 2.0, "dollar")];
            let mut measured = base();
            measured.measured_prices = vec![wmp(1.0, unit, 2.0)];
            for product in [stored, measured] {
                let (value, _) = ok_price(
                    cost_single_row(product, vec![wamt(grams, "g")], None).0,
                    unit,
                );
                assert_eq!(value, 2.0, "{unit}");
            }
        }
        // A loose "1 Each" item: its whole is still one each.
        let loose = || WProductInput {
            id: "p1".into(),
            name: Some("Synthetic Yellow Onion, 1 Each".into()),
            price: Some(1.0),
            ..Default::default()
        };
        let mut stored = loose();
        stored.unit_mappings = vec![wmap(1.0, "whole", 2.0, "dollar")];
        let mut measured = loose();
        measured.measured_prices = vec![wmp(1.0, "whole", 2.0)];
        for product in [stored, measured] {
            let (value, _) = ok_price(
                cost_single_row(product, vec![wamt(1.0, "whole")], None).0,
                "loose whole",
            );
            assert_eq!(value, 1.0);
        }
    }

    #[test]
    fn measured_price_and_stored_money_row_have_exact_recipe_cost_parity() {
        struct Case {
            label: &'static str,
            priced_val: f64,
            priced_unit: &'static str,
            price: f64,
            physical: Vec<(f64, &'static str, f64, &'static str)>,
            need: WAmount,
            qualifier: Option<DensityQualifier>,
        }

        let cases = vec![
            Case {
                label: "oz point",
                priced_val: 16.0,
                priced_unit: "oz",
                price: 4.80,
                physical: vec![],
                need: wamt(6.0, "oz"),
                qualifier: None,
            },
            Case {
                label: "lb to g range",
                priced_val: 1.0,
                priced_unit: "lb",
                price: 6.99,
                physical: vec![],
                need: wrange(100.0, 250.0, "g"),
                qualifier: None,
            },
            Case {
                label: "g with density",
                priced_val: 100.0,
                priced_unit: "g",
                price: 1.25,
                physical: vec![(1.0, "cup", 120.0, "g")],
                need: wamt(1.5, "cup"),
                qualifier: None,
            },
            Case {
                label: "cup with 250ml override",
                priced_val: 1.0,
                priced_unit: "cup",
                price: 2.0,
                physical: vec![(1.0, "cup", 250.0, "ml")],
                need: wamt(7.0, "tbsp"),
                qualifier: None,
            },
            Case {
                label: "cup whole unqualified",
                priced_val: 1.0,
                priced_unit: "cup, whole",
                price: 2.0,
                physical: vec![],
                need: wamt(1.0, "cup"),
                qualifier: None,
            },
            Case {
                label: "cup whole with qualifier",
                priced_val: 1.0,
                priced_unit: "cup, whole",
                price: 2.0,
                physical: vec![],
                need: wrange(8.0, 16.0, "tbsp"),
                qualifier: Some(DensityQualifier::Whole),
            },
            Case {
                label: "ml zero price",
                priced_val: 100.0,
                priced_unit: "ml",
                price: 0.0,
                physical: vec![],
                need: wamt(250.0, "ml"),
                qualifier: None,
            },
            Case {
                label: "quart to cup",
                priced_val: 1.0,
                priced_unit: "quart",
                price: 5.50,
                physical: vec![],
                need: wamt(3.0, "cup"),
                qualifier: None,
            },
            Case {
                label: "gallon to ml range",
                priced_val: 1.0,
                priced_unit: "gallon",
                price: 4.20,
                physical: vec![],
                need: wrange(250.0, 500.0, "ml"),
                qualifier: None,
            },
            Case {
                label: "medium via weight",
                priced_val: 1.0,
                priced_unit: "medium",
                price: 0.90,
                physical: vec![(1.0, "medium", 118.0, "g")],
                need: wamt(59.0, "g"),
                qualifier: None,
            },
            Case {
                label: "stalk medium",
                priced_val: 1.0,
                priced_unit: "stalk, medium",
                price: 0.45,
                physical: vec![(1.0, "stalk, medium", 40.0, "g")],
                need: wamt(80.0, "g"),
                qualifier: None,
            },
            Case {
                label: "whole range",
                priced_val: 1.0,
                priced_unit: "whole",
                price: 1.50,
                physical: vec![(1.0, "each", 200.0, "g")],
                need: wrange(1.0, 3.0, "whole"),
                qualifier: None,
            },
            Case {
                label: "bag direct",
                priced_val: 1.0,
                priced_unit: "bag",
                price: 3.49,
                physical: vec![(1.0, "bag", 454.0, "g")],
                need: wamt(227.0, "g"),
                qualifier: None,
            },
            Case {
                label: "bunch direct",
                priced_val: 1.0,
                priced_unit: "bunch",
                price: 2.25,
                physical: vec![(1.0, "bunch", 85.0, "g")],
                need: wamt(1.0, "bunch"),
                qualifier: None,
            },
            Case {
                label: "stick to tbsp",
                priced_val: 1.0,
                priced_unit: "stick",
                price: 1.25,
                physical: vec![],
                need: wamt(4.0, "tbsp"),
                qualifier: None,
            },
            Case {
                label: "leaves plural and singular",
                priced_val: 10.0,
                priced_unit: "leaves",
                price: 2.0,
                physical: vec![],
                need: wamt(5.0, "leaf"),
                qualifier: None,
            },
            Case {
                label: "bean point",
                priced_val: 2.0,
                priced_unit: "bean",
                price: 5.0,
                physical: vec![],
                need: wamt(1.0, "bean"),
                qualifier: None,
            },
            Case {
                label: "radish via weight",
                priced_val: 1.0,
                priced_unit: "radish",
                price: 0.25,
                physical: vec![(1.0, "radish", 20.0, "g")],
                need: wamt(60.0, "g"),
                qualifier: None,
            },
            Case {
                label: "seconds to minutes",
                priced_val: 60.0,
                priced_unit: "seconds",
                price: 3.0,
                physical: vec![],
                need: wamt(2.0, "minute"),
                qualifier: None,
            },
            Case {
                label: "ft direct",
                priced_val: 1.0,
                priced_unit: "ft",
                price: 1.75,
                physical: vec![],
                need: wamt(2.0, "ft"),
                qualifier: None,
            },
            Case {
                label: "chopped qualifier on physical density",
                priced_val: 1.0,
                priced_unit: "lb",
                price: 4.0,
                physical: vec![(1.0, "cup, chopped", 150.0, "g")],
                need: wamt(2.0, "cup"),
                qualifier: Some(DensityQualifier::Chopped),
            },
        ];

        for case in cases {
            let physical_mappings: Vec<_> = case
                .physical
                .iter()
                .map(|&(av, au, bv, bu)| wmap(av, au, bv, bu))
                .collect();
            let measured_product = WProductInput {
                id: "p1".into(),
                unit_mappings: physical_mappings.clone(),
                measured_prices: vec![wmp(case.priced_val, case.priced_unit, case.price)],
                ..Default::default()
            };
            let mut stored_mappings = physical_mappings;
            stored_mappings.push(wmap(
                case.priced_val,
                case.priced_unit,
                case.price,
                "dollar",
            ));
            let stored_product = WProductInput {
                id: "p1".into(),
                unit_mappings: stored_mappings,
                ..Default::default()
            };

            let (measured, m_total, m_upper) =
                cost_single_row(measured_product, vec![case.need.clone()], case.qualifier);
            let (stored, s_total, s_upper) =
                cost_single_row(stored_product, vec![case.need.clone()], case.qualifier);
            assert!(
                matches!(measured, WMeasureResult::Ok(_)),
                "case '{}' failed to resolve measured: {measured:?}",
                case.label
            );
            assert_eq!(
                price_tuple(&measured),
                price_tuple(&stored),
                "case '{}' diverged: measured={measured:?}, stored={stored:?}",
                case.label
            );
            assert_eq!(
                (m_total, m_upper),
                (s_total, s_upper),
                "case '{}' total_price diverged",
                case.label
            );
        }

        // Stored money rows with money on side a or in cents also match measured prices.
        for stored_row in [
            wmap(90.0, "cent", 1.0, "medium"),
            wmap(1.0, "medium", 90.0, "cent"),
            wmap(0.90, "dollar", 1.0, "medium"),
        ] {
            let (measured, m_total, m_upper) = cost_single_row(
                WProductInput {
                    id: "p1".into(),
                    measured_prices: vec![wmp(1.0, "medium", 0.90)],
                    ..Default::default()
                },
                vec![wamt(2.0, "medium")],
                None,
            );
            let (stored, s_total, s_upper) = cost_single_row(
                WProductInput {
                    id: "p1".into(),
                    unit_mappings: vec![stored_row],
                    ..Default::default()
                },
                vec![wamt(2.0, "medium")],
                None,
            );
            assert_eq!(price_tuple(&measured), price_tuple(&stored));
            assert_eq!((m_total, m_upper), (s_total, s_upper));
        }
    }
}
