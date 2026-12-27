//! Swift access to the portion plans the web balancer uses.

pub type PortionIntent = recipebridge::WPortionIntent;
#[uniffi::remote(Enum)]
pub enum PortionIntent {
    FitBudgets,
    DivideByBudget,
    DivideByShare,
}

pub type PortionBounds = recipebridge::WPortionBounds;
#[uniffi::remote(Record)]
pub struct PortionBounds {
    pub lower: f64,
    pub upper: Option<f64>,
}

pub type PortionDiner = recipebridge::WPortionDiner;
#[uniffi::remote(Record)]
pub struct PortionDiner {
    pub remaining_kcal: Option<f64>,
    pub share: f64,
}

pub type PortionPlanInput = recipebridge::WPortionPlanInput;
#[uniffi::remote(Record)]
pub struct PortionPlanInput {
    pub intent: PortionIntent,
    pub unit: String,
    pub batch: Option<PortionBounds>,
    pub committed: Option<PortionBounds>,
    pub committed_share: Option<PortionBounds>,
    pub batch_kcal: Option<PortionBounds>,
    pub entered: Option<f64>,
    pub diners: Vec<PortionDiner>,
}

pub type PortionPlanBlock = recipebridge::WPortionPlanBlock;
#[uniffi::remote(Enum)]
pub enum PortionPlanBlock {
    NoDiners,
    BudgetsUnknown,
    NoHeadroom,
    AmountUnknown,
    AmountRanged,
    CaloriesUnknown,
    NothingLeft,
}

pub type PortionPlan = recipebridge::WPortionPlan;
#[uniffi::remote(Enum)]
pub enum PortionPlan {
    Planned {
        amounts: Vec<f64>,
        leftover: Option<f64>,
    },
    Unsupported {
        reason: PortionPlanBlock,
        message: String,
    },
}

#[uniffi::export]
pub fn plan_portions(input: PortionPlanInput) -> PortionPlan {
    recipebridge::plan_portions(input)
}

#[uniffi::export]
pub fn portion_leftover(
    batch: Option<PortionBounds>,
    committed: Option<PortionBounds>,
    committed_share: Option<PortionBounds>,
    assigned: f64,
) -> Option<PortionBounds> {
    recipebridge::portion_leftover(batch, committed, committed_share, assigned)
}
