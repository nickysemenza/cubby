/**
 * Wording that web and Apple both show. Web imports it; `pnpm generate` emits
 * `SharedCopy` into CubbyKit. Text that only one client shows stays with that
 * client. Labels keyed by an enum stay beside their enum (`*_LABELS`).
 *
 * `{name}` marks a value: Swift gets a function with that argument, and web
 * fills it with `fillCopy`.
 */
export const SHARED_COPY = {
  loading: {
    label: "Loading…",
    retrying: "Retrying…",
  },
  failure: {
    couldNotLoad: "Couldn't load {title}.",
    couldNotSave: "Couldn't save",
    retry: "Retry",
  },
  nutrition: {
    budgetAfterSaving: "Budget after saving",
    bothBudgetsAfterSaving: "Both budgets after saving",
    editImpact: "Nutrition edit impact",
    eaten: "Eaten",
    estimated: "Estimated",
    otherSource: "Estimated from another source",
    upperRange: "Upper end of a range",
    planned: "Planned",
    someValuesMissing: "Some values missing",
    reviewedIncomplete: "Reviewed as incomplete",
  },
  quantity: {
    unitEquivalents: "Unit equivalents",
  },
  health: {
    withData: "With data",
    personalNormal:
      "Latest {latest}. Middle half over {days} days: {low}–{high}. Median {median}.",
  },
  qualityCheck: {
    passed: "Passed",
    missing: "Missing",
    missingEssential: "Missing (essential)",
    problem: "Problem",
    exempt: "Exempt",
    clean: "Clean",
    noCountedChecks: "No counted checks",
    earns: "earns {points} points",
    holdsBack: "holds back {points} points",
    forcesProblem: "forces the Problem band",
    exemptFromScore: "exempt from the score",
    outsideScore: "outside the score",
  },
  reportChart: {
    noData: "No data",
    markerNote: "The upright line marks the estimate.",
    values: "Values",
    extent: "Low {low} · High {high}",
  },
  cooking: {
    kitchenMode: "Kitchen mode",
  },
  mealStock: {
    tab: "Stock",
    title: "Stock for this meal",
    toBuy: "{count} to buy",
    missingGroup: "Missing for this meal",
    checkStock: "Check stock",
    assumedOnHand: "Assumed on hand",
    covered: "Covered",
    need: "Need",
    have: "Have for this meal",
    missing: "Missing",
    unknown: "Unknown",
    assumed: "Assumed",
    unknownStock: "Stock unknown",
    assumedStaple: "Assumed staple",
    shortage: "{amount} missing",
    possibleShortage: "Up to {amount} missing",
    takesFirst: "Takes {amount} first",
    missingQuantity: "Some required quantities could not be determined.",
    plusUnmeasured: "Plus an unmeasured amount.",
    unavailableStock: "No comparable pantry quantity is recorded.",
    stapleAssumption: "Usually on hand. Quantity is unverified.",
    planningNote: "Planning leaves pantry quantities unchanged.",
    noShortages: "No confirmed shortages.",
    empty: "No ingredient stock for this meal.",
  },
  needsYou: {
    alert: "Alert",
    missingFact: "Missing fact",
    suggests: "Suggests {action}",
    fromSupplier: "from {supplier}",
    unblocksOne: "unblocks 1 record",
    unblocksMany: "unblocks {count} records",
    alreadySearched: "Already searched:",
    fastestFix: "Fastest fix",
  },
  qualityException: {
    exempt: "Exempt…",
    editException: "Edit exception",
    accept: "Accept exception",
    reopenCheck: "Reopen check",
    clear: "Clear exception",
    reason: "Reason",
    note: "Note",
    notePlaceholder: "What did you check, and what did you find?",
  },
  proposal: {
    suggested: "Suggested",
  },
  calendar: {
    recurringEvent: "Recurring event",
    sharedCalendar: "Shared",
  },
  rawEvidence: {
    copyJson: "Copy JSON",
    copyMatches: "Copy matches",
    copyLines: "Copy lines",
  },
  spending: {
    /** No category resolved. A line whose receipt role is unknown is "Unclassified". */
    uncategorized: "Uncategorized",
    reviewCategory: "Review spending category",
    change: "Change",
    unassigned: "Unassigned",
    unpriced: "Unpriced",
    incompleteSplit:
      "Some items are unpriced and provide no allocation weight.",
    includesAmountSuggested: "includes {amount} suggested",
    /** Suggested charges and refunds that cancel out still say so. */
    includesSuggested: "includes suggested spending",
  },
  calendarRange: {
    spent: "{amount} spent",
    planned: "{amount} planned",
    mealsLogged: "{meals} logged",
    completedTasks: "Completed tasks shown on {days}",
    noCompletedTasks: "No completed tasks shown",
  },
  receiving: {
    deliveredNotPutAway: "Delivered, not put away yet",
  },
  diagnostics: {
    details: "Details",
    copy: "Copy",
    copied: "Copied",
    sentry: "Sentry",
  },
  recordPreview: {
    deleted: "{label} (deleted)",
  },
} as const satisfies Record<string, Record<string, string>>;

type Slots<Template extends string> =
  Template extends `${string}{${infer Name}}${infer Rest}`
    ? Name | Slots<Rest>
    : never;

/** Fill a shared template's `{name}` slots; a missing or extra name is a type error. */
export const fillCopy = <const Template extends string>(
  template: Template,
  values: Record<Slots<Template>, string | number>,
): string =>
  template.replace(/\{(\w+)\}/g, (slot, name: string) =>
    String(
      (values as Record<string, string | number | undefined>)[name] ?? slot,
    ),
  );
