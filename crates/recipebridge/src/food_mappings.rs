//! Unit-mapping synthesis from product + USDA food data.
//!
//! Port of the synthesis half of `apps/web/src/lib/unit-mapping-utils.ts` — the
//! TS module is now a thin wrapper over the `unit_mappings_from_food` /
//! `product_unit_mappings` exports below. The recipe-costing engine consumes
//! `product_mappings` directly, so client display, server totals, and costing
//! all derive conversion edges from this single implementation.
//!
//! Pure serde + parser code (no JsValue except the export shims) so
//! `cargo test` runs natively.

use std::str::FromStr;

use ingredient::unit::{
    ConversionStep, MeasureKind, convert_measure_with_qualifier_explained, make_graph,
    parse_portion_label, usda_portion_unit, usda_serving_size_unit,
};
use ingredient::{
    DensityQualifier, from_str as parse_ingredient_str,
    unit::{Measure, Unit, singular},
};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::conversion::{WAmountExplainedKind, WAmountExplainedKinds, WConversionStep};
use crate::costing::ProductGraphs;
use crate::{WAmount, WAmounts, WUnitMapping, WUnitMappings};

/// One USDA food portion row (the mapping-relevant subset of `FoodPortion`).
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WFoodPortion {
    pub amount: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub modifier: Option<String>,
    pub gram_weight: f64,
}

/// Branded-food serving metadata, nullable fields straight off the USDA row.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WFoodServing {
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub serving_size: Option<f64>,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "string | null"))]
    pub serving_size_unit: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "string | null"))]
    pub household_serving_fulltext: Option<String>,
}

/// One nutrient amount per 100 g, or per 100 mL for mL-serving branded foods —
/// USDA reports in the label's unit. Pre-filtered (tier-1 only) and
/// pre-labeled by TS — `unit` is the conversion target string ("g protein",
/// "mg sodium", "kcal"), keeping `TIER1_NUTRIENTS` TS-owned.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WNutrientPer100 {
    pub unit: String,
    pub amount: f64,
}

/// Thermal/preparation state inferred from a USDA food description (`raw` vs `cooked`).
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(rename_all = "lowercase")]
pub enum WFoodState {
    Raw,
    Cooked,
}

/// One labelled nutrient value per serving from a package nutrition label.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WLabelNutrientInput {
    pub unit: String,
    pub value: f64,
    #[serde(default)]
    pub inferred_zero: bool,
}

/// Package nutrition-label input for synthesizing `100 g = X <unit>` mappings.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WLabelNutritionInput {
    pub serving_grams: f64,
    pub nutrients: Vec<WLabelNutrientInput>,
}

/// The mapping-relevant subset of a USDA `FoodSummary`.
#[derive(Serialize, Deserialize, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WFoodInput {
    pub fdc_id: u32,
    pub portions: Vec<WFoodPortion>,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "WFoodServing | null"))]
    pub serving: Option<WFoodServing>,
    pub nutrients_per_100: Vec<WNutrientPer100>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WFoodState | null"))]
    pub food_state: Option<WFoodState>,
    /// USDA FDC dataset (`"sr_legacy_food"`, `"foundation_food"`,
    /// `"survey_fndds_food"`, `"branded_food"`, …) used to rank canonical
    /// nutrition sources across sibling products of an ingredient.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub data_type: Option<String>,
}

/// One measured price on a product: `price` dollars for `amount` (e.g. `$6.99`
/// for `1 lb`, or `$2.50` for `1 bunch`). Ordered best-first (paid before saved).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WMeasuredPrice {
    pub amount: WAmount,
    pub price: f64,
}

/// One collapsed average-price group on a product: `price` is the mean
/// unrounded dollar rate per 1 `unit` across `count` observations.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WAveragePrice {
    pub unit: String,
    pub price: f64,
    pub count: u32,
    #[serde(default)]
    pub estimated: bool,
}

/// A product as mapping synthesis sees it: stored mapping rows plus the data
/// synthesized edges derive from. Those fields are required on purpose (mirrors
/// the TS `getAllUnitMappingsFromProduct` contract): omitting one would silently
/// drop a synthesized edge. `name` and `package_form` only name the package for
/// display, so they are optional.
#[derive(Serialize, Deserialize, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WProductInput {
    pub id: String,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "number | null"))]
    pub price: Option<f64>,
    /// Measured prices in dollars for a stated amount, ordered best-first
    /// (paid before saved). Never enters a conversion graph or `unit_mappings`.
    pub measured_prices: Vec<WMeasuredPrice>,
    /// Collapsed average-price groups for consumption and display pricing.
    /// Absent (`None`) preserves legacy measured/stored/scalar resolution.
    /// Never enters a conversion graph, `unit_mappings`, or checkout `package_price`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "WAveragePrice[] | null"))]
    pub average_prices: Option<Vec<WAveragePrice>>,
    /// Stored DB rows — pass through verbatim, keeping their own metadata.
    pub unit_mappings: Vec<WUnitMapping>,
    #[serde(default)]
    #[cfg_attr(feature = "wasm", tsify(type = "WFoodInput | null"))]
    pub food: Option<WFoodInput>,
    /// Catalog title used to name the retail container and to identify loose
    /// produce sold one item at a time for a whole-to-each mapping.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub name: Option<String>,
    /// Explicit retail container (`"jar"`, `"can"`). Wins over every derived
    /// container noun.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub package_form: Option<String>,
    /// Verified formulation this package contains. Products sharing one count
    /// once as a nutrition alternative and may complete each other's nutrient
    /// evidence; their package, serving, and price facts stay separate. Absent
    /// means the product is its own formulation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "wasm", tsify(optional, type = "string | null"))]
    pub formulation_id: Option<String>,
}

#[derive(PartialEq, Eq)]
pub(crate) enum FormulationKey<'a> {
    Verified(&'a str),
    StandaloneProduct(&'a str),
}

impl WProductInput {
    pub(crate) fn formulation_key(&self) -> FormulationKey<'_> {
        self.formulation_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .map_or(
                FormulationKey::StandaloneProduct(&self.id),
                FormulationKey::Verified,
            )
    }
}

/// Provenance of a mapping (mirrors the TS `sourceMetadata` discriminated union
/// in `@cubby/schemas/unitmapping` — same tag + field names).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum WSourceMetadata {
    Product {
        #[serde(rename = "productId")]
        product_id: String,
        #[serde(
            rename = "inferredZero",
            default,
            skip_serializing_if = "is_false",
            deserialize_with = "deserialize_inferred_zero"
        )]
        #[cfg_attr(feature = "wasm", tsify(optional))]
        inferred_zero: bool,
    },
    Food {
        #[serde(rename = "fdcId")]
        fdc_id: u32,
    },
    Manual,
}

fn deserialize_inferred_zero<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<bool, D::Error> {
    Option::<bool>::deserialize(deserializer).map(|value| value.unwrap_or(false))
}

fn is_false(value: &bool) -> bool {
    !value
}

fn amount(value: f64, unit: impl Into<String>) -> WAmount {
    WAmount {
        unit: unit.into(),
        value,
        upper_value: None,
    }
}

/// Serving-size mapping from branded food info, household text parsed by the
/// ingredient parser. `None` when any field is null or unparseable.
fn serving_mapping(fdc_id: u32, serving: &WFoodServing) -> Option<WUnitMapping> {
    let serving_size = serving.serving_size?;
    if !serving_size.is_finite() || serving_size <= 0.0 {
        return None;
    }
    let unit_raw = serving.serving_size_unit.as_deref()?;
    let household = serving.household_serving_fulltext.as_deref()?;

    let parsed = parse_ingredient_str(household);
    let effective = parsed.effective_measures();
    let mut b = WAmount::from(effective.last()?);

    // INVARIANT: bare counts may enter the conversion graph only from *recipe
    // amounts*, never from serving metadata. Relabel a bare count ("whole" /
    // "each" / "") with the household word the parser read as the primary name
    // — through the parser's own `singular`, so the emitted unit matches
    // exactly how that word parses on a recipe line — falling back to a
    // generic "serving" unit.
    if b.unit == "whole" || b.unit == "each" || b.unit.is_empty() {
        let household_unit = singular(parsed.primary_name().trim());
        b.unit = if household_unit.is_empty() {
            "serving".to_string()
        } else {
            household_unit.into_owned()
        };
    }

    Some(WUnitMapping {
        a: amount(serving_size, usda_serving_size_unit(unit_raw)?),
        b,
        source: Some("USDA FDC serving".to_string()),
        source_metadata: Some(WSourceMetadata::Food { fdc_id }),
    })
}

/// A label's stated mass or volume defines one serving independently of the
/// household description ("2 scoops", "1/2 cup", or absent).
fn canonical_serving_mapping(fdc_id: u32, serving: &WFoodServing) -> Option<WUnitMapping> {
    let value = serving.serving_size?;
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    let unit = usda_serving_size_unit(serving.serving_size_unit.as_deref()?)?;
    if unit != "g" && unit != "ml" {
        return None;
    }
    Some(WUnitMapping {
        a: amount(1.0, "serving"),
        b: amount(value, unit),
        source: Some("USDA label serving".to_string()),
        source_metadata: Some(WSourceMetadata::Food { fdc_id }),
    })
}

fn mentions_serving(mapping: &WUnitMapping) -> bool {
    [&mapping.a.unit, &mapping.b.unit]
        .iter()
        .any(|unit| singular(unit.trim()).eq_ignore_ascii_case("serving"))
}

/// USDA portion row → weight mapping.
fn portion_mapping(p: &WFoodPortion, fdc_id: u32) -> WUnitMapping {
    WUnitMapping {
        a: amount(
            p.amount,
            usda_portion_unit(p.modifier.as_deref().unwrap_or("portion")),
        ),
        b: amount(p.gram_weight, "g"),
        source: Some("USDA portion".to_string()),
        source_metadata: Some(WSourceMetadata::Food { fdc_id }),
    }
}

/// The unit USDA's per-100 nutrient figures are stated in for this food.
fn nutrient_basis_unit(food: &WFoodInput) -> &'static str {
    serving_basis(
        food.serving
            .as_ref()
            .and_then(|s| s.serving_size_unit.as_deref()),
    )
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WFoodPortionOption {
    pub label: String,
    pub grams: f64,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WFoodPortionOptions(pub Vec<WFoodPortionOption>);

/// Preserve the qualifier that distinguishes sizes. Never pick the first
/// conversion when two observations disagree about the same named portion.
pub fn named_food_portions(food: &WFoodInput) -> Vec<WFoodPortionOption> {
    if nutrient_basis_unit(food) != "g" {
        return vec![];
    }
    let mut options = std::collections::BTreeMap::new();
    for p in &food.portions {
        let Some(label) = p.modifier.as_deref().map(str::trim) else {
            continue;
        };
        let key = label.to_lowercase();
        if matches!(
            key.as_str(),
            "" | "portion" | "serving" | "quantity not specified" | "nfs"
        ) || !label.chars().any(char::is_alphabetic)
            || p.amount <= 0.0
        {
            continue;
        }
        let grams = p.gram_weight / p.amount;
        if !grams.is_finite() || grams <= 0.0 {
            continue;
        }
        options
            .entry(key)
            .and_modify(|known: &mut Option<WFoodPortionOption>| {
                if known.as_ref().is_some_and(|x| x.grams != grams) {
                    *known = None;
                }
            })
            .or_insert_with(|| {
                Some(WFoodPortionOption {
                    label: label.into(),
                    grams,
                })
            });
    }
    options.into_values().flatten().collect()
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn food_portion_options(food: WFoodInput) -> WFoodPortionOptions {
    WFoodPortionOptions(named_food_portions(&food))
}

/// Per-nutrient `100 <basis> = X <target>` edges (e.g. `100 g = 15 g
/// protein`, or `100 ml = 5.42 g protein` for an mL-serving branded food).
fn nutrition_mappings(food: &WFoodInput) -> impl Iterator<Item = WUnitMapping> + '_ {
    let basis = nutrient_basis_unit(food);
    food.nutrients_per_100
        .iter()
        .filter(|n| n.amount.is_finite() && n.amount >= 0.0)
        .map(move |n| WUnitMapping {
            a: amount(100.0, basis),
            b: amount(n.amount, n.unit.clone()),
            source: Some("USDA nutrition".to_string()),
            source_metadata: Some(WSourceMetadata::Food {
                fdc_id: food.fdc_id,
            }),
        })
}

/// When a USDA food publishes a `medium` portion (e.g. `1 medium = 110 g` for
/// raw yellow onion) without an explicit `whole` portion, synthesize a default
/// `whole` edge so recipes written `"1 onion"` resolve weight and nutrition.
fn default_whole_from_medium_portion(food: &WFoodInput) -> Option<WUnitMapping> {
    let has_whole = food.portions.iter().any(|p| {
        usda_portion_unit(p.modifier.as_deref().unwrap_or("portion")).eq_ignore_ascii_case("whole")
    });
    if has_whole {
        return None;
    }
    let mut grams = None;
    for portion in &food.portions {
        if !usda_portion_unit(portion.modifier.as_deref().unwrap_or("portion"))
            .eq_ignore_ascii_case("medium")
        {
            continue;
        }
        let value = portion.gram_weight / portion.amount;
        if !portion.amount.is_finite()
            || portion.amount <= 0.0
            || !value.is_finite()
            || value <= 0.0
        {
            continue;
        }
        if grams.is_some_and(|previous| previous != value) {
            return None;
        }
        grams = Some(value);
    }
    Some(WUnitMapping {
        a: amount(1.0, "whole"),
        b: amount(grams?, "g"),
        source: Some("USDA portion (medium)".to_string()),
        source_metadata: Some(WSourceMetadata::Food {
            fdc_id: food.fdc_id,
        }),
    })
}

/// Stored rows that describe the product itself. A price per whole or per
/// serving does not say how big either one is.
fn physical_rows(product: &WProductInput) -> impl Iterator<Item = &WUnitMapping> {
    product.unit_mappings.iter().filter(|mapping| {
        let (a, b) = mapping.to_pair();
        a.kind() != MeasureKind::Money && b.kind() != MeasureKind::Money
    })
}

fn has_explicit_whole_mapping(product: &WProductInput) -> bool {
    physical_rows(product)
        .any(|m| m.a.unit.eq_ignore_ascii_case("whole") || m.b.unit.eq_ignore_ascii_case("whole"))
}

/// True when a product's catalog title explicitly identifies one individually
/// sold loose item (`"Synthetic Yellow Onion, 1 Each"`) with no retail container
/// or multi-item pack/weight qualifiers.
fn is_single_loose_each_product(product: &WProductInput) -> bool {
    if product.package_form.is_some() || has_explicit_whole_mapping(product) {
        return false;
    }
    let Some(name) = product.name.as_deref() else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    let has_one_each = tokens.array_windows().any(|w| w == &["1", "each"]);
    if !has_one_each {
        return false;
    }
    const PACK_WORDS: &[&str] = &[
        "bag",
        "bagged",
        "box",
        "pack",
        "pk",
        "jar",
        "can",
        "bottle",
        "carton",
        "pouch",
        "tub",
        "clamshell",
        "container",
        "bunch",
        "g",
        "oz",
        "lb",
        "lbs",
        "kg",
        "ml",
        "qt",
        "gal",
        "liter",
        "count",
        "ct",
    ];
    !tokens.iter().any(|t| {
        if PACK_WORDS.contains(t) {
            return true;
        }
        let unit_part = t.trim_start_matches(|c: char| c.is_ascii_digit());
        !unit_part.is_empty()
            && unit_part.len() < t.len()
            && matches!(
                unit_part,
                "g" | "kg" | "oz" | "lb" | "lbs" | "ml" | "l" | "qt" | "gal" | "ct" | "pk"
            )
    })
}

/// Per-product `1 whole = 1 each` bridge for single loose produce sold as
/// `"…, 1 Each"`, keeping bagged/boxed retail products isolated from `whole`.
fn single_item_whole_each_mapping(product: &WProductInput) -> Option<WUnitMapping> {
    if !is_single_loose_each_product(product) {
        return None;
    }
    Some(WUnitMapping {
        a: amount(1.0, "whole"),
        b: amount(1.0, "each"),
        source: Some("title: 1 each".to_string()),
        source_metadata: Some(WSourceMetadata::Product {
            product_id: product.id.clone(),
            inferred_zero: false,
        }),
    })
}

// A named USDA reference is a fallback. Preserve the original NLEA unit
// for saved quantities. Never promote a clove, cup, or medium fruit.
pub fn food_serving(food: &WFoodInput) -> Option<WUnitMapping> {
    if let Some(label) = food
        .serving
        .as_ref()
        .and_then(|s| canonical_serving_mapping(food.fdc_id, s))
    {
        return Some(label);
    }
    let mut grams = None;
    let mut nlea = false;
    for p in &food.portions {
        let Some(name) = p.modifier.as_deref() else {
            continue;
        };
        let name = name
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_ascii_lowercase();
        match name.as_str() {
            "nlea serving" | "nlea servings" => nlea = true,
            "serving" | "servings" => (),
            _ => continue,
        }
        let value = p.gram_weight / p.amount;
        if p.amount <= 0.0
            || !value.is_finite()
            || value <= 0.0
            || grams.is_some_and(|old| old != value)
        {
            return None;
        }
        grams = Some(value);
    }
    Some(WUnitMapping {
        a: amount(1.0, "serving"),
        b: amount(grams?, "g"),
        source: Some(
            if nlea {
                "USDA NLEA serving"
            } else {
                "USDA serving portion"
            }
            .to_string(),
        ),
        source_metadata: Some(WSourceMetadata::Food {
            fdc_id: food.fdc_id,
        }),
    })
}

fn food_measures(
    food: &WFoodInput,
    include_default_whole: bool,
    explicit_serving: bool,
) -> impl Iterator<Item = WUnitMapping> + '_ {
    food.portions
        .iter()
        .map(|p| portion_mapping(p, food.fdc_id))
        .filter(|m| !mentions_serving(m))
        .chain(
            include_default_whole
                .then(|| default_whole_from_medium_portion(food))
                .flatten(),
        )
        .chain(
            food.serving
                .as_ref()
                .and_then(|s| serving_mapping(food.fdc_id, s))
                .filter(|m| !mentions_serving(m)),
        )
        .chain((!explicit_serving).then(|| food_serving(food)).flatten())
}

type PhysicalUnit = (Unit, Option<DensityQualifier>);

fn physical_unit(measure: &Measure) -> Option<PhysicalUnit> {
    let (unit, qualifier) = parse_portion_label(&measure.unit().to_str());
    match unit.kind() {
        MeasureKind::Weight => Some((Unit::Gram, qualifier)),
        MeasureKind::Volume => Some((Unit::Milliliter, qualifier)),
        MeasureKind::Other(_) => Some((unit.normalize(), qualifier)),
        _ => None,
    }
}

fn physical_edge(mapping: &WUnitMapping) -> Option<(PhysicalUnit, PhysicalUnit)> {
    let (a, b) = mapping.to_pair();
    // An invalid or one-way measurement cannot replace a USDA conversion.
    if [&a, &b].into_iter().any(|m| {
        [m.value(), m.upper_value().unwrap_or(m.value())]
            .into_iter()
            .any(|value| !value.is_finite() || value <= 0.0)
    }) {
        return None;
    }
    Some((physical_unit(&a)?, physical_unit(&b)?))
}

/// Keep USDA as a fallback for physical quantities the product does not define.
/// US and metric volume use separate graph nodes connected by a fixed bridge,
/// so ordering the edges alone would still let a direct USDA route win.
fn product_food_measures<'a>(
    product: &'a WProductInput,
    food: &'a WFoodInput,
) -> impl Iterator<Item = WUnitMapping> + 'a {
    let saved_edges: Vec<_> = product
        .unit_mappings
        .iter()
        .filter_map(physical_edge)
        .collect();
    food_measures(
        food,
        !has_explicit_whole_mapping(product),
        physical_rows(product).any(mentions_serving),
    )
    .filter(move |mapping| {
        physical_edge(mapping).is_none_or(|(a, b)| {
            !saved_edges
                .iter()
                .any(|(x, y)| (x == &a && y == &b) || (x == &b && y == &a))
        })
    })
}

pub fn mappings_from_food(food: &WFoodInput) -> Vec<WUnitMapping> {
    food_measures(food, true, false)
        .chain(nutrition_mappings(food))
        .collect()
}

/// The synthetic `1 each = $price` costing edge. Price lives on the scalar
/// `product.price` column (source of truth), projected into the graph at
/// compute time — same read-time synthesis as the USDA edges.
///
/// The shared `each` anchor is used when the public product-mappings export
/// presents one product's price alongside its unit mappings. The costing engine
/// deliberately keeps these synthetic edges out of its shared ingredient graph:
/// an ingredient can have several priced products, and costing selects the
/// cheapest product only after resolving the ingredient amount to `each`.
fn price_mapping(price: Option<f64>, product_id: &str) -> Option<WUnitMapping> {
    let price = price?;
    Some(WUnitMapping {
        a: amount(1.0, "each"),
        b: amount(price, "dollar"),
        source: Some("price".to_string()),
        source_metadata: Some(WSourceMetadata::Product {
            product_id: product_id.to_string(),
            inferred_zero: false,
        }),
    })
}

/// All unit mappings for a product: stored rows (verbatim, keeping their own
/// metadata), single-unit `1 Each` bridge, food-derived edges, then price.
pub fn product_mappings(product: &WProductInput) -> Vec<WUnitMapping> {
    product
        .unit_mappings
        .iter()
        .cloned()
        .chain(single_item_whole_each_mapping(product))
        .chain(
            product.food.iter().flat_map(|food| {
                product_food_measures(product, food).chain(nutrition_mappings(food))
            }),
        )
        .chain(price_mapping(product.price, &product.id))
        .collect()
}

/// How complete and reliable a USDA dataset is as nutrition evidence:
/// SR Legacy (4) > Foundation (3) > Survey FNDDS (2) > unlabelled non-branded
/// reference food (1) > Branded (0).
pub(crate) fn usda_food_rank(food: &WFoodInput) -> u8 {
    match food.data_type.as_deref().map(str::trim) {
        Some("sr_legacy_food") => 4,
        Some("foundation_food") => 3,
        Some("survey_fndds_food") => 2,
        Some("branded_food") => 0,
        _ => u8::from(food.serving.is_none()),
    }
}

/// One product's non-price conversion edges, split by what they describe.
///
/// Costing evaluates each product alone (`ProductAlternatives`). Shopping plans
/// one need across products and merges `shared` (`ProductGraphs::new`), where
/// the `package` split matters: every product's `1 each = <size>` normalizes
/// onto the one `whole ↔ g` edge, and a graph keeps only the last one written.
///
/// Neither `package` nor `shared` ever carries money edges; stored money rows
/// live in `money` so each resolves on its own single-edge graph without
/// bridging physical units.
pub(crate) struct ProductPairs {
    /// Physical stored rows that mention a bare count (`each`/`whole`): the
    /// product's own package. Never food-derived — a USDA `1 whole = 50 g`
    /// portion describes the ingredient, and `serving_mapping` relabels bare
    /// counts.
    pub package: Vec<(Measure, Measure)>,
    /// Physical unit/density/portion/serving edges, plus any manual non-label,
    /// non-USDA nutrient rows. Never contains money rows.
    pub shared: Vec<(Measure, Measure)>,
    /// Valid stored money rows oriented as `(amount, money)` (either side may
    /// have been money; dollars or cents).
    pub money: Vec<(Measure, Measure)>,
    /// Nutrition printed on this product's package label.
    pub label: Vec<(Measure, Measure)>,
    /// Zeros inferred from what the label omits.
    pub inferred: Vec<(Measure, Measure)>,
    /// Nutrition from the linked USDA food. Beside a label it only fills
    /// nutrients the label does not print, so a caller must withhold
    /// `nutrients_per_100` when that food is not the labelled formulation.
    pub usda: Vec<(Measure, Measure)>,
    /// [`usda_food_rank`] of the linked food.
    pub usda_rank: u8,
}

fn mentions_package_unit(pair: &(Measure, Measure)) -> bool {
    pair.0.unit().normalize() == Unit::Each || pair.1.unit().normalize() == Unit::Each
}

/// Extract a valid stored money row oriented as `(amount, money)` when exactly
/// one side is `MeasureKind::Money`. Returns `None` for non-money pairs,
/// money-to-money pairs, or non-finite / out-of-range bounds.
pub(crate) fn stored_money_edge(pair: (Measure, Measure)) -> Option<(Measure, Measure)> {
    let a_money = pair.0.kind() == MeasureKind::Money;
    let b_money = pair.1.kind() == MeasureKind::Money;
    if a_money == b_money {
        return None;
    }
    let (amount, money) = if b_money {
        (pair.0, pair.1)
    } else {
        (pair.1, pair.0)
    };
    if amount.unit().to_str().trim().is_empty()
        || !amount.value().is_finite()
        || amount.value() <= 0.0
        || amount
            .upper_value()
            .is_some_and(|upper| !upper.is_finite() || upper <= 0.0)
        || !money.value().is_finite()
        || money.value() < 0.0
        || money
            .upper_value()
            .is_some_and(|upper| !upper.is_finite() || upper < 0.0)
    {
        return None;
    }
    Some((amount, money))
}

fn is_label_nutrition_mapping(mapping: &WUnitMapping) -> bool {
    mapping.source.as_deref() == Some("label nutrition")
}

pub(crate) fn product_non_price_mapping_pairs(product: &WProductInput) -> ProductPairs {
    let mut inferred = Vec::new();
    let mut label = Vec::new();
    let mut package = Vec::new();
    let mut shared = Vec::new();
    let mut money = Vec::new();

    for mapping in &product.unit_mappings {
        if matches!(
            mapping.source_metadata,
            Some(WSourceMetadata::Product {
                inferred_zero: true,
                ..
            })
        ) {
            inferred.push(mapping.to_pair());
            continue;
        }
        if is_label_nutrition_mapping(mapping) {
            label.push(mapping.to_pair());
            continue;
        }
        let pair = mapping.to_pair();
        if pair.0.kind() == MeasureKind::Money || pair.1.kind() == MeasureKind::Money {
            if let Some(edge) = stored_money_edge(pair) {
                money.push(edge);
            }
            continue;
        }
        if mentions_package_unit(&pair) {
            package.push(pair);
        } else {
            shared.push(pair);
        }
    }

    if let Some(single_each) = single_item_whole_each_mapping(product) {
        package.push(single_each.to_pair());
    }

    let mut usda = Vec::new();
    if let Some(food) = product.food.as_ref() {
        shared.extend(product_food_measures(product, food).map(|m| m.to_pair()));
        usda.extend(nutrition_mappings(food).map(|m| m.to_pair()));
    }

    // Meal food calculation adds the package label's explicit serving weight
    // to `unit_mappings`. Repeat it last so the label's serving and nutrients
    // refer to the same portion.
    shared.extend(
        product
            .unit_mappings
            .iter()
            .filter(|mapping| mapping.source.as_deref() == Some("label serving"))
            .map(WUnitMapping::to_pair),
    );

    ProductPairs {
        package,
        shared,
        money,
        label,
        inferred,
        usda,
        usda_rank: product.food.as_ref().map_or_default(usda_food_rank),
    }
}

/// All unit mappings derivable from one USDA food: portion edges, the
/// (bare-count-guarded) branded serving edge, and per-nutrient `100 g = X`
/// edges. The TS `unitMappingsFromFood` is a thin wrapper over this.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn unit_mappings_from_food(food: WFoodInput) -> WUnitMappings {
    WUnitMappings(mappings_from_food(&food))
}

/// All unit mappings for a product: stored rows (verbatim), food-derived edges,
/// and the synthesized `1 each = $price` edge. The TS
/// `getAllUnitMappingsFromProduct` is a thin wrapper over this; the costing
/// engine consumes the same synthesis internally.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn product_unit_mappings(product: WProductInput) -> WUnitMappings {
    WUnitMappings(product_mappings(&product))
}

fn has_ascii_word(haystack: &str, word: &str) -> bool {
    let h = haystack.as_bytes();
    let w = word.as_bytes();
    if w.is_empty() || w.len() > h.len() {
        return false;
    }
    let is_word_byte = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let mut start = 0;
    while start + w.len() <= h.len() {
        if &h[start..start + w.len()] == w {
            let left_ok = start == 0 || !is_word_byte(h[start - 1]);
            let right_ok = start + w.len() == h.len() || !is_word_byte(h[start + w.len()]);
            if left_ok && right_ok {
                return true;
            }
        }
        start += 1;
    }
    false
}

/// Derive unambiguous thermal/preparation state (`raw` vs `cooked`) from a USDA
/// food description's comma-separated clauses. Returns `None` when absent or
/// ambiguous (e.g. `"prepared from dry"`).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn usda_food_state(description: &str) -> Option<WFoodState> {
    const RAW_WORDS: &[&str] = &["raw", "uncooked"];
    const DRY_EXCLUDES: &[&str] = &[
        "dry-roasted",
        "dry roasted",
        "dry mix",
        "sun-dried",
        "sun dried",
        "freeze-dried",
        "freeze dried",
    ];
    const COOKED_WORDS: &[&str] = &[
        "cooked",
        "boiled",
        "steamed",
        "roasted",
        "baked",
        "braised",
        "broiled",
        "grilled",
        "fried",
        "pan-fried",
        "pan fried",
        "pan-browned",
        "pan browned",
        "simmered",
        "poached",
        "stewed",
        "microwaved",
        "rotisserie",
    ];

    let mut saw_raw = false;
    let mut saw_cooked = false;
    for raw_clause in description.split(',') {
        let clause = raw_clause.trim().to_ascii_lowercase();
        if clause.is_empty() {
            continue;
        }
        let is_raw_word = RAW_WORDS.iter().any(|w| has_ascii_word(&clause, w));
        let is_dry_raw = has_ascii_word(&clause, "dry")
            && !DRY_EXCLUDES.iter().any(|w| has_ascii_word(&clause, w))
            && !clause.contains("prepared");
        if is_raw_word || is_dry_raw {
            saw_raw = true;
        }
        if COOKED_WORDS.iter().any(|w| has_ascii_word(&clause, w)) {
            saw_cooked = true;
        }
    }
    match (saw_raw, saw_cooked) {
        (true, false) => Some(WFoodState::Raw),
        (false, true) => Some(WFoodState::Cooked),
        _ => None,
    }
}

/// The basis unit USDA's per-100 nutrient figures are stated in for a food's
/// serving unit (`"ml"` for mL-serving branded foods, else `"g"`).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn serving_basis_unit(serving_size_unit: Option<String>) -> String {
    serving_basis(serving_size_unit.as_deref()).to_owned()
}

/// Canonical comparable unit spelling from the engine's own unit parser.
/// Recognized units normalize to their canonical spelling (`"cups"` / `"Cup"` → `"cup"`,
/// `"tablespoons"` → `"tbsp"`). Unrecognized custom units stay trimmed and lowercased
/// without singularizing, so labels like `"bag XS"` and `"bag X"` never merge.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn normalize_unit(unit: &str) -> String {
    let trimmed = unit.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    match Measure::new(trimmed, 1.0).unit().normalize() {
        Unit::Other(_) => trimmed.to_lowercase(),
        known => known.to_str().into_owned(),
    }
}

fn serving_basis(unit: Option<&str>) -> &'static str {
    if unit.and_then(usda_serving_size_unit) == Some("ml") {
        "ml"
    } else {
        "g"
    }
}

/// Synthesize `100 g = X <unit>` unit mappings from a product's package
/// nutrition label, scaling per-serving amounts to per-100 g with the same
/// non-finite/negative guards as `nutrition_mappings`.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn label_nutrition_mappings(product_id: &str, label: WLabelNutritionInput) -> WUnitMappings {
    if !label.serving_grams.is_finite() || label.serving_grams <= 0.0 {
        return WUnitMappings(Vec::new());
    }
    let mut mappings = Vec::new();
    for entry in label.nutrients {
        let per_100 = if entry.inferred_zero {
            0.0
        } else {
            if !entry.value.is_finite() || entry.value < 0.0 {
                continue;
            }
            (entry.value / label.serving_grams) * 100.0
        };
        if !per_100.is_finite() || per_100 < 0.0 {
            continue;
        }
        mappings.push(WUnitMapping {
            a: amount(100.0, "g"),
            b: amount(per_100, entry.unit),
            source: Some("label nutrition".to_owned()),
            source_metadata: Some(WSourceMetadata::Product {
                product_id: product_id.to_owned(),
                inferred_zero: entry.inferred_zero,
            }),
        });
    }
    WUnitMappings(mappings)
}

/// One page crosses the JS/WASM boundary once, preserving its input order.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
#[serde(transparent)]
pub struct WProductDisplayInputs(pub Vec<WProductInput>);

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WNaturalUnitPrice {
    pub unit: String,
    pub price: f64,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WProductDisplay {
    pub id: String,
    pub mappings: Vec<WUnitMapping>,
    pub natural: Option<WNaturalUnitPrice>,
    pub per_gram: Option<f64>,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WProductDisplays(pub Vec<WProductDisplay>);

/// `(number | undefined)[]` (`transparent` → `type WOptionalPrices = (number | undefined)[]`),
/// the batched output of [`price_product_amounts`].
#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WOptionalPrices(pub Vec<Option<f64>>);

/// Price each amount for one product using the shared costing money resolver
/// (convertible average-price groups when supplied, else first convertible
/// measured price or stored money conversion compared against per-each).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn price_product_amounts(product: WProductInput, amounts: WAmounts) -> WOptionalPrices {
    let graphs = ProductGraphs::new([&product]);
    let prices = [product.price];
    WOptionalPrices(
        amounts
            .0
            .iter()
            .map(|amount| {
                if !amount.value.is_finite()
                    || amount.value < 0.0
                    || amount
                        .upper_value
                        .is_some_and(|upper| !upper.is_finite() || upper < 0.0)
                {
                    return None;
                }
                let measure = amount.to_measure();
                graphs
                    .cheapest_money(&prices, std::slice::from_ref(&measure), None)
                    .map(|resolved| resolved.measure.value())
                    .filter(|value| value.is_finite())
            })
            .collect(),
    )
}

fn round_sig(value: f64, sig: i32) -> f64 {
    if value == 0.0 || !value.is_finite() {
        return value;
    }
    let digits = (sig - 1) - value.abs().log10().floor() as i32;
    let power = 10f64.powi(digits);
    (value * power).round() / power
}

fn money_dollars(measure: &Measure) -> Option<(f64, Option<f64>)> {
    let scale = match measure.unit().normalize() {
        Unit::Dollar => 1.0,
        Unit::Cent => 0.01,
        _ => return None,
    };
    let lower = measure.value() * scale;
    if !lower.is_finite() || lower < 0.0 {
        return None;
    }
    let upper = measure
        .upper_value()
        .map(|bound| bound * scale)
        .filter(|bound| bound.is_finite() && *bound > lower);
    Some((lower, upper))
}

fn invert_conversion_steps(
    steps: &[ConversionStep],
    expected_from: &Unit,
) -> Option<Vec<WConversionStep>> {
    if steps.is_empty() || steps.first()?.from_unit != *expected_from {
        return None;
    }
    let mut reversed = Vec::with_capacity(steps.len());
    for step in steps.iter().rev() {
        if !step.factor.is_finite() || step.factor <= 0.0 {
            return None;
        }
        let inv = 1.0 / step.factor;
        if !inv.is_finite() {
            return None;
        }
        reversed.push(WConversionStep {
            from_unit: step.to_unit.to_str().into_owned(),
            to_unit: step.from_unit.to_str().into_owned(),
            factor: inv,
        });
    }
    Some(reversed)
}

/// Explain conversions from `amount_w` to every kind in `target_kinds` across one
/// or more linked products without pooling siblings or leaking replaced scalar /
/// stored price edges. Money in is the exact inverse of money out: both directions
/// use each product's average-price groups (or legacy fallback when absent) and
/// select the cheapest product that converts to that target.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn explain_products_amount_kinds(
    products: WProductDisplayInputs,
    target_kinds: Vec<String>,
    amount_w: WAmount,
) -> Result<WAmountExplainedKinds, String> {
    let measure = amount_w.to_measure();
    let input_is_money = measure.kind() == MeasureKind::Money;
    let isolated: Vec<(ProductGraphs, Option<f64>, bool)> = products
        .0
        .iter()
        .map(|product| {
            (
                ProductGraphs::new([product]),
                product.price,
                product.average_prices.is_some(),
            )
        })
        .collect();
    let empty_graph = make_graph(&[]);
    let mut out = Vec::with_capacity(target_kinds.len());

    for kind_str in target_kinds {
        let target_kind = MeasureKind::from_str(&kind_str)
            .map_err(|_| format!("Invalid amount kind: {kind_str}"))?;
        let (result, path) = if input_is_money && target_kind == MeasureKind::Money {
            match convert_measure_with_qualifier_explained(
                &measure,
                None,
                MeasureKind::Money,
                &empty_graph,
            ) {
                Some((m, steps)) => (
                    Some(WAmount::from(m)),
                    (!steps.is_empty())
                        .then(|| steps.into_iter().map(WConversionStep::from).collect()),
                ),
                None => (None, None),
            }
        } else if !input_is_money && target_kind == MeasureKind::Money {
            let best = isolated
                .iter()
                .filter_map(|(graph, price, has_average)| {
                    graph.dialog_money(0, *price, std::slice::from_ref(&measure), *has_average)
                })
                .filter(|resolved| {
                    let v = resolved.measure.value();
                    v.is_finite() && v >= 0.0
                })
                .min_by(|a, b| a.measure.value().total_cmp(&b.measure.value()));
            match best {
                Some(resolved) => (
                    Some(WAmount::from(&resolved.measure)),
                    (!resolved.steps.is_empty()).then(|| {
                        resolved
                            .steps
                            .into_iter()
                            .map(WConversionStep::from)
                            .collect()
                    }),
                ),
                None => (None, None),
            }
        } else if input_is_money {
            // Money -> physical target: exact inverse of physical -> money.
            // Probe 1 unit of `target_unit` on each product in isolation and pick
            // the cheapest positive cost per unit (same product choice as forward).
            let resolved_reverse = money_dollars(&measure).and_then(|(dollars, upper_dollars)| {
                let target_unit = target_kind.unit().normalize();
                let one_target = Measure::new(&target_unit.to_str(), 1.0);
                let best = isolated
                    .iter()
                    .filter_map(|(graph, price, has_average)| {
                        graph.dialog_money(
                            0,
                            *price,
                            std::slice::from_ref(&one_target),
                            *has_average,
                        )
                    })
                    .filter(|resolved| {
                        let cost_per_unit = resolved.measure.value();
                        cost_per_unit.is_finite() && cost_per_unit > 0.0
                    })
                    .min_by(|a, b| a.measure.value().total_cmp(&b.measure.value()))?;
                let cost_per_unit = best.measure.value();
                let lower = round_sig(dollars / cost_per_unit, 6);
                if !lower.is_finite() {
                    return None;
                }
                let upper = upper_dollars
                    .map(|u| round_sig(u / cost_per_unit, 6))
                    .filter(|u| u.is_finite() && *u > lower);
                let converted = match upper {
                    Some(bound) => Measure::with_range(&target_unit.to_str(), lower, bound),
                    None => Measure::new(&target_unit.to_str(), lower),
                };
                let reversed_path = invert_conversion_steps(&best.steps, &target_unit);
                Some((WAmount::from(converted.denormalize()), reversed_path))
            });
            match resolved_reverse {
                Some((amt, steps)) => (Some(amt), steps),
                None => (None, None),
            }
        } else {
            // Physical -> physical: run on each product's isolated physical graph
            // (which never contains money edges or sibling mappings).
            let hit = if isolated.is_empty() {
                convert_measure_with_qualifier_explained(&measure, None, target_kind, &empty_graph)
            } else {
                isolated.iter().find_map(|(graph, _, _)| {
                    let phys = graph.product_graph(0)?;
                    convert_measure_with_qualifier_explained(
                        &measure,
                        None,
                        target_kind.clone(),
                        phys,
                    )
                })
            };
            match hit {
                Some((m, steps)) => (
                    Some(WAmount::from(m)),
                    (!steps.is_empty())
                        .then(|| steps.into_iter().map(WConversionStep::from).collect()),
                ),
                None => (None, None),
            }
        };
        out.push(WAmountExplainedKind {
            kind: kind_str,
            result,
            path,
        });
    }

    Ok(WAmountExplainedKinds(out))
}

/// Synthesize mappings and comparable prices with one graph per Product.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn product_display_batch(products: WProductDisplayInputs) -> WProductDisplays {
    WProductDisplays(
        products
            .0
            .into_iter()
            .map(|product| {
                let mappings = product_mappings(&product);
                let graphs = ProductGraphs::new([&product]);
                let prices = [product.price];
                let legacy_price = |unit| {
                    let measure = Measure::new(unit, 1.0);
                    graphs
                        .cheapest_money(&prices, std::slice::from_ref(&measure), None)
                        .map(|resolved| resolved.measure.value())
                        .filter(|value| value.is_finite())
                };
                let legacy_display = || {
                    let natural = ["oz", "fl oz", "each"].into_iter().find_map(|unit| {
                        legacy_price(unit).map(|price| WNaturalUnitPrice {
                            unit: unit.to_string(),
                            price,
                        })
                    });
                    (natural, legacy_price("g"))
                };
                let has_average_groups = product
                    .average_prices
                    .as_deref()
                    .is_some_and(|groups| !groups.is_empty());
                let (natural, per_gram) = if has_average_groups {
                    let avg_price = |unit| {
                        let measure = Measure::new(unit, 1.0);
                        graphs
                            .average_money_with_basis(0, std::slice::from_ref(&measure), None, true)
                            .and_then(|(resolved, estimated)| {
                                let value = resolved.measure.value();
                                value.is_finite().then_some((value, estimated))
                            })
                    };
                    let candidates: [(&str, Option<(f64, bool)>); 3] = [
                        ("oz", avg_price("oz")),
                        ("fl oz", avg_price("fl oz")),
                        ("each", avg_price("each")),
                    ];
                    let real_natural = candidates.iter().find_map(|(unit, result)| {
                        result
                            .filter(|(_, estimated)| !*estimated)
                            .map(|(price, _)| WNaturalUnitPrice {
                                unit: (*unit).to_string(),
                                price,
                            })
                    });
                    if let Some(natural) = real_natural {
                        // A real price supplied the natural unit: never show an
                        // estimated per-gram figure beside it.
                        let per_gram = avg_price("g")
                            .filter(|(_, estimated)| !*estimated)
                            .map(|(price, _)| price);
                        (Some(natural), per_gram)
                    } else if let Some(natural) = candidates.iter().find_map(|(unit, result)| {
                        result.map(|(price, _)| WNaturalUnitPrice {
                            unit: (*unit).to_string(),
                            price,
                        })
                    }) {
                        (Some(natural), avg_price("g").map(|(price, _)| price))
                    } else {
                        legacy_display()
                    }
                } else {
                    legacy_display()
                };
                WProductDisplay {
                    id: product.id,
                    mappings,
                    natural,
                    per_gram,
                }
            })
            .collect(),
    )
}

// Tests — including the ProMix fdc 576208 bare-count regression suite, ported
// from unit-mapping-utils.unit.test.ts (which now re-verifies the same cases
// through the TS wrapper).

#[cfg(test)]
mod tests {
    #[test]
    fn default_whole_requires_agreement_between_medium_portions() {
        let mut food = WFoodInput {
            portions: vec![
                WFoodPortion {
                    amount: 1.0,
                    gram_weight: 100.0,
                    modifier: Some("medium".into()),
                },
                WFoodPortion {
                    amount: 2.0,
                    gram_weight: 200.0,
                    modifier: Some("medium".into()),
                },
            ],
            ..Default::default()
        };
        assert_eq!(
            default_whole_from_medium_portion(&food).unwrap().b.value,
            100.0
        );
        food.portions[1].gram_weight = 240.0;
        assert!(default_whole_from_medium_portion(&food).is_none());
        food.portions.reverse();
        assert!(default_whole_from_medium_portion(&food).is_none());
    }

    use std::assert_matches;

    use super::*;
    use ingredient::unit::{Measure, MeasureKind, convert_measure_with_graph, make_graph};
    use rstest::rstest;

    fn promix_product(household_text: &str) -> WProductInput {
        WProductInput {
            id: "prod-promix".to_string(),
            price: Some(39.99),
            food: Some(WFoodInput {
                fdc_id: 576208,
                serving: Some(WFoodServing {
                    serving_size: Some(44.3),
                    serving_size_unit: Some("g".to_string()),
                    household_serving_fulltext: Some(household_text.to_string()),
                }),
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    fn convert(mappings: &[WUnitMapping], from: Measure, kind: MeasureKind) -> Option<Measure> {
        let pairs: Vec<_> = mappings.iter().map(WUnitMapping::to_pair).collect();
        let graph = make_graph(&pairs);
        convert_measure_with_graph(&from, kind, &graph)
    }

    #[test]
    fn bare_count_serving_emits_household_word_not_whole() {
        let mappings = product_mappings(&promix_product("2 SCOOPS"));
        let serving = mappings
            .iter()
            .find(|m| m.source.as_deref() == Some("USDA FDC serving"))
            .expect("serving mapping present");

        assert_eq!(serving.a.value, 44.3);
        assert_eq!(serving.a.unit, "g");
        assert_eq!(serving.b.value, 2.0);
        assert_eq!(serving.b.unit, "scoop"); // normalized, NOT "whole"
    }

    #[test]
    fn grams_have_no_path_to_money() {
        // Pre-guard this resolved to ~$90.27 (50 g ÷ 22.15 g/serving × $39.99/each).
        let mappings = product_mappings(&promix_product("2 SCOOPS"));
        let result = convert(&mappings, Measure::new("g", 50.0), MeasureKind::Money);
        assert!(result.is_none());
    }

    #[test]
    fn scoops_still_convert_to_grams() {
        let mappings = product_mappings(&promix_product("2 SCOOPS"));
        let grams = convert(&mappings, Measure::new("scoop", 1.0), MeasureKind::Weight)
            .expect("scoop→g path");
        assert!((grams.value() - 22.15).abs() < 0.5);
    }

    #[test]
    fn one_serving_uses_the_stated_size_with_or_without_household_text() {
        for household in [Some("2 SCOOPS"), Some("0.5 cup"), None] {
            let mut product = promix_product("");
            product
                .food
                .as_mut()
                .unwrap()
                .serving
                .as_mut()
                .unwrap()
                .household_serving_fulltext = household.map(str::to_string);
            let mappings = product_mappings(&product);
            let grams = convert(&mappings, Measure::new("serving", 1.0), MeasureKind::Weight)
                .expect("stated serving size");
            assert!((grams.value() - 44.3).abs() < 0.001);
            assert!(convert(&mappings, Measure::new("serving", 1.0), MeasureKind::Money).is_none());
        }
    }

    #[test]
    fn reference_servings_agree_in_product_and_costing_graphs() {
        let mut product = promix_product("");
        product.food = Some(food_with_portions(vec![
            portion("medium", 90.0),
            portion("NLEA serving", 120.0),
        ]));
        let mappings = product_mappings(&product);
        for unit in ["serving", "NLEA serving"] {
            assert_eq!(
                convert(&mappings, Measure::new(unit, 1.0), MeasureKind::Weight)
                    .unwrap()
                    .value(),
                120.0
            );
        }
        let graph = make_graph(&product_non_price_mapping_pairs(&product).shared);
        assert_eq!(
            convert_measure_with_graph(&Measure::new("serving", 0.5), MeasureKind::Weight, &graph)
                .unwrap()
                .value(),
            60.0
        );
        product
            .food
            .as_mut()
            .unwrap()
            .portions
            .push(portion("serving", 130.0));
        assert!(!product_mappings(&product).iter().any(mentions_serving));
        assert!(food_serving(&food_with_portions(vec![portion("clove", 3.0)])).is_none());
        let mut branded = promix_product("1 serving");
        branded
            .food
            .as_mut()
            .unwrap()
            .portions
            .push(portion("NLEA serving", 120.0));
        assert_eq!(
            food_serving(branded.food.as_ref().unwrap())
                .unwrap()
                .b
                .value,
            44.3
        );
    }

    #[test]
    fn explicit_serving_wins_over_usda_size() {
        let mut product = promix_product("1 serving");
        product.unit_mappings.push(WUnitMapping {
            a: amount(1.0, "serving"),
            b: amount(30.0, "g"),
            source: Some("Package label".to_string()),
            source_metadata: None,
        });
        let mappings = product_mappings(&product);
        let grams = convert(&mappings, Measure::new("serving", 1.0), MeasureKind::Weight)
            .expect("explicit serving size");
        assert!((grams.value() - 30.0).abs() < 0.001);
        let pairs = product_non_price_mapping_pairs(&product);
        let graph = make_graph(&pairs.shared);
        let grams =
            convert_measure_with_graph(&Measure::new("serving", 1.0), MeasureKind::Weight, &graph)
                .expect("costing serving size");
        assert!((grams.value() - 30.0).abs() < 0.001);
    }

    #[test]
    fn saved_density_wins_in_product_and_costing_graphs() {
        let mut product = promix_product("");
        product.food = Some(food_with_portions(vec![
            portion("tsp", 3.0),
            portion("ml", 2.0),
            portion("cup chopped", 160.0),
            portion("clove", 6.0),
        ]));
        product.unit_mappings.push(WUnitMapping {
            a: amount(0.048, "kg"),
            b: amount(1.0, "cups"),
            source: Some("Package".to_string()),
            source_metadata: None,
        });

        let mappings = product_mappings(&product);
        let costing = product_non_price_mapping_pairs(&product);
        let graph = make_graph(&costing.shared);
        for (unit, grams) in [
            ("cup", 48.0),
            ("tsp", 1.0),
            ("cup chopped", 160.0),
            ("clove", 6.0),
        ] {
            let from = Measure::new(unit, 1.0);
            assert_eq!(
                convert(&mappings, from.clone(), MeasureKind::Weight)
                    .unwrap()
                    .value(),
                grams
            );
            assert_eq!(
                convert_measure_with_graph(&from, MeasureKind::Weight, &graph)
                    .unwrap()
                    .value(),
                grams
            );
        }
        // The separate USDA evidence still shows the original densities.
        let reference = mappings_from_food(product.food.as_ref().unwrap());
        assert_eq!(
            convert(&reference, Measure::new("tsp", 1.0), MeasureKind::Weight)
                .unwrap()
                .value(),
            3.0
        );
        assert_eq!(
            convert(&reference, Measure::new("ml", 1.0), MeasureKind::Weight)
                .unwrap()
                .value(),
            2.0
        );
    }

    #[test]
    fn invalid_saved_measure_does_not_hide_the_usda_fallback() {
        let mut product = promix_product("");
        product.food = Some(food_with_portions(vec![portion("tsp", 3.0)]));
        product.unit_mappings.push(WUnitMapping {
            a: amount(0.0, "cup"),
            b: amount(48.0, "g"),
            source: None,
            source_metadata: None,
        });
        assert_eq!(
            convert(
                &product_mappings(&product),
                Measure::new("tsp", 1.0),
                MeasureKind::Weight
            )
            .unwrap()
            .value(),
            3.0
        );
    }

    #[test]
    fn canonical_serving_accepts_volume_and_rejects_invalid_sizes() {
        let mut food = food_with_serving_unit(Some("MLT"));
        assert_eq!(
            canonical_serving_mapping(food.fdc_id, food.serving.as_ref().unwrap())
                .unwrap()
                .b
                .unit,
            "ml"
        );
        for value in [0.0, -1.0, f64::INFINITY, f64::NAN] {
            food.serving.as_mut().unwrap().serving_size = Some(value);
            assert!(
                canonical_serving_mapping(food.fdc_id, food.serving.as_ref().unwrap()).is_none()
            );
        }
    }

    #[test]
    fn whole_is_isolated_from_retail_each_pricing() {
        // "2 whole" (e.g. 2 carrots) must NEVER price as 2 retail bags ($79.98),
        // while an explicit retail count "2 each" still prices via `1 each = $39.99`.
        let mappings = product_mappings(&promix_product("2 SCOOPS"));
        assert!(
            convert(&mappings, Measure::new("whole", 2.0), MeasureKind::Money).is_none(),
            "whole count must not traverse 1 each = $price"
        );
        let price = convert(&mappings, Measure::new("each", 2.0), MeasureKind::Money)
            .expect("each→money path");
        assert!((price.value() - 79.98).abs() < 0.005);
    }

    // "2" with no noun must not introduce a second serving weight or price path.
    #[test]
    fn bare_count_serving_with_no_word_falls_back_to_serving() {
        let mappings = product_mappings(&promix_product("2"));
        assert_eq!(mappings.iter().filter(|m| mentions_serving(m)).count(), 1);
        assert_eq!(
            convert(&mappings, Measure::new("serving", 1.0), MeasureKind::Weight)
                .unwrap()
                .value(),
            44.3
        );
        assert!(convert(&mappings, Measure::new("serving", 1.0), MeasureKind::Money).is_none());
    }

    #[test]
    fn household_text_with_real_unit_is_unchanged() {
        let mappings = product_mappings(&promix_product("0.5 cup"));
        let serving = mappings
            .iter()
            .find(|m| m.source.as_deref() == Some("USDA FDC serving"))
            .expect("serving mapping present");
        assert_eq!(serving.b.unit, "cup");
        assert_eq!(serving.b.value, 0.5);
    }

    #[rstest]
    #[case("GM", Some("g"))]
    #[case("GRM", Some("g"))]
    #[case("MC", Some("ml"))]
    #[case("MLT", Some("ml"))]
    #[case("OZ", Some("oz"))]
    #[case("oz", Some("oz"))]
    #[case("g", Some("g"))]
    #[case("ml", Some("ml"))]
    #[case("MG", Some("mg"))]
    #[case("IU", Some("IU"))]
    #[case("FOO", None)] // outside the enum → mapping skipped
    fn serving_size_unit_normalization(#[case] input: &str, #[case] expected: Option<&str>) {
        assert_eq!(usda_serving_size_unit(input), expected);
    }

    fn food_with_serving_unit(serving_size_unit: Option<&str>) -> WFoodInput {
        WFoodInput {
            fdc_id: 2670155,
            serving: serving_size_unit.map(|unit| WFoodServing {
                serving_size: Some(240.0),
                serving_size_unit: Some(unit.to_string()),
                household_serving_fulltext: None,
            }),
            nutrients_per_100: vec![WNutrientPer100 {
                unit: "g protein".to_string(),
                amount: 5.42,
            }],
            ..Default::default()
        }
    }

    #[rstest]
    #[case(Some("MLT"), "ml")]
    #[case(Some("MC"), "ml")]
    #[case(Some("GM"), "g")]
    #[case(None, "g")]
    fn nutrition_mappings_use_the_serving_basis_unit(
        #[case] serving_size_unit: Option<&str>,
        #[case] expected_unit: &str,
    ) {
        let food = food_with_serving_unit(serving_size_unit);
        let mappings = mappings_from_food(&food);
        let nutrition = mappings
            .iter()
            .filter(|m| m.source.as_deref() == Some("USDA nutrition"))
            .collect::<Vec<_>>();
        assert!(!nutrition.is_empty());
        for m in nutrition {
            assert_eq!(m.a.unit, expected_unit);
            assert_eq!(m.a.value, 100.0);
        }
    }

    #[test]
    fn unknown_serving_unit_skips_the_mapping() {
        let mut product = promix_product("2 SCOOPS");
        let food = product.food.as_mut().expect("Promix food");
        let serving = food.serving.as_mut().expect("Promix serving");
        serving.serving_size_unit = Some("FOO".to_string());
        let mappings = product_mappings(&product);
        assert!(
            !mappings
                .iter()
                .any(|m| m.source.as_deref() == Some("USDA FDC serving")),
            "unknown serving unit must skip the serving mapping"
        );
    }

    #[test]
    fn usda_qualified_portion_labels_canonicalize_and_convert() {
        use ingredient::DensityQualifier;
        use ingredient::unit::convert_measure_with_qualifier;

        let mappings = mappings_from_food(&food_with_portions(vec![
            portion("cup, chopped", 128.0),
            portion("cup, shredded", 110.0),
        ]));
        assert_eq!(mappings[0].a.unit, "cup chopped");
        assert_eq!(mappings[1].a.unit, "cup shredded");

        let pairs: Vec<_> = mappings.iter().map(WUnitMapping::to_pair).collect();
        let graph = make_graph(&pairs);

        let chopped = convert_measure_with_qualifier(
            &Measure::new("cup", 1.0),
            Some(DensityQualifier::Chopped),
            MeasureKind::Weight,
            &graph,
        )
        .expect("chopped converts");
        assert!((chopped.value() - 128.0).abs() < 1e-3);

        let shredded = convert_measure_with_qualifier(
            &Measure::new("cup", 1.0),
            Some(DensityQualifier::Shredded),
            MeasureKind::Weight,
            &graph,
        )
        .expect("shredded converts");
        assert!((shredded.value() - 110.0).abs() < 1e-3);

        // Unqualified cup falls back to the primary qualified volume portion
        // when no bare cup portion exists.
        let fallback = convert_measure_with_qualifier(
            &Measure::new("cup", 1.0),
            None,
            MeasureKind::Weight,
            &graph,
        )
        .expect("unqualified falls back");
        assert!(fallback.value() > 0.0);
    }

    #[test]
    fn portion_and_nutrition_and_price_edges() {
        let product = WProductInput {
            id: "prod-1".to_string(),
            price: Some(3.5),
            food: Some(WFoodInput {
                fdc_id: 1234,
                portions: vec![WFoodPortion {
                    amount: 1.0,
                    modifier: Some("cup".to_string()),
                    gram_weight: 120.0,
                }],
                nutrients_per_100: vec![
                    WNutrientPer100 {
                        unit: "g protein".to_string(),
                        amount: 15.0,
                    },
                    // Zero is a known nutrient reading. The graph keeps the
                    // forward 100 g -> 0 nutrient edge and drops its inverse.
                    WNutrientPer100 {
                        unit: "mg sodium".to_string(),
                        amount: 0.0,
                    },
                ],
                ..Default::default()
            }),
            ..Default::default()
        };
        let mappings = product_mappings(&product);

        assert_eq!(mappings.len(), 4);
        // portion: 1 cup = 120 g
        assert_eq!(mappings[0].a.unit, "cup");
        assert_eq!(mappings[0].b.value, 120.0);
        assert_eq!(
            mappings[0].source_metadata,
            Some(WSourceMetadata::Food { fdc_id: 1234 })
        );
        // nutrition: 100 g = 15 g protein (no serving -> basis defaults to g)
        assert_eq!(mappings[1].a.value, 100.0);
        assert_eq!(mappings[1].a.unit, "g");
        assert_eq!(mappings[1].b.unit, "g protein");
        // nutrition: explicit zero sodium stays a known conversion
        assert_eq!(mappings[2].b.unit, "mg sodium");
        assert_eq!(mappings[2].b.value, 0.0);
        // price: 1 each = $3.50
        assert_eq!(mappings[3].a.unit, "each");
        assert_eq!(mappings[3].b.value, 3.5);
        assert_eq!(
            mappings[3].source_metadata,
            Some(WSourceMetadata::Product {
                product_id: "prod-1".to_string(),
                inferred_zero: false,
            })
        );
    }

    /// A portions-only food, for asserting the synthesized portion `a` unit.
    #[test]
    fn named_options_preserve_sizes_and_drop_conflicts() {
        let mut food = food_with_portions(vec![
            portion("slice (large)", 166.),
            portion("slice (thin)", 56.),
            portion("slice", 84.),
            portion("Slice", 56.),
            portion("slice", 84.),
            portion("portion", 80.),
            portion("cup", f64::NAN),
            WFoodPortion {
                amount: 2.,
                ..portion("pieces", 40.)
            },
        ]);
        let options = named_food_portions(&food);
        assert_eq!(
            options
                .iter()
                .map(|o| (o.label.as_str(), o.grams))
                .collect::<Vec<_>>(),
            [
                ("pieces", 20.),
                ("slice (large)", 166.),
                ("slice (thin)", 56.)
            ]
        );
        food.serving = Some(WFoodServing {
            serving_size: Some(50.),
            serving_size_unit: Some("MLT".into()),
            household_serving_fulltext: None,
        });
        assert!(named_food_portions(&food).is_empty());
    }

    fn food_with_portions(portions: Vec<WFoodPortion>) -> WFoodInput {
        WFoodInput {
            fdc_id: 170393,
            portions,
            ..Default::default()
        }
    }

    fn portion(modifier: &str, gram_weight: f64) -> WFoodPortion {
        WFoodPortion {
            amount: 1.0,
            modifier: Some(modifier.to_string()),
            gram_weight,
        }
    }

    /// Real carrot (fdc 170393) size portions carry parenthetical dimension specs; the
    /// bare size word is the node a parser-emitted size unit can reach.
    #[test]
    fn produce_size_portion_strips_parenthetical() {
        let mappings = mappings_from_food(&food_with_portions(vec![
            portion("large (7-1/4\" to 8-1/2\" long)", 72.0),
            portion("small (5-1/2\" long)", 50.0),
        ]));
        assert_eq!(mappings[0].a.unit, "large");
        assert_eq!(mappings[0].b.value, 72.0);
        assert_eq!(mappings[1].a.unit, "small");
        assert_eq!(mappings[1].b.value, 50.0);
    }

    /// The egg (fdc 171287) `cup (4.86 large eggs)` portion collapses to a real `cup`
    /// density edge, so cup volume now reaches grams without a hand-made bridge.
    #[test]
    fn egg_cup_portion_strips_to_bare_cup() {
        let mappings = mappings_from_food(&food_with_portions(vec![portion(
            "cup (4.86 large eggs)",
            243.0,
        )]));
        assert_eq!(mappings[0].a.unit, "cup");
        assert_eq!(mappings[0].b.value, 243.0);
    }

    /// Already-bare modifiers (egg grades) have no parens and pass through verbatim.
    #[test]
    fn bare_modifiers_unchanged() {
        let mappings = mappings_from_food(&food_with_portions(vec![
            portion("medium", 44.0),
            portion("extra large", 56.0),
            portion("jumbo", 63.0),
        ]));
        assert_eq!(mappings[0].a.unit, "medium");
        assert_eq!(mappings[1].a.unit, "extra large");
        assert_eq!(mappings[2].a.unit, "jumbo");
    }

    /// Word-disambiguated portions keep their distinct units; only the parenthetical is
    /// removed, so `strip large (...)` becomes `strip large`, NOT `large`.
    #[test]
    fn word_qualified_portions_unchanged() {
        let mappings = mappings_from_food(&food_with_portions(vec![
            portion("cup chopped", 128.0),
            portion("strip large (3\" long)", 7.0),
        ]));
        assert_eq!(mappings[0].a.unit, "cup chopped");
        assert_eq!(mappings[1].a.unit, "strip large");
    }

    /// A fully-parenthetical modifier leaves the raw string (empty-base guard); a null
    /// modifier keeps the existing "portion" fallback.
    #[test]
    fn fully_parenthetical_or_null_falls_back() {
        let mappings = mappings_from_food(&food_with_portions(vec![
            portion("(packed)", 100.0),
            WFoodPortion {
                amount: 1.0,
                modifier: None,
                gram_weight: 50.0,
            },
        ]));
        assert_eq!(mappings[0].a.unit, "(packed)");
        assert_eq!(mappings[1].a.unit, "portion");
    }

    #[rstest]
    #[case("large (7-1/4\" to 8-1/2\" long)", "large")]
    #[case("small (5-1/2\" long)", "small")]
    #[case("cup (4.86 large eggs)", "cup")]
    #[case("medium", "medium")]
    #[case("extra large", "extra large")]
    #[case("cup chopped", "cup chopped")]
    #[case("strip large (3\" long)", "strip large")]
    #[case("(packed)", "(packed)")] // fully-parenthetical → raw
    fn strip_portion_parenthetical_cases(#[case] input: &str, #[case] expected: &str) {
        assert_eq!(usda_portion_unit(input), expected);
    }

    #[test]
    fn stored_mappings_pass_through_with_their_metadata() {
        let stored = WUnitMapping {
            a: amount(4.0, "lb"),
            b: amount(5.0, "dollar"),
            source: Some("costco".to_string()),
            source_metadata: Some(WSourceMetadata::Manual),
        };
        let product = WProductInput {
            id: "prod-1".to_string(),
            unit_mappings: vec![stored],
            ..Default::default()
        };
        let mappings = product_mappings(&product);
        assert_eq!(mappings.len(), 1);
        assert_eq!(mappings[0].source.as_deref(), Some("costco"));
        assert_eq!(mappings[0].source_metadata, Some(WSourceMetadata::Manual));
    }

    #[test]
    fn source_metadata_serde_matches_the_ts_contract() {
        // The zod discriminated union: {type:"product",productId} | {type:"food",fdcId} | {type:"manual"}
        let legacy: WSourceMetadata = serde_json::from_value(
            serde_json::json!({"type":"product", "productId":"synthetic", "inferredZero":null}),
        )
        .unwrap();
        assert_matches!(
            legacy,
            WSourceMetadata::Product {
                inferred_zero: false,
                ..
            }
        );
        assert_eq!(
            serde_json::to_value(WSourceMetadata::Product {
                product_id: "p1".to_string(),
                inferred_zero: false,
            })
            .unwrap(),
            serde_json::json!({"type": "product", "productId": "p1"})
        );
        assert_eq!(
            serde_json::to_value(WSourceMetadata::Food { fdc_id: 42 }).unwrap(),
            serde_json::json!({"type": "food", "fdcId": 42})
        );
        assert_eq!(
            serde_json::to_value(WSourceMetadata::Manual).unwrap(),
            serde_json::json!({"type": "manual"})
        );
    }

    #[test]
    fn usda_medium_portion_synthesizes_default_whole_unless_explicit_whole_exists() {
        let food = food_with_portions(vec![
            portion("small", 70.0),
            portion("medium", 110.0),
            portion("large", 150.0),
        ]);
        let mappings = mappings_from_food(&food);
        let whole = mappings
            .iter()
            .find(|m| m.a.unit == "whole")
            .expect("synthesizes 1 whole from medium");
        assert_eq!(whole.a.value, 1.0);
        assert_eq!(whole.b.value, 110.0);
        assert_eq!(whole.b.unit, "g");

        // Stored explicit `whole` (e.g. eggs: 1 whole = 1 large) suppresses the fallback.
        let product_with_explicit_whole = WProductInput {
            id: "prod-eggs".to_string(),
            name: None,
            package_form: Some("carton".to_string()),
            formulation_id: None,
            price: Some(4.99),
            measured_prices: Vec::new(),
            average_prices: None,
            unit_mappings: vec![WUnitMapping {
                a: amount(1.0, "whole"),
                b: amount(1.0, "large"),
                source: Some("manual".to_string()),
                source_metadata: Some(WSourceMetadata::Manual),
            }],
            food: Some(food),
        };
        let product_maps = product_mappings(&product_with_explicit_whole);
        let whole_maps: Vec<_> = product_maps
            .iter()
            .filter(|m| m.a.unit == "whole")
            .collect();
        assert_eq!(whole_maps.len(), 1);
        assert_eq!(whole_maps[0].b.unit, "large");
    }

    #[rstest]
    #[case(Some("Synthetic Yellow Onion, 1 Each"), None, true)]
    #[case(Some("Synthetic Green Cabbage, 1 Each"), None, true)]
    #[case(Some("Synthetic Carrots, 2 lb Bag, 1 Each"), None, false)]
    #[case(Some("Synthetic Tomatoes, 16oz, 1 Each"), None, false)]
    #[case(Some("Synthetic Herbs, 1 Bunch, 1 Each"), None, false)]
    #[case(Some("Synthetic Yellow Onion, 1 Each"), Some("bag"), false)]
    #[case(None, None, false)]
    fn single_loose_each_detection(
        #[case] name: Option<&str>,
        #[case] package_form: Option<&str>,
        #[case] expected: bool,
    ) {
        let product = WProductInput {
            id: "prod-1".to_string(),
            name: name.map(str::to_string),
            package_form: package_form.map(str::to_string),
            price: Some(1.25),
            ..Default::default()
        };
        assert_eq!(
            single_item_whole_each_mapping(&product).is_some(),
            expected,
            "name={name:?}, package_form={package_form:?}"
        );
    }

    #[test]
    fn product_display_batch_uses_measured_prices_without_adding_them_to_mappings() {
        let by_weight = WProductInput {
            id: "prod-weight".to_string(),
            measured_prices: vec![WMeasuredPrice {
                amount: amount(1.0, "lb"),
                price: 6.40,
            }],
            ..Default::default()
        };
        let by_volume = WProductInput {
            id: "prod-volume".to_string(),
            measured_prices: vec![WMeasuredPrice {
                amount: amount(1.0, "cup"),
                price: 2.40,
            }],
            ..Default::default()
        };
        let both = WProductInput {
            id: "prod-both".to_string(),
            price: Some(10.0),
            measured_prices: vec![WMeasuredPrice {
                amount: amount(1.0, "lb"),
                price: 4.0,
            }],
            unit_mappings: vec![WUnitMapping {
                a: amount(1.0, "each"),
                b: amount(2.0, "lb"),
                source: None,
                source_metadata: None,
            }],
            ..Default::default()
        };

        let displays =
            product_display_batch(WProductDisplayInputs(vec![by_weight, by_volume, both])).0;
        assert_eq!(displays.len(), 3);

        // By-weight: natural is oz ($0.40), per_gram is $6.40/lb, mappings stay empty.
        assert!(displays[0].mappings.is_empty());
        let nat0 = displays[0].natural.as_ref().expect("weight natural");
        assert_eq!(nat0.unit, "oz");
        assert!((nat0.price - 0.40).abs() < 1e-5);
        let pg0 = displays[0].per_gram.expect("weight per_gram");
        assert!((pg0 - 6.40 / 453.592).abs() < 1e-7);

        // By-volume: natural is fl oz ($0.30), per_gram is None, mappings stay empty.
        assert!(displays[1].mappings.is_empty());
        let nat1 = displays[1].natural.as_ref().expect("volume natural");
        assert_eq!(nat1.unit, "fl oz");
        assert!((nat1.price - 0.30).abs() < 1e-5);
        assert!(displays[1].per_gram.is_none());

        // Both: cheaper measured ($4/lb = $0.25/oz) beats per-each ($5/lb),
        // while `mappings` still contains only the conversion + per-each edge.
        assert_eq!(displays[2].mappings.len(), 2);
        let nat2 = displays[2].natural.as_ref().expect("both natural");
        assert_eq!(nat2.unit, "oz");
        assert!((nat2.price - 0.25).abs() < 1e-5);
        let pg2 = displays[2].per_gram.expect("both per_gram");
        assert!((pg2 - 4.0 / 453.592).abs() < 1e-7);
    }

    #[test]
    fn product_display_batch_prefers_real_unit_over_estimated_and_hides_estimated_per_gram_beside_real()
     {
        let avg = |unit: &str, price: f64, count: u32, estimated: bool| WAveragePrice {
            unit: unit.to_string(),
            price,
            count,
            estimated,
        };
        let amount = |value: f64, unit: &str| WAmount {
            value,
            unit: unit.to_string(),
            upper_value: None,
        };

        // 1. Real $3/each + estimated $16/lb (no weight mapping):
        //    must pick real `each` ($3) and hide estimated `per_gram`.
        let real_each_est_oz = WProductInput {
            id: "p-real-each-est-oz".to_string(),
            price: Some(3.0),
            measured_prices: vec![WMeasuredPrice {
                price: 16.0,
                amount: amount(1.0, "lb"),
            }],
            average_prices: Some(vec![avg("each", 3.0, 1, false), avg("lb", 16.0, 1, true)]),
            ..Default::default()
        };

        // 2. Real $3/fl oz + estimated $16/lb (no weight/volume bridge):
        //    must pick real `fl oz` ($3) and hide estimated `per_gram`.
        let real_vol_est_oz = WProductInput {
            id: "p-real-vol-est-oz".to_string(),
            measured_prices: vec![WMeasuredPrice {
                price: 16.0,
                amount: amount(1.0, "lb"),
            }],
            average_prices: Some(vec![avg("fl oz", 3.0, 1, false), avg("lb", 16.0, 1, true)]),
            ..Default::default()
        };

        // 3. Only estimated prices ($16/lb and $5/each):
        //    falls back to estimated `oz` ($1/oz) and keeps estimated `per_gram`.
        let est_only = WProductInput {
            id: "p-est-only".to_string(),
            average_prices: Some(vec![avg("each", 5.0, 1, true), avg("lb", 16.0, 1, true)]),
            ..Default::default()
        };

        // 4. Unconvertible real price ($4/bunch) + estimated $16/lb:
        //    no real price reaches oz/fl oz/each, so uses estimated `oz` ($1/oz) and `per_gram`.
        let unconv_real_est_oz = WProductInput {
            id: "p-unconv-real-est-oz".to_string(),
            average_prices: Some(vec![avg("bunch", 4.0, 1, false), avg("lb", 16.0, 1, true)]),
            ..Default::default()
        };

        // 5. Real $3/each with 1 each = 100 g + estimated $16/lb:
        //    real price reaches oz and g (suppressing the estimate on both).
        let real_reaches_weight = WProductInput {
            id: "p-real-weight".to_string(),
            price: Some(3.0),
            average_prices: Some(vec![avg("each", 3.0, 1, false), avg("lb", 16.0, 1, true)]),
            unit_mappings: vec![WUnitMapping {
                a: amount(1.0, "each"),
                b: amount(100.0, "g"),
                source: None,
                source_metadata: None,
            }],
            ..Default::default()
        };

        // 6. Legacy input without average_prices keeps existing behavior.
        let legacy_absent = WProductInput {
            id: "p-legacy".to_string(),
            price: Some(3.0),
            measured_prices: vec![WMeasuredPrice {
                price: 16.0,
                amount: amount(1.0, "lb"),
            }],
            average_prices: None,
            ..Default::default()
        };

        let displays = product_display_batch(WProductDisplayInputs(vec![
            real_each_est_oz,
            real_vol_est_oz,
            est_only,
            unconv_real_est_oz,
            real_reaches_weight,
            legacy_absent,
        ]))
        .0;

        // 1
        let d0 = displays[0].natural.as_ref().expect("real each natural");
        assert_eq!(d0.unit, "each");
        assert!((d0.price - 3.0).abs() < 1e-5);
        assert!(
            displays[0].per_gram.is_none(),
            "must not show estimated per_gram beside real each price"
        );

        // 2
        let d1 = displays[1].natural.as_ref().expect("real fl oz natural");
        assert_eq!(d1.unit, "fl oz");
        assert!((d1.price - 3.0).abs() < 1e-5);
        assert!(
            displays[1].per_gram.is_none(),
            "must not show estimated per_gram beside real fl oz price"
        );

        // 3
        let d2 = displays[2].natural.as_ref().expect("est-only oz natural");
        assert_eq!(d2.unit, "oz");
        assert!((d2.price - 1.0).abs() < 1e-5);
        assert!((displays[2].per_gram.expect("est-only per_gram") - 16.0 / 453.59237).abs() < 1e-6);

        // 4
        let d3 = displays[3].natural.as_ref().expect("unconv real -> est oz");
        assert_eq!(d3.unit, "oz");
        assert!((d3.price - 1.0).abs() < 1e-5);
        assert!(
            (displays[3].per_gram.expect("unconv real -> est per_gram") - 16.0 / 453.59237).abs()
                < 1e-6
        );

        // 5
        let d4 = displays[4].natural.as_ref().expect("real weight natural");
        assert_eq!(d4.unit, "oz");
        assert!((d4.price - 3.0 * 28.349523125 / 100.0).abs() < 1e-5);
        assert!((displays[4].per_gram.expect("real weight per_gram") - 0.03).abs() < 1e-6);

        // 6
        let d5 = displays[5].natural.as_ref().expect("legacy oz natural");
        assert_eq!(d5.unit, "oz");
        assert!((d5.price - 1.0).abs() < 1e-5);
        assert!((displays[5].per_gram.expect("legacy per_gram") - 16.0 / 453.59237).abs() < 1e-6);
    }

    #[test]
    fn price_product_amounts_resolves_measured_stored_and_each_routes() {
        let product = WProductInput {
            id: "prod-mix".to_string(),
            price: Some(12.0),
            measured_prices: vec![
                WMeasuredPrice {
                    amount: amount(1.0, "lb"),
                    price: 5.0,
                },
                WMeasuredPrice {
                    amount: amount(1.0, "bunch"),
                    price: 2.25,
                },
            ],
            unit_mappings: vec![
                WUnitMapping {
                    a: amount(1.0, "each"),
                    b: amount(2.0, "lb"),
                    source: None,
                    source_metadata: None,
                },
                // Legacy stored edge on lb must not beat the measured lb price.
                WUnitMapping {
                    a: amount(1.0, "lb"),
                    b: amount(1.0, "dollar"),
                    source: None,
                    source_metadata: None,
                },
            ],
            ..Default::default()
        };

        let out = price_product_amounts(
            product,
            WAmounts(vec![
                amount(8.0, "oz"),
                amount(1.0, "bunch"),
                amount(1.0, "each"),
                amount(1.0, "bag"),
                amount(1.0, "cup"),
                amount(0.0, "g"),
                amount(-1.0, "g"),
                amount(f64::NAN, "g"),
            ]),
        )
        .0;

        assert_eq!(out.len(), 8);
        // 8 oz -> $2.50 via measured $5/lb (beats stored $1/lb and cheaper than $6/lb per-each)
        assert!((out[0].expect("8 oz") - 2.5).abs() < 1e-5);
        // 1 bunch -> falls to second measured price $2.25
        assert!((out[1].expect("1 bunch") - 2.25).abs() < 1e-5);
        // 1 each -> 2 lb via measured ($10) beats per-each ($12)
        assert!((out[2].expect("1 each") - 10.0).abs() < 1e-5);
        // 1 bag -> bridges to 1 each -> 2 lb ($10)
        assert!((out[3].expect("1 bag") - 10.0).abs() < 1e-5);
        // 1 cup -> unconvertible
        assert_eq!(out[4], None);
        // 0 g -> $0.00
        assert_eq!(out[5], Some(0.0));
        // negative / NaN -> None
        assert_eq!(out[6], None);
        assert_eq!(out[7], None);
    }

    #[test]
    fn normalize_unit_canonicalizes_equivalent_spellings() {
        for (input, expected) in [
            ("cup", "cup"),
            ("cups", "cup"),
            ("Cups", "cup"),
            ("tbsp", "tbsp"),
            ("tablespoons", "tbsp"),
            ("fl. oz.", "fl oz"),
            ("fl oz", "fl oz"),
            ("each", "each"),
            ("Each", "each"),
            ("bag XS", "bag xs"),
            ("bag X", "bag x"),
            ("  Bag XS ", "bag xs"),
            ("bunches", "bunches"),
            ("bunch", "bunch"),
            ("", ""),
        ] {
            assert_eq!(normalize_unit(input), expected, "{input}");
        }
        assert_ne!(normalize_unit("bag XS"), normalize_unit("bag X"));
    }

    #[test]
    fn explain_products_amount_kinds_is_bidirectional_isolated_and_honors_legacy_fallback() {
        let amount = |value: f64, unit: &str| WAmount {
            value,
            unit: unit.to_string(),
            upper_value: None,
        };
        let mapping = |a: (f64, &str), b: (f64, &str)| WUnitMapping {
            a: amount(a.0, a.1),
            b: amount(b.0, b.1),
            source: None,
            source_metadata: None,
        };
        let avg = |unit: &str, price: f64, count: u32, estimated: bool| WAveragePrice {
            unit: unit.to_string(),
            price,
            count,
            estimated,
        };
        let by_kind = |entries: &[WAmountExplainedKind], kind: &str| -> Option<(f64, String)> {
            entries
                .iter()
                .find(|e| e.kind == kind)
                .and_then(|e| e.result.as_ref())
                .map(|r| (r.value, r.unit.clone()))
        };

        // 1. One product with $2 and $6 quotes (avg $4/each) + 1 each = 120 g,
        //    plus a replaced stored money edge (1 cup = $1) that must never take part.
        let make_quoted = || WProductInput {
            id: "p-quoted".to_string(),
            price: Some(6.0),
            average_prices: Some(vec![avg("each", 4.0, 2, false)]),
            unit_mappings: vec![
                mapping((1.0, "each"), (120.0, "g")),
                mapping((1.0, "cup"), (1.0, "dollar")),
            ],
            ..Default::default()
        };
        let fwd = explain_products_amount_kinds(
            WProductDisplayInputs(vec![make_quoted()]),
            vec!["weight".into(), "volume".into(), "money".into()],
            amount(120.0, "g"),
        )
        .expect("forward quoted")
        .0;
        let (fwd_money, fwd_unit) = by_kind(&fwd, "money").expect("120 g -> $4");
        assert_eq!(fwd_unit, "$");
        assert!((fwd_money - 4.0).abs() < 1e-4);

        let rev = explain_products_amount_kinds(
            WProductDisplayInputs(vec![make_quoted()]),
            vec!["weight".into(), "volume".into(), "money".into()],
            amount(4.0, "dollar"),
        )
        .expect("reverse quoted")
        .0;
        let (rev_weight, rev_unit) = by_kind(&rev, "weight").expect("$4 -> 120 g");
        assert_eq!(rev_unit, "g");
        assert!((rev_weight - 120.0).abs() < 1e-3);
        assert!(
            by_kind(&rev, "volume").is_none(),
            "replaced $1/cup edge must not participate in reverse"
        );
        let cup_fwd = explain_products_amount_kinds(
            WProductDisplayInputs(vec![make_quoted()]),
            vec!["money".into()],
            amount(1.0, "cup"),
        )
        .expect("forward replaced cup")
        .0;
        assert!(
            by_kind(&cup_fwd, "money").is_none(),
            "replaced $1/cup edge must not participate in forward"
        );

        // 2. Measured-only product ($4/lb, 1 cup = 8 oz, price: None).
        let make_measured = || WProductInput {
            id: "p-measured".to_string(),
            price: None,
            measured_prices: vec![WMeasuredPrice {
                price: 4.0,
                amount: amount(1.0, "lb"),
            }],
            average_prices: Some(vec![avg("lb", 4.0, 1, false)]),
            unit_mappings: vec![mapping((1.0, "cup"), (8.0, "oz"))],
            ..Default::default()
        };
        let m_fwd = explain_products_amount_kinds(
            WProductDisplayInputs(vec![make_measured()]),
            vec!["money".into()],
            amount(1.0, "cup"),
        )
        .expect("measured forward")
        .0;
        assert!((by_kind(&m_fwd, "money").expect("1 cup -> $2").0 - 2.0).abs() < 1e-4);
        let m_rev = explain_products_amount_kinds(
            WProductDisplayInputs(vec![make_measured()]),
            vec!["weight".into(), "volume".into()],
            amount(2.0, "dollar"),
        )
        .expect("measured reverse")
        .0;
        assert!((by_kind(&m_rev, "weight").expect("$2 -> 8 oz in g").0 - 226.796).abs() < 0.05);
        assert!((by_kind(&m_rev, "volume").expect("$2 -> 1 cup in ml").0 - 236.588).abs() < 0.05);

        // 3. Two linked products with different averages: cheapest wins in both directions, no pooling.
        let make_expensive = || WProductInput {
            id: "p-expensive".to_string(),
            price: Some(10.0),
            average_prices: Some(vec![avg("each", 10.0, 1, false)]),
            unit_mappings: vec![
                mapping((1.0, "each"), (120.0, "g")),
                mapping((1.0, "each"), (1.0, "cup")),
            ],
            ..Default::default()
        };
        let multi_fwd = explain_products_amount_kinds(
            WProductDisplayInputs(vec![make_quoted(), make_expensive()]),
            vec!["money".into()],
            amount(120.0, "g"),
        )
        .expect("multi forward")
        .0;
        assert!((by_kind(&multi_fwd, "money").expect("cheapest $4").0 - 4.0).abs() < 1e-4);
        let multi_rev = explain_products_amount_kinds(
            WProductDisplayInputs(vec![make_quoted(), make_expensive()]),
            vec!["weight".into(), "volume".into()],
            amount(4.0, "dollar"),
        )
        .expect("multi reverse")
        .0;
        assert!((by_kind(&multi_rev, "weight").expect("$4 -> 120 g").0 - 120.0).abs() < 1e-3);
        // Volume only converts via expensive ($10/cup): $4 buys 0.4 cup (~94.635 ml).
        assert!(
            (by_kind(&multi_rev, "volume")
                .expect("$4 -> 0.4 cup in ml")
                .0
                - 94.6353)
                .abs()
                < 0.05
        );

        // 4. Unpriced product: physical works, money fails both ways.
        let make_unpriced = || WProductInput {
            id: "p-unpriced".to_string(),
            price: None,
            average_prices: Some(vec![]),
            unit_mappings: vec![mapping((1.0, "each"), (120.0, "g"))],
            ..Default::default()
        };
        let u_fwd = explain_products_amount_kinds(
            WProductDisplayInputs(vec![make_unpriced()]),
            vec!["weight".into(), "money".into()],
            amount(1.0, "each"),
        )
        .expect("unpriced forward")
        .0;
        assert!((by_kind(&u_fwd, "weight").expect("1 each -> 120 g").0 - 120.0).abs() < 1e-3);
        assert!(by_kind(&u_fwd, "money").is_none());
        let u_rev = explain_products_amount_kinds(
            WProductDisplayInputs(vec![make_unpriced()]),
            vec!["weight".into()],
            amount(4.0, "dollar"),
        )
        .expect("unpriced reverse")
        .0;
        assert!(by_kind(&u_rev, "weight").is_none());

        // 5. Legacy input without average_prices keeps scalar fallback in both directions.
        let make_legacy = || WProductInput {
            id: "p-legacy".to_string(),
            price: Some(6.0),
            average_prices: None,
            unit_mappings: vec![mapping((1.0, "each"), (120.0, "g"))],
            ..Default::default()
        };
        let l_fwd = explain_products_amount_kinds(
            WProductDisplayInputs(vec![make_legacy()]),
            vec!["money".into()],
            amount(120.0, "g"),
        )
        .expect("legacy forward")
        .0;
        assert!((by_kind(&l_fwd, "money").expect("120 g -> $6").0 - 6.0).abs() < 1e-4);
        let l_rev = explain_products_amount_kinds(
            WProductDisplayInputs(vec![make_legacy()]),
            vec!["weight".into()],
            amount(4.0, "dollar"),
        )
        .expect("legacy reverse")
        .0;
        assert!((by_kind(&l_rev, "weight").expect("$4 -> 80 g").0 - 80.0).abs() < 1e-3);
    }
}
