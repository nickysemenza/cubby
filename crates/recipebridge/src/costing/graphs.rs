//! Conversion graphs over one product, or over the products shopping may buy for
//! one need, without conflating their package counts.

use std::cell::OnceCell;
use std::sync::LazyLock;

use ingredient::DensityQualifier;
use ingredient::unit::conversion::EdgeFactor;
use ingredient::unit::{
    ConversionStep, Measure, MeasureGraph, MeasureKind, Unit,
    convert_measure_with_qualifier_explained, make_graph, parse_portion_label,
};

use crate::food_mappings::{
    ProductPairs, WAveragePrice, WMeasuredPrice, WPriceGroup, WProductInput,
    product_non_price_mapping_pairs, valid_price_edge,
};
use crate::quantity::canonical_measure;

/// Validate one measured price and return its physical amount plus non-negative
/// dollar price. Rejects non-finite/non-positive amounts, blank units,
/// money-to-money prices, and negative or non-finite prices ($0 is valid).
pub(crate) fn valid_measured_price(mp: &WMeasuredPrice) -> Option<(Measure, f64)> {
    if mp.amount.unit.trim().is_empty()
        || mp
            .amount
            .upper_value
            .is_some_and(|upper| !upper.is_finite() || upper <= 0.0)
    {
        return None;
    }
    valid_price_edge(mp.amount.to_measure(), mp.price)
}

/// Validate one average-price group and return its 1-unit measure and
/// non-negative dollar rate.
fn valid_average_price(ap: &WAveragePrice) -> Option<(Measure, f64)> {
    if ap.count == 0 || ap.unit.trim().is_empty() {
        return None;
    }
    valid_price_edge(Measure::new(&ap.unit, 1.0), ap.price)
}

/// Valid average-price group edge specifications for one product.
/// Preserves the `None` (absent / legacy evidence) vs `Some(vec)` distinction.
pub(crate) struct AveragePriceGroupSpec {
    pub pair: (Measure, Measure),
    pub facts: WPriceGroup,
}

pub(crate) fn product_average_groups(
    average_prices: Option<&[WAveragePrice]>,
) -> Option<Vec<AveragePriceGroupSpec>> {
    average_prices.map(|groups| {
        groups
            .iter()
            .filter_map(|ap| {
                let (amount, dollars) = valid_average_price(ap)?;
                Some(AveragePriceGroupSpec {
                    pair: (amount, Measure::new("dollar", dollars)),
                    facts: WPriceGroup {
                        unit: ap.unit.clone(),
                        count: ap.count,
                        estimated: ap.estimated,
                    },
                })
            })
            .collect()
    })
}

/// Ordered price edges `(amount, money)` for one product: valid measured prices
/// first, followed by stored money rows.
pub(crate) fn product_price_edges(
    measured_prices: &[WMeasuredPrice],
    stored_money: Vec<(Measure, Measure)>,
) -> Vec<(Measure, Measure)> {
    measured_prices
        .iter()
        .filter_map(|mp| {
            let (amount, dollars) = valid_measured_price(mp)?;
            Some((amount, Measure::new("dollar", dollars)))
        })
        .chain(stored_money)
        .collect()
}

#[derive(Clone)]
pub(crate) struct ResolvedConversion {
    /// The answer to show, which the unit engine rounds to six figures.
    pub measure: Measure,
    /// Lower and upper bounds before that rounding, for sums that have to
    /// reverse. In the engine's base unit, so money is in cents.
    pub exact: (f64, f64),
    /// The route to show. It leaves out the change from the amount's own unit
    /// to the first step's, so it cannot stand in for `exact`.
    pub steps: Vec<ConversionStep>,
}

fn bounds(measure: &Measure) -> (f64, f64) {
    let lower = measure.value();
    (lower, measure.upper_value().unwrap_or(lower))
}

/// `amount` in the base unit conversions start from: a cup is 48 teaspoons, and
/// so is a chopped cup.
fn in_base_unit(amount: &Measure) -> (Unit, (f64, f64)) {
    // Doubling is the engine's public way to normalize without rounding.
    let base = |amount: &Measure| {
        let twice = amount.add(amount.clone()).ok()?;
        let (lower, upper) = bounds(&twice);
        Some((twice.unit().clone(), (lower / 2.0, upper / 2.0)))
    };
    let portion = match amount.unit() {
        Unit::Other(label) => match parse_portion_label(label) {
            (unit, Some(_)) => Some(Measure::new(&unit.to_str(), 1.0)),
            _ => None,
        },
        _ => None,
    };
    let (lower, upper) = bounds(amount);
    portion
        .and_then(|one| base(&one))
        .map(|(unit, (size, _))| (unit, (lower * size, upper * size)))
        .or_else(|| base(amount))
        .unwrap_or_else(|| (amount.unit().clone(), (lower, upper)))
}

fn edge_factor(graph: &MeasureGraph, from: &Unit, to: &Unit) -> Option<EdgeFactor> {
    let node = |unit: &Unit| graph.node_indices().find(|index| graph[*index] == *unit);
    graph
        .edge_weight(graph.find_edge(node(from)?, node(to)?)?)
        .copied()
}

/// What a conversion gives before its rounding.
fn exact_bounds(amount: &Measure, steps: &[ConversionStep], graph: &MeasureGraph) -> (f64, f64) {
    /// Any volume pair brings the engine's own teaspoon-to-millilitre edge.
    static VOLUME: LazyLock<MeasureGraph> =
        LazyLock::new(|| make_graph(&[(Measure::new("tsp", 1.0), Measure::new("g", 1.0))]));

    let (unit, (mut lower, mut upper)) = in_base_unit(amount);
    // A chopped cup's node may count millilitres while the amount is in teaspoons.
    let rescale = match steps.first().map(|step| &step.from_unit) {
        Some(Unit::Other(label)) if unit.kind() == MeasureKind::Volume => {
            edge_factor(&VOLUME, &unit, &parse_portion_label(label).0)
        }
        _ => None,
    };
    let route = steps.iter().map(|step| {
        edge_factor(graph, &step.from_unit, &step.to_unit)
            .unwrap_or_else(|| EdgeFactor::point(step.factor))
    });
    for factor in rescale.into_iter().chain(route) {
        lower *= factor.lower;
        upper *= factor.upper;
    }
    (lower, upper)
}

/// Money for one product, with the average-price groups that produced it.
pub(crate) struct ProductMoney<'a> {
    pub resolved: ResolvedConversion,
    /// Empty when a measured, stored or per-each price answered instead. Groups
    /// are all real or all estimated: an estimate only stands in for real ones.
    pub groups: Vec<&'a WPriceGroup>,
}

impl ProductMoney<'_> {
    pub fn estimated(&self) -> bool {
        self.groups.first().is_some_and(|group| group.estimated)
    }
}

pub(crate) fn is_nutrition(kind: &MeasureKind) -> bool {
    matches!(kind, MeasureKind::Calories | MeasureKind::Nutrient(_))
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
    ResolvedConversion { steps, ..resolved }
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
    Some(ResolvedConversion {
        exact: exact_bounds(amount, &steps, graph),
        measure,
        steps,
    })
}

struct PriceEdgeGraph {
    pair: (Measure, Measure),
    graph: OnceCell<MeasureGraph>,
}

struct AverageGroupGraph {
    pair: (Measure, Measure),
    facts: WPriceGroup,
    graph: OnceCell<MeasureGraph>,
}

struct PackageGraph {
    pairs: Vec<(Measure, Measure)>,
    graph: OnceCell<MeasureGraph>,
    price_edges: Vec<PriceEdgeGraph>,
    average_groups: Option<Vec<AverageGroupGraph>>,
}

#[derive(Debug)]
pub(crate) struct AmbiguousPackage;

/// Physical edges are shared; money rows stay out of every physical graph. A
/// route may use the package edges of one product at a time, and each price
/// edge resolves on its own lazily-built single-edge graph so money can never
/// bridge physical units. When a need has no product identity, all reachable
/// package interpretations must agree before it is a known quantity.
///
/// Costing never merges siblings: it holds one [`ProductGraphs::single`] per
/// product (see `ProductAlternatives`).
pub(crate) struct ProductGraphs {
    /// Whether calories and nutrients may link two other units.
    nutrition_links: bool,
    shared_pairs: Vec<(Measure, Measure)>,
    shared_graph: OnceCell<MeasureGraph>,
    products: Vec<PackageGraph>,
}

impl PackageGraph {
    fn new(
        pairs: Vec<(Measure, Measure)>,
        price_edges: Vec<(Measure, Measure)>,
        average_groups: Option<Vec<AveragePriceGroupSpec>>,
    ) -> Self {
        Self {
            pairs,
            graph: OnceCell::new(),
            price_edges: price_edges
                .into_iter()
                .map(|pair| PriceEdgeGraph {
                    pair,
                    graph: OnceCell::new(),
                })
                .collect(),
            average_groups: average_groups.map(|groups| {
                groups
                    .into_iter()
                    .map(|spec| AverageGroupGraph {
                        pair: spec.pair,
                        facts: spec.facts,
                        graph: OnceCell::new(),
                    })
                    .collect()
            }),
        }
    }
}

impl ProductGraphs {
    /// Merge products for planning a physical need. Nutrition is left out: no
    /// merged figure would describe a real product. Money rows stay private to
    /// their own product as single-edge price graphs.
    pub fn new<'a>(products: impl IntoIterator<Item = &'a WProductInput>) -> Self {
        let mut shared_pairs = Vec::new();
        let products = products
            .into_iter()
            .map(|product| {
                let ProductPairs {
                    package,
                    shared,
                    money,
                    ..
                } = product_non_price_mapping_pairs(product);
                shared_pairs.extend(shared);
                let price_edges = product_price_edges(&product.measured_prices, money);
                let average_groups = product_average_groups(product.average_prices.as_deref());
                PackageGraph::new(package, price_edges, average_groups)
            })
            .collect();
        Self {
            nutrition_links: true,
            shared_pairs,
            shared_graph: OnceCell::new(),
            products,
        }
    }

    /// One product whose stated calories and nutrients link nothing, so
    /// `1 each = 200 kcal` cannot become a package size.
    pub fn without_nutrition(product: &WProductInput) -> Self {
        Self {
            nutrition_links: false,
            ..Self::new([product])
        }
    }

    /// One product's own edges, or no product at all when all lists are empty.
    pub(super) fn single(
        edges: Vec<(Measure, Measure)>,
        package: Vec<(Measure, Measure)>,
        price_edges: Vec<(Measure, Measure)>,
        average_groups: Option<Vec<AveragePriceGroupSpec>>,
    ) -> Self {
        Self {
            nutrition_links: true,
            shared_pairs: edges,
            shared_graph: OnceCell::new(),
            products: vec![PackageGraph::new(package, price_edges, average_groups)],
        }
    }

    pub fn has_mappings(&self) -> bool {
        !self.shared_pairs.is_empty()
            || self
                .products
                .iter()
                .any(|product| !product.pairs.is_empty())
    }

    pub fn has_price_edges(&self) -> bool {
        self.products.iter().any(|product| {
            !product.price_edges.is_empty()
                || product
                    .average_groups
                    .as_ref()
                    .is_some_and(|groups| !groups.is_empty())
        })
    }

    /// The shared edges with one product's own.
    fn graph_with<'a>(
        &'a self,
        own: impl IntoIterator<Item = &'a (Measure, Measure)>,
    ) -> MeasureGraph {
        let pairs: Vec<_> = self
            .shared_pairs
            .iter()
            .chain(own)
            .filter(|(a, b)| {
                self.nutrition_links || !(is_nutrition(&a.kind()) || is_nutrition(&b.kind()))
            })
            .cloned()
            .collect();
        make_graph(&pairs)
    }

    fn shared_graph(&self) -> &MeasureGraph {
        self.shared_graph.get_or_init(|| self.graph_with([]))
    }

    fn product_graph(&self, index: usize) -> Option<&MeasureGraph> {
        let product = self.products.get(index)?;
        if product.pairs.is_empty() {
            return Some(self.shared_graph());
        }
        Some(
            product
                .graph
                .get_or_init(|| self.graph_with(&product.pairs)),
        )
    }

    fn price_edge_graph(&self, product_index: usize, edge_index: usize) -> Option<&MeasureGraph> {
        let product = self.products.get(product_index)?;
        let edge = product.price_edges.get(edge_index)?;
        Some(
            edge.graph
                .get_or_init(|| self.graph_with(product.pairs.iter().chain([&edge.pair]))),
        )
    }

    fn average_group_graph(
        &self,
        product_index: usize,
        group_index: usize,
    ) -> Option<&MeasureGraph> {
        let product = self.products.get(product_index)?;
        let group = product.average_groups.as_deref()?.get(group_index)?;
        Some(
            group
                .graph
                .get_or_init(|| self.graph_with(product.pairs.iter().chain([&group.pair]))),
        )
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
            if !self.can_bridge_container(amount.unit()) {
                return None;
            }
            Some(ResolvedConversion {
                measure: as_each_measure(amount),
                exact: bounds(amount),
                steps: vec![ConversionStep {
                    from_unit: amount.unit().clone(),
                    to_unit: Unit::Each,
                    factor: 1.0,
                }],
            })
        })
    }

    fn resolve_on_price_graph(
        &self,
        graph: &MeasureGraph,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
    ) -> Option<ResolvedConversion> {
        let convert_one = |amount: &Measure| {
            if let Some(direct) = convert(amount, qualifier, graph, MeasureKind::Money) {
                return Some(direct);
            }
            if !bridge_container || !self.can_bridge_container(amount.unit()) {
                return None;
            }
            let each = as_each_measure(amount);
            convert(&each, qualifier, graph, MeasureKind::Money)
                .map(|resolved| prepend_container_step(amount, resolved))
        };
        canonical_measure(amounts)
            .and_then(convert_one)
            .or_else(|| amounts.iter().find_map(convert_one))
    }

    fn resolve_price_edge(
        &self,
        index: usize,
        edge_index: usize,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
    ) -> Option<ResolvedConversion> {
        let graph = self.price_edge_graph(index, edge_index)?;
        self.resolve_on_price_graph(graph, amounts, qualifier, bridge_container)
    }

    /// Resolve `amounts` against one product's collapsed average-price groups,
    /// using estimated groups only when no real group converts.
    pub(crate) fn average_money(
        &self,
        index: usize,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
    ) -> Option<ProductMoney<'_>> {
        let groups = self.products.get(index)?.average_groups.as_deref()?;
        if groups.is_empty() {
            return None;
        }
        let mut real = Vec::new();
        let mut estimated = Vec::new();
        for (group_index, group) in groups.iter().enumerate() {
            let Some(graph) = self.average_group_graph(index, group_index) else {
                continue;
            };
            let Some(resolved) =
                self.resolve_on_price_graph(graph, amounts, qualifier, bridge_container)
            else {
                continue;
            };
            if !resolved.measure.value().is_finite()
                || resolved
                    .measure
                    .upper_value()
                    .is_some_and(|upper| !upper.is_finite())
            {
                continue;
            }
            let entry = (&group.facts, resolved);
            if group.facts.estimated {
                estimated.push(entry);
            } else {
                real.push(entry);
            }
        }
        let chosen = if real.is_empty() { estimated } else { real };
        if chosen.is_empty() {
            return None;
        }
        let groups: Vec<_> = chosen.iter().map(|(facts, _)| *facts).collect();
        if chosen.len() == 1 {
            return chosen
                .into_iter()
                .next()
                .map(|(_, resolved)| ProductMoney { resolved, groups });
        }
        let total_count: f64 = groups.iter().map(|facts| f64::from(facts.count)).sum();
        if !total_count.is_finite() || total_count <= 0.0 {
            return None;
        }
        let lower: f64 = chosen
            .iter()
            .map(|(facts, resolved)| f64::from(facts.count) * resolved.measure.value())
            .sum::<f64>()
            / total_count;
        let any_upper = chosen
            .iter()
            .any(|(_, resolved)| resolved.measure.upper_value().is_some());
        let upper = any_upper.then(|| {
            chosen
                .iter()
                .map(|(facts, resolved)| {
                    f64::from(facts.count)
                        * resolved
                            .measure
                            .upper_value()
                            .unwrap_or_else(|| resolved.measure.value())
                })
                .sum::<f64>()
                / total_count
        });
        if !lower.is_finite() || upper.is_some_and(|bound| !bound.is_finite()) {
            return None;
        }
        let measure = match upper {
            Some(bound) if bound > lower => Measure::with_range("dollar", lower, bound),
            _ => Measure::new("dollar", lower),
        };
        // Sorted, because the last digit of a sum depends on its order.
        let exact_mean = |bound: fn((f64, f64)) -> f64| {
            let mut parts: Vec<f64> = chosen
                .iter()
                .map(|(facts, resolved)| f64::from(facts.count) * bound(resolved.exact))
                .collect();
            parts.sort_by(f64::total_cmp);
            parts.iter().sum::<f64>() / total_count
        };
        let exact = (exact_mean(|exact| exact.0), exact_mean(|exact| exact.1));
        // Prefer a base resolution with a positive converted price (lower bound,
        // or upper bound for a zero-lower range) so we can scale its final money
        // step by the exact ratio of averaged price to base price without
        // recomputing graph normalization by hand.
        let base_pos = chosen
            .iter()
            .position(|(_, resolved)| {
                resolved.measure.value() > 0.0
                    || resolved.measure.upper_value().is_some_and(|u| u > 0.0)
            })
            .unwrap_or(0);
        let (_, base_resolved) = chosen.into_iter().nth(base_pos)?;
        let mut steps = base_resolved.steps;
        if base_resolved.measure.value() == 0.0
            && base_resolved.measure.upper_value().is_none()
            && amounts
                .iter()
                .any(|amount| amount.value() == 0.0 && amount.upper_value().is_none())
        {
            // Exact zero input (e.g. `0 oz`): every group converted to $0, so probe a
            // unit-1 amount in the same unit to derive the averaged final step rate.
            let unit_amounts: Vec<Measure> = amounts
                .iter()
                .map(|amount| Measure::new(&amount.unit().to_str(), 1.0))
                .collect();
            if let Some(unit) =
                self.average_money(index, &unit_amounts, qualifier, bridge_container)
            {
                steps = unit.resolved.steps;
            }
        } else if let Some(last) = steps.last_mut()
            && matches!(last.to_unit, Unit::Cent | Unit::Dollar)
        {
            // Unrounded, so replaying the steps gives the averaged price.
            let base = base_resolved.exact;
            let ratio = if base.0 > 0.0 {
                exact.0 / base.0
            } else {
                exact.1 / base.1
            };
            let scaled = last.factor * ratio;
            if scaled.is_finite() {
                last.factor = scaled;
            }
        }
        Some(ProductMoney {
            resolved: ResolvedConversion {
                measure,
                exact,
                steps,
            },
            groups,
        })
    }

    /// Resolve `amounts` to money for one product: convertible average-price
    /// groups when present, else first price edge that resolves (measured prices
    /// first, then stored money rows) compared against the per-each route.
    pub(crate) fn product_money(
        &self,
        index: usize,
        price: Option<f64>,
        amounts: &[Measure],
        qualifier: Option<DensityQualifier>,
        bridge_container: bool,
    ) -> Option<ProductMoney<'_>> {
        if let Some(averaged) = self.average_money(index, amounts, qualifier, bridge_container) {
            return Some(averaged);
        }
        let edge = self.products.get(index).and_then(|product| {
            (0..product.price_edges.len()).find_map(|edge_index| {
                self.resolve_price_edge(index, edge_index, amounts, qualifier, bridge_container)
            })
        });
        let scalar = price
            .filter(|price| price.is_finite() && *price >= 0.0)
            .map(|price| if price == 0.0 { 0.0 } else { price })
            .and_then(|price| {
                let each = self.priced_each(index, amounts, qualifier, bridge_container)?;
                let value = each.measure.value() * price;
                let cents = price * 100.0;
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
                        factor: cents,
                    });
                    ResolvedConversion {
                        measure,
                        exact: (each.exact.0 * cents, each.exact.1 * cents),
                        steps,
                    }
                })
            });
        let resolved = match (scalar, edge) {
            (Some(s), Some(e)) => {
                if e.measure.value() < s.measure.value() {
                    e
                } else {
                    s
                }
            }
            (s, e) => s.or(e)?,
        };
        Some(ProductMoney {
            resolved,
            groups: Vec::new(),
        })
    }

    /// Resolve `amounts` to money across products, picking the cheapest finite
    /// route. Each product resolves its own measured prices, stored money rows,
    /// and per-each price without money ever bridging physical units.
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
        prices
            .iter()
            .enumerate()
            .filter_map(|(index, &price)| {
                self.product_money(index, price, amounts, qualifier, bridge_container)
                    .map(|money| money.resolved)
            })
            .min_by(|left, right| left.measure.value().total_cmp(&right.measure.value()))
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

    #[test]
    fn product_money_rejects_negative_scalar_price_and_keeps_valid_edge() {
        let with_edge = product(
            "PRD-NEG",
            vec![
                unit_mapping(1.0, "each", 500.0, "g"),
                unit_mapping(1.0, "each", 6.5, "dollar"),
            ],
            Some(-10.0),
        );
        let graphs = ProductGraphs::new([&with_edge]);
        let resolved = graphs
            .product_money(0, with_edge.price, &[Measure::new("g", 500.0)], None, false)
            .expect("positive stored price edge");
        assert!((resolved.resolved.measure.value() - 6.5).abs() < 1e-6);

        let neg_only = product(
            "PRD-NEG-ONLY",
            vec![unit_mapping(1.0, "each", 500.0, "g")],
            Some(-1.0),
        );
        let neg_graphs = ProductGraphs::new([&neg_only]);
        assert!(
            neg_graphs
                .product_money(0, neg_only.price, &[Measure::new("g", 500.0)], None, false)
                .is_none()
        );
    }

    #[test]
    fn shared_price_validation_normalizes_negative_zero_and_rejects_invalid_edges() {
        use crate::WAmount;
        use crate::food_mappings::{WAveragePrice, WMeasuredPrice, stored_money_edge};

        let free_measured = WMeasuredPrice {
            amount: WAmount {
                unit: "g".into(),
                value: 100.0,
                upper_value: None,
            },
            price: -0.0,
        };
        let (amt, dollars) = valid_measured_price(&free_measured).expect("free measured price");
        assert_eq!(amt.unit().to_str(), "g");
        assert_eq!(dollars.to_bits(), 0.0_f64.to_bits());

        let blank_measured = WMeasuredPrice {
            amount: WAmount {
                unit: "   ".into(),
                value: 100.0,
                upper_value: None,
            },
            price: 2.0,
        };
        assert!(valid_measured_price(&blank_measured).is_none());

        let money_measured = WMeasuredPrice {
            amount: WAmount {
                unit: "dollar".into(),
                value: 1.0,
                upper_value: None,
            },
            price: 2.0,
        };
        assert!(valid_measured_price(&money_measured).is_none());

        let free_avg = WAveragePrice {
            unit: "lb".into(),
            price: -0.0,
            count: 2,
            estimated: false,
        };
        let (_, avg_dollars) = valid_average_price(&free_avg).expect("free average price");
        assert_eq!(avg_dollars.to_bits(), 0.0_f64.to_bits());
        assert!(
            valid_average_price(&WAveragePrice {
                count: 0,
                ..free_avg.clone()
            })
            .is_none()
        );
        assert!(
            valid_average_price(&WAveragePrice {
                unit: "dollar".into(),
                ..free_avg
            })
            .is_none()
        );

        let (stored_amt, stored_money) =
            stored_money_edge((Measure::new("dollar", -0.0), Measure::new("each", 1.0)))
                .expect("stored free money edge");
        assert_eq!(stored_amt.unit().to_str(), "each");
        assert_eq!(stored_money.value().to_bits(), 0.0_f64.to_bits());
        assert!(
            stored_money_edge((Measure::new("dollar", 1.0), Measure::new("dollar", 2.0))).is_none()
        );
        assert!(
            stored_money_edge((Measure::new("each", 1.0), Measure::new("dollar", -1.0))).is_none()
        );
    }
}
