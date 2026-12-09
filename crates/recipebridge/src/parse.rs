//! Parsing + formatting exports: ingredient lines, rich instruction text,
//! scraped recipes, readable Markdown extraction, canonicalization, drift
//! comparison, and freeform yields.
//!
//! The `W*` types here are a deliberate boundary layer, not duplication of the
//! upstream `ingredient` types. Each one declares the **stable TS wire contract**
//! — decoupled from the upstream type's internal representation — and its
//! `From<upstream>` impl is a **compile-time drift tripwire**.
//!
//! Upstream types whose serde shape already is the contract cross as-is:
//! `ingredient`'s and `recipe-types`' `wasm` features derive Tsify on
//! `Confidence`, `IngredientUsage`, `IngredientItem`, `ItemsRelation`,
//! `DensityQualifier`, `SubRecipeHint`, `DriftField`, `YieldUnitKind`,
//! `ServingsRange`, and `RecipeTimes`.

use ingredient::{
    AmountExpr, Confidence, Decomposition, DensityQualifier, DriftField, Field, IngredientItem,
    ItemsRelation, MeasuredQuantity, PARSER_VERSION, ParseDrift, ParseNotes, ParsedRecipeYield,
    PlusExtra, Quantity, QuantityTerm, SubRecipeHint, YieldUnitKind as IngYieldUnitKind,
    canonicalize_ingredient_name as canonicalize_name_str, decompose as decompose_str,
    default_parser, from_str as parse_ingredient_str,
    ingredient::Ingredient,
    parse_drift as compute_parse_drift, parse_yield as parse_yield_raw,
    rich_text::{Chunk, RichParser},
    unit::Measure,
    usage::IngredientUsage,
};
#[cfg(feature = "html")]
use recipe_scraper::ScrapedRecipe;
#[cfg(feature = "html")]
use recipe_types::{RecipeSection, RecipeTimes};
use recipe_types::{RecipeYield, ServingsRange, YieldAmount, YieldUnitKind};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

use crate::WAmount;

/// Non-failing metadata about *how* a line parsed (mirrors `ParseNotes`):
/// parse fidelity, not costability. Booleans are always emitted (no skip) so the
/// TS shape is definite.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WParseNotes {
    /// Convenience rollup of the booleans below.
    pub confidence: Confidence,
    /// The parse fell back to a name-only ingredient (no recognizer/core parse).
    pub fell_back: bool,
    /// A digit was present but produced no amount — a likely missed quantity.
    pub unparsed_digit: bool,
    /// A unit in the parsed quantity is vague or non-standard.
    pub ambiguous_unit: bool,
    /// The quantity contains an additive compound sum (e.g. `"1 cup plus 2 tbsp"`).
    pub compound_sum: bool,
    /// The quantity contains a per-unit container/package size (e.g. `"2 (14.5 oz) cans"`).
    pub container_size: bool,
    /// The line expresses alternative food items.
    pub alternate_items: bool,
}

impl From<ParseNotes> for WParseNotes {
    fn from(n: ParseNotes) -> Self {
        let ParseNotes {
            confidence,
            fell_back,
            unparsed_digit,
            ambiguous_unit,
            compound_sum,
            container_size,
            alternate_items,
        } = n;
        Self {
            confidence,
            fell_back,
            unparsed_digit,
            ambiguous_unit,
            compound_sum,
            container_size,
            alternate_items,
        }
    }
}

impl WParseNotes {
    fn to_parse_notes(self) -> ParseNotes {
        ParseNotes {
            confidence: self.confidence,
            fell_back: self.fell_back,
            unparsed_digit: self.unparsed_digit,
            ambiguous_unit: self.ambiguous_unit,
            compound_sum: self.compound_sum,
            container_size: self.container_size,
            alternate_items: self.alternate_items,
        }
    }
}

/// One term inside an additive [`WAmountExpr`] (mirrors `QuantityTerm`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WQuantityTerm {
    pub measure: WAmount,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub per_unit: Option<WAmount>,
}

impl From<QuantityTerm> for WQuantityTerm {
    fn from(t: QuantityTerm) -> Self {
        let QuantityTerm { measure, per_unit } = t;
        Self {
            measure: WAmount::from(measure),
            per_unit: per_unit.map(WAmount::from),
        }
    }
}

impl WQuantityTerm {
    pub(crate) fn to_quantity_term(&self) -> QuantityTerm {
        QuantityTerm {
            measure: self.measure.to_measure(),
            per_unit: self.per_unit.as_ref().map(WAmount::to_measure),
        }
    }
}

/// One measurement expression composed of additive [`WQuantityTerm`]s (mirrors `AmountExpr`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WAmountExpr {
    pub terms: Vec<WQuantityTerm>,
}

impl From<AmountExpr> for WAmountExpr {
    fn from(e: AmountExpr) -> Self {
        let AmountExpr { terms } = e;
        Self {
            terms: terms.into_iter().map(WQuantityTerm::from).collect(),
        }
    }
}

impl WAmountExpr {
    pub(crate) fn to_amount_expr(&self) -> AmountExpr {
        AmountExpr {
            terms: self
                .terms
                .iter()
                .map(WQuantityTerm::to_quantity_term)
                .collect(),
        }
    }
}

/// Structured trailing extra/surplus phrase (mirrors `PlusExtra`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WPlusExtra {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amount: Option<WAmountExpr>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
}

impl From<PlusExtra> for WPlusExtra {
    fn from(p: PlusExtra) -> Self {
        let PlusExtra {
            text,
            amount,
            purpose,
        } = p;
        Self {
            text,
            amount: amount.map(WAmountExpr::from),
            purpose,
        }
    }
}

impl WPlusExtra {
    pub(crate) fn to_plus_extra(&self) -> PlusExtra {
        PlusExtra {
            text: self.text.clone(),
            amount: self.amount.as_ref().map(WAmountExpr::to_amount_expr),
            purpose: self.purpose.clone(),
        }
    }
}

/// A measured ingredient quantity (mirrors `MeasuredQuantity`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WMeasuredQuantity {
    pub equivalents: Vec<WAmountExpr>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub divided: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plus_extra: Option<WPlusExtra>,
}

impl From<MeasuredQuantity> for WMeasuredQuantity {
    fn from(m: MeasuredQuantity) -> Self {
        let MeasuredQuantity {
            equivalents,
            divided,
            plus_extra,
        } = m;
        Self {
            equivalents: equivalents.into_iter().map(WAmountExpr::from).collect(),
            divided,
            plus_extra: plus_extra.map(WPlusExtra::from),
        }
    }
}

impl WMeasuredQuantity {
    pub(crate) fn to_measured_quantity(&self) -> MeasuredQuantity {
        MeasuredQuantity {
            equivalents: self
                .equivalents
                .iter()
                .map(WAmountExpr::to_amount_expr)
                .collect(),
            divided: self.divided,
            plus_extra: self.plus_extra.as_ref().map(WPlusExtra::to_plus_extra),
        }
    }
}

/// Top-level typed v2 quantity (`none` | `measured`) mirroring `ingredient::Quantity`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum WQuantity {
    #[default]
    None,
    Measured(WMeasuredQuantity),
}

impl From<Quantity> for WQuantity {
    fn from(q: Quantity) -> Self {
        match q {
            Quantity::None => Self::None,
            Quantity::Measured(m) => Self::Measured(WMeasuredQuantity::from(m)),
        }
    }
}

impl WQuantity {
    pub(crate) fn to_quantity(&self) -> Quantity {
        match self {
            Self::None => Quantity::None,
            Self::Measured(m) => Quantity::Measured(m.to_measured_quantity()),
        }
    }

    /// Resolve effective measures (summing additive terms and multiplying
    /// container counts by `per_unit`).
    pub(crate) fn effective_measures(&self) -> Vec<Measure> {
        self.to_quantity().effective_measures()
    }
}

/// A parsed v2 ingredient (mirrors `ingredient::Ingredient` plus resolved `effective_amounts`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WIngredient {
    pub parser_version: String,
    pub raw: String,
    pub items: Vec<IngredientItem>,
    pub items_relation: ItemsRelation,
    pub quantity: WQuantity,
    /// Resolved measures computed via `ingredient.effective_measures()` (summing
    /// additive terms and multiplying container counts by `per_unit`).
    pub effective_amounts: Vec<WAmount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modifier: Option<String>,
    /// Whether the line is optional (e.g. wrapped in parentheses). Omitted when
    /// false, so the TS shape is `optional?: boolean`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    /// The role the line declares ("oil, for frying" → `frying_medium`).
    pub usage: IngredientUsage,
    /// Volume-to-weight density qualifier (chopped, sifted, packed, melted, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub density_qualifier: Option<DensityQualifier>,
    /// Extracted sub-recipe cross-reference hint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub_recipe_hint: Option<SubRecipeHint>,
    /// Non-failing metadata about how this line parsed (confidence + flags).
    pub parse_notes: WParseNotes,
}

impl WIngredient {
    /// Surface name of the primary parsed item (or `""` if empty).
    pub fn primary_name(&self) -> &str {
        self.items.first().map_or("", |item| item.name.as_str())
    }

    /// Canonical normalized lookup noun of the primary parsed item (or `""` if empty).
    pub fn primary_canonical_name(&self) -> &str {
        self.items
            .first()
            .map_or("", |item| item.canonical_name.as_str())
    }

    /// Reconstruct the upstream `Ingredient` for drift comparison and formatting.
    pub(crate) fn to_ingredient(&self) -> Ingredient {
        Ingredient {
            parser_version: self.parser_version.clone(),
            raw: self.raw.clone(),
            items: self.items.clone(),
            items_relation: self.items_relation,
            quantity: self.quantity.to_quantity(),
            modifier: self.modifier.clone(),
            optional: self.optional,
            usage: self.usage,
            density_qualifier: self.density_qualifier,
            sub_recipe_hint: self.sub_recipe_hint.clone(),
            parse_notes: self.parse_notes.to_parse_notes(),
        }
    }
}

impl From<Ingredient> for WIngredient {
    fn from(i: Ingredient) -> Self {
        let effective_amounts = i.effective_measures().iter().map(WAmount::from).collect();
        // Exhaustive destructure so upstream field additions fail compilation.
        let Ingredient {
            parser_version,
            raw,
            items,
            items_relation,
            quantity,
            modifier,
            optional,
            usage,
            density_qualifier,
            sub_recipe_hint,
            parse_notes,
        } = i;
        Self {
            parser_version,
            raw,
            items,
            items_relation,
            quantity: WQuantity::from(quantity),
            effective_amounts,
            modifier,
            optional,
            usage,
            density_qualifier,
            sub_recipe_hint,
            parse_notes: parse_notes.into(),
        }
    }
}

/// Deterministic parse-drift summary comparing a stored and reparsed `WIngredient`.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug, Default)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WParseDrift {
    pub semantic_changed: bool,
    pub version_changed: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changed_fields: Vec<DriftField>,
}

impl From<ParseDrift> for WParseDrift {
    fn from(d: ParseDrift) -> Self {
        let ParseDrift {
            semantic_changed,
            version_changed,
            changed_fields,
        } = d;
        Self {
            semantic_changed,
            version_changed,
            changed_fields,
        }
    }
}

/// One equivalent yield measurement (mirrors `YieldAmount`, preserving singular
/// count nouns and optional `upper_value`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WYieldAmount {
    pub value: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upper_value: Option<f64>,
    pub unit: String,
    pub unit_kind: YieldUnitKind,
}

impl From<YieldAmount> for WYieldAmount {
    fn from(y: YieldAmount) -> Self {
        let YieldAmount {
            value,
            upper_value,
            unit,
            unit_kind,
        } = y;
        Self {
            value,
            upper_value,
            unit,
            unit_kind,
        }
    }
}

/// Structured v2 yield (mirrors `RecipeYield`: raw text, servings range, and
/// equivalent measurements with preserved singular count nouns).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WRecipeYield {
    pub raw: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub equivalents: Vec<WYieldAmount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servings: Option<ServingsRange>,
}

impl From<RecipeYield> for WRecipeYield {
    fn from(y: RecipeYield) -> Self {
        let RecipeYield {
            raw,
            equivalents,
            servings,
        } = y;
        Self {
            raw,
            equivalents: equivalents.into_iter().map(WYieldAmount::from).collect(),
            servings,
        }
    }
}

impl From<ParsedRecipeYield> for WRecipeYield {
    fn from(y: ParsedRecipeYield) -> Self {
        Self {
            raw: y.raw,
            equivalents: y
                .equivalents
                .into_iter()
                .map(|a| WYieldAmount {
                    value: a.value,
                    upper_value: a.upper_value,
                    unit: a.unit,
                    unit_kind: match a.unit_kind {
                        IngYieldUnitKind::Serving => YieldUnitKind::Serving,
                        IngYieldUnitKind::Count => YieldUnitKind::Count,
                        IngYieldUnitKind::Weight => YieldUnitKind::Weight,
                        IngYieldUnitKind::Volume => YieldUnitKind::Volume,
                        IngYieldUnitKind::Batch => YieldUnitKind::Batch,
                        IngYieldUnitKind::Other => YieldUnitKind::Other,
                    },
                })
                .collect(),
            servings: y.servings.map(|s| ServingsRange {
                min: s.min,
                max: s.max,
            }),
        }
    }
}

/// Result of parsing a freeform yield string into structured v2 yield + servings.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WYieldResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipe_yield: Option<WRecipeYield>,
    /// Minimum servings count as integer (extracted from `recipe_yield.servings`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servings: Option<u32>,
}

/// A recipe component with raw ingredient/instruction lines (mirrors `RecipeSection`).
#[cfg(feature = "html")]
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WRecipeSection {
    /// Component label (e.g., "For the sauce"); absent for the main/only section.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub ingredients: Vec<String>,
    /// Parsed in the same pass as scraping; index-aligned with `ingredients`.
    pub parsed_ingredients: Vec<WIngredient>,
    pub instructions: Vec<String>,
}

#[cfg(feature = "html")]
impl From<RecipeSection> for WRecipeSection {
    fn from(s: RecipeSection) -> Self {
        let parsed_ingredients = s
            .ingredients
            .iter()
            .map(|line| WIngredient::from(parse_ingredient_str(line)))
            .collect();
        Self {
            name: s.name,
            ingredients: s.ingredients,
            parsed_ingredients,
            instructions: s.instructions,
        }
    }
}

/// A scraped recipe (mirrors `ScrapedRecipe`); the TS side converts it to the
/// shared `ImportRecipe` carrier.
#[cfg(feature = "html")]
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WScrapedRecipe {
    /// Recipe components; most recipes have a single unnamed section.
    pub sections: Vec<WRecipeSection>,
    pub name: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// Headnote / intro blurb (schema.org `description`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Parsed v2 yield (raw, equivalents, servings range).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipe_yield: Option<WRecipeYield>,
    /// Minimum servings count as integer (extracted from `recipe_yield.servings`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servings: Option<u32>,
    /// Prep/cook/active/total times, from the JSON-LD ISO-8601 durations.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub times: Option<RecipeTimes>,
    /// Dish category (schema.org `recipeCategory`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    /// Cuisine (schema.org `recipeCuisine`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cuisine: Option<String>,
    /// Keywords / tags (schema.org `keywords`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keywords: Vec<String>,
    /// Recipe author (schema.org `author`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    /// Tips / do-ahead notes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    /// Special equipment (schema.org HowTo `tool`); empty when the source lists none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub equipment: Vec<String>,
}

#[cfg(feature = "html")]
impl From<ScrapedRecipe> for WScrapedRecipe {
    fn from(r: ScrapedRecipe) -> Self {
        let ScrapedRecipe {
            sections,
            name,
            url,
            image,
            recipe_yield,
            servings,
            description,
            times,
            category,
            cuisine,
            keywords,
            author,
            notes,
            equipment,
        } = r;
        Self {
            sections: sections.into_iter().map(WRecipeSection::from).collect(),
            name,
            url,
            image,
            description,
            recipe_yield: recipe_yield.map(WRecipeYield::from),
            servings,
            times,
            category,
            cuisine,
            keywords,
            author,
            notes,
            equipment,
        }
    }
}

/// One span of measurement-aware instruction text (mirrors `Chunk`).
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(tag = "kind", content = "value")]
pub enum WRichItem {
    Text(String),
    Ing(String),
    Measure(Vec<WAmount>),
}

impl From<Chunk> for WRichItem {
    fn from(c: Chunk) -> Self {
        match c {
            Chunk::Text(t) => WRichItem::Text(t),
            Chunk::Ing(i) => WRichItem::Ing(i),
            Chunk::Measure(ms) => WRichItem::Measure(ms.iter().map(WAmount::from).collect()),
        }
    }
}

/// `WRichItem[]` (`transparent` → `type WRichItems = WRichItem[]`).
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WRichItems(pub Vec<WRichItem>);

/// Which output field a decomposition segment became (mirrors `Field`, which
/// upstream does not derive Tsify on). Renders as the TS string union
/// `"amount" | "name" | "modifier"`, matching the keys of the
/// `INGREDIENT_PART_COLOR` map on the TS side.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
#[serde(rename_all = "lowercase")]
pub enum WField {
    Amount,
    Name,
    Modifier,
}

// Exhaustive, so an upstream variant addition fails to compile until mirrored.
impl From<Field> for WField {
    fn from(field: Field) -> Self {
        match field {
            Field::Amount => Self::Amount,
            Field::Name => Self::Name,
            Field::Modifier => Self::Modifier,
        }
    }
}

/// One contiguous chunk of the decomposed line: either a labeled field span or
/// unlabeled gap text. The segments concatenate back to the whole source, so JS
/// renders them in order with no byte-offset math (the Rust spans are UTF-8 byte
/// ranges, which don't map to JS UTF-16 indices).
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WSegment {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<WField>,
}

/// How the grammar carved a line into fields (mirrors `Decomposition`), as an
/// ordered list of segments covering the whole source. `segments` carries no
/// labeled entries when a whole-line recognizer or the name-only fallback
/// produced the result (then it's a single unlabeled segment = the whole line).
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WDecomposition {
    pub source: String,
    pub segments: Vec<WSegment>,
}

impl From<Decomposition> for WDecomposition {
    fn from(d: Decomposition) -> Self {
        let segments = d
            .segments()
            .into_iter()
            .map(|segment| WSegment {
                text: segment.text,
                field: segment.field.map(Into::into),
            })
            .collect();
        WDecomposition {
            source: d.source,
            segments,
        }
    }
}

/// Semver version of the ingredient parser AST and parsing rules (`ingredient::PARSER_VERSION`).
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn parser_version() -> String {
    PARSER_VERSION.to_string()
}

/// Normalize a surface ingredient name into its canonical lookup noun
/// (lowercased, punctuation/hyphen normalized, culinary abbreviations expanded,
/// brand/prep/size clutter removed).
#[cfg_attr(all(feature = "wasm", feature = "worker"), wasm_bindgen)]
pub fn canonicalize_ingredient_name(input: String) -> String {
    canonicalize_name_str(&input)
}

/// Deterministically compare a previously stored parsed ingredient with a newly
/// reparsed one to detect version bumps and semantic parse drift.
pub fn parse_drift(stored: WIngredient, reparsed: WIngredient) -> WParseDrift {
    compute_parse_drift(&stored.to_ingredient(), &reparsed.to_ingredient()).into()
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn parse_ingredient(input: &str) -> WIngredient {
    parse_ingredient_str(input).into()
}

/// The line the parser actually reads: the authored line with extraction
/// artifacts removed (trailing baker's-percentage table columns, EPUB-glued
/// mixed fractions, bullets) and whitespace collapsed. `WIngredient.raw` stays
/// the authored line; use this for a cleaned display or storage copy.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn normalize_ingredient_line(input: &str) -> String {
    ingredient::normalize_line(input)
}

/// Whether a line is a rendered cookbook table header row
/// (`FLOUR | BAKER’S % | WEIGHT`) rather than an ingredient.
/// [`parse_ingredient`] returns such a line with no items.
#[cfg_attr(all(feature = "wasm", feature = "worker"), wasm_bindgen)]
pub fn is_table_header_line(input: &str) -> bool {
    ingredient::is_table_header_line(input)
}

/// Parses `input` once and returns both the structured result and the parser's own
/// one-line rendering ("2 cups flour, sifted (optional)"). `cubby-ffi::parse_ingredient`
/// wants both for every line, so no native consumer re-implements the formatter; the web
/// renders from `WIngredient` fields.
pub fn parse_and_format_ingredient(input: &str) -> (WIngredient, String) {
    let ingredient = parse_ingredient_str(input);
    // `to_string()` borrows; compute the display string before `.into()` consumes it.
    let display = ingredient.to_string();
    (ingredient.into(), display)
}

/// `WIngredient[]` (`transparent` → `type WParsedLines = WIngredient[]`).
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
#[serde(transparent)]
pub struct WParsedLines(pub Vec<WIngredient>);

/// Batch [`parse_ingredient`]: one boundary crossing for N lines (collapses the
/// TS per-line loops on paste/import/report surfaces). Output order matches
/// input; each element is exactly what `parse_ingredient` returns for that line.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn parse_ingredient_lines(lines: Vec<String>) -> WParsedLines {
    WParsedLines(
        lines
            .iter()
            .map(|line| parse_ingredient_str(line).into())
            .collect(),
    )
}

/// Decompose a line into ordered `{text, field?}` segments showing how the
/// grammar carved it into amount / name / modifier spans. `source` is the
/// *normalized* line the spans index into, not the verbatim raw input.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn decompose_ingredient(input: &str) -> WDecomposition {
    decompose_str(input).into()
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn format_amount(amount: WAmount) -> String {
    amount.to_measure().to_string()
}

/// The display rules every amount cell shares, around a `render` of the measure:
/// an empty unit is a bare count (a plain number, `1.5` rather than the unit
/// formatter's `1½`; a ranged one renders as `whole`). `Unit::Each` is distinct
/// from `Unit::Whole` in v2 and renders `"3 each"` directly.
fn format_amount_for_display(
    mut amount: WAmount,
    render: impl FnOnce(Measure) -> String,
) -> String {
    if amount.unit.is_empty() {
        if amount.upper_value.is_none() {
            return crate::format_number(amount.value);
        }
        amount.unit = "whole".to_string();
    }
    render(amount.to_measure())
}

/// [`format_amount`] for display, with the shared bare-count rule.
/// Web and native amount cells both render through this; pinned by the `amount`
/// cases in `packages/shared/golden-vectors/display-format.json`.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn format_amount_labeled(amount: WAmount) -> String {
    format_amount_for_display(amount, |measure| measure.to_string())
}

/// Format an amount the way it would be read off a shopping list rather than
/// out of the conversion graph, with the same display rules as
/// [`format_amount_labeled`].
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn format_amount_shopper(amount: WAmount) -> String {
    format_amount_for_display(amount, |measure| measure.format_shopper())
}

/// Render a quantity float as an *editable* ASCII fraction for the recipe editor's
/// quantity cell: `0.333… → "1/3"`, `1.5 → "1 1/2"`, `34 → "34"`, decimal fallback for
/// non-fractions (`0.37 → "0.37"`). The inverse of `parse_quantity`.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn format_quantity(value: f64) -> String {
    ingredient::util::format_quantity_ascii(value)
}

/// Parse a quantity string (`"1/3"`, `"1 1/2"`, `"⅓"`, `"0.5"`, `"34"`) back to an
/// f64 using upstream `IngredientParser::parse_quantity`. The inverse of `format_quantity`.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn parse_quantity(input: &str) -> Result<f64, String> {
    default_parser()
        .parse_quantity(input)
        .map(|m| m.value())
        .map_err(|_| format!("could not parse quantity {input:?}"))
}

/// Parse an amount string (`"1 1/2 cups"`, `"2.5 lb"`, `"5 each"`, bare `"3"`) into a
/// structured `{ value, unit }` — the unit-KEEPING sibling of [`parse_quantity`].
#[cfg_attr(all(feature = "wasm", feature = "worker"), wasm_bindgen)]
pub fn parse_amount(input: &str) -> Result<WAmount, String> {
    let trimmed = input.trim();
    default_parser()
        .parse_amount(trimmed)
        .ok()
        .and_then(|measures| measures.first().map(WAmount::from))
        .ok_or_else(|| format!("could not parse amount {input:?}"))
}

/// Singularize a unit for display labels ("churros" → "churro", "cups" → "cup").
/// Wraps the parser's `singular` so cubby and ingredient-parser agree on the rule,
/// including irregulars ("leaves" → "leaf", "loaves" → "loaf") and `-ss`/`-es`
/// guards ("glasses" → "glass", "glass" → "glass").
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn singularize_unit(unit: String) -> String {
    ingredient::unit::singular(&unit).to_string()
}

#[cfg(feature = "html")]
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn parse_scraped_recipe(body: &str, url: &str) -> Result<WScrapedRecipe, String> {
    recipe_scraper::scrape(body, url)
        .map_err(|e| format!("Failed to scrape: {e}"))
        .map(WScrapedRecipe::from)
}

/// Strip web page chrome into compact readable Markdown for downstream LLM
/// recipe extraction on non-schema pages.
#[cfg(feature = "html")]
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn extract_readable_markdown(html: String) -> String {
    recipe_scraper::extract_readable_markdown(&html)
}

/// Parse a freeform yield string ("Makes about 12 pancakes", "Serves 4-6") into a
/// structured v2 `{ recipe_yield?, servings? }`, using the same `ingredient::parse_yield`
/// parser that web scraping uses for JSON-LD yields.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn parse_yield(input: &str) -> WYieldResult {
    match parse_yield_raw(input) {
        Some(parsed) => {
            let servings = parsed.servings.map(|s| s.min);
            WYieldResult {
                recipe_yield: Some(WRecipeYield::from(parsed)),
                servings,
            }
        }
        None => WYieldResult {
            recipe_yield: None,
            servings: None,
        },
    }
}

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn parse_rich_text(text: String, ingredient_names: Vec<String>) -> Result<WRichItems, String> {
    RichParser::new(ingredient_names)
        .parse(&text)
        .map_err(|e| e.to_string())
        .map(|chunks| WRichItems(chunks.into_iter().map(WRichItem::from).collect()))
}

// ---------------------------------------------------------------------------
// Recipe name normalization & pipe-table alias guard (formerly `recipe-normalization.ts`)
// ---------------------------------------------------------------------------

const SMALL_WORDS: &[&str] = &[
    "a", "an", "and", "as", "at", "but", "by", "for", "from", "in", "into", "nor", "of", "off",
    "on", "onto", "or", "out", "over", "per", "the", "to", "up", "via", "with", "à", "au", "aux",
    "de", "des", "du", "en", "et", "la", "le", "les", "con", "y", "e", "di", "da", "al", "alla",
];

const ACRONYMS: &[&str] = &[
    "BBQ", "BLT", "PB", "DIY", "IPA", "NYC", "LA", "UK", "US", "USA", "XO", "MSG", "EVOO", "GF",
    "DF", "II", "III", "IV", "VI", "VII", "VIII", "IX", "XI", "XII",
];

fn collapse_whitespace(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for part in value.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(part);
    }
    out
}

fn capitalize_word(word: &str) -> String {
    let mut chars = word.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::with_capacity(word.len());
    out.push(first);
    out.push_str(&chars.as_str().to_lowercase());
    out
}

fn is_word_core_char(ch: char) -> bool {
    ch.is_alphanumeric()
}

fn is_apostrophe(ch: char) -> bool {
    matches!(ch, '\'' | '\u{2019}')
}

fn recase_word(word: &str, phrase_start: bool, last: bool, next: &str) -> String {
    if let Some((apos_idx, apos_ch)) = word.char_indices().find(|&(_, c)| is_apostrophe(c))
        && apos_idx > 0
    {
        let head = &word[..apos_idx];
        let tail = &word[apos_idx + apos_ch.len_utf8()..];
        let head_lower = head.to_lowercase();
        let tail_len = tail.chars().count();
        // French elision (`d’Amandes`, `l’Orange`): article lowercase mid-phrase.
        if (head_lower == "d" || head_lower == "l") && tail_len > 1 {
            let prefix = if phrase_start {
                head
            } else {
                head_lower.as_str()
            };
            return format!("{prefix}{apos_ch}{}", capitalize_word(tail));
        }
        // Irish patronymic (`O’Brien`).
        if head_lower == "o" && tail_len > 1 {
            return format!("{head}{apos_ch}{}", capitalize_word(tail));
        }
        // Possessive / contraction (`René’s`, `S’mores`).
        return format!("{}{apos_ch}{}", capitalize_word(head), tail.to_lowercase());
    }

    let lower = word.to_lowercase();
    if word == "LA" {
        if next.starts_with('-') || (phrase_start && last) {
            return word.to_owned();
        }
    } else if ACRONYMS.contains(&word) {
        return word.to_owned();
    }
    if !phrase_start && !last && SMALL_WORDS.contains(&lower.as_str()) {
        return lower;
    }
    capitalize_word(word)
}

fn title_case_all_caps(title: &str) -> String {
    // Find word spans matching `[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*`.
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let mut iter = title.char_indices().peekable();
    while let Some(&(start, ch)) = iter.peek() {
        if !is_word_core_char(ch) {
            iter.next();
            continue;
        }
        let mut end = start;
        while let Some(&(idx, c)) = iter.peek() {
            if is_word_core_char(c) {
                end = idx + c.len_utf8();
                iter.next();
            } else if is_apostrophe(c) {
                // Only include apostrophe when followed by a word-core char.
                let after_apos = idx + c.len_utf8();
                if title[after_apos..]
                    .chars()
                    .next()
                    .is_some_and(is_word_core_char)
                {
                    end = after_apos;
                    iter.next();
                } else {
                    break;
                }
            } else {
                break;
            }
        }
        spans.push((start, end));
    }

    let mut out = String::with_capacity(title.len());
    let mut cursor = 0;
    for (idx, &(start, end)) in spans.iter().enumerate() {
        let separator = &title[cursor..start];
        let word = &title[start..end];
        let next_start = spans.get(idx + 1).map_or(title.len(), |s| s.0);
        let next = &title[end..next_start];
        let phrase_start = idx == 0
            || separator
                .chars()
                .any(|c| matches!(c, ':' | '\u{2014}' | '\u{2013}' | '/'))
            || separator
                .chars()
                .last()
                .is_some_and(|c| matches!(c, '(' | '[' | '\u{201C}' | '"' | '\u{2018}'));
        out.push_str(separator);
        out.push_str(&recase_word(
            word,
            phrase_start,
            idx + 1 == spans.len(),
            next,
        ));
        cursor = end;
    }
    out.push_str(&title[cursor..]);
    out
}

/// Canonical recipe display name: trims/collapses whitespace and re-cases
/// ALL-CAPS cookbook headings while preserving the `normalize_title` invariant.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn normalize_recipe_name(title: &str) -> String {
    let collapsed = collapse_whitespace(title);
    if collapsed.is_empty() {
        return collapsed;
    }
    let has_upper = collapsed.chars().any(char::is_uppercase);
    let has_lower = collapsed.chars().any(char::is_lowercase);
    if !has_upper || has_lower {
        return collapsed;
    }
    let recased = title_case_all_caps(&collapsed);
    if recased.to_lowercase() == collapsed.to_lowercase() {
        recased
    } else {
        collapsed
    }
}

/// Case/whitespace-insensitive recipe-title key.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn normalize_title(title: &str) -> String {
    collapse_whitespace(title).to_lowercase()
}

/// Pipe-delimited or baker's-percentage table metadata that must never become
/// an Ingredient name or alias.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn is_pipe_table_metadata(value: &str) -> bool {
    if value.contains('|') {
        return true;
    }
    let lower = value.to_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i..].starts_with(b"baker")
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_')
        {
            let mut rest = &lower[i + 5..];
            // Optional apostrophe (`'`, `’`, `` ` ``) and optional `s`.
            if let Some(ch) = rest.chars().next()
                && matches!(ch, '\'' | '\u{2019}' | '`')
            {
                rest = &rest[ch.len_utf8()..];
            }
            if let Some(after_s) = rest.strip_prefix('s') {
                rest = after_s;
            }
            let rest = rest.trim_start();
            if rest.starts_with('%') || rest.starts_with("percent") {
                return true;
            }
        }
        i += 1;
    }
    false
}

// Golden tests — drift tripwires for the ingredient / recipe-scraper crates
// (pinned by exact git rev in Cargo.toml).
#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    fn effective(line: &str) -> Vec<(String, f64)> {
        parse_ingredient(line)
            .effective_amounts
            .into_iter()
            .map(|a| (a.unit, (a.value * 1000.0).round() / 1000.0))
            .collect()
    }

    #[rstest]
    #[case("WATER (850 g) | BAKER’S %: 85%", "WATER (850 g)", "WATER", 850.0)]
    #[case(
        "FINE SEA SALT (25 g) | BAKER'S %: 2.5%",
        "FINE SEA SALT (25 g)",
        "FINE SEA SALT",
        25.0
    )]
    #[case("LEAVEN (500 g) | 50%", "LEAVEN (500 g)", "LEAVEN", 500.0)]
    #[case("Yeast (2 g) | 0.2%", "Yeast (2 g)", "Yeast", 2.0)]
    fn bakers_percent_columns(
        #[case] line: &str,
        #[case] normalized: &str,
        #[case] name: &str,
        #[case] grams: f64,
    ) {
        assert_eq!(normalize_ingredient_line(line), normalized);
        assert!(!is_table_header_line(line));
        let parsed = parse_ingredient(line);
        assert_eq!(parsed.items.len(), 1);
        assert_eq!(parsed.items[0].name, name);
        assert_eq!(effective(line), vec![("g".to_string(), grams)]);
    }

    #[rstest]
    #[case("BAKER’S % | WEIGHT")]
    #[case("FLOUR | BAKER’S % | WEIGHT")]
    #[case("ADDITIONS | BAKER'S % | WEIGHT")]
    fn table_header_rows_parse_to_no_items(#[case] line: &str) {
        assert!(is_table_header_line(line));
        assert!(parse_ingredient(line).items.is_empty());
    }

    #[rstest]
    #[case("212 g/11/2 cups Kamut flour", "212 g/1 1/2 cups Kamut flour", 1.5)]
    #[case(
        "272 g/21/3 cups whole-grain barley flour",
        "272 g/2 1/3 cups whole-grain barley flour",
        2.333
    )]
    #[case(
        "680 g/43/4 cups whole-grain Kamut flour",
        "680 g/4 3/4 cups whole-grain Kamut flour",
        4.75
    )]
    fn glued_fractions_split(#[case] line: &str, #[case] normalized: &str, #[case] cups: f64) {
        assert_eq!(normalize_ingredient_line(line), normalized);
        let amounts = effective(line);
        assert!(
            amounts.contains(&("cup".to_string(), cups)),
            "{line}: {amounts:?}"
        );
    }

    #[rstest]
    #[case("1 pound 90/10 ground beef")]
    #[case("50/50 Sablé Cookies")]
    #[case("1 cup 2% milk")]
    #[case("Flour (500 g | 4 cups)")]
    fn non_artifacts_left_alone(#[case] line: &str) {
        assert_eq!(normalize_ingredient_line(line), line);
        assert!(!is_table_header_line(line));
    }

    fn amount(unit: &str, value: f64) -> WAmount {
        WAmount {
            unit: unit.to_string(),
            value,
            upper_value: None,
        }
    }

    #[rstest]
    #[case("g", 1360.0, "3 lb")]
    #[case("g", 500.0, "1.1 lb")]
    #[case("g", 300.0, "300 g")]
    #[case("g", 100.0, "100 g")]
    #[case("g", 12.0, "12 g")]
    #[case("ml", 1500.0, "1\u{00bd} l")]
    #[case("ml", 250.0, "250 ml")]
    #[case("tsp", 48.0, "1 cup")]
    #[case("whole", 3.0, "3")]
    #[case("each", 3.0, "3 each")]
    fn shopper_amounts(#[case] unit: &str, #[case] value: f64, #[case] expected: &str) {
        assert_eq!(format_amount_shopper(amount(unit, value)), expected);
    }

    #[test]
    fn shopper_amount_keeps_ranges_together() {
        let ranged = WAmount {
            unit: "g".to_string(),
            value: 1000.0,
            upper_value: Some(2000.0),
        };
        let formatted = format_amount_shopper(ranged);
        assert!(formatted.contains("lb"), "expected pounds, got {formatted}");
        assert!(
            !formatted.contains('g'),
            "range should not mix units: {formatted}"
        );
    }

    #[rstest]
    #[case("2 cups flour", IngredientUsage::Normal)]
    #[case("oil, for frying", IngredientUsage::FryingMedium)]
    #[case("butter, for the pan", IngredientUsage::PanGrease)]
    #[case("salt, to taste", IngredientUsage::Seasoning)]
    #[case("flour, for dredging", IngredientUsage::Dredging)]
    #[case("parsley, for garnish", IngredientUsage::Garnish)]
    #[case("soy sauce, for marinating", IngredientUsage::Marinade)]
    fn usage_classification(#[case] line: &str, #[case] expected: IngredientUsage) {
        assert_eq!(parse_ingredient(line).usage, expected);
    }

    #[test]
    fn usage_serde_is_snake_case() {
        assert_eq!(
            serde_json::to_value(IngredientUsage::FryingMedium).unwrap(),
            serde_json::json!("frying_medium")
        );
        assert_eq!(
            serde_json::to_value(IngredientUsage::Normal).unwrap(),
            serde_json::json!("normal")
        );
    }

    #[test]
    fn parse_ingredient_golden_shape() {
        let parsed = parse_ingredient("2 1/2 cups flour");
        assert_eq!(parsed.primary_name(), "flour");
        assert_eq!(parsed.primary_canonical_name(), "flour");
        assert_eq!(parsed.usage, IngredientUsage::Normal);
        assert_eq!(parsed.parser_version, parser_version());
        assert_eq!(
            serde_json::to_value(&parsed).unwrap(),
            serde_json::json!({
                "parser_version": parser_version(),
                "raw": "2 1/2 cups flour",
                "items": [{ "name": "flour", "canonical_name": "flour" }],
                "items_relation": "single",
                "quantity": {
                    "kind": "measured",
                    "value": {
                        "equivalents": [{
                            "terms": [{ "measure": { "unit": "cup", "value": 2.5 } }]
                        }]
                    }
                },
                "effective_amounts": [{ "unit": "cup", "value": 2.5 }],
                "usage": "normal",
                "parse_notes": {
                    "confidence": "high",
                    "fell_back": false,
                    "unparsed_digit": false,
                    "ambiguous_unit": false,
                    "compound_sum": false,
                    "container_size": false,
                    "alternate_items": false,
                },
            })
        );
    }

    #[test]
    fn optional_ingredient_surfaces() {
        let opt = parse_ingredient("(½ cup chopped walnuts)");
        assert!(opt.optional, "parenthesized line should be optional");
        assert_eq!(
            serde_json::to_value(&opt).unwrap()["optional"],
            serde_json::json!(true)
        );

        let normal = parse_ingredient("2 cups flour");
        assert!(!normal.optional);
        assert_eq!(
            serde_json::to_value(&normal).unwrap().get("optional"),
            None,
            "a non-optional line omits the key"
        );
    }

    #[rstest]
    #[case("2 cups flour", Confidence::High, false)]
    #[case("Chocolate Chip Cookies", Confidence::Medium, false)]
    #[case("salt to taste", Confidence::Medium, false)]
    #[case("1+1 multivitamins", Confidence::Low, true)]
    fn parse_notes_drift(
        #[case] line: &str,
        #[case] confidence: Confidence,
        #[case] unparsed_digit: bool,
    ) {
        let notes = parse_ingredient(line).parse_notes;
        assert_eq!(notes.confidence, confidence, "confidence for: {line}");
        assert_eq!(
            notes.unparsed_digit, unparsed_digit,
            "unparsed_digit for: {line}"
        );
    }

    #[test]
    fn parse_ingredient_lines_matches_sequential() {
        let lines = [
            "2 1/2 cups flour",
            "Chocolate Chip Cookies",
            "",
            "(½ cup chopped walnuts)",
            "oil, for frying",
        ];
        let batch = parse_ingredient_lines(lines.iter().map(|s| s.to_string()).collect());
        assert_eq!(
            batch.0.len(),
            lines.len(),
            "output order/length matches input"
        );
        let sequential: Vec<serde_json::Value> = lines
            .iter()
            .map(|l| serde_json::to_value(parse_ingredient(l)).expect("serializes"))
            .collect();
        assert_eq!(
            serde_json::to_value(&batch).expect("serializes"),
            serde_json::Value::Array(sequential),
            "batch is transparent array of per-line parse_ingredient results"
        );
    }

    #[cfg(feature = "html")]
    #[test]
    fn parse_scraped_recipe_reshapes_jsonld() {
        let html = r#"<html><head><script type="application/ld+json">{"name":"Test Cake","author":"Chef Test","recipeCategory":"Dessert","recipeCuisine":"American","keywords":"cake, baking","recipeIngredient":["2 cups flour","1 cup sugar"],"recipeInstructions":"Mix. Bake.","recipeYield":"8 servings"}</script></head><body></body></html>"#;
        let r = parse_scraped_recipe(html, "https://example.com/cake").expect("scrapes");
        assert_eq!(r.name, "Test Cake");
        assert_eq!(r.url, "https://example.com/cake");
        assert_eq!(r.category.as_deref(), Some("Dessert"));
        assert_eq!(r.cuisine.as_deref(), Some("American"));
        assert_eq!(r.author.as_deref(), Some("Chef Test"));
        assert_eq!(r.keywords, vec!["cake", "baking"]);
        assert!(
            r.sections
                .iter()
                .any(|s| s.ingredients.iter().any(|i| i.contains("flour"))),
            "ingredient lines carried through into sections"
        );
        for section in &r.sections {
            assert_eq!(
                section.parsed_ingredients.len(),
                section.ingredients.len(),
                "parsed ingredients stay index-aligned with raw lines"
            );
        }
        let flour = r
            .sections
            .iter()
            .flat_map(|section| section.parsed_ingredients.iter())
            .find(|ingredient| ingredient.primary_name().contains("flour"))
            .expect("flour parsed");
        assert_eq!(flour.primary_name(), "flour");
    }

    #[cfg(feature = "html")]
    #[test]
    fn extract_readable_markdown_strips_chrome() {
        let html = "<html><body><nav>Nav links</nav><main><h1>Roast Chicken</h1><p>Season well.</p></main><footer>Copyright</footer></body></html>";
        let md = extract_readable_markdown(html.to_string());
        assert!(md.contains("Roast Chicken"), "got: {md}");
        assert!(md.contains("Season well."), "got: {md}");
        assert!(!md.contains("Nav links"), "got: {md}");
    }

    #[test]
    fn canonicalize_and_drift_exports_work() {
        assert_eq!(
            canonicalize_ingredient_name("AP Flour".to_string()),
            "all-purpose flour"
        );
        assert_eq!(parser_version(), PARSER_VERSION);

        let mut stored = parse_ingredient("2 cups flour");
        let reparsed = parse_ingredient("2 cups flour");
        stored.parser_version = "1.0.0".to_string();
        let drift = parse_drift(stored, reparsed);
        assert!(drift.version_changed);
        assert!(!drift.semantic_changed);
        assert_eq!(drift.changed_fields, vec![DriftField::ParserVersion]);
    }

    #[rstest]
    #[case("Makes about 12 pancakes", 12.0, "pancake", None)]
    #[case("Serves 4-6", 4.0, "serving", Some(4))]
    fn parse_yield_table(
        #[case] input: &str,
        #[case] value: f64,
        #[case] expected_unit: &str,
        #[case] servings: Option<u32>,
    ) {
        let result = parse_yield(input);
        let y = result.recipe_yield.expect("recipe_yield present");
        let first = y.equivalents.first().expect("equivalent present");
        assert_eq!(first.value, value);
        assert_eq!(first.unit, expected_unit);
        assert_eq!(result.servings, servings);
    }

    #[rstest]
    #[case("cups", "cup")]
    #[case("churros", "churro")]
    #[case("glasses", "glass")]
    #[case("glass", "glass")]
    #[case("leaves", "leaf")]
    fn singularize_unit_table(#[case] plural: &str, #[case] expected: &str) {
        assert_eq!(singularize_unit(plural.to_string()), expected);
    }

    #[rstest]
    #[case(1.0 / 3.0, "1/3")]
    #[case(1.0 / 16.0, "1/16")]
    #[case(34.0, "34")]
    fn format_quantity_delegates(#[case] value: f64, #[case] expected: &str) {
        assert_eq!(format_quantity(value), expected);
    }

    #[rstest]
    #[case("xyz")]
    #[case("")]
    fn parse_quantity_rejects_non_quantities(#[case] input: &str) {
        assert!(parse_quantity(input).is_err(), "expected Err for {input:?}");
    }

    #[rstest]
    #[case("1/3", 1.0 / 3.0)]
    #[case("1/2", 0.5)]
    #[case("1 1/2", 1.5)]
    #[case("⅓", 1.0 / 3.0)]
    #[case("0.5", 0.5)]
    #[case("34", 34.0)]
    fn parse_quantity_table(#[case] input: &str, #[case] expected: f64) {
        let v = parse_quantity(input).expect("parses");
        assert!(
            (v - expected).abs() < 1e-6,
            "{input} -> {v}, want {expected}"
        );
    }

    #[rstest]
    #[case("1 1/2 cups", 1.5, "cup")]
    #[case("1,5 kg", 1.5, "kg")]
    #[case("2.5 lb", 2.5, "lb")]
    #[case("5 each", 5.0, "each")]
    #[case("3", 3.0, "whole")]
    #[case("  12 oz  ", 12.0, "oz")]
    #[case("⅓ cup", 1.0 / 3.0, "cup")]
    fn parse_amount_table(#[case] input: &str, #[case] value: f64, #[case] unit: &str) {
        let a = parse_amount(input).expect("parses");
        assert!(
            (a.value - value).abs() < 1e-9,
            "{input} -> {}, want {value}",
            a.value
        );
        assert_eq!(a.unit, unit, "unit for {input}");
    }

    #[test]
    fn parse_amount_carries_a_range() {
        let a = parse_amount("2-3 cups").expect("parses");
        assert_eq!((a.value, a.unit.as_str()), (2.0, "cup"));
        assert_eq!(a.upper_value, Some(3.0));
    }

    #[rstest]
    #[case("not an amount")]
    #[case("")]
    #[case("   ")]
    fn parse_amount_rejects_non_amounts(#[case] input: &str) {
        assert!(parse_amount(input).is_err(), "expected Err for {input:?}");
    }

    #[rstest]
    #[case("1 1/2")]
    #[case("2.5")]
    #[case("3")]
    fn parse_amount_value_matches_parse_quantity(#[case] input: &str) {
        let a = parse_amount(input).expect("parses");
        let q = parse_quantity(input).expect("parses");
        assert!((a.value - q).abs() < 1e-9, "{input}: {} vs {q}", a.value);
    }

    #[rstest]
    #[case("1 1/2 cups")]
    #[case("2.5 lb")]
    fn parse_quantity_rejects_units(#[case] input: &str) {
        assert!(parse_quantity(input).is_err(), "expected Err for {input:?}");
    }

    #[rstest]
    #[case("1/3")]
    #[case("1 1/2")]
    #[case("3/16")]
    #[case("1/16")]
    fn quantity_roundtrip(#[case] s: &str) {
        let v = parse_quantity(s).expect("parses");
        assert_eq!(format_quantity(v), s);
    }

    #[test]
    fn decomposition_segments_cover_source() {
        use ingredient::FieldSpan;
        let d = Decomposition {
            source: "AA NN, MM".to_string(),
            spans: vec![
                FieldSpan {
                    field: Field::Amount,
                    range: 0..2,
                    text: "AA".to_string(),
                },
                FieldSpan {
                    field: Field::Name,
                    range: 3..5,
                    text: "NN".to_string(),
                },
                FieldSpan {
                    field: Field::Modifier,
                    range: 7..9,
                    text: "MM".to_string(),
                },
            ],
        };
        let w = WDecomposition::from(d);
        let joined: String = w.segments.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(joined, "AA NN, MM");
        let labeled: Vec<(&str, bool)> = w
            .segments
            .iter()
            .map(|s| (s.text.as_str(), s.field.is_some()))
            .collect();
        assert_eq!(
            labeled,
            [
                ("AA", true),
                (" ", false),
                ("NN", true),
                (", ", false),
                ("MM", true),
            ]
        );
    }

    #[test]
    fn decomposition_tolerates_non_char_boundary_span() {
        use ingredient::FieldSpan;
        let w = WDecomposition::from(Decomposition {
            source: "é".to_string(),
            spans: vec![FieldSpan {
                field: Field::Name,
                range: 1..2,
                text: "x".to_string(),
            }],
        });
        assert_eq!(w.segments.len(), 1);
        assert_eq!(w.segments[0].text, "é");
        assert!(w.segments[0].field.is_none());
    }

    #[test]
    fn decomposition_empty_spans_is_one_plain_segment() {
        let w = WDecomposition::from(Decomposition {
            source: "whole line".to_string(),
            spans: vec![],
        });
        assert_eq!(w.segments.len(), 1);
        assert_eq!(w.segments[0].text, "whole line");
        assert!(w.segments[0].field.is_none());
    }

    #[test]
    fn decompose_ingredient_real_parse() {
        let w = decompose_ingredient("2 cups flour");
        let joined: String = w.segments.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(joined, w.source);
        let fields: Vec<serde_json::Value> = w
            .segments
            .iter()
            .filter_map(|s| s.field.as_ref())
            .map(|f| serde_json::to_value(f).unwrap())
            .collect();
        assert_eq!(
            fields,
            [serde_json::json!("amount"), serde_json::json!("name")]
        );
    }

    #[test]
    fn parse_rich_text_chunks_and_tag_shape() {
        let items = parse_rich_text(
            "heat the oil and add 2 cups water".to_string(),
            vec!["oil".to_string(), "water".to_string()],
        )
        .expect("rich text parses");

        let kinds: Vec<&str> = items
            .0
            .iter()
            .map(|c| match c {
                WRichItem::Text(_) => "Text",
                WRichItem::Ing(_) => "Ing",
                WRichItem::Measure(_) => "Measure",
            })
            .collect();
        assert_eq!(kinds, ["Text", "Ing", "Text", "Measure", "Text", "Ing"]);

        assert_eq!(
            serde_json::to_value(&items).unwrap(),
            serde_json::json!([
                { "kind": "Text", "value": "heat the " },
                { "kind": "Ing", "value": "oil" },
                { "kind": "Text", "value": " and add " },
                { "kind": "Measure", "value": [{ "unit": "cup", "value": 2.0 }] },
                { "kind": "Text", "value": " " },
                { "kind": "Ing", "value": "water" },
            ])
        );
    }
}
