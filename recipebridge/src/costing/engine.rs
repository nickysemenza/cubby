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
//! - Products share density, food, and nutrition edges. Package edges stay
//!   product-specific for physical conversion as well as price; conflicting
//!   package interpretations are unavailable rather than order-dependent.
//!
//!   Scalar price resolves `each` through the priced product's own package
//!   plus shared edges, then chooses the cheapest product. A price-only
//!   product can borrow an unambiguous sibling package (branded eggs price via
//!   the generic shell's bridge).
//!
//!   That `each` is fractional — 825 g of a 5 lb bag is 0.363763 bags. It relies
//!   on `ingredient` NOT rounding a conversion to a whole count; when it did, every
//!   sub-package amount priced at exactly $0 while still reporting as covered.
//!   `fractional_count_target_keeps_its_fraction` upstream pins that, and
//!   `scalar_priced_product_costs_a_fraction_of_a_package` below pins this end.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use ingredient::unit::{ConversionStep, Measure, MeasureKind, Unit, make_graph};
use ingredient::usage::IngredientUsage;
use ingredient::{DensityQualifier, classify_usage};

use super::consumption::{ComponentSource, PlanTrio, plan_for};
use super::graphs::{ProductGraphs, ResolvedConversion, resolve_on_graph};
use super::types::{
    WBakerPct, WCostingInput, WCostingRecipe, WCostingRow, WMeasureOk, WMeasureResult,
    WMissingByType, WNutrientAmount, WNutrientCoverage, WNutrientTarget, WNutrientsOk,
    WNutrientsResult, WRecipeCosting, WRowKind, WRowMissing, WRowPaths, WRowResult,
};
use crate::WConversionStep;
use crate::decisions::{
    PrimaryLine, ResolvedLine, WRecipeDecisions, has_scoped_decisions, join_path, resolve_line,
};
use crate::food_mappings::WProductInput;
use crate::reconcile::finite;
use crate::{
    WAmount, WMeasureEstimate, WNamedEstimate, WNutritionTotals, WUnavailableReason,
    aggregate_estimates_impl,
};

/// One recipe row paired with its resolved decision state, usage, and the
/// consumption plan that usage implies. Built up front (before the two
/// resolution passes) so each pass reads a stable per-row plan.
struct Planned<'r> {
    row: &'r WCostingRow,
    line_path: String,
    resolved: ResolvedLine,
    measures: Vec<Measure>,
    usage: IngredientUsage,
    plan: PlanTrio,
    /// Whether this row is a flour (the baker's-percentage base), classified
    /// from the resolved row name — see `is_flour`.
    is_flour: bool,
}

/// Synthetic per-batch anchor node for sub-recipe yield scaling in the costing
/// graph. Already lowercase and singular so `Unit::Other` round-trips unchanged.
const SUB_BATCH_UNIT: &str = "cubbybatch";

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

fn usable_yield_measures(recipe: &WCostingRecipe) -> Vec<Measure> {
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
    steps: Vec<ConversionStep>,
}

impl From<ResolvedConversion> for MeasureVal {
    fn from(resolved: ResolvedConversion) -> Self {
        let m = resolved.measure;
        Self {
            value: m.value(),
            unit: m.unit().to_str().into_owned(),
            upper: m.upper_value(),
            steps: resolved.steps,
        }
    }
}

type MeasureRes = Result<MeasureVal, String>;
/// Per-nutrient `(code, lower, upper)` — `upper` is `Some` only when the amount
/// resolved to a range (a ranged written amount, or a ranged sub-recipe rate).
type NutrientsRes = Result<Vec<(String, f64, Option<f64>)>, String>;

/// Price, weight, and nutrient results for one row (the old IngredientPriceInfo).
#[derive(Clone, Debug)]
struct Trio {
    price: MeasureRes,
    gram: MeasureRes,
    nutrients: NutrientsRes,
    calorie_steps: Option<Vec<ConversionStep>>,
    inferred_nutrient_codes: HashSet<String>,
    opted_out_nutrient_codes: HashSet<String>,
}

impl Trio {
    fn all_err(e: impl Into<String>) -> Self {
        let e = e.into();
        Self {
            price: Err(e.clone()),
            gram: Err(e.clone()),
            nutrients: Err(e),
            calorie_steps: None,
            inferred_nutrient_codes: HashSet::new(),
            opted_out_nutrient_codes: HashSet::new(),
        }
    }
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

fn nutrients_are_missing(r: &NutrientsRes) -> bool {
    r.is_err()
}

fn trio_missing(trio: &Trio) -> WRowMissing {
    WRowMissing {
        price: measure_is_missing(&trio.price),
        weight: measure_is_missing(&trio.gram),
        nutrients: nutrients_are_missing(&trio.nutrients),
    }
}

fn scale_measure(r: &MeasureRes, fraction: f64) -> MeasureRes {
    match r {
        Ok(v) => Ok(MeasureVal {
            value: v.value * fraction,
            unit: v.unit.clone(),
            upper: v.upper.map(|u| u * fraction),
            steps: scaled_steps(&v.steps, &v.unit, fraction),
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
            .map(|(code, v, u)| (code.clone(), v * fraction, u.map(|x| x * fraction)))
            .collect()),
        Err(e) => Err(e.clone()),
    }
}

/// Running per-nutrient accumulator: lower sum, upper sum, and whether any
/// contributor was ranged (else the upper is dropped on output). Replaces the
/// positional `(f64, f64, bool)` tuple the fold used to carry.
struct NutrientAcc {
    lo: f64,
    hi: f64,
    any_upper: bool,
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
                .map(|(code, value, upper)| WNutrientAmount {
                    code: code.clone(),
                    value: *value,
                    upper_value: *upper,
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

/// One linked product with a scalar price and its package graph index.
struct PricedProduct {
    price: f64,
    index: usize,
}

/// Per-ingredient mappings synthesized once, plus linked scalar prices.
struct IngredientCtx {
    graphs: ProductGraphs,
    priced: Vec<PricedProduct>,
    opted_out_nutrient_codes: HashSet<String>,
}

impl IngredientCtx {
    fn new(products: &[WProductInput]) -> Self {
        Self {
            graphs: ProductGraphs::new(products),
            priced: products
                .iter()
                .enumerate()
                .filter_map(|(index, product)| {
                    product.price.map(|price| PricedProduct { price, index })
                })
                .collect(),
            opted_out_nutrient_codes: HashSet::new(),
        }
    }

    /// Resolve the written amount to `each` through each priced product's own
    /// price graph, multiply by that product's price, and take the cheapest.
    /// A product whose graph can't reach `each` contributes nothing. Ranges
    /// are preserved by scaling both bounds.
    fn cheapest_price(
        &self,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
    ) -> Option<ResolvedConversion> {
        self.priced
            .iter()
            .filter(|product| product.price.is_finite())
            .filter_map(|product| {
                let each = self.graphs.priced_each(product.index, amounts, qualifier)?;
                let value = each.measure.value() * product.price;
                value.is_finite().then(|| {
                    let upper = each
                        .measure
                        .upper_value()
                        .map(|bound| bound * product.price);
                    let measure = match upper {
                        Some(bound) if bound > value => Measure::with_range("dollar", value, bound),
                        _ => Measure::new("dollar", value),
                    };
                    let mut steps = each.steps;
                    steps.push(ConversionStep {
                        from_unit: Unit::Each,
                        to_unit: Unit::Cent,
                        factor: product.price * 100.0,
                    });
                    ResolvedConversion { measure, steps }
                })
            })
            .min_by(|left, right| left.measure.value().total_cmp(&right.measure.value()))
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
    nutrients: Vec<(String, f64, Option<f64>)>,
    missing: WRowMissing,
    missing_nutrient_codes: HashSet<String>,
    inferred_nutrient_codes: HashSet<String>,
    opted_out_nutrient_codes: HashSet<String>,
}

struct SubRecipePairs {
    inferred_nutrient_codes: HashSet<String>,
    opted_out_nutrient_codes: HashSet<String>,
    pairs: Vec<(Measure, Measure)>,
    missing: WRowMissing,
    missing_nutrient_codes: HashSet<String>,
}

pub(crate) struct Engine<'a> {
    recipes: HashMap<&'a str, &'a WCostingRecipe>,
    ingredients: HashMap<&'a str, IngredientCtx>,
    targets: Vec<Target>,
    /// Fallback for rows referencing an ingredient that wasn't provided —
    /// conversions fail exactly like the TS `mappings = []` path.
    empty_ctx: IngredientCtx,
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
                // Products complete each other's shared mappings while package
                // identities remain separate — see `ProductGraphs`.
                .map(|i| {
                    let mut ctx = IngredientCtx::new(&i.products);
                    ctx.opted_out_nutrient_codes
                        .extend(i.nutrient_opt_out_codes.iter().cloned());
                    (i.id.as_str(), ctx)
                })
                .collect(),
            targets: targets_from(&input.nutrient_targets),
            empty_ctx: IngredientCtx::new(&[]),
            sub_totals: RefCell::new(HashMap::new()),
        }
    }

    pub fn recipe(&self, id: &str) -> Option<&'a WCostingRecipe> {
        self.recipes.get(id).copied()
    }

    fn ctx_for(&self, ingredient_id: &str) -> &IngredientCtx {
        self.ingredients
            .get(ingredient_id)
            .unwrap_or(&self.empty_ctx)
    }

    /// Requested targets absent from a resolved nutrient result. This is
    /// intentionally target-aware: `WNutrientsResult::Ok` means *some*
    /// nutrients resolved, not that all requested nutrients did.
    fn missing_nutrient_codes(&self, nutrients: &NutrientsRes) -> HashSet<String> {
        self.targets
            .iter()
            .filter(|target| {
                !matches!(nutrients, Ok(entries) if entries.iter().any(|(code, value, _)| {
                    code == &target.code && value.is_finite()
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
        recipe: &'r WCostingRecipe,
        path_prefix: &str,
        decisions: &WRecipeDecisions,
    ) -> Vec<Planned<'r>> {
        recipe
            .rows
            .iter()
            .map(|row| {
                let line_path = join_path(path_prefix, &row.id);
                let default_sub = (row.kind == WRowKind::Recipe)
                    .then(|| self.recipe(&row.target_id))
                    .flatten()
                    .and_then(|sub| {
                        sub.default_substitute_ingredient_id
                            .as_deref()
                            .map(|id| (id, sub.default_substitute_ingredient_name.as_deref()))
                    });
                let primary = PrimaryLine {
                    kind: row.kind,
                    target_id: &row.target_id,
                    name: &row.name,
                    amounts: &row.amounts,
                    quantity: row.quantity.as_ref(),
                    modifier: row.modifier.as_deref(),
                    density_qualifier: row.density_qualifier,
                    options: &row.options,
                };
                let resolved = resolve_line(&primary, &line_path, decisions, default_sub);
                let measures = resolved.effective_measures();
                let kept_primary_ingredient = row.kind == WRowKind::Ingredient
                    && resolved.kind == WRowKind::Ingredient
                    && resolved.active_option_index == Some(0);
                let usage = match resolved.kind {
                    WRowKind::Recipe => IngredientUsage::Normal,
                    WRowKind::Ingredient => match row.usage {
                        Some(u) if kept_primary_ingredient && u != IngredientUsage::Normal => u,
                        _ => classify_usage(
                            &resolved.name,
                            resolved.modifier.as_deref(),
                            row.raw_line.as_deref(),
                            row.section_name.as_deref(),
                        ),
                    },
                };
                let plan = plan_for(usage, !measures.is_empty());
                let flour = !resolved.excluded && is_flour(&resolved.name);
                Planned {
                    row,
                    line_path,
                    resolved,
                    measures,
                    usage,
                    plan,
                    is_flour: flour,
                }
            })
            .collect()
    }

    fn unavailable_reason_for_row(&self, p: &Planned<'_>) -> WUnavailableReason {
        if p.resolved.kind == WRowKind::Recipe
            && !has_positive_batch_measure(&p.measures)
            && self
                .recipe(&p.resolved.target_id)
                .is_some_and(|recipe| usable_yield_measures(recipe).is_empty())
        {
            WUnavailableReason::YieldMissing
        } else {
            WUnavailableReason::NoData
        }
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
                        .find(|(code, value, _)| code == &target.code && value.is_finite()),
                    Err(_) => None,
                };
                let estimate = if trio.opted_out_nutrient_codes.contains(&target.code) {
                    WMeasureEstimate::Unavailable {
                        reason: WUnavailableReason::NotApplicable,
                        coverage: None,
                    }
                } else {
                    match resolved {
                        Some((_, lower, upper)) => WMeasureEstimate::known(
                            *lower,
                            upper.and_then(finite),
                            !missing_nutrient_codes.contains(&target.code),
                            1,
                        )
                        .with_inferred_zero(u32::from(
                            trio.inferred_nutrient_codes.contains(&target.code),
                        )),
                        None => WMeasureEstimate::Unavailable {
                            reason: unavailable_reason,
                            coverage: None,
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

    /// Convert one amount to every costing measure through one resolver — the old
    /// `conv_amount_all` + `measuresFromMappings` reshaping, inline. kcal rides
    /// the dedicated Calories conversion and is appended last (TS insertion
    /// order); per-target failures simply drop that nutrient.
    fn measures(
        &self,
        conv: impl Fn(MeasureKind) -> Option<ResolvedConversion>,
        price: Option<ResolvedConversion>,
    ) -> Trio {
        // Resolve every measure from ONE canonical amount, so a row's weight,
        // cost, and nutrients share a single basis (a row is one physical
        // quantity). Prefer a mass amount — the stated weight, resolved exactly
        // via the unit engine's mass identity — over a volume that needs a
        // density. Only fall back to another amount for a measure the canonical
        // one genuinely can't reach.
        // Two independent ways to reach a cost: a linked product's scalar price
        // (resolved via `each`) and a stored money edge in the graph
        // ("499.79 ml = $7.79"). Take the cheaper, extending the same
        // cheapest-wins rule that already picks between priced products — an
        // `or_else` here let a scalar price mask a stored edge that was both
        // cheaper and more precise, which is how olive oil ignored a real
        // per-ml price in favor of a whole-bottle one. Both sides denormalize
        // to `Unit::Dollar`, so the bare value comparison is sound.
        let money = match (price, conv(MeasureKind::Money)) {
            (Some(scalar), Some(edge)) => Some(if edge.measure.value() < scalar.measure.value() {
                edge
            } else {
                scalar
            }),
            (scalar, edge) => scalar.or(edge),
        };
        let weight = conv(MeasureKind::Weight);
        let calories = conv(MeasureKind::Calories);

        let mut entries: Vec<(String, f64, Option<f64>)> = Vec::new();
        let mut kcal_code: Option<&str> = None;
        for t in &self.targets {
            match &t.kind {
                MeasureKind::Calories => kcal_code = Some(&t.code),
                kind => {
                    if let Some(c) = conv(kind.clone()) {
                        entries.push((t.code.clone(), c.measure.value(), c.measure.upper_value()));
                    }
                }
            }
        }
        if let (Some(code), Some(c)) = (kcal_code, &calories) {
            entries.push((code.to_string(), c.measure.value(), c.measure.upper_value()));
        }

        Trio {
            calorie_steps: calories.map(|resolved| resolved.steps),
            price: money
                .map(MeasureVal::from)
                .ok_or_else(|| "Error converting to money".to_string()),
            gram: weight
                .map(MeasureVal::from)
                .ok_or_else(|| "Error converting to weight".to_string()),
            inferred_nutrient_codes: HashSet::new(),
            opted_out_nutrient_codes: HashSet::new(),
            nutrients: if entries.is_empty() {
                Err("No nutrient conversions succeeded".to_string())
            } else {
                Ok(entries)
            },
        }
    }

    fn ingredient_measures(
        &self,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        ctx: &IngredientCtx,
    ) -> Trio {
        let mut trio = self.measures(
            |kind| ctx.graphs.resolve(amounts, qualifier, kind),
            ctx.cheapest_price(amounts, qualifier),
        );
        trio.inferred_nutrient_codes = self
            .targets
            .iter()
            .filter(|target| ctx.graphs.inferred_units.contains(&target.unit))
            .map(|target| target.code.clone())
            .collect();
        trio.opted_out_nutrient_codes = ctx.opted_out_nutrient_codes.clone();
        if let Ok(entries) = &mut trio.nutrients {
            entries.retain(|(code, ..)| !trio.opted_out_nutrient_codes.contains(code));
        }
        trio
    }

    /// The row's own-amount trio (the old `getIngredientMeasures`): sub-recipe
    /// rows roll up their own totals scaled by yield; ingredient rows convert
    /// through their product mappings.
    fn own_trio(
        &self,
        p: &Planned<'_>,
        visited: &HashSet<String>,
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
                        let mut trio = self.measures(
                            |kind| resolve_on_graph(measures, qualifier, &graph, kind),
                            None,
                        );
                        trio.inferred_nutrient_codes = sub.inferred_nutrient_codes;
                        trio.opted_out_nutrient_codes = sub.opted_out_nutrient_codes;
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
                let ctx = self.ctx_for(&p.resolved.target_id);
                (
                    self.ingredient_measures(measures, qualifier, ctx),
                    WRowMissing::default(),
                    HashSet::new(),
                )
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
        visited: &HashSet<String>,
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
                let mut v = visited.clone();
                v.insert(sub_id.to_string());
                let mut sub_taint = false;
                let out =
                    self.cost_recipe_inner(sub, &v, false, &mut sub_taint, line_path, decisions);
                let price_has_known = matches!(
                    out.estimates.cost,
                    WMeasureEstimate::Complete { .. } | WMeasureEstimate::Partial { .. }
                );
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
                let t = SubTotals {
                    inferred_nutrient_codes,
                    opted_out_nutrient_codes,
                    price: out.price,
                    price_upper: out.price_upper,
                    price_has_known,
                    weight: out.weight,
                    weight_upper: out.weight_upper,
                    nutrients: out
                        .nutrients
                        .into_iter()
                        .map(|n| (n.code, n.value, n.upper_value))
                        .collect(),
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

        let batch_anchor = Measure::new(SUB_BATCH_UNIT, 1.0);
        let mut pairs: Vec<(Measure, Measure)> = Vec::new();
        let mut has_batch_yield = false;
        let mut has_weight_yield = false;
        for yield_measure in declared_yields {
            if yield_measure.unit().normalize() == Unit::Batch {
                has_batch_yield = true;
            }
            if matches!(yield_measure.kind(), MeasureKind::Weight) {
                has_weight_yield = true;
            }
            pairs.push((yield_measure, batch_anchor.clone()));
        }
        // Always allow `1 batch` / `1 recipe` (`Unit::Batch`) to scale against
        // one full batch of the sub-recipe unless an explicit batch yield
        // (e.g. "Makes 2 batches") already anchored `Unit::Batch`.
        if !has_batch_yield {
            pairs.push((Measure::new("batch", 1.0), batch_anchor.clone()));
        }
        if totals.price_has_known {
            pairs.push((
                batch_anchor.clone(),
                measure_with_optional_upper("dollar", totals.price, totals.price_upper),
            ));
        }
        if totals.weight > 0.0 && !has_weight_yield {
            pairs.push((
                batch_anchor.clone(),
                measure_with_optional_upper("g", totals.weight, totals.weight_upper),
            ));
        }
        // One mapping per nutrient present in the sub totals, in target order
        // (the kcal target's unit is "kcal", matching the calories path). A
        // ranged sub total makes the edge a range, which the parent conversion
        // scales and propagates.
        for t in &self.targets {
            if let Some((_, value, upper)) =
                totals.nutrients.iter().find(|(code, ..)| *code == t.code)
            {
                pairs.push((
                    batch_anchor.clone(),
                    measure_with_optional_upper(&t.unit, *value, *upper),
                ));
            }
        }
        Some(SubRecipePairs {
            inferred_nutrient_codes: totals.inferred_nutrient_codes,
            opted_out_nutrient_codes: totals.opted_out_nutrient_codes,
            pairs,
            missing: totals.missing,
            missing_nutrient_codes: totals.missing_nutrient_codes,
        })
    }

    /// Measures for an estimated gram weight, converted through the
    /// ingredient's own mappings — calories, sodium, and (tiny) cost all come
    /// from the linked food with no hardcoded per-food constants. Errors when
    /// there's no estimable basis (renders as "—").
    fn estimated_trio(&self, grams: f64, p: &Planned<'_>) -> Trio {
        // `!(grams > 0.0)` also rejects NaN (every NaN comparison is false), so a
        // non-finite basis can't slip past into a poisoned conversion.
        if p.resolved.kind != WRowKind::Ingredient || !grams.is_finite() || grams <= 0.0 {
            return Trio::all_err("no basis for estimate");
        }
        let amounts = [Measure::new("g", grams)];
        let ctx = self.ctx_for(&p.resolved.target_id);
        self.ingredient_measures(&amounts, None, ctx)
    }

    /// Resolve a row's three measures per its plan. Returns the resolved trio
    /// plus the own trio when it was computed (own-gram feeds baker %).
    fn resolve_row(
        &self,
        p: &Planned<'_>,
        basis_grams: f64,
        visited: &HashSet<String>,
        taint: &mut bool,
        decisions: &WRecipeDecisions,
    ) -> (Trio, Option<Trio>, WRowMissing, HashSet<String>) {
        use ComponentSource::{BasisFraction, FlatGrams, Missing, OwnFraction, OwnFull};

        let plan = &p.plan;
        let needs_own = plan
            .sources()
            .iter()
            .any(|s| matches!(s, OwnFull | OwnFraction { .. }));
        let own = needs_own.then(|| self.own_trio(p, visited, taint, decisions));

        // One estimate trio per distinct gram value (in practice: one). Keyed by
        // the f64's bit pattern: the lookup re-derives the grams from the same
        // expression, so bitwise equality is exact.
        let mut est: HashMap<u64, Trio> = HashMap::new();
        for s in plan.sources() {
            let grams = match s {
                BasisFraction { fraction } => fraction * basis_grams,
                FlatGrams { grams } => grams,
                _ => continue,
            };
            est.entry(grams.to_bits())
                .or_insert_with(|| self.estimated_trio(grams, p));
        }
        // Both lookups are Some on the happy path — `est` is filled for every
        // estimate source above, and `own` is Some whenever `needs_own`. The
        // `None` arms below are unreachable today; they exist so a future
        // plan/source mismatch degrades to an error measure instead of panicking
        // at the wasm boundary (a hard browser crash).
        let est_for = |grams: f64| est.get(&grams.to_bits());
        let own_ref = || own.as_ref().map(|o| &o.trio);
        let missing_err = || format!("ingredient {} has no amounts", p.row.id);
        let internal_err = || format!("internal: trio not precomputed for {}", p.row.id);

        let amount_for = |source: ComponentSource, pick: fn(&Trio) -> &MeasureRes| -> MeasureRes {
            match source {
                OwnFull => own_ref().map_or_else(|| Err(internal_err()), |o| pick(o).clone()),
                OwnFraction { fraction } => own_ref()
                    .map_or_else(|| Err(internal_err()), |o| scale_measure(pick(o), fraction)),
                BasisFraction { fraction } => est_for(fraction * basis_grams)
                    .map_or_else(|| Err(internal_err()), |t| pick(t).clone()),
                FlatGrams { grams } => {
                    est_for(grams).map_or_else(|| Err(internal_err()), |t| pick(t).clone())
                }
                Missing => Err(missing_err()),
            }
        };
        let nutrients_for = |source: ComponentSource| -> NutrientsRes {
            match source {
                OwnFull => own_ref().map_or_else(|| Err(internal_err()), |o| o.nutrients.clone()),
                OwnFraction { fraction } => own_ref().map_or_else(
                    || Err(internal_err()),
                    |o| scale_nutrients(&o.nutrients, fraction),
                ),
                BasisFraction { fraction } => est_for(fraction * basis_grams)
                    .map_or_else(|| Err(internal_err()), |t| t.nutrients.clone()),
                FlatGrams { grams } => {
                    est_for(grams).map_or_else(|| Err(internal_err()), |t| t.nutrients.clone())
                }
                Missing => Err(missing_err()),
            }
        };

        let nutrition_source = match plan.nutrients {
            OwnFull | OwnFraction { .. } => own_ref(),
            BasisFraction { fraction } => est_for(fraction * basis_grams),
            FlatGrams { grams } => est_for(grams),
            Missing => None,
        };
        let mut trio = Trio {
            calorie_steps: nutrition_source.and_then(|trio| {
                let steps = trio.calorie_steps.as_ref()?;
                Some(match plan.nutrients {
                    OwnFraction { fraction } => scaled_steps(steps, "kcal", fraction),
                    _ => steps.clone(),
                })
            }),
            inferred_nutrient_codes: nutrition_source
                .map(|trio| trio.inferred_nutrient_codes.clone())
                .unwrap_or_default(),
            opted_out_nutrient_codes: nutrition_source
                .map(|trio| trio.opted_out_nutrient_codes.clone())
                .unwrap_or_default(),
            price: amount_for(plan.cost, |t| &t.price),
            gram: amount_for(plan.weight, |t| &t.gram),
            nutrients: nutrients_for(plan.nutrients),
        };
        if p.resolved.kind == WRowKind::Ingredient {
            trio.opted_out_nutrient_codes.extend(
                self.ctx_for(&p.resolved.target_id)
                    .opted_out_nutrient_codes
                    .iter()
                    .cloned(),
            );
        }
        let own_missing = own.as_ref().map(|o| o.missing).unwrap_or_default();
        let own_missing_nutrient_codes = own
            .as_ref()
            .map(|o| o.missing_nutrient_codes.clone())
            .unwrap_or_default();
        let uses_own = |source: ComponentSource| {
            matches!(
                source,
                ComponentSource::OwnFull | ComponentSource::OwnFraction { .. }
            )
        };
        let missing = WRowMissing {
            price: measure_is_missing(&trio.price) || (uses_own(plan.cost) && own_missing.price),
            weight: measure_is_missing(&trio.gram) || (uses_own(plan.weight) && own_missing.weight),
            nutrients: nutrients_are_missing(&trio.nutrients)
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
    pub fn cost_recipe(&self, recipe: &WCostingRecipe, explain: bool) -> WRecipeCosting {
        self.cost_recipe_with_decisions(recipe, explain, &WRecipeDecisions::new())
    }

    pub fn cost_recipe_with_decisions(
        &self,
        recipe: &WCostingRecipe,
        explain: bool,
        decisions: &WRecipeDecisions,
    ) -> WRecipeCosting {
        let mut taint = false;
        let visited = HashSet::from([recipe.id.clone()]);
        self.cost_recipe_inner(recipe, &visited, explain, &mut taint, "", decisions)
    }

    /// `cost_recipe` with cycle-taint propagation (`taint` flips to true when
    /// any descendant lookup hit the cycle guard — see `sub_totals`).
    fn cost_recipe_inner(
        &self,
        recipe: &WCostingRecipe,
        visited: &HashSet<String>,
        explain: bool,
        taint: &mut bool,
        path_prefix: &str,
        decisions: &WRecipeDecisions,
    ) -> WRecipeCosting {
        let planned = self.classify_planned_rows(recipe, path_prefix, decisions);

        let mut total_price = 0.0_f64;
        let mut total_price_upper = 0.0_f64;
        let mut any_price_upper = false;
        let mut total_weight = 0.0_f64;
        let mut total_weight_upper = 0.0_f64;
        let mut any_weight_upper = false;
        // Per nutrient, in first-appearance order: the upper sum adds (upper ?? lower)
        // so a partially-ranged recipe gives [Σlower, Σupper]; `any_upper` marks
        // whether any contributor was ranged (else the upper is dropped on output).
        let mut total_nutrients: Vec<(String, NutrientAcc)> = Vec::new();
        let mut missing = WMissingByType {
            price: Vec::new(),
            weight: Vec::new(),
            nutrients: Vec::new(),
        };

        // Collect a trio into the running totals, routing failures to
        // missingByType (display names, in resolution order).
        // A non-finite measure (NaN/Inf from a broken mapping) is routed to
        // missingByType, never summed — one poisoned value would otherwise turn
        // the whole persisted total into NaN/Inf.
        let mut fold = |trio: &Trio, missing_flags: WRowMissing, name: &str| {
            match &trio.price {
                Ok(v) if v.value.is_finite() => {
                    let upper = v.upper.and_then(finite);
                    total_price += v.value;
                    total_price_upper += upper.unwrap_or(v.value);
                    any_price_upper |= upper.is_some();
                }
                _ if !missing_flags.price => missing.price.push(name.to_string()),
                _ => {}
            }
            if missing_flags.price {
                missing.price.push(name.to_string());
            }

            match &trio.gram {
                Ok(v) if v.value.is_finite() => {
                    let upper = v.upper.and_then(finite);
                    total_weight += v.value;
                    total_weight_upper += upper.unwrap_or(v.value);
                    any_weight_upper |= upper.is_some();
                }
                _ if !missing_flags.weight => missing.weight.push(name.to_string()),
                _ => {}
            }
            if missing_flags.weight {
                missing.weight.push(name.to_string());
            }

            match &trio.nutrients {
                Ok(entries) => {
                    for (code, lo, hi) in entries {
                        let Some(lo) = finite(*lo) else { continue };
                        let hi = (*hi).and_then(finite);
                        let upper = hi.unwrap_or(lo);
                        match total_nutrients.iter_mut().find(|(c, _)| c == code) {
                            Some((_, acc)) => {
                                acc.lo += lo;
                                acc.hi += upper;
                                acc.any_upper |= hi.is_some();
                            }
                            None => total_nutrients.push((
                                code.clone(),
                                NutrientAcc {
                                    lo,
                                    hi: upper,
                                    any_upper: hi.is_some(),
                                },
                            )),
                        }
                    }
                }
                Err(_) if !missing_flags.nutrients => missing.nutrients.push(name.to_string()),
                Err(_) => {}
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
            }
            outcomes[idx] = Some((trio, own, None, missing_flags, missing_nutrient_codes));
        }

        // Pass 2: basis-dependent and flat estimates, now that the basis is known.
        for idx in deferred {
            let p = &planned[idx];
            let (trio, own, missing_flags, missing_nutrient_codes) =
                self.resolve_row(p, basis_grams, visited, taint, decisions);
            fold(&trio, missing_flags, &p.resolved.name);
            outcomes[idx] = Some((
                trio,
                own,
                Some(basis_grams),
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
                                        && matches!(&trio.nutrients, Ok(entries) if entries.iter().any(|(code, value, _)| {
                                            code == &target.code && value.is_finite()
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
            let unavailable_reason = self.unavailable_reason_for_row(p);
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
                    && (self.ctx_for(&p.resolved.target_id).graphs.has_mappings()
                        || !self.ctx_for(&p.resolved.target_id).priced.is_empty())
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
            price: total_price,
            price_upper: any_price_upper.then_some(total_price_upper),
            weight: total_weight,
            weight_upper: any_weight_upper.then_some(total_weight_upper),
            nutrients: total_nutrients
                .into_iter()
                .map(|(code, acc)| WNutrientAmount {
                    code,
                    value: acc.lo,
                    upper_value: acc.any_upper.then_some(acc.hi),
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
/// row classification and the consumption model while sharing label/USDA
/// mappings, package isolation, and cheapest-price selection.
pub(crate) fn resolve_mapped_food(
    amount: &WAmount,
    products: &[WProductInput],
    nutrient_targets: &[WNutrientTarget],
    nutrient_opt_out_codes: &[String],
) -> (WNutritionTotals, WMeasureEstimate) {
    let engine = Engine {
        recipes: HashMap::new(),
        ingredients: HashMap::new(),
        targets: targets_from(nutrient_targets),
        empty_ctx: IngredientCtx::new(&[]),
        sub_totals: RefCell::new(HashMap::new()),
    };
    let mut ctx = IngredientCtx::new(products);
    ctx.opted_out_nutrient_codes
        .extend(nutrient_opt_out_codes.iter().cloned());
    let amounts = [amount.to_measure()];
    let trio = engine.ingredient_measures(&amounts, None, &ctx);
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
    use super::*;
    use crate::WCostingIngredient;

    fn product(id: &str, price: Option<f64>) -> WProductInput {
        WProductInput {
            id: id.to_string(),
            price,
            unit_mappings: vec![],
            food: None,
        }
    }

    fn input_with(ingredients: Vec<WCostingIngredient>) -> WCostingInput {
        WCostingInput {
            root_ids: vec![],
            recipes: vec![],
            ingredients,
            nutrient_targets: vec![],
            explain: false,
            root_decisions: vec![],
        }
    }

    #[test]
    fn multi_priced_ingredients_select_the_cheapest_price() {
        let input = input_with(vec![WCostingIngredient {
            nutrient_opt_out_codes: vec![],
            id: "ingredient".to_string(),
            products: vec![product("premium", Some(5.0)), product("value", Some(2.0))],
        }]);
        let engine = Engine::new(&input);
        let ctx = engine.ctx_for("ingredient");
        let amounts = [Measure::new("each", 3.0)];
        let price = ctx
            .cheapest_price(&amounts, None)
            .expect("priced each amount");
        assert_eq!(price.measure.value(), 6.0);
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
    fn mapped_label_inferred_zero_retains_provenance() {
        let products: Vec<WProductInput> = serde_json::from_value(serde_json::json!([{
            "id": "synthetic-product", "price": null, "food": null,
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
        );
        let value = serde_json::to_value(&totals.nutrition[0].estimate).unwrap();
        assert_eq!(value["coverage"]["inferredZero"], 1);
        assert_eq!(value["lower"], 0.0);
    }

    #[test]
    fn inferred_zero_measured_override_and_nested_opt_out() {
        let inferred = serde_json::json!({
            "id":"synthetic-product", "price":null,"food":null,"unit_mappings":[{
              "a":{"value":100,"unit":"g"},"b":{"value":0,"unit":"g fat"},
              "sourceMetadata":{"type":"product","productId":"synthetic-product","inferredZero":true}
            }]
        });
        let measured = serde_json::json!({
            "id":"synthetic-measured", "price":null,"food":null,"unit_mappings":[{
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
}
