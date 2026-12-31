//! The products linked to one ingredient, each evaluated on its own.
//!
//! Every product keeps a private conversion graph: its package, serving,
//! density, nutrient, and price facts never complete a sibling's. One bag's
//! 50 g serving multiplied by another bag's calories per gram describes no real
//! food. Callers compute a whole result per product, then compare results.
//!
//! The one thing products may share is nutrient evidence, and only inside a
//! verified formulation (`WProductInput::formulation_id`), where it is the same
//! food in a different package.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};

use ingredient::DensityQualifier;
use ingredient::unit::{Measure, MeasureKind};

use super::graphs::{
    ProductGraphs, ResolvedConversion, product_average_groups, product_price_edges,
    uniform_container_package_size,
};
use crate::food_mappings::{ProductPairs, WProductInput, product_non_price_mapping_pairs};

type Pair = (Measure, Measure);

/// How far a nutrient figure can be trusted, weakest first. Applied per
/// nutrient, so a label that omits iron does not hide a reported iron value.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum EvidenceRank {
    /// USDA Branded rows routinely carry 0 for nutrients nobody reported.
    BrandedZero,
    /// The label's omission implies an insignificant amount.
    InferredZero,
    /// Reported by USDA, ordered by dataset (see `usda_food_rank`).
    Usda(u8),
    /// Printed on the package, including a printed zero.
    Label,
}

struct Evidence<'a> {
    unit: String,
    pair: Pair,
    rank: EvidenceRank,
    positive: bool,
    /// `(measured count, non-zero count)` of the source record.
    richness: (usize, usize),
    product_id: &'a str,
    fdc_id: Option<u32>,
}

/// The nutrient side of a `<basis> = <nutrient>` edge.
fn nutrient_side(pair: &Pair) -> Option<(String, f64)> {
    [&pair.0, &pair.1]
        .into_iter()
        .find(|measure| {
            matches!(
                measure.kind(),
                MeasureKind::Nutrient(_) | MeasureKind::Calories
            )
        })
        .map(|measure| (measure.unit().to_str().into_owned(), measure.value()))
}

fn product_evidence<'a>(product: &'a WProductInput, pairs: &ProductPairs) -> Vec<Evidence<'a>> {
    let collect = |source: &[Pair], rank: &dyn Fn(f64) -> EvidenceRank| {
        let facts: Vec<_> = source
            .iter()
            .filter_map(|pair| nutrient_side(pair).map(|(unit, value)| (unit, value, pair)))
            .collect();
        let richness = (
            facts.len(),
            facts.iter().filter(|(_, value, _)| *value > 0.0).count(),
        );
        facts
            .into_iter()
            .map(|(unit, value, pair)| Evidence {
                unit,
                pair: pair.clone(),
                rank: rank(value),
                positive: value > 0.0,
                richness,
                product_id: &product.id,
                fdc_id: product.food.as_ref().map(|food| food.fdc_id),
            })
            .collect::<Vec<_>>()
    };
    let mut evidence = collect(&pairs.inferred, &|_| EvidenceRank::InferredZero);
    evidence.extend(collect(&pairs.usda, &|value| {
        if pairs.usda_rank == 0 && value <= 0.0 {
            EvidenceRank::BrandedZero
        } else {
            EvidenceRank::Usda(pairs.usda_rank)
        }
    }));
    let mut last_mass_label = HashSet::new();
    let mut label = collect(&pairs.label, &|_| EvidenceRank::Label);
    // The product graph keeps the last accepted edge on its mass basis.
    // Superseded readings must also stay out of formulation evidence.
    label.reverse();
    label.retain(|fact| {
        let (left, right) = &fact.pair;
        let (mass, nutrient) = if left.kind() == MeasureKind::Weight {
            (left, right)
        } else if right.kind() == MeasureKind::Weight {
            (right, left)
        } else {
            return true;
        };
        if !mass.value().is_finite()
            || mass.value() <= 0.0
            || !nutrient.value().is_finite()
            || nutrient.value() < 0.0
            || left.value() == 0.0
            || mass.upper_value().is_some_and(|upper| !upper.is_finite())
            || nutrient
                .upper_value()
                .is_some_and(|upper| !upper.is_finite())
        {
            return true;
        }
        last_mass_label.insert(fact.unit.clone())
    });
    evidence.extend(label.into_iter().rev());
    evidence
}

/// The strongest figure per nutrient unit among one formulation's packages.
fn best_evidence(evidence: Vec<Evidence<'_>>) -> HashMap<String, Evidence<'_>> {
    let mut best: HashMap<String, Evidence<'_>> = HashMap::new();
    for candidate in evidence {
        let key = |e: &Evidence<'_>| (e.rank, e.positive, e.richness);
        let replaces = best.get(&candidate.unit).is_none_or(|current| {
            // Same-rank peers prefer a positive, richer reading, then a stable supplier.
            (key(&candidate), Reverse(candidate.product_id))
                >= (key(current), Reverse(current.product_id))
        });
        if replaces {
            best.insert(candidate.unit.clone(), candidate);
        }
    }
    best
}

pub(super) struct Alternative {
    pub id: String,
    /// Index into the distinct formulations, in input order.
    pub formulation: usize,
    pub graphs: ProductGraphs,
    pub price: Option<f64>,
    /// Nutrient units this product knows only as label-inferred zeros.
    pub inferred_units: HashSet<String>,
    /// USDA supplements on a label, keyed by the nutrient unit actually used.
    pub supplements: HashMap<String, u32>,
    /// Supplier of a nutrient filled from another verified package.
    pub supplied_by: HashMap<String, String>,
}

pub(super) struct ProductAlternatives {
    pub products: Vec<Alternative>,
    pub formulation_count: usize,
}

impl ProductGraphs {
    /// One product with its nutrition, weighing label against USDA as costing
    /// does. [`ProductGraphs::new`] leaves nutrition out so that a stated
    /// `1 each = 200 kcal` cannot become a package size.
    pub(crate) fn with_nutrition(product: &WProductInput) -> Option<Self> {
        let alternatives = ProductAlternatives::new([product]);
        alternatives.products.into_iter().next().map(|p| p.graphs)
    }
}

impl ProductAlternatives {
    pub fn new<'a>(products: impl IntoIterator<Item = &'a WProductInput>) -> Self {
        let sources: Vec<_> = products
            .into_iter()
            .map(|product| (product, product_non_price_mapping_pairs(product)))
            .collect();

        let mut keys = Vec::new();
        let membership: Vec<usize> = sources
            .iter()
            .map(|(product, _)| {
                let key = product.formulation_key();
                keys.iter()
                    .position(|known| *known == key)
                    .unwrap_or_else(|| {
                        keys.push(key);
                        keys.len() - 1
                    })
            })
            .collect();

        let mut pooled: Vec<Vec<Evidence<'_>>> = keys.iter().map(|_| Vec::new()).collect();
        // Nutrients some product reports as present, on better authority than a
        // Branded row. An unprinted zero for one of these (a sparse Branded row
        // or a label omission) is a gap, not a low endpoint. A printed zero is.
        let mut reported: HashSet<String> = HashSet::new();
        for ((product, pairs), formulation) in sources.iter().zip(&membership) {
            let evidence = product_evidence(product, pairs);
            reported.extend(
                evidence
                    .iter()
                    .filter(|e| e.positive && e.rank > EvidenceRank::Usda(0))
                    .map(|e| e.unit.clone()),
            );
            reported.extend(
                pairs
                    .shared
                    .iter()
                    .filter_map(nutrient_side)
                    .filter(|(_, value)| *value > 0.0)
                    .map(|(unit, _)| unit),
            );
            pooled[*formulation].extend(evidence);
        }
        let evidence: Vec<HashMap<String, Evidence<'_>>> = pooled
            .into_iter()
            .map(|pool| {
                let mut best = best_evidence(pool);
                best.retain(|unit, e| {
                    e.rank != EvidenceRank::BrandedZero
                        && (e.rank > EvidenceRank::InferredZero || !reported.contains(unit))
                });
                best
            })
            .collect();

        let formulation_count = keys.len();
        let products = sources
            .iter()
            .zip(membership)
            .map(|((product, pairs), formulation)| {
                let own_units: HashSet<String> = pairs
                    .shared
                    .iter()
                    .filter_map(nutrient_side)
                    .map(|(unit, _)| unit)
                    .collect();
                // A manufacturer's formulation match can fill omissions, but
                // cannot replace the printed value of a particular package.
                let printed = pairs
                    .label
                    .iter()
                    .filter_map(nutrient_side)
                    .map(|(unit, _)| unit)
                    .collect::<HashSet<_>>();
                // Stable edge order keeps conversion paths deterministic.
                let mut facts: Vec<&Evidence<'_>> = evidence[formulation]
                    .values()
                    .filter(|fact| !printed.contains(&fact.unit))
                    .collect();
                facts.sort_by(|left, right| left.unit.cmp(&right.unit));
                let (inferred, measured): (Vec<_>, Vec<_>) = facts
                    .into_iter()
                    .partition(|e| e.rank == EvidenceRank::InferredZero);
                let inferred: Vec<_> = inferred
                    .into_iter()
                    .filter(|e| !own_units.contains(&e.unit))
                    .collect();
                // The graph keeps the last edge between two units, so sourced
                // nutrition follows the product's hand-entered rows.
                let edges = inferred
                    .iter()
                    .map(|e| e.pair.clone())
                    .chain(pairs.shared.iter().cloned())
                    .chain(measured.iter().map(|e| e.pair.clone()))
                    .chain(pairs.label.iter().cloned())
                    .collect();
                let price_edges =
                    product_price_edges(&product.measured_prices, pairs.money.clone());
                let average_groups = product_average_groups(product.average_prices.as_deref());
                Alternative {
                    id: product.id.clone(),
                    formulation,
                    graphs: ProductGraphs::single(
                        edges,
                        pairs.package.clone(),
                        price_edges,
                        average_groups,
                    ),
                    price: product.price,
                    inferred_units: inferred.iter().map(|e| e.unit.clone()).collect(),
                    supplements: measured
                        .iter()
                        .filter(|e| {
                            !pairs.label.is_empty() && matches!(e.rank, EvidenceRank::Usda(_))
                        })
                        .filter_map(|e| Some((e.unit.clone(), e.fdc_id?)))
                        .collect(),
                    supplied_by: measured
                        .iter()
                        .chain(&inferred)
                        .filter(|e| e.product_id != product.id)
                        .map(|e| (e.unit.clone(), e.product_id.to_owned()))
                        .collect(),
                }
            })
            .collect();
        Self {
            products,
            formulation_count,
        }
    }

    /// Only the chosen product, as if nothing else were linked. Packages of its
    /// own formulation still complete its nutrient evidence. A choice that is not
    /// linked stays one unresolved alternative; a sibling never stands in.
    pub fn pinned(products: &[WProductInput], product_id: &str) -> Self {
        let Some(chosen) = products.iter().find(|product| product.id == product_id) else {
            return Self {
                products: Vec::new(),
                formulation_count: 1,
            };
        };
        let key = chosen.formulation_key();
        let mut alternatives = Self::new(
            products
                .iter()
                .filter(|product| product.formulation_key() == key),
        );
        alternatives
            .products
            .retain(|product| product.id == product_id);
        alternatives
    }

    pub fn has_mappings(&self) -> bool {
        self.products.iter().any(|p| p.graphs.has_mappings())
    }

    pub fn has_price(&self) -> bool {
        self.products
            .iter()
            .any(|p| p.price.is_some() || p.graphs.has_price_edges())
    }

    /// True when reading an unmapped container (`1 can`) as one package cannot
    /// silently pick between products of different, or unknown, sizes.
    fn container_package_is_unambiguous(&self) -> bool {
        uniform_container_package_size(self.products.len(), |index, one_each, target| {
            self.products[index]
                .graphs
                .resolve(std::slice::from_ref(one_each), None, target)
                .map(|resolved| resolved.measure)
        })
    }

    /// Cheapest single product that can price every additive part on its own.
    /// This is a price choice, not a nutrition one: packages of one formulation
    /// still compete, and the result is never a range across products.
    pub fn cheapest_money(
        &self,
        parts: &[&[Measure]],
        qualifier: Option<DensityQualifier>,
    ) -> Option<Vec<ResolvedConversion>> {
        let bridge_container = self.container_package_is_unambiguous();
        self.products
            .iter()
            .filter_map(|product| {
                let resolved = parts
                    .iter()
                    .map(|amounts| {
                        product.graphs.cheapest_money_bridging(
                            &[product.price],
                            amounts,
                            qualifier,
                            bridge_container,
                        )
                    })
                    .collect::<Option<Vec<_>>>()?;
                let total: f64 = resolved.iter().map(|part| part.measure.value()).sum();
                (!resolved.is_empty() && total.is_finite()).then_some((total, product, resolved))
            })
            .min_by(|(left, a, _), (right, b, _)| {
                left.total_cmp(right).then_with(|| a.id.cmp(&b.id))
            })
            .map(|(_, _, resolved)| resolved)
    }
}
