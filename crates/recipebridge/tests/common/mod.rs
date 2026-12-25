//! Fixture builders shared by the costing, decisions and accounting suites.

// Every suite compiles its own copy of this module and uses part of it.
#![allow(dead_code)]

use recipebridge::{
    WAmount, WCostingIngredient, WLineOption, WNutrientAmount, WNutrientTarget, WProductInput,
    WRecipe, WRecipeRow, WRowKind, WSourceMetadata, WUnitMapping,
};

pub fn amount(value: f64, unit: &str) -> WAmount {
    WAmount {
        unit: unit.to_string(),
        value,
        upper_value: None,
    }
}

pub fn mapping(a: (f64, &str), b: (f64, &str)) -> WUnitMapping {
    WUnitMapping {
        a: amount(a.0, a.1),
        b: amount(b.0, b.1),
        source: Some("test".to_string()),
        source_metadata: Some(WSourceMetadata::Manual),
    }
}

/// A product carrying a scalar price (the `Product.price` column) and/or stored
/// `mappings`. The scalar price is a separate costing route from a stored
/// `… = $x` mapping: it resolves the amount to `each` and multiplies.
pub fn product(id: &str, price: Option<f64>, mappings: Vec<WUnitMapping>) -> WProductInput {
    WProductInput {
        id: id.to_string(),
        price,
        unit_mappings: mappings,
        ..Default::default()
    }
}

pub fn multi_product(id: &str, products: Vec<WProductInput>) -> WCostingIngredient {
    WCostingIngredient {
        id: id.to_string(),
        products,
        ..Default::default()
    }
}

/// An ingredient backed by one product carrying `mappings` (no food/price —
/// the TS tests' nutrient edges are stored mappings too).
pub fn ingredient(id: &str, mappings: Vec<WUnitMapping>) -> WCostingIngredient {
    multi_product(id, vec![product(&format!("prod-{id}"), None, mappings)])
}

/// An ingredient line for `target` named after it, holding one amount.
pub fn line(id: &str, target: &str, value: f64, unit: &str) -> WRecipeRow {
    WRecipeRow {
        id: id.to_string(),
        target_id: target.to_string(),
        name: target.to_string(),
        amounts: vec![amount(value, unit)],
        ..Default::default()
    }
}

/// [`line`] targeting a sub-recipe.
pub fn sub_line(id: &str, target: &str, value: f64, unit: &str) -> WRecipeRow {
    WRecipeRow {
        kind: WRowKind::Recipe,
        ..line(id, target, value, unit)
    }
}

/// An ingredient option; `amounts` empty inherits the line's own.
pub fn option(target: &str, name: &str, amounts: Vec<WAmount>) -> WLineOption {
    WLineOption {
        target_id: target.to_string(),
        name: name.to_string(),
        amounts,
        ..Default::default()
    }
}

/// A recipe named after its id.
pub fn recipe(id: &str, recipe_yield: Option<WAmount>, rows: Vec<WRecipeRow>) -> WRecipe {
    WRecipe {
        id: id.to_string(),
        name: id.to_string(),
        recipe_yield,
        rows,
        ..Default::default()
    }
}

pub fn nutrient_targets(targets: &[(&str, &str)]) -> Vec<WNutrientTarget> {
    targets
        .iter()
        .map(|(code, unit)| WNutrientTarget {
            code: code.to_string(),
            unit: unit.to_string(),
        })
        .collect()
}

pub fn nutrient(nutrients: &[WNutrientAmount], code: &str) -> f64 {
    nutrients
        .iter()
        .find(|n| n.code == code)
        .map_or_default(|n| n.value)
}
