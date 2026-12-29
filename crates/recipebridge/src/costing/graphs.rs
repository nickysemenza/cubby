//! Conversion graphs over one product, or over the products shopping may buy for
//! one need, without conflating their package counts.

use std::cell::OnceCell;

use ingredient::DensityQualifier;
use ingredient::unit::{
    ConversionStep, Measure, MeasureGraph, MeasureKind, Unit,
    convert_measure_with_qualifier_explained, make_graph,
};
use std::str::FromStr;

use crate::food_mappings::{ProductPairs, WProductInput, product_non_price_mapping_pairs};
use crate::quantity::canonical_measure;

#[derive(Clone)]
pub(crate) struct ResolvedConversion {
    pub measure: Measure,
    pub steps: Vec<ConversionStep>,
}

fn is_retail_container(unit: &str) -> bool {
    Unit::from_str(unit).is_ok_and(|u| u.is_retail_container())
}

fn as_each_measure(amount: &Measure) -> Measure {
    match amount.upper_value() {
        Some(upper) if upper > amount.value() => Measure::with_range("each", amount.value(), upper),
        _ => Measure::new("each", amount.value()),
    }
}

fn prepend_container_step(
    amount: &Measure,
    mut resolved: ResolvedConversion,
) -> ResolvedConversion {
    let mut steps = Vec::with_capacity(resolved.steps.len() + 1);
    steps.push(ConversionStep {
        from_unit: amount.unit().clone(),
        to_unit: Unit::Each,
        factor: 1.0,
    });
    steps.append(&mut resolved.steps);
    ResolvedConversion {
        measure: resolved.measure,
        steps,
    }
}

fn pair_mentions_unit(pair: &(Measure, Measure), unit: &str) -> bool {
    pair.0.unit().to_str() == unit || pair.1.unit().to_str() == unit
}

fn is_multipack_inner_unit(unit: &str) -> bool {
    Unit::from_str(unit).is_ok_and(|u| u.is_multipack_inner_unit())
}

fn pair_maps_each_to_container(pair: &(Measure, Measure)) -> bool {
    let a = pair.0.unit().to_str();
    let b = pair.1.unit().to_str();
    (a == "each" && is_multipack_inner_unit(&b)) || (b == "each" && is_multipack_inner_unit(&a))
}

/// Keep the selected conversion and its route together, including canonical fallback.
fn resolve_with_fallback(
    amounts: &[Measure],
    mut convert: impl FnMut(&Measure) -> Option<ResolvedConversion>,
) -> Option<ResolvedConversion> {
    canonical_measure(amounts)
        .and_then(&mut convert)
        .or_else(|| amounts.iter().find_map(convert))
}

pub(super) fn resolve_on_graph(
    amounts: &[Measure],
    qualifier: Option<DensityQualifier>,
    graph: &MeasureGraph,
    target: MeasureKind,
) -> Option<ResolvedConversion> {
    resolve_with_fallback(amounts, |amount| {
        convert(amount, qualifier, graph, target.clone())
    })
}

fn convert(
    amount: &Measure,
    qualifier: Option<DensityQualifier>,
    graph: &MeasureGraph,
    target: MeasureKind,
) -> Option<ResolvedConversion> {
    let (measure, steps) =
        convert_measure_with_qualifier_explained(amount, qualifier, target, graph)?;
    Some(ResolvedConversion { measure, steps })
}

struct PackageGraph {
    pairs: Vec<(Measure, Measure)>,
    graph: OnceCell<MeasureGraph>,
}

#[derive(Debug)]
pub(crate) struct AmbiguousPackage;

/// Physical and money edges are shared. A route may use the package edges of one
/// product at a time. When a need has no product identity, all reachable package
/// interpretations must agree before it is a known quantity.
///
/// Costing never merges siblings: it holds one [`ProductGraphs::single`] per
/// product (see `ProductAlternatives`).
pub(crate) struct ProductGraphs {
    shared_pairs: Vec<(Measure, Measure)>,
    shared_graph: OnceCell<MeasureGraph>,
    products: Vec<PackageGraph>,
}

impl PackageGraph {
    fn new(pairs: Vec<(Measure, Measure)>) -> Self {
        Self {
            pairs,
            graph: OnceCell::new(),
        }
    }
}

impl ProductGraphs {
    /// Merge products for planning a physical need. Nutrition is left out: no
    /// merged figure would describe a real product.
    pub fn new<'a>(products: impl IntoIterator<Item = &'a WProductInput>) -> Self {
        let mut shared_pairs = Vec::new();
        let products = products
            .into_iter()
            .map(|product| {
                let ProductPairs {
                    package, shared, ..
                } = product_non_price_mapping_pairs(product);
                shared_pairs.extend(shared);
                PackageGraph::new(package)
            })
            .collect();
        Self {
            shared_pairs,
            shared_graph: OnceCell::new(),
            products,
        }
    }

    /// One product's own edges, or no product at all when both are empty.
    pub(super) fn single(edges: Vec<(Measure, Measure)>, package: Vec<(Measure, Measure)>) -> Self {
        Self {
            shared_pairs: edges,
            shared_graph: OnceCell::new(),
            products: vec![PackageGraph::new(package)],
        }
    }

    pub fn has_mappings(&self) -> bool {
        !self.shared_pairs.is_empty()
            || self
                .products
                .iter()
                .any(|product| !product.pairs.is_empty())
    }

    fn shared_graph(&self) -> &MeasureGraph {
        self.shared_graph
            .get_or_init(|| make_graph(&self.shared_pairs))
    }

    fn product_graph(&self, index: usize) -> Option<&MeasureGraph> {
        let product = self.products.get(index)?;
        if product.pairs.is_empty() {
            return Some(self.shared_graph());
        }
        Some(product.graph.get_or_init(|| {
            let pairs: Vec<_> = self
                .shared_pairs
                .iter()
                .chain(&product.pairs)
                .cloned()
                .collect();
            make_graph(&pairs)
        }))
    }

    /// Resolve the canonical amount first across all eligible graphs, then try
    /// the other authored amounts. A shared route needs no package assumption.
    pub(crate) fn resolve(
        &self,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        target: MeasureKind,
    ) -> Option<ResolvedConversion> {
        resolve_with_fallback(amounts, |amount| {
            self.resolve_amount(amount, qualifier, target.clone(), true)
                .ok()
                .flatten()
        })
    }

    fn can_bridge_container(&self, unit: &str) -> bool {
        if !is_retail_container(unit) {
            return false;
        }
        // Respect explicit container mappings or multi-pack (`1 each = N <container>`) declarations.
        if self
            .shared_pairs
            .iter()
            .any(|p| pair_mentions_unit(p, unit) || pair_maps_each_to_container(p))
        {
            return false;
        }
        for product in &self.products {
            if product
                .pairs
                .iter()
                .any(|p| pair_mentions_unit(p, unit) || pair_maps_each_to_container(p))
            {
                return false;
            }
        }
        true
    }

    fn can_bridge_product_container(&self, index: usize, unit: &str) -> bool {
        if !is_retail_container(unit) {
            return false;
        }
        if self
            .shared_pairs
            .iter()
            .any(|p| pair_mentions_unit(p, unit) || pair_maps_each_to_container(p))
        {
            return false;
        }
        let Some(product) = self.products.get(index) else {
            return false;
        };
        !product
            .pairs
            .iter()
            .any(|p| pair_mentions_unit(p, unit) || pair_maps_each_to_container(p))
    }

    /// True when bridging a retail container to `each` cannot silently pick
    /// between products of different package sizes.
    fn container_package_is_unambiguous(&self) -> bool {
        if self.products.len() <= 1 {
            return true;
        }
        // Multiple products are unambiguous only when every product resolves to
        // the exact same weight or every product resolves to the exact same volume.
        let one_each = Measure::new("each", 1.0);
        let all_match = |target: MeasureKind| -> bool {
            let mut expected: Option<Measure> = None;
            for (index, product) in self.products.iter().enumerate() {
                if product.pairs.is_empty() {
                    return false;
                }
                let Some(graph) = self.product_graph(index) else {
                    return false;
                };
                let Some(resolved) = convert(&one_each, None, graph, target.clone()) else {
                    return false;
                };
                if expected
                    .as_ref()
                    .is_some_and(|chosen| chosen != &resolved.measure)
                {
                    return false;
                }
                expected = Some(resolved.measure);
            }
            expected.is_some()
        };
        all_match(MeasureKind::Weight) || all_match(MeasureKind::Volume)
    }

    fn resolve_direct(
        &self,
        amount: &Measure,
        qualifier: Option<DensityQualifier>,
        target: MeasureKind,
    ) -> Result<Option<ResolvedConversion>, AmbiguousPackage> {
        if let Some(resolved) = convert(amount, qualifier, self.shared_graph(), target.clone()) {
            return Ok(Some(resolved));
        }
        let mut selected: Option<ResolvedConversion> = None;
        for (index, product) in self.products.iter().enumerate() {
            if product.pairs.is_empty() {
                continue;
            }
            let Some(graph) = self.product_graph(index) else {
                continue;
            };
            if let Some(candidate) = convert(amount, qualifier, graph, target.clone()) {
                // The unit engine has rounded both results to public precision.
                if selected
                    .as_ref()
                    .is_some_and(|chosen| chosen.measure != candidate.measure)
                {
                    return Err(AmbiguousPackage);
                }
                selected = Some(candidate);
            }
        }
        Ok(selected)
    }

    fn resolve_amount(
        &self,
        amount: &Measure,
        qualifier: Option<DensityQualifier>,
        target: MeasureKind,
        bridge_container: bool,
    ) -> Result<Option<ResolvedConversion>, AmbiguousPackage> {
        let direct = self.resolve_direct(amount, qualifier, target.clone())?;
        if direct.is_some() {
            return Ok(direct);
        }
        let unit = amount.unit().to_str();
        // Keep implicit container->each bridging under `priced_each`'s ambiguity
        // guard instead of matching the shared identity `each -> each` route.
        if !bridge_container
            || target == MeasureKind::Other("each".to_string())
            || !self.can_bridge_container(&unit)
        {
            return Ok(None);
        }
        let each = as_each_measure(amount);
        Ok(self
            .resolve_direct(&each, qualifier, target)?
            .map(|resolved| prepend_container_step(amount, resolved)))
    }

    /// Distinguish absent mappings from conflicting package interpretations so
    /// availability can retain authored-unit fallback only for absent routes.
    pub fn weight(
        &self,
        amount: &Measure,
        qualifier: Option<DensityQualifier>,
    ) -> Result<Option<Measure>, AmbiguousPackage> {
        self.resolve_amount(amount, qualifier, MeasureKind::Weight, true)
            .map(|value| value.map(|resolved| resolved.measure))
    }

    /// Inventory has a known product identity, while shared density and food
    /// mappings can still complete its own package route.
    pub fn product_weight(&self, index: usize, amount: &Measure) -> Option<Measure> {
        let graph = self.product_graph(index)?;
        if let Some(resolved) = convert(amount, None, graph, MeasureKind::Weight) {
            return Some(resolved.measure);
        }
        let unit = amount.unit().to_str();
        if !self.can_bridge_product_container(index, &unit) {
            return None;
        }
        let each = as_each_measure(amount);
        convert(&each, None, graph, MeasureKind::Weight).map(|value| value.measure)
    }

    /// A priced product must resolve `each` through its own package mappings
    /// (plus shared density/food edges); it must never borrow a different
    /// sibling product's `each` package size.
    pub(super) fn priced_each(
        &self,
        index: usize,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
    ) -> Option<ResolvedConversion> {
        let target = MeasureKind::Other("each".to_string());
        let direct = resolve_on_graph(amounts, qualifier, self.product_graph(index)?, target);
        if direct.is_some() {
            return direct;
        }
        // Implicitly bridge an unmapped retail container (e.g. `1 box` -> `1 each`)
        // only when the caller found no disagreement on package size.
        if !bridge_container {
            return None;
        }
        resolve_with_fallback(amounts, |amount| {
            let unit = amount.unit().to_str();
            if !self.can_bridge_container(&unit) {
                return None;
            }
            Some(ResolvedConversion {
                measure: as_each_measure(amount),
                steps: vec![ConversionStep {
                    from_unit: amount.unit().clone(),
                    to_unit: Unit::Each,
                    factor: 1.0,
                }],
            })
        })
    }

    /// Resolve `amounts` to money through both per-product scalar prices (via
    /// `priced_each`, which combines each product's package graph with shared
    /// density/food edges) AND stored money edges in the graph, picking the
    /// cheapest finite route. A scalar price never masks a cheaper, more precise
    /// stored edge (a real per-ml price beside a whole-bottle one).
    pub(crate) fn cheapest_money(
        &self,
        prices: &[Option<f64>],
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
    ) -> Option<ResolvedConversion> {
        self.cheapest_money_bridging(
            prices,
            amounts,
            qualifier,
            self.container_package_is_unambiguous(),
        )
    }

    /// [`Self::cheapest_money`] with the package-size agreement decided by a
    /// caller that can see more products than this graph holds.
    pub(super) fn cheapest_money_bridging(
        &self,
        prices: &[Option<f64>],
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
    ) -> Option<ResolvedConversion> {
        let scalar = prices
            .iter()
            .enumerate()
            .filter_map(|(index, price)| {
                let price = (*price)?;
                if !price.is_finite() {
                    return None;
                }
                let each = self.priced_each(index, amounts, qualifier, bridge_container)?;
                let value = each.measure.value() * price;
                value.is_finite().then(|| {
                    let upper = each.measure.upper_value().map(|bound| bound * price);
                    let measure = match upper {
                        Some(bound) if bound > value => Measure::with_range("dollar", value, bound),
                        _ => Measure::new("dollar", value),
                    };
                    let mut steps = each.steps;
                    steps.push(ConversionStep {
                        from_unit: Unit::Each,
                        to_unit: Unit::Cent,
                        factor: price * 100.0,
                    });
                    ResolvedConversion { measure, steps }
                })
            })
            .min_by(|left, right| left.measure.value().total_cmp(&right.measure.value()));
        let edge = resolve_with_fallback(amounts, |amount| {
            self.resolve_amount(amount, qualifier, MeasureKind::Money, bridge_container)
                .ok()
                .flatten()
        });
        match (scalar, edge) {
            (Some(s), Some(e)) => Some(if e.measure.value() < s.measure.value() {
                e
            } else {
                s
            }),
            (s, e) => s.or(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{WAmount, WUnitMapping};

    fn unit_mapping(a_val: f64, a_unit: &str, b_val: f64, b_unit: &str) -> WUnitMapping {
        WUnitMapping {
            a: WAmount {
                value: a_val,
                unit: a_unit.to_string(),
                upper_value: None,
            },
            b: WAmount {
                value: b_val,
                unit: b_unit.to_string(),
                upper_value: None,
            },
            source: None,
            source_metadata: None,
        }
    }

    fn product(id: &str, mappings: Vec<WUnitMapping>, price: Option<f64>) -> WProductInput {
        WProductInput {
            id: id.to_string(),
            price,
            unit_mappings: mappings,
            ..Default::default()
        }
    }

    #[test]
    fn stored_price_requires_permission_for_an_implicit_container_bridge() {
        let each_priced = product(
            "small",
            vec![unit_mapping(1.0, "each", 2.0, "dollar")],
            None,
        );
        let graphs = ProductGraphs::new([&each_priced]);
        let can = [Measure::new("can", 1.0)];
        assert!(
            graphs
                .cheapest_money_bridging(&[None], &can, None, false)
                .is_none()
        );
        assert_eq!(
            graphs
                .cheapest_money_bridging(&[None], &can, None, true)
                .unwrap()
                .measure
                .value(),
            2.0
        );

        let can_priced = product(
            "explicit",
            vec![unit_mapping(1.0, "can", 3.0, "dollar")],
            None,
        );
        let graphs = ProductGraphs::new([&can_priced]);
        assert_eq!(
            graphs
                .cheapest_money_bridging(&[None], &can, None, false)
                .unwrap()
                .measure
                .value(),
            3.0
        );
    }

    #[test]
    fn bridges_single_retail_container_to_each_for_weight_and_price() {
        let curry_box = product(
            "PRD-BOX1",
            vec![unit_mapping(1.0, "each", 92.0, "g")],
            Some(4.44),
        );
        let graphs = ProductGraphs::new([&curry_box]);

        let box_measure = Measure::new("box", 1.0);
        let weight = graphs.weight(&box_measure, None).unwrap().expect("weight");
        assert_eq!(weight.value(), 92.0);
        assert_eq!(weight.unit().to_str(), "g");

        let priced = graphs
            .priced_each(
                0,
                &[box_measure],
                None,
                graphs.container_package_is_unambiguous(),
            )
            .expect("priced each");
        assert_eq!(priced.measure.value(), 1.0);
        assert_eq!(priced.steps.len(), 1);
        assert_eq!(priced.steps[0].from_unit.to_str(), "box");
        assert_eq!(priced.steps[0].to_unit, Unit::Each);
        assert_eq!(priced.steps[0].factor, 1.0);
    }

    #[test]
    fn refuses_container_bridge_when_sibling_package_sizes_conflict() {
        let small = product(
            "PRD-SM",
            vec![unit_mapping(1.0, "each", 14.5, "oz")],
            Some(2.0),
        );
        let large = product(
            "PRD-LG",
            vec![unit_mapping(1.0, "each", 28.0, "oz")],
            Some(3.5),
        );
        let graphs = ProductGraphs::new([&small, &large]);

        let one_can = Measure::new("can", 1.0);
        assert!(graphs.weight(&one_can, None).is_err());
        assert!(
            graphs
                .priced_each(
                    0,
                    &[one_can],
                    None,
                    graphs.container_package_is_unambiguous()
                )
                .is_none()
        );
    }

    #[test]
    fn respects_explicit_multipack_container_mapping() {
        let six_pack = product(
            "PRD-6PK",
            vec![
                unit_mapping(1.0, "each", 6.0, "can"),
                unit_mapping(1.0, "can", 12.0, "fl oz"),
            ],
            Some(12.0),
        );
        let graphs = ProductGraphs::new([&six_pack]);

        let one_can = Measure::new("can", 1.0);
        let priced = graphs
            .priced_each(
                0,
                &[one_can],
                None,
                graphs.container_package_is_unambiguous(),
            )
            .expect("explicit multipack price");
        assert!((priced.measure.value() - (1.0 / 6.0)).abs() < 1e-6);
    }

    #[test]
    fn refuses_container_bridge_for_price_only_siblings_without_size() {
        let first = product("PRD-P1", vec![], Some(2.0));
        let second = product("PRD-P2", vec![], Some(3.5));
        let graphs = ProductGraphs::new([&first, &second]);

        let one_can = Measure::new("can", 1.0);
        assert!(
            graphs
                .priced_each(
                    0,
                    &[one_can],
                    None,
                    graphs.container_package_is_unambiguous()
                )
                .is_none()
        );
    }

    #[test]
    fn refuses_container_bridge_when_siblings_have_partial_or_incomparable_sizes() {
        let sized = product(
            "PRD-SIZED",
            vec![unit_mapping(1.0, "each", 400.0, "g")],
            Some(2.0),
        );
        let price_only = product("PRD-PRICE-ONLY", vec![], Some(0.99));
        let volume_only = product(
            "PRD-VOL",
            vec![unit_mapping(1.0, "each", 1000.0, "ml")],
            Some(3.0),
        );

        let one_can = Measure::new("can", 1.0);
        let sized_and_price_only = ProductGraphs::new([&sized, &price_only]);
        assert!(
            sized_and_price_only
                .priced_each(
                    1,
                    std::slice::from_ref(&one_can),
                    None,
                    sized_and_price_only.container_package_is_unambiguous()
                )
                .is_none()
        );

        let weight_and_volume = ProductGraphs::new([&sized, &volume_only]);
        assert!(
            weight_and_volume
                .priced_each(
                    0,
                    std::slice::from_ref(&one_can),
                    None,
                    weight_and_volume.container_package_is_unambiguous()
                )
                .is_none()
        );
        assert!(
            weight_and_volume
                .priced_each(
                    1,
                    &[one_can],
                    None,
                    weight_and_volume.container_package_is_unambiguous()
                )
                .is_none()
        );
    }

    #[test]
    fn bridges_retail_container_for_known_product_weight() {
        let curry_box = product(
            "PRD-BOX1",
            vec![unit_mapping(1.0, "each", 92.0, "g")],
            Some(4.44),
        );
        let six_pack = product(
            "PRD-6PK",
            vec![
                unit_mapping(1.0, "each", 6.0, "can"),
                unit_mapping(1.0, "can", 355.0, "g"),
            ],
            Some(12.0),
        );
        let graphs = ProductGraphs::new([&curry_box, &six_pack]);

        let box_weight = graphs
            .product_weight(0, &Measure::new("box", 1.0))
            .expect("known product box weight");
        assert_eq!(box_weight.value(), 92.0);
        assert_eq!(box_weight.unit().to_str(), "g");

        let can_weight = graphs
            .product_weight(1, &Measure::new("can", 1.0))
            .expect("explicit multipack can weight");
        assert_eq!(can_weight.value(), 355.0);
        assert_eq!(can_weight.unit().to_str(), "g");
    }
}
