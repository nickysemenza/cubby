//! Dividing one cooked batch between diners, shared by the web and native
//! portion sheets.
//!
//! Every amount in a request is in one display unit (grams, ounces or
//! servings), so the caller converts once and both clients round the same way.
//! A plan never hands out more than is known to be available: ranges are read
//! at the end that leaves the least food and the most calories per unit.

use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

/// Absorbs float noise, so 149.999999999 g still counts as 150 whole grams.
const STEP_TOLERANCE: f64 = 1e-6;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(rename_all = "snake_case")]
pub enum WPortionIntent {
    /// Give each diner at most their remaining calories and keep the rest.
    FitBudgets,
    /// Hand out the whole amount in proportion to remaining calories.
    DivideByBudget,
    /// Hand out the whole amount by `share`; equal shares split it evenly.
    DivideByShare,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WPortionBounds {
    pub lower: f64,
    #[serde(default)]
    pub upper: Option<f64>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WPortionDiner {
    /// The least that could remain today without this portion. Absent when the
    /// target or some of the day's calories are unknown. Negative when over.
    #[serde(default)]
    pub remaining_kcal: Option<f64>,
    /// Relative weight, read only by `DivideByShare`.
    pub share: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
pub struct WPortionPlanInput {
    pub intent: WPortionIntent,
    /// Unit of every amount here. It also sets the rounding step.
    pub unit: String,
    /// What the whole batch made.
    #[serde(default)]
    pub batch: Option<WPortionBounds>,
    /// Food already promised elsewhere in a fixed amount: other portions and
    /// guests. Absent when one of them has no amount or share.
    #[serde(default)]
    pub committed: Option<WPortionBounds>,
    /// Food already promised as a fraction of the batch, such as servings of a
    /// weighed batch. It grows and shrinks with a ranged batch, so it must not
    /// be folded into `committed`. Absent means none.
    #[serde(default)]
    pub committed_share: Option<WPortionBounds>,
    /// Calories in the whole batch, only when every contributor is known.
    #[serde(default)]
    pub batch_kcal: Option<WPortionBounds>,
    /// Divide this amount instead of everything available.
    #[serde(default)]
    pub entered: Option<f64>,
    pub diners: Vec<WPortionDiner>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(rename_all = "snake_case")]
pub enum WPortionPlanBlock {
    NoDiners,
    BudgetsUnknown,
    NoHeadroom,
    AmountUnknown,
    AmountRanged,
    CaloriesUnknown,
    NothingLeft,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi, from_wasm_abi))]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum WPortionPlan {
    Planned {
        /// One amount per diner, in request order. Zero means no portion.
        amounts: Vec<f64>,
        /// What stays in the batch. Absent when the batch size is unknown.
        #[serde(default)]
        leftover: Option<f64>,
    },
    Unsupported {
        reason: WPortionPlanBlock,
        /// Shown as is by both clients.
        message: String,
    },
}

impl WPortionPlanBlock {
    fn message(self) -> &'static str {
        match self {
            Self::NoDiners => "Add someone to serve first.",
            Self::BudgetsUnknown => {
                "Everyone needs a calorie target and complete calories for the day."
            }
            Self::NoHeadroom => "Nobody has enough calories left for a portion.",
            Self::AmountUnknown => {
                "Enter the batch size and an amount for each earlier portion first."
            }
            Self::AmountRanged => "Dividing the whole batch needs one exact amount, not a range.",
            Self::CaloriesUnknown => "The batch needs complete calories.",
            Self::NothingLeft => "There isn’t enough left in this batch for these portions.",
        }
    }
}

impl WPortionBounds {
    /// Both ends, or nothing when they are not a usable amount.
    fn ends(self) -> Option<(f64, f64)> {
        let upper = self.upper.unwrap_or(self.lower);
        (self.lower.is_finite() && upper.is_finite() && self.lower >= 0.0 && upper >= self.lower)
            .then_some((self.lower, upper))
    }
}

/// Whole grams, tenths of an ounce and hundredths of a serving.
fn steps_per_unit(unit: &str) -> f64 {
    match unit.trim() {
        "g" => 1.0,
        "oz" => 10.0,
        _ => 100.0,
    }
}

fn whole_steps(amount: f64, steps: f64) -> f64 {
    (amount * steps + STEP_TOLERANCE).floor().max(0.0)
}

/// Known bounds on the batch and on what is already promised from it.
struct Supply {
    batch: (f64, f64),
    /// What is left after every promise. Below zero is over the batch.
    remaining: (f64, f64),
}

impl Supply {
    /// A promised share is taken from the same end of the batch it is compared
    /// with: two thirds of 4 to 6 servings always leaves one third.
    fn read(
        batch: Option<WPortionBounds>,
        committed: Option<WPortionBounds>,
        committed_share: Option<WPortionBounds>,
    ) -> Option<Self> {
        let batch = batch?.ends().filter(|(lower, _)| *lower > 0.0)?;
        let committed = committed?.ends()?;
        let share = committed_share.map_or(Some((0.0, 0.0)), WPortionBounds::ends)?;
        let least = 1.0 - share.1;
        let most = 1.0 - share.0;
        Some(Self {
            batch,
            // Over the whole batch, the larger end is the larger overdraw.
            remaining: (
                (batch.0 * least).min(batch.1 * least) - committed.1,
                (batch.0 * most).max(batch.1 * most) - committed.0,
            ),
        })
    }

    fn available(&self) -> f64 {
        self.remaining.0.max(0.0)
    }

    /// What stays once `assigned` is served. Below zero is over the batch, so
    /// both ends keep their sign. Rounded so float noise never reads as food.
    fn leftover(&self, assigned: f64) -> WPortionBounds {
        let round = |value: f64| (value * 1e6).round() / 1e6;
        let lower = round(self.remaining.0 - assigned);
        let upper = round(self.remaining.1 - assigned);
        WPortionBounds {
            lower,
            upper: (upper > lower).then_some(upper),
        }
    }

    fn is_exact(&self) -> bool {
        self.remaining.0 == self.remaining.1
    }
}

impl WPortionPlanInput {
    fn supply(&self) -> Option<Supply> {
        Supply::read(self.batch, self.committed, self.committed_share)
    }
}

/// Each diner's remaining calories, floored at zero; unknown for one blocks all.
fn headrooms(diners: &[WPortionDiner]) -> Result<Vec<f64>, WPortionPlanBlock> {
    let headrooms = diners
        .iter()
        .map(|diner| {
            diner
                .remaining_kcal
                .filter(|kcal| kcal.is_finite())
                .map(|kcal| kcal.max(0.0))
        })
        .collect::<Option<Vec<_>>>()
        .ok_or(WPortionPlanBlock::BudgetsUnknown)?;
    if headrooms.iter().sum::<f64>() > 0.0 {
        Ok(headrooms)
    } else {
        Err(WPortionPlanBlock::NoHeadroom)
    }
}

/// Steps for each diner. Rounding down keeps everyone inside their budget.
fn fit_steps(input: &WPortionPlanInput, steps: f64) -> Result<Vec<f64>, WPortionPlanBlock> {
    let headrooms = headrooms(&input.diners)?;
    let supply = input.supply().ok_or(WPortionPlanBlock::AmountUnknown)?;
    let kcal = input
        .batch_kcal
        .and_then(WPortionBounds::ends)
        .map(|(_, upper)| upper)
        .filter(|kcal| *kcal > 0.0)
        .ok_or(WPortionPlanBlock::CaloriesUnknown)?;
    let available = supply.available();
    let available_steps = whole_steps(available, steps);
    if available_steps == 0.0 {
        return Err(WPortionPlanBlock::NothingLeft);
    }
    let per_kcal = supply.batch.0 / kcal;
    let wanted = headrooms.iter().sum::<f64>() * per_kcal;
    let scale = if wanted > available {
        available / wanted
    } else {
        1.0
    };
    let portion = |headroom: &f64, scale: f64| whole_steps(headroom * per_kcal * scale, steps);
    let mut amounts: Vec<f64> = headrooms.iter().map(|room| portion(room, scale)).collect();
    let mut excess = amounts.iter().sum::<f64>() - available_steps;
    if excess > 0.0 {
        // Retract tolerance-only steps in reverse diner order when they do
        // not fit the batch. Ordinary round-down shares fit by construction.
        for (amount, room) in amounts.iter_mut().zip(&headrooms).rev() {
            let floor = (room * per_kcal * scale * steps).floor();
            let retract = (*amount - floor).max(0.0).min(excess);
            *amount -= retract;
            excess -= retract;
        }
    }
    if amounts.iter().all(|amount| *amount == 0.0) {
        // Someone had room for a portion, so the batch is what ran short.
        return Err(if headrooms.iter().any(|room| portion(room, 1.0) > 0.0) {
            WPortionPlanBlock::NothingLeft
        } else {
            WPortionPlanBlock::NoHeadroom
        });
    }
    Ok(amounts)
}

/// Steps for each diner that add up to the whole amount. Rounding the running
/// total leaves no step over and gives a zero weight nothing.
fn divide_steps(
    input: &WPortionPlanInput,
    weights: &[f64],
    steps: f64,
) -> Result<Vec<f64>, WPortionPlanBlock> {
    let supply = input.supply();
    let entered = input
        .entered
        .filter(|amount| amount.is_finite() && *amount > 0.0);
    let amount = match (entered, &supply) {
        (Some(entered), Some(supply)) => entered.min(supply.available()),
        (Some(entered), None) => entered,
        (None, Some(supply)) if supply.is_exact() => supply.available(),
        (None, Some(_)) => return Err(WPortionPlanBlock::AmountRanged),
        (None, None) => return Err(WPortionPlanBlock::AmountUnknown),
    };
    let total = whole_steps(amount, steps);
    if total == 0.0 {
        return Err(WPortionPlanBlock::NothingLeft);
    }
    let sum: f64 = weights.iter().sum();
    let mut cumulative = 0.0;
    let mut given = 0.0;
    Ok(weights
        .iter()
        .map(|weight| {
            cumulative += weight;
            let next = (total * cumulative / sum).round();
            let part = next - given;
            given = next;
            part
        })
        .collect())
}

fn plan_steps(input: &WPortionPlanInput, steps: f64) -> Result<Vec<f64>, WPortionPlanBlock> {
    if input.diners.is_empty() {
        return Err(WPortionPlanBlock::NoDiners);
    }
    match input.intent {
        WPortionIntent::FitBudgets => fit_steps(input, steps),
        WPortionIntent::DivideByBudget => divide_steps(input, &headrooms(&input.diners)?, steps),
        WPortionIntent::DivideByShare => {
            let shares: Vec<f64> = input
                .diners
                .iter()
                .map(|diner| {
                    if diner.share.is_finite() {
                        diner.share.max(0.0)
                    } else {
                        0.0
                    }
                })
                .collect();
            if shares.iter().sum::<f64>() <= 0.0 {
                return Err(WPortionPlanBlock::NoDiners);
            }
            divide_steps(input, &shares, steps)
        }
    }
}

/// Plan every diner's portion of one batch, with what is left over.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn plan_portions(input: WPortionPlanInput) -> WPortionPlan {
    let steps = steps_per_unit(&input.unit);
    match plan_steps(&input, steps) {
        Ok(amounts) => {
            let given: f64 = amounts.iter().sum::<f64>() / steps;
            WPortionPlan::Planned {
                amounts: amounts.into_iter().map(|amount| amount / steps).collect(),
                leftover: input
                    .supply()
                    .map(|supply| supply.leftover(given).lower.max(0.0)),
            }
        }
        Err(reason) => WPortionPlan::Unsupported {
            reason,
            message: reason.message().to_string(),
        },
    }
}

/// What stays in the batch once `assigned` is served, in the same unit.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn portion_leftover(
    batch: Option<WPortionBounds>,
    committed: Option<WPortionBounds>,
    committed_share: Option<WPortionBounds>,
    assigned: f64,
) -> Option<WPortionBounds> {
    Supply::read(batch, committed, committed_share)
        .filter(|_| assigned.is_finite())
        .map(|supply| supply.leftover(assigned))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn point(value: f64) -> Option<WPortionBounds> {
        Some(WPortionBounds {
            lower: value,
            upper: None,
        })
    }

    fn range(lower: f64, upper: f64) -> Option<WPortionBounds> {
        Some(WPortionBounds {
            lower,
            upper: Some(upper),
        })
    }

    /// A 600 g batch with 1,200 kcal: 2 kcal per gram.
    fn request(intent: WPortionIntent, remaining: &[Option<f64>]) -> WPortionPlanInput {
        WPortionPlanInput {
            intent,
            unit: "g".into(),
            batch: point(600.0),
            committed: point(0.0),
            committed_share: None,
            batch_kcal: point(1200.0),
            entered: None,
            diners: remaining
                .iter()
                .map(|remaining_kcal| WPortionDiner {
                    remaining_kcal: *remaining_kcal,
                    share: 1.0,
                })
                .collect(),
        }
    }

    fn planned(input: WPortionPlanInput) -> (Vec<f64>, Option<f64>) {
        match plan_portions(input) {
            WPortionPlan::Planned { amounts, leftover } => (amounts, leftover),
            WPortionPlan::Unsupported { reason, .. } => panic!("unsupported: {reason:?}"),
        }
    }

    fn blocked(input: WPortionPlanInput) -> WPortionPlanBlock {
        match plan_portions(input) {
            WPortionPlan::Unsupported { reason, .. } => reason,
            planned => panic!("planned: {planned:?}"),
        }
    }

    use WPortionIntent::{DivideByBudget, DivideByShare, FitBudgets};

    #[test]
    fn rounding_tolerance_cannot_spend_the_same_step_three_times() {
        let mut input = request(WPortionIntent::FitBudgets, &[Some(1.0); 3]);
        input.batch = point(2.9999976);
        input.batch_kcal = point(3.0);
        let (amounts, _) = planned(input);
        assert_eq!(amounts, [1.0, 1.0, 0.0]);
    }

    #[test]
    fn fitting_leaves_what_the_budgets_cannot_take() {
        let remaining = [Some(300.0), Some(300.0)];
        assert_eq!(
            planned(request(FitBudgets, &remaining)),
            (vec![150.0, 150.0], Some(300.0))
        );
        assert_eq!(
            planned(request(DivideByBudget, &remaining)),
            (vec![300.0, 300.0], Some(0.0))
        );
    }

    #[test]
    fn earlier_portions_cap_a_fit_in_proportion() {
        let input = WPortionPlanInput {
            committed: point(450.0),
            ..request(FitBudgets, &[Some(600.0), Some(300.0)])
        };
        assert_eq!(planned(input), (vec![100.0, 50.0], Some(0.0)));
    }

    #[test]
    fn three_diners_round_down_when_fitting_and_exactly_when_dividing() {
        let input = |intent| WPortionPlanInput {
            committed: point(500.0),
            ..request(intent, &[Some(900.0); 3])
        };
        assert_eq!(planned(input(FitBudgets)), (vec![33.0; 3], Some(1.0)));
        assert_eq!(
            planned(input(DivideByBudget)),
            (vec![33.0, 34.0, 33.0], Some(0.0))
        );
        assert_eq!(
            planned(input(DivideByShare)),
            (vec![33.0, 34.0, 33.0], Some(0.0))
        );
    }

    #[test]
    fn someone_over_budget_gets_nothing_and_nobody_with_room_blocks_the_plan() {
        for intent in [FitBudgets, DivideByBudget] {
            let (amounts, _) = planned(request(intent, &[Some(-50.0), Some(300.0)]));
            assert_eq!(amounts[0], 0.0);
            assert_eq!(
                blocked(request(intent, &[Some(0.0), Some(-20.0)])),
                WPortionPlanBlock::NoHeadroom
            );
        }
        // Less than one whole gram each is no portion either.
        assert_eq!(
            blocked(request(FitBudgets, &[Some(1.0), Some(1.0)])),
            WPortionPlanBlock::NoHeadroom
        );
        assert_eq!(
            planned(request(DivideByShare, &[Some(0.0), None])),
            (vec![300.0, 300.0], Some(0.0))
        );
    }

    #[test]
    fn missing_facts_block_only_the_plans_that_need_them() {
        let known = [Some(300.0), Some(300.0)];
        assert_eq!(
            blocked(request(FitBudgets, &[Some(300.0), None])),
            WPortionPlanBlock::BudgetsUnknown
        );
        let no_calories = |intent| WPortionPlanInput {
            batch_kcal: None,
            ..request(intent, &known)
        };
        assert_eq!(
            blocked(no_calories(FitBudgets)),
            WPortionPlanBlock::CaloriesUnknown
        );
        assert_eq!(planned(no_calories(DivideByBudget)).0, vec![300.0, 300.0]);
        for input in [
            WPortionPlanInput {
                batch: None,
                ..request(FitBudgets, &known)
            },
            WPortionPlanInput {
                committed: None,
                ..request(DivideByShare, &known)
            },
        ] {
            assert_eq!(blocked(input), WPortionPlanBlock::AmountUnknown);
        }
        assert_eq!(
            blocked(request(DivideByShare, &[])),
            WPortionPlanBlock::NoDiners
        );
    }

    #[test]
    fn ranges_fit_at_the_safe_end_and_never_divide_as_a_whole() {
        let ranged = |intent| WPortionPlanInput {
            batch: range(500.0, 700.0),
            committed: range(100.0, 200.0),
            batch_kcal: range(800.0, 1000.0),
            ..request(intent, &[Some(200.0), Some(800.0)])
        };
        // 300 g are certain, at up to 2 kcal per gram.
        assert_eq!(planned(ranged(FitBudgets)), (vec![60.0, 240.0], Some(0.0)));
        assert_eq!(
            blocked(ranged(DivideByShare)),
            WPortionPlanBlock::AmountRanged
        );
    }

    #[test]
    fn an_entered_amount_is_split_without_exceeding_the_batch() {
        let entered = |amount, batch| WPortionPlanInput {
            entered: Some(amount),
            batch,
            ..request(DivideByShare, &[None, None])
        };
        assert_eq!(
            planned(entered(301.0, point(600.0))),
            (vec![151.0, 150.0], Some(299.0))
        );
        assert_eq!(
            planned(entered(900.0, point(600.0))),
            (vec![300.0, 300.0], Some(0.0))
        );
        assert_eq!(planned(entered(50.0, None)), (vec![25.0, 25.0], None));
    }

    #[test]
    fn each_unit_keeps_its_own_step() {
        let servings = WPortionPlanInput {
            unit: "serving".into(),
            batch: point(4.0),
            ..request(FitBudgets, &[Some(500.0), Some(100.0)])
        };
        // 300 kcal per serving.
        assert_eq!(planned(servings), (vec![1.66, 0.33], Some(2.01)));
        let ounces = WPortionPlanInput {
            unit: "oz".into(),
            batch: point(10.0),
            ..request(DivideByShare, &[None; 3])
        };
        assert_eq!(planned(ounces), (vec![3.3, 3.4, 3.3], Some(0.0)));
    }

    #[test]
    fn leftovers_keep_their_range_and_show_an_overdraw() {
        assert_eq!(
            portion_leftover(range(500.0, 700.0), range(100.0, 150.0), None, 200.0),
            range(150.0, 400.0)
        );
        assert_eq!(
            portion_leftover(point(1.0), point(0.7), None, 0.4),
            point(-0.1)
        );
        assert_eq!(portion_leftover(point(600.0), None, None, 0.0), None);
    }

    #[test]
    fn a_promised_share_follows_a_ranged_batch() {
        let left =
            |share, assigned| portion_leftover(range(4.0, 6.0), point(0.0), point(share), assigned);
        // A quarter of 4 to 6 servings, never a false overdraw.
        assert_eq!(left(0.75, 0.0), range(1.0, 1.5));
        assert_eq!(left(0.75, 1.25), range(-0.25, 0.25));
        assert_eq!(left(1.0, 0.0), point(0.0));
        assert_eq!(left(1.5, 0.0), range(-3.0, -2.0));
        // An uncertain share still widens what is left.
        assert_eq!(
            portion_leftover(range(500.0, 700.0), point(50.0), range(0.25, 0.5), 0.0),
            range(200.0, 475.0)
        );

        let input = |intent| WPortionPlanInput {
            unit: "serving".into(),
            batch: range(4.0, 6.0),
            committed_share: point(2.0 / 3.0),
            ..request(intent, &[Some(150.0), Some(150.0)])
        };
        // 1.33 servings are certain, at up to 300 kcal each.
        assert_eq!(planned(input(FitBudgets)), (vec![0.5, 0.5], Some(0.333333)));
        assert_eq!(
            blocked(input(DivideByShare)),
            WPortionPlanBlock::AmountRanged
        );
    }

    #[test]
    fn a_scarce_batch_is_not_blamed_on_the_budgets() {
        for (committed, diners) in [(599.0, 2), (598.0, 3)] {
            let input = WPortionPlanInput {
                committed: point(committed),
                ..request(FitBudgets, &vec![Some(1000.0); diners])
            };
            assert_eq!(blocked(input), WPortionPlanBlock::NothingLeft);
        }
        // Scarce, but nobody had room for a whole gram anyway.
        let input = WPortionPlanInput {
            committed: point(599.0),
            ..request(FitBudgets, &[Some(1.5), Some(1.5)])
        };
        assert_eq!(blocked(input), WPortionPlanBlock::NoHeadroom);
    }

    #[test]
    fn an_empty_batch_has_nothing_to_serve() {
        for intent in [FitBudgets, DivideByBudget, DivideByShare] {
            let input = WPortionPlanInput {
                committed: point(650.0),
                ..request(intent, &[Some(300.0), Some(300.0)])
            };
            assert_eq!(blocked(input), WPortionPlanBlock::NothingLeft);
        }
    }
}
