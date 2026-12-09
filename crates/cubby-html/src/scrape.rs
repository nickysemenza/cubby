//! Structured recipe scraping (JSON-LD / microdata) and readable Markdown
//! extraction from raw web page HTML.

use recipe_scraper::{RecipeSection, ScrapedRecipe};
use recipe_types::{RecipeTimes, RecipeYield, ServingsRange, YieldAmount, YieldUnitKind};
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

/// One concrete amount in a scraped recipe's yield (mirrors `recipe_types::YieldAmount`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WScrapedYieldAmount {
    pub value: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upper_value: Option<f64>,
    pub unit: String,
    pub unit_kind: YieldUnitKind,
}

impl From<YieldAmount> for WScrapedYieldAmount {
    fn from(a: YieldAmount) -> Self {
        Self {
            value: a.value,
            upper_value: a.upper_value,
            unit: a.unit,
            unit_kind: a.unit_kind,
        }
    }
}

/// Structured v2 yield parsed by `recipe_scraper` (mirrors `recipe_types::RecipeYield`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WScrapedYield {
    pub raw: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub equivalents: Vec<WScrapedYieldAmount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub servings: Option<ServingsRange>,
}

impl From<RecipeYield> for WScrapedYield {
    fn from(y: RecipeYield) -> Self {
        Self {
            raw: y.raw,
            equivalents: y
                .equivalents
                .into_iter()
                .map(WScrapedYieldAmount::from)
                .collect(),
            servings: y.servings,
        }
    }
}

/// A recipe component with raw ingredient and instruction lines.
/// Callers batch-parse `ingredients` through `@cubby/recipebridge`'s
/// `parse_ingredient_lines` so `cubby-html` never duplicates ingredient parser types.
#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify))]
pub struct WRecipeSection {
    /// Component label (e.g., "For the sauce"); absent for the main/only section.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub ingredients: Vec<String>,
    pub instructions: Vec<String>,
}

impl From<RecipeSection> for WRecipeSection {
    fn from(s: RecipeSection) -> Self {
        Self {
            name: s.name,
            ingredients: s.ingredients,
            instructions: s.instructions,
        }
    }
}

/// A scraped recipe (mirrors `ScrapedRecipe`); the TS side projects it into the
/// shared `ImportRecipe` carrier and batch-parses ingredient lines via `recipebridge`.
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
    pub recipe_yield: Option<WScrapedYield>,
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
            recipe_yield: recipe_yield.map(WScrapedYield::from),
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

#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn parse_scraped_recipe(body: &str, url: &str) -> Result<WScrapedRecipe, String> {
    recipe_scraper::scrape(body, url)
        .map_err(|e| format!("Failed to scrape: {e}"))
        .map(WScrapedRecipe::from)
}

/// Strip web page chrome into compact readable Markdown for downstream LLM
/// recipe extraction on non-schema pages.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn extract_readable_markdown(html: String) -> String {
    recipe_scraper::extract_readable_markdown(&html)
}

#[cfg(test)]
mod tests {
    use super::*;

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
    }

    #[test]
    fn extract_readable_markdown_strips_chrome() {
        let html = "<html><body><nav>Nav links</nav><main><h1>Roast Chicken</h1><p>Season well.</p></main><footer>Copyright</footer></body></html>";
        let md = extract_readable_markdown(html.to_string());
        assert!(md.contains("Roast Chicken"), "got: {md}");
        assert!(md.contains("Season well."), "got: {md}");
        assert!(!md.contains("Nav links"), "got: {md}");
    }
}
