//! Conversion graphs over one product, or over the products shopping may buy for
//! one need, without conflating their package counts.

use std::cell::OnceCell;
use std::sync::LazyLock;

use ingredient::DensityQualifier;
use ingredient::unit::{
    ConversionStep, Measure, MeasureGraph, MeasureKind, Unit, convert_measure_with_graph,
    convert_measure_with_qualifier_explained, make_graph, mapping_graph_unit, parse_portion_label,
};

use crate::food_mappings::{
    ProductPairs, WMeasuredPrice, WProductInput, product_non_price_mapping_pairs,
};
use crate::quantity::canonical_measure;

/// Built-in volume bridge (`tsp <-> ml` seeded by `ingredient::unit::make_graph`,
/// plus a non-denormalizing `__tsp__` alias for normalizing qualified US volume
/// portions). Used to normalize priced amounts and to bridge US/metric volumes
/// when a product's own graph carries no volume edges.
static VOLUME_BRIDGE: LazyLock<MeasureGraph> =
    LazyLock::new(|| make_graph(&[(Measure::new("tsp", 1.0), Measure::new("__tsp__", 1.0))]));

/// Pricing inputs for one product in [`ProductGraphs::cheapest_money`].
#[derive(Clone, Copy)]
pub(crate) struct ProductPricing<'a> {
    pub price: Option<f64>,
    pub measured_prices: &'a [WMeasuredPrice],
}

impl<'a> ProductPricing<'a> {
    pub(crate) fn from_product(product: &'a WProductInput) -> Self {
        Self {
            price: product.price,
            measured_prices: &product.measured_prices,
        }
    }
}

/// One validated pricing rule: `price` dollars for `[denom_lo, denom_hi]` of
/// normalized graph node `unit`. Both per-each scalar prices and measured
/// prices normalize into this shape so they share one conversion resolver.
struct PricedUnit {
    target: MeasureKind,
    unit: Unit,
    qualified: Option<(Unit, DensityQualifier)>,
    denom_lo: f64,
    denom_hi: f64,
    price: f64,
}

fn priced_unit_for_each(price: f64) -> Option<PricedUnit> {
    if !price.is_finite() {
        return None;
    }
    Some(PricedUnit {
        target: MeasureKind::Other("each".to_string()),
        unit: Unit::Each,
        qualified: None,
        denom_lo: 1.0,
        denom_hi: 1.0,
        price,
    })
}

fn normalize_priced_measure(measure: &Measure, price: f64) -> Option<PricedUnit> {
    let (target, unit, qualified, denom_lo, denom_hi) = if let Unit::Other(raw) = measure.unit()
        && let (base_unit, Some(q)) = parse_portion_label(raw)
        && !matches!(base_unit, Unit::Other(_))
    {
        let base_str = base_unit.to_str();
        let base_measure = match measure.upper_value() {
            Some(upper) => Measure::with_range(&base_str, measure.value(), upper),
            None => Measure::new(&base_str, measure.value()),
        };
        let norm_base = mapping_graph_unit(&base_str);
        let norm = match base_unit.kind() {
            MeasureKind::Weight => {
                convert_measure_with_graph(&base_measure, MeasureKind::Weight, &VOLUME_BRIDGE)?
            }
            MeasureKind::Volume => {
                let target = if norm_base == Unit::Teaspoon {
                    MeasureKind::Other("__tsp__".to_string())
                } else {
                    MeasureKind::Volume
                };
                convert_measure_with_graph(&base_measure, target, &VOLUME_BRIDGE)?
            }
            MeasureKind::Other(_) => base_measure,
            _ => return None,
        };
        let node = Unit::Other(format!("{} ({})", norm_base.to_str(), q.as_str()));
        let target = MeasureKind::Other(node.to_str().into_owned());
        let lo = norm.value();
        let hi = norm.upper_value().unwrap_or(lo);
        (target, node, Some((norm_base, q)), lo, hi)
    } else {
        match measure.kind() {
            MeasureKind::Weight => {
                let norm =
                    convert_measure_with_graph(measure, MeasureKind::Weight, &VOLUME_BRIDGE)?;
                let lo = norm.value();
                let hi = norm.upper_value().unwrap_or(lo);
                (MeasureKind::Weight, Unit::Gram, None, lo, hi)
            }
            MeasureKind::Volume => {
                let norm =
                    convert_measure_with_graph(measure, MeasureKind::Volume, &VOLUME_BRIDGE)?;
                let lo = norm.value();
                let hi = norm.upper_value().unwrap_or(lo);
                (MeasureKind::Volume, Unit::Milliliter, None, lo, hi)
            }
            MeasureKind::Other(_) => {
                let unit = measure.unit().normalize();
                let target = MeasureKind::Other(unit.to_str().into_owned());
                let lo = measure.value();
                let hi = measure.upper_value().unwrap_or(lo);
                (target, unit, None, lo, hi)
            }
            _ => return None,
        }
    };
    if !denom_lo.is_finite() || denom_lo <= 0.0 || !denom_hi.is_finite() || denom_hi <= 0.0 {
        return None;
    }
    Some(PricedUnit {
        target,
        unit,
        qualified,
        denom_lo,
        denom_hi,
        price,
    })
}

fn parse_measured_price(mp: &WMeasuredPrice) -> Option<PricedUnit> {
    if !mp.price.is_finite() || mp.price < 0.0 {
        return None;
    }
    if !mp.amount.value.is_finite() || mp.amount.value <= 0.0 {
        return None;
    }
    if mp
        .amount
        .upper_value
        .is_some_and(|upper| !upper.is_finite() || upper <= 0.0)
    {
        return None;
    }
    if mp.amount.unit.trim().is_empty() {
        return None;
    }
    let measure = mp.amount.to_measure();
    let price = if mp.price == 0.0 { 0.0 } else { mp.price };
    normalize_priced_measure(&measure, price)
}

pub(crate) fn is_valid_measured_price(mp: &WMeasuredPrice) -> bool {
    parse_measured_price(mp).is_some()
}

fn conversion_uses_money(steps: &[ConversionStep]) -> bool {
    steps.iter().any(|step| {
        step.from_unit.kind() == MeasureKind::Money || step.to_unit.kind() == MeasureKind::Money
    })
}

fn match_qualified_priced_unit(
    amount: &Measure,
    qualifier: Option<DensityQualifier>,
    priced_base: &Unit,
    priced_qualifier: DensityQualifier,
) -> Option<ResolvedConversion> {
    let (base_measure, eff_qualifier) = if let Unit::Other(raw) = amount.unit() {
        let (base_u, parsed_q) = parse_portion_label(raw);
        if let Some(q) = parsed_q
            && !matches!(base_u, Unit::Other(_))
        {
            let base_str = base_u.to_str();
            let base_m = match amount.upper_value() {
                Some(upper) => Measure::with_range(&base_str, amount.value(), upper),
                None => Measure::new(&base_str, amount.value()),
            };
            (base_m, qualifier.or(Some(q)))
        } else {
            (amount.clone(), qualifier)
        }
    } else {
        (amount.clone(), qualifier)
    };
    if eff_qualifier != Some(priced_qualifier) {
        return None;
    }
    let target = match priced_base {
        Unit::Gram => MeasureKind::Weight,
        Unit::Milliliter => MeasureKind::Volume,
        Unit::Teaspoon => MeasureKind::Other("__tsp__".to_string()),
        _ => MeasureKind::Other(priced_base.to_str().into_owned()),
    };
    convert(&base_measure, None, &VOLUME_BRIDGE, target).map(|mut resolved| {
        // Strip the internal `__tsp__` sentinel step from explain paths.
        resolved
            .steps
            .retain(|step| step.to_unit != Unit::Other("__tsp__".to_string()));
        resolved
    })
}

#[derive(Clone)]
pub(crate) struct ResolvedConversion {
    pub measure: Measure,
    pub steps: Vec<ConversionStep>,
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

fn pair_mentions_unit(pair: &(Measure, Measure), unit: &Unit) -> bool {
    pair.0.unit() == unit || pair.1.unit() == unit
}

fn pair_maps_each_to_container(pair: &(Measure, Measure)) -> bool {
    let a = pair.0.unit();
    let b = pair.1.unit();
    (*a == Unit::Each && b.is_multipack_inner_unit())
        || (*b == Unit::Each && a.is_multipack_inner_unit())
}

/// True when `count <= 1` or every item's `1 each` resolves to the exact same
/// weight, or every item's `1 each` resolves to the exact same volume.
pub(super) fn uniform_container_package_size(
    count: usize,
    mut resolve: impl FnMut(usize, &Measure, MeasureKind) -> Option<Measure>,
) -> bool {
    if count <= 1 {
        return true;
    }
    let one_each = Measure::new("each", 1.0);
    [MeasureKind::Weight, MeasureKind::Volume]
        .into_iter()
        .any(|target| {
            let mut sizes = (0..count).map(|index| resolve(index, &one_each, target.clone()));
            let first = sizes.next().flatten();
            first.is_some() && sizes.all(|size| size == first)
        })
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
    /// merged figure would describe a real product. Legacy stored money edges
    /// stay private to their own product so one product's stored row never
    /// overrides another's measured price.
    pub fn new<'a>(products: impl IntoIterator<Item = &'a WProductInput>) -> Self {
        let mut shared_pairs = Vec::new();
        let products = products
            .into_iter()
            .map(|product| {
                let ProductPairs {
                    mut package,
                    shared,
                    ..
                } = product_non_price_mapping_pairs(product);
                for pair in shared {
                    if pair.0.kind() == MeasureKind::Money || pair.1.kind() == MeasureKind::Money {
                        package.push(pair);
                    } else {
                        shared_pairs.push(pair);
                    }
                }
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

    fn can_bridge_with_packages<'a>(
        &self,
        unit: &Unit,
        packages: impl IntoIterator<Item = &'a PackageGraph>,
    ) -> bool {
        if !unit.is_retail_container() {
            return false;
        }
        // Respect explicit container mappings or multi-pack (`1 each = N <container>`) declarations.
        let blocks = |pair: &(Measure, Measure)| {
            pair_mentions_unit(pair, unit) || pair_maps_each_to_container(pair)
        };
        !self.shared_pairs.iter().any(blocks)
            && !packages
                .into_iter()
                .flat_map(|product| product.pairs.iter())
                .any(blocks)
    }

    fn can_bridge_container(&self, unit: &Unit) -> bool {
        self.can_bridge_with_packages(unit, &self.products)
    }

    fn can_bridge_product_container(&self, index: usize, unit: &Unit) -> bool {
        self.products
            .get(index)
            .is_some_and(|product| self.can_bridge_with_packages(unit, [product]))
    }

    /// True when bridging a retail container to `each` cannot silently pick
    /// between products of different package sizes.
    fn container_package_is_unambiguous(&self) -> bool {
        uniform_container_package_size(self.products.len(), |index, one_each, target| {
            if self.products[index].pairs.is_empty() {
                return None;
            }
            let graph = self.product_graph(index)?;
            convert(one_each, None, graph, target).map(|resolved| resolved.measure)
        })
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
        // Keep implicit container->each bridging under `priced_each`'s ambiguity
        // guard instead of matching the shared identity `each -> each` route.
        if !bridge_container
            || target == MeasureKind::Other("each".to_string())
            || !self.can_bridge_container(amount.unit())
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
        if !self.can_bridge_product_container(index, amount.unit()) {
            return None;
        }
        let each = as_each_measure(amount);
        convert(&each, None, graph, MeasureKind::Weight).map(|value| value.measure)
    }

    /// Convert `amounts` to a priced unit through product `index`'s own graph
    /// (shared + package) and density qualifier, never traversing money edges.
    /// Shared by measured prices and per-each scalar prices.
    fn convert_to_priced_unit(
        &self,
        index: usize,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
        priced: &PricedUnit,
    ) -> Option<ResolvedConversion> {
        let graph = self.product_graph(index)?;
        let convert_on = |amount: &Measure, g: &MeasureGraph| {
            convert(amount, qualifier, g, priced.target.clone())
                .filter(|resolved| !conversion_uses_money(&resolved.steps))
        };
        let direct = resolve_with_fallback(amounts, |amount| {
            convert_on(amount, graph)
                .or_else(|| {
                    (priced.target == MeasureKind::Volume)
                        .then(|| convert_on(amount, &VOLUME_BRIDGE))
                        .flatten()
                })
                .or_else(|| {
                    priced.qualified.as_ref().and_then(|(base, q)| {
                        match_qualified_priced_unit(amount, qualifier, base, *q)
                    })
                })
        });
        if direct.is_some() {
            return direct;
        }
        // Implicitly bridge an unmapped retail container (e.g. `1 box` -> `1 each`)
        // only when the caller found no disagreement on package size.
        if !bridge_container {
            return None;
        }
        resolve_with_fallback(amounts, |amount| {
            if !self.can_bridge_container(amount.unit()) {
                return None;
            }
            let each = as_each_measure(amount);
            let resolved = convert_on(&each, graph)?;
            Some(prepend_container_step(amount, resolved))
        })
    }

    /// Price `amounts` through one [`PricedUnit`] on product `index`.
    fn price_with_unit(
        &self,
        index: usize,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
        priced: &PricedUnit,
    ) -> Option<ResolvedConversion> {
        let resolved =
            self.convert_to_priced_unit(index, amounts, qualifier, bridge_container, priced)?;
        let conv_lo = resolved.measure.value();
        let conv_hi = resolved.measure.upper_value().unwrap_or(conv_lo);
        let value = (conv_lo / priced.denom_hi) * priced.price;
        let upper = (conv_hi / priced.denom_lo) * priced.price;
        if !value.is_finite() || !upper.is_finite() {
            return None;
        }
        let measure = if upper > value {
            Measure::with_range("dollar", value, upper)
        } else {
            Measure::new("dollar", value)
        };
        let mut steps = resolved.steps;
        steps.push(ConversionStep {
            from_unit: priced.unit.clone(),
            to_unit: Unit::Cent,
            factor: (priced.price / priced.denom_hi) * 100.0,
        });
        Some(ResolvedConversion { measure, steps })
    }

    fn resolve_product_money_edge(
        &self,
        index: usize,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
    ) -> Option<ResolvedConversion> {
        let graph = self.product_graph(index)?;
        resolve_with_fallback(amounts, |amount| {
            if let Some(direct) = convert(amount, qualifier, graph, MeasureKind::Money) {
                return Some(direct);
            }
            if !bridge_container || !self.can_bridge_container(amount.unit()) {
                return None;
            }
            let each = as_each_measure(amount);
            convert(&each, qualifier, graph, MeasureKind::Money)
                .map(|resolved| prepend_container_step(amount, resolved))
        })
    }

    /// Resolve `amounts` to money for one product: first convertible measured
    /// price (else a legacy stored money edge), then the cheaper of that and
    /// the per-each route.
    fn product_money(
        &self,
        index: usize,
        pricing: ProductPricing<'_>,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
    ) -> Option<ResolvedConversion> {
        let measured = pricing.measured_prices.iter().find_map(|mp| {
            let priced = parse_measured_price(mp)?;
            self.price_with_unit(index, amounts, qualifier, bridge_container, &priced)
        });
        let non_each = measured.or_else(|| {
            self.resolve_product_money_edge(index, amounts, qualifier, bridge_container)
        });
        let each = pricing
            .price
            .and_then(priced_unit_for_each)
            .and_then(|priced| {
                self.price_with_unit(index, amounts, qualifier, bridge_container, &priced)
            });
        match (each, non_each) {
            (Some(s), Some(m)) => Some(if m.measure.value() < s.measure.value() {
                m
            } else {
                s
            }),
            (s, m) => s.or(m),
        }
    }

    /// Resolve `amounts` to money across products, picking the cheapest finite
    /// route. Each product resolves its own measured prices, legacy stored
    /// money edges, and per-each price through one priced-unit resolver.
    pub(crate) fn cheapest_money(
        &self,
        pricing: &[ProductPricing<'_>],
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
    ) -> Option<ResolvedConversion> {
        self.cheapest_money_bridging(
            pricing,
            amounts,
            qualifier,
            self.container_package_is_unambiguous(),
        )
    }

    /// [`Self::cheapest_money`] with the package-size agreement decided by a
    /// caller that can see more products than this graph holds.
    pub(super) fn cheapest_money_bridging(
        &self,
        pricing: &[ProductPricing<'_>],
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
    ) -> Option<ResolvedConversion> {
        pricing
            .iter()
            .enumerate()
            .filter_map(|(index, &product_pricing)| {
                self.product_money(index, product_pricing, amounts, qualifier, bridge_container)
            })
            .min_by(|left, right| left.measure.value().total_cmp(&right.measure.value()))
    }

    #[cfg(test)]
    fn priced_each(
        &self,
        index: usize,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
    ) -> Option<ResolvedConversion> {
        let priced = priced_unit_for_each(1.0)?;
        self.convert_to_priced_unit(index, amounts, qualifier, bridge_container, &priced)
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
        let unpriced = [ProductPricing {
            price: None,
            measured_prices: &[],
        }];
        assert!(
            graphs
                .cheapest_money_bridging(&unpriced, &can, None, false)
                .is_none()
        );
        assert_eq!(
            graphs
                .cheapest_money_bridging(&unpriced, &can, None, true)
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
                .cheapest_money_bridging(&unpriced, &can, None, false)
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
