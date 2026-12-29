import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";

/**
 * How a RunStep knows its population. `count` freezes one COUNT over the
 * predicate its pager walks when the step starts (late arrivals belong to the
 * next pass; inputs that leave eligibility are tallied `removed`). `estimate`
 * is a provider's "about N". `tally` has no stored input set to count, so it
 * shows running counts without a bar, percentage or ETA.
 */
export const runStepInputMode = z.enum(["count", "estimate", "tally"]);
export type RunStepInputMode = z.infer<typeof runStepInputMode>;

/** Why a step has no countable stored input; a stored table always counts. */
type RunStepTallyReason =
  /** One bounded maintenance call, not a page over a population. */
  | "once"
  /** Admits work as it opens (image admission), so the set never closes. */
  | "admission";

export type RunStepDeclaration = {
  key: string;
  label: string;
  /** What the step is for, in one sentence a member reads. */
  purpose: string;
  /** Target eligibility and effects when a step needs additional explanation. */
  scope?: string;
  /** The current action while it runs; a page may report a narrower one. */
  action: string;
  /** What one counted item is (`seeds`, `charges`, `evaluations`). */
  unit: string;
  input:
    | { mode: "count" }
    | { mode: "estimate" }
    | { mode: "tally"; reason: RunStepTallyReason };
  /** The Sweep family that includes this step; unset steps always run. */
  family?: string;
  /** Suggestions this step produced, as the declared Suggestions list filtered by Run and family. */
  results?: { family: string };
};

/** Member-facing effects, shared by reference pages and execution views. */
type WorkExplanation = {
  targets: string;
  exclusions: string;
  effects: string;
  dependencies: string;
  cost: string;
  recovery: string;
};

export type RunKindDeclaration = {
  explanation: WorkExplanation;
  label: string;
  description: string;
  /** Who starts it: a member, the scheduler, an agent, or system work. */
  trigger: "member" | "scheduled" | "agent" | "system";
  /** Scheduler passes that exist only when a pass wrote; hidden from the default Runs list. */
  routine?: true;
  /**
   * No current code creates it; retained rows stay readable.
   * Ended scheduled routine step kinds without an executor leave recovery
   * attention only when no retained obligations remain.
   */
  historical?: true;
  /**
   * What the universal `run.execute` Pass runs: the RunStep ledger, the Run's
   * AI evaluations, or mailbox discovery. Absent: another owner executes it
   * (an agent, an import, an inline call).
   */
  execution?: "steps" | "ai_work" | "mail_discovery" | "shop_sync";
  /** A funding stop can resume this Run automatically. */
  fundingRecoverable?: true;
  /** AI work the Run owns directly (`AiEvaluation.runId`) or requested by reference. */
  aiWork?: "owned" | "requested";
  /**
   * How the AI-work driver reads an `ai_work` Run's progress when it is not
   * the owned evaluation tally: the refresh summary, or a per-Email
   * reclassification roster (which must exist).
   */
  aiWorkProgress?: "refresh" | "reclassification";
  /** Presents import report blocks (presentation only; not an execution capability). */
  importReport?: true;
  /** Where list and detail progress counts come from. */
  progress:
    | "targets"
    | "calls"
    | "operations"
    | "checkpoint"
    | "records"
    | "steps";
  /** Ordered RunSteps; each `(kind, step.key)` has exactly one server driver. */
  steps?: readonly RunStepDeclaration[];
};

const once = { mode: "tally", reason: "once" } as const;
const counted = { mode: "count" } as const;

/**
 * Every Run kind, declared once. The purpose enum, labels, list filters,
 * execution admission and RunStep ledgers derive from this table; the server
 * registry (`domains/run/server/service/run-step-registry.ts`) supplies one
 * driver per declared step and fails typecheck when one is missing.
 */
export const RUN_KINDS = {
  shop_sync: {
    label: "Shop sync",
    description: "Import order evidence from a connected Shop account.",
    trigger: "scheduled",
    routine: true,
    execution: "shop_sync",
    progress: "checkpoint",
    explanation: {
      targets: "One connected member’s Shop orders.",
      exclusions: "Email and shipment leads do not book purchases.",
      effects:
        "Records Shop evidence and reconciles itemized orders with purchases.",
      dependencies: "A connected Shop account.",
      cost: "Uses Shop requests and household storage.",
      recovery:
        "Rate limits resume automatically. Reconnect Shop if authorization expires.",
    },
  },
  account_sync: {
    explanation: {
      targets: "One vendor account’s order history.",
      exclusions: "Historical type; no new Runs are created.",
      effects: "Retained import targets and their recorded outcomes.",
      dependencies: "The original vendor account and agent session.",
      cost: "See the retained Run’s recorded AI usage.",
      recovery:
        "Inspect retained outcomes; use the current purchase workflow for new work.",
    },
    importReport: true,
    label: "Account sync",
    description: "A vendor account's order history sync.",
    trigger: "agent",
    historical: true,
    progress: "targets",
  },
  mail_import: {
    fundingRecoverable: true,
    explanation: {
      targets: "Purchase evidence selected from Emails and vendor accounts.",
      exclusions: "Unrelated mail is not retained as purchase content.",
      effects:
        "Records research, evidence, imported purchases and unresolved decisions under the purchase workflow.",
      dependencies: "Connected mail or vendor accounts and an agent session.",
      cost: "AI calls use the configured model and funding policy; recorded usage belongs to the Run.",
      recovery:
        "Inspect each target and its evidence; continue or retry through the owning purchase workflow.",
    },
    importReport: true,
    label: "Email import",
    description: "An agent importing purchases from retained Emails.",
    trigger: "agent",
    progress: "targets",
  },
  purchase_validation: {
    explanation: {
      targets: "Previously imported purchases selected for validation.",
      exclusions: "Historical type; no new Runs are created.",
      effects: "Retains validation findings and recorded changes.",
      dependencies: "Original purchase evidence and agent session.",
      cost: "See the retained Run’s recorded usage.",
      recovery:
        "Inspect retained findings; use current purchase review for new work.",
    },
    importReport: true,
    label: "Purchase validation",
    description: "An agent validating imported purchases.",
    trigger: "agent",
    historical: true,
    progress: "targets",
  },
  product_enrichment: {
    explanation: {
      targets:
        "Products with gaps left after public research and an accepted order in an authorized store account.",
      exclusions:
        "Other members' accounts, purchase and inventory changes, and unproven options.",
      effects:
        "Reads store evidence in Chrome and records verified Product facts with receipts.",
      dependencies:
        "The member's Capture grant and proof of the signed-in store account.",
      cost: "Current Chrome research uses no AI inference. Earlier Runs retain their recorded usage.",
      recovery:
        "If the store asks for sign-in, sign in in Chrome and read an order from that account to prove access. Other gaps stay in Research.",
    },
    importReport: true,
    label: "Product enrichment",
    description:
      "Researches prior orders and linked listings for verified Product facts.",
    trigger: "scheduled",
    progress: "targets",
  },
  agent_work: {
    explanation: {
      targets: "The records assigned to this cohort.",
      exclusions: "Scopes outside its historical assignment.",
      effects: "Retained assignment outcomes and operation receipts.",
      dependencies: "The evidence available at admission.",
      cost: "Recorded with the Run's coordinator usage.",
      recovery: "Work a current gap from its record in a Member session.",
    },
    label: "Agent work",
    description: "A retained background Pi cohort.",
    trigger: "agent",
    historical: true,
    progress: "operations",
  },
  member_session: {
    explanation: {
      targets: "Agent work records selected by a member for this session.",
      exclusions:
        "Provider Asks and member-only decisions remain with their owners.",
      effects:
        "Records the session's assignments and their evidence-backed outcomes.",
      dependencies: "A connected member session and current record evidence.",
      cost: "The session uses the member's own agent subscription.",
      recovery:
        "Expired assignments return to the Agent queue; inspect receipts before retrying writes.",
    },
    label: "Member session",
    description: "A member's agent researching selected work.",
    trigger: "member",
    progress: "operations",
  },
  photo_inventory: {
    fundingRecoverable: true,
    explanation: {
      targets:
        "Photos uploaded to one photo inventory batch and its proposed belongings.",
      exclusions:
        "Approval and inventory decisions remain explicit; photo analysis alone does not receive stock.",
      effects:
        "Analyzes images, proposes Products and inventory decisions, and applies approved items through the review workspace.",
      dependencies:
        "Uploaded originals, configured AI models, and Apple processing where required.",
      cost: "Image and grouping calls use the configured AI funding policy.",
      recovery:
        "Inspect image failures and grouping evidence, then resolve or approve items in the batch workspace.",
    },
    label: "Photo inventory",
    description: "A batch of belongings photos turned into inventory.",
    trigger: "member",
    progress: "targets",
  },
  purchase_repair: {
    fundingRecoverable: true,
    explanation: {
      targets: "A Purchase, Vendor account, or Product inspected via Chrome.",
      exclusions:
        "Browser repairs never mutate financial spend; ambiguous matches, overwrites, and financial notes stay gated for review.",
      effects:
        "Inspects retailer pages in Chrome, auto-applies reversible Tier 1–2 metadata/cover/Product links with Undo, and holds ambiguous or financial items for review.",
      dependencies:
        "A connected Browser Companion installation and an approved store origin.",
      cost: "AI calls use the configured model and funding policy; recorded usage belongs to the Run.",
      recovery:
        "Undo any applied change in one click, continue after signing in, or approve/reject held items.",
    },
    label: "Purchase repair",
    description:
      "An agent investigating store pages with Chrome and applying reversible repairs.",
    trigger: "member",
    progress: "operations",
  },
  // Every AI call belongs to a run; these purposes group work that is not an
  // import. Their lifetime is set by `trigger` (`ephemeral` or not).
  ai_suggest: {
    explanation: {
      targets: "The record and field whose suggestion was requested.",
      exclusions:
        "Only eligible suggestions are proposed; explicit member decisions remain authoritative.",
      effects:
        "Records AI evaluations and field Suggestions under the owning suggestion policy.",
      dependencies:
        "Current record evidence and the configured decision model.",
      cost: "AI funding and model limits apply; inspect charged usage on this Run.",
      recovery:
        "Inspect the evaluation and its inputs; accept or reject the resulting Suggestion in its owning record.",
    },
    label: "AI suggestions",
    description: "Decision-model suggestions requested while a member works.",
    trigger: "member",
    progress: "calls",
  },
  ai_refresh: {
    explanation: {
      targets: "AI evaluations made stale by changed inputs or policy.",
      exclusions:
        "Current evaluations and explicit member decisions follow their existing eligibility rules.",
      effects:
        "Re-evaluates stale evidence and publishes eligible replacement results.",
      dependencies:
        "Current inputs, evaluation policy and configured AI models.",
      cost: "Uses AI funding and pauses or waits under the existing funding policy.",
      recovery:
        "Inspect failed Asks and kernel machinery; use the supported Run recovery action.",
    },
    label: "AI refresh",
    description: "AI evaluations whose inputs or policy changed.",
    trigger: "system",
    execution: "ai_work",
    aiWorkProgress: "refresh",
    aiWork: "owned",
    progress: "checkpoint",
  },
  background: {
    explanation: {
      targets: "Background AI calls attributed to this Run.",
      exclusions: "This is an attribution group, not a fixed multi-step plan.",
      effects: "Records the operation and its domain-owned outcome.",
      dependencies:
        "The requesting feature, current evidence and configured model.",
      cost: "Recorded charged AI usage is attributed to the Run.",
      recovery:
        "Inspect the operation and owning record for its supported recovery.",
    },
    label: "Background",
    description: "Single background AI calls grouped for usage.",
    trigger: "system",
    progress: "operations",
  },
  file_import: {
    explanation: {
      targets:
        "The receipt, order Email or vendor export selected by the member.",
      exclusions:
        "Unrelated records are outside the import; stock changes remain deliberate.",
      effects:
        "Parses source evidence and records imported entities and review decisions through the owning import flow.",
      dependencies:
        "Readable source material and any model required by the selected importer.",
      cost: "AI parsing, when used, follows the configured funding policy.",
      recovery:
        "Inspect the imported results and source evidence; resolve outstanding work in the owning import flow.",
    },
    importReport: true,
    label: "File import",
    description: "A member's receipt, order Email or vendor export import.",
    trigger: "member",
    progress: "records",
  },
  mail_search: {
    explanation: {
      targets:
        "The Gmail query and messages selected by the original research session.",
      exclusions: "Historical type; no new Runs are created.",
      effects: "Retains search operations and research evidence.",
      dependencies: "Original Gmail access and agent session.",
      cost: "See the retained Run’s recorded usage.",
      recovery: "Use a current inbox scan or Email import for new work.",
    },
    label: "Mail search",
    description: "A Gmail search for purchase evidence.",
    trigger: "agent",
    historical: true,
    progress: "operations",
  },
  mail_discovery: {
    fundingRecoverable: true,
    explanation: {
      targets: "New mail in one connected mailbox within its discovery cursor.",
      exclusions:
        "Unrelated mail retains sender, subject and received date, but no body or attachments.",
      effects:
        "Classifies mail and admits relevant purchase work under existing routing policies.",
      dependencies:
        "Connected mailbox access, Gmail availability and configured classification models.",
      cost: "AI classification uses the configured funding policy.",
      recovery:
        "Inspect the mailbox checkpoint and failed evaluations; use supported Run controls or repair the connection.",
    },
    label: "Inbox scan",
    description: "One mailbox's pass over new purchase mail.",
    trigger: "scheduled",
    execution: "mail_discovery",
    progress: "checkpoint",
  },
  mail_reclassify: {
    fundingRecoverable: true,
    explanation: {
      targets: "The Emails explicitly selected for reclassification.",
      exclusions:
        "Emails outside the selection and unsupported candidates are excluded.",
      effects:
        "Evaluates relevance again and applies the owning Email classification policy.",
      dependencies:
        "Retained Email evidence and the configured relevance model.",
      cost: "Uses AI funding under the existing model policy.",
      recovery:
        "Inspect per-Email outcomes and evaluations; retry supported failed work from the Run.",
    },
    label: "Email reclassification",
    description: "A member's reclassification of selected Emails.",
    trigger: "member",
    execution: "ai_work",
    aiWorkProgress: "reclassification",
    aiWork: "requested",
    progress: "checkpoint",
  },
  connection_discovery: {
    explanation: {
      targets: "Records whose declared connection inputs changed.",
      exclusions: "Records without eligible changed inputs are excluded.",
      effects:
        "Evaluates possible connections and records results under the connection policy.",
      dependencies: "Current connection evidence and the configured model.",
      cost: "Eligible evaluations use AI funding.",
      recovery:
        "Inspect failed evaluations and resulting Suggestions; existing Run and Job controls own recovery.",
    },
    label: "Connection discovery",
    description:
      "The routine pass that evaluates records whose connection inputs changed.",
    trigger: "scheduled",
    routine: true,
    execution: "ai_work",
    aiWork: "owned",
    progress: "checkpoint",
  },
  maintenance: {
    explanation: {
      targets:
        "Eligible household upkeep backlogs, connected mailboxes and images still needing processing.",
      exclusions:
        "Each step applies its own eligibility and cutoff. Later arrivals may wait for the next pass. Internal queue upkeep is admitted by the same daily recovery.",
      effects:
        "Cleans expired image outputs, extracts metadata, deletes abandoned uploads and disposable Email originals, reconciles Runs, cleans search artifacts, refreshes the calendar and starts inbox scans.",
      dependencies:
        "Original image storage, connected mailboxes and calendar configuration.",
      cost: "Uses household storage and connected service requests.",
      recovery:
        "Open the actual Run for step outcomes and supported retries. Failed image processing can continue retrying independently of this pass.",
    },
    label: "Maintenance",
    description: "The daily 7 a.m. household pass over backlogs and upkeep.",
    trigger: "scheduled",
    execution: "steps",
    progress: "steps",
    steps: [
      {
        key: "image-repair",
        scope:
          "Removes orphaned outputs whose signed upload permission expired.",
        label: "Image output cleanup",
        purpose: "Removes expired orphaned outputs.",
        action: "Cleaning image outputs",
        unit: "images",
        input: once,
      },
      {
        key: "exif",
        scope:
          "Reads original images whose metadata is missing or stale; writes capture time, location and extraction outcomes.",
        label: "EXIF/GPS extraction",
        purpose: "Reads capture time and location from image originals.",
        action: "Extracting metadata",
        unit: "images",
        input: counted,
      },
      {
        key: "pending-uploads",
        scope:
          "Deletes pending uploads abandoned for more than 24 hours, using the pass cutoff.",
        label: "Abandoned uploads",
        purpose: "Removes uploads abandoned after presign.",
        action: "Removing abandoned uploads",
        unit: "uploads",
        input: counted,
      },
      {
        key: "photo-runs",
        scope:
          "Advances photo Runs whose prerequisite image processing has finished; does not approve proposed inventory.",
        label: "Photo Run advance",
        purpose: "Advances photo Runs waiting on finished image work.",
        action: "Advancing photo Runs",
        unit: "Runs",
        input: once,
      },
      {
        key: "coordinators",
        scope:
          "Retires Durable Object coordinators for terminal settled Runs older than 30 days; keeps needs_review, active, and researching Runs intact.",
        label: "Coordinator retirement",
        purpose:
          "Disposes coordinator transcripts for terminal settled Runs after 30 days.",
        action: "Retiring settled coordinators",
        unit: "coordinators",
        input: once,
      },
      {
        key: "runs",
        scope:
          "Reconciles stale execution and recorded history; affected Runs can move to review.",
        label: "Stale Runs",
        purpose: "Moves stale Runs to review and reconciles Run history.",
        action: "Reconciling Runs",
        unit: "Runs",
        input: once,
      },
      {
        key: "mail-keys",
        scope:
          "Recomputes the order and tracking keys of retained Email originals whose stored keys are stale; links and records stay as they are.",
        label: "Email key refresh",
        purpose:
          "Re-reads order numbers and tracking from retained Emails after the reader changes.",
        action: "Refreshing Email keys",
        unit: "Emails",
        input: once,
      },
      {
        key: "original-disposal",
        scope:
          "Disposes stored Email originals eligible under the existing retention policy.",
        label: "Email original disposal",
        purpose: "Disposes stored Email originals that are no longer needed.",
        action: "Disposing originals",
        unit: "originals",
        input: once,
      },
      {
        key: "derived-refresh",
        scope:
          "Retires search documents with no live source and queues retired vectors for deletion; source records remain.",
        label: "Search artifact cleanup",
        purpose:
          "Retires search documents of removed records and queues retired embedding vectors for deletion.",
        action: "Cleaning search artifacts",
        unit: "artifacts",
        input: once,
      },
      {
        key: "category-history",
        scope:
          "Computes category suggestions for undecided expenses from past orders at the same seller; writes only when the outcome changes.",
        label: "Category history suggestions",
        purpose:
          "Updates seller-history category suggestions for undecided expenses.",
        action: "Updating category history suggestions",
        unit: "expenses",
        input: once,
      },
      {
        key: "product-groups",
        scope:
          "Places Products whose name, brand, category, size or color changed without being placed again, and new ones never placed; existing groups are not cut again.",
        label: "Product groups",
        purpose:
          "Finds the other sizes, colors and flavors of new and changed Products.",
        action: "Grouping Products",
        unit: "products",
        input: once,
      },
      {
        key: "calendar",
        scope:
          "Refreshes the household feed when an application origin is configured.",
        label: "Calendar refresh",
        purpose: "Refreshes the household calendar feed.",
        action: "Refreshing the calendar",
        unit: "feeds",
        input: once,
      },
    ],
  },
  derived_refresh: {
    explanation: {
      targets:
        "Changed search sources, stale recipe totals, conversion coverage and embedding backlogs.",
      exclusions:
        "Each declared family selects its own eligible records; current source records remain intact.",
      effects:
        "Rebuilds derived search data and recipe totals, checks conversions, admits embeddings and retires orphaned search artifacts.",
      dependencies: "Source records and embedding service availability.",
      cost: "Embedding work follows its configured service policy; this pass is not itself a promise of zero external cost.",
      recovery:
        "Inspect the family’s actual step results and diagnostic errors; existing derived work owns retries.",
    },
    label: "Derived refresh",
    description:
      "A routine pass that rebuilt derived data (search, totals, embeddings).",
    trigger: "scheduled",
    routine: true,
    historical: true,
    progress: "steps",
    steps: [
      {
        key: "search",
        label: "Search documents",
        purpose: "Rebuilds search documents whose sources changed.",
        action: "Checking search sources",
        unit: "sources",
        // One COUNT over every searchable table under the pass's cutoff.
        input: counted,
        family: "search",
      },
      {
        key: "recipes",
        label: "Recipe totals",
        purpose: "Recomputes recipe nutrition and cost totals.",
        action: "Recomputing recipes",
        unit: "recipes",
        input: counted,
        family: "recipes",
      },
      {
        key: "conversions",
        label: "Unit conversions",
        purpose: "Rechecks Product unit-conversion coverage.",
        action: "Checking Products",
        unit: "products",
        input: counted,
        family: "conversions",
      },
      {
        key: "embeddings",
        label: "Embedding admission",
        purpose: "Admits embedding work for search documents without one.",
        action: "Admitting embeddings",
        unit: "documents",
        input: counted,
        family: "embeddings",
      },
      {
        key: "orphans",
        label: "Orphan cleanup",
        purpose: "Retires search documents and vectors whose source is gone.",
        action: "Checking search documents",
        unit: "documents",
        input: counted,
        family: "orphans",
      },
    ],
  },
  sweep: {
    explanation: {
      targets: "Eligible records in the families selected for this sweep.",
      exclusions:
        "Unselected families and candidates rejected by their owning eligibility rules are excluded.",
      effects:
        "Checks fields for Suggestions and reconciles the selected records.",
      dependencies:
        "Current financial and record evidence, declared family rules and configured decision models.",
      cost: "AI labeling and evaluation steps use the configured funding policy.",
      recovery:
        "Review per-family outcomes and Suggestions; inspect failures and retry only supported work from the Run.",
    },
    label: "Sweep",
    description: "Check fields for Suggestions or reconcile selected records.",
    trigger: "member",
    execution: "steps",
    progress: "steps",
    steps: [
      {
        key: "field_roster",
        label: "Fields: roster",
        purpose: "Queues an evaluation for each record's decision fields.",
        action: "Queueing fields",
        unit: "entities",
        input: counted,
        family: "field",
      },
      {
        key: "field_evaluate",
        label: "Fields: saved answers",
        purpose:
          "Counts new answers saved so far. Queued work can continue after this count.",
        action: "Counting saved answers",
        unit: "answers",
        input: counted,
        family: "field",
        results: { family: "field" },
      },
      {
        key: "reconcile_records",
        label: "Reconciliation",
        purpose: "Reconciles the selected records under the current rules.",
        action: "Reconciling selected records",
        unit: "scopes",
        input: counted,
        family: "reconciliation",
      },
    ],
  },
} as const satisfies Record<string, RunKindDeclaration>;

type RunKinds = typeof RUN_KINDS;
export type RunPurpose = keyof RunKinds;
// SAFETY: `Object.keys` of the literal manifest is exactly its non-empty key set.
const purposes = Object.keys(RUN_KINDS) as [RunPurpose, ...RunPurpose[]];

// Generator inputs and runtime schemas share this cycle-safe vocabulary.
export const runPurpose = withNativeMeta(z.enum(purposes), {
  nativeRecord: true,
});

const purposesWhere = <P extends RunPurpose>(
  test: (kind: RunKindDeclaration) => boolean,
) =>
  // SAFETY: each caller's `P` names exactly the kinds its `test` admits.
  purposes.filter((purpose) => test(RUN_KINDS[purpose])) as P[];

/** Kinds whose `run.execute` Pass pages an ordered RunStep ledger. */
export type StepRunPurpose = {
  [P in RunPurpose]: RunKinds[P] extends { steps: readonly unknown[] }
    ? P
    : never;
}[RunPurpose];
export const STEP_RUN_PURPOSES = purposesWhere<StepRunPurpose>((kind) =>
  Boolean(kind.steps),
);
export const isStepRunPurpose = (purpose: string): purpose is StepRunPurpose =>
  STEP_RUN_PURPOSES.some((candidate) => candidate === purpose);

/** The step keys a kind declares, for the server's per-step drivers. */
export type RunStepKey<P extends StepRunPurpose> =
  RunKinds[P]["steps"][number]["key"];
export type RunStepDeclarationOf<P extends StepRunPurpose> =
  RunKinds[P]["steps"][number];

/** Kinds executed through the Run execution runtime. */
export type ExecutedRunPurpose = {
  [P in RunPurpose]: RunKinds[P] extends { execution: string } ? P : never;
}[RunPurpose];
export const EXECUTED_RUN_PURPOSES = purposesWhere<ExecutedRunPurpose>((kind) =>
  Boolean(kind.execution),
);
export const isExecutedRunPurpose = (
  purpose: string,
): purpose is ExecutedRunPurpose =>
  EXECUTED_RUN_PURPOSES.some((candidate) => candidate === purpose);

export const FUNDING_RECOVERABLE_PURPOSES = purposesWhere((kind) =>
  Boolean(kind.fundingRecoverable),
);

export const VISIBLE_RUN_PURPOSES = purposesWhere((kind) => !kind.routine);

/**
 * Kinds whose stopped Runs ask a member for something. System kinds (AI
 * refresh passes, grouped background calls) retry on their own and surface
 * through AI work, so a backlog of them never reads as household attention.
 */
export const ATTENTION_RUN_PURPOSES = purposesWhere(
  (kind) => !kind.routine && kind.trigger !== "system",
);

/** Kinds whose AI evaluations name the Run as their owner (`AiEvaluation.runId`). */
export const OWNED_AI_WORK_PURPOSES = purposesWhere(
  (kind) => kind.aiWork === "owned",
);

export const runStepDeclaration = (
  purpose: string,
  key: string,
): RunStepDeclaration | undefined =>
  isStepRunPurpose(purpose)
    ? // SAFETY: every manifest step satisfies `RunStepDeclaration`; widening drops only literal keys.
      (RUN_KINDS[purpose].steps as readonly RunStepDeclaration[]).find(
        (step) => step.key === key,
      )
    : undefined;

/** Report presentation only; agent execution and discovery purposes are separate capabilities. */
export const IMPORT_REPORT_RUN_PURPOSES = purposesWhere((kind) =>
  Boolean(kind.importReport),
);
export const hasImportRunReports = (purpose: RunPurpose): boolean =>
  IMPORT_REPORT_RUN_PURPOSES.includes(purpose);

export const imageProcessingJobKind = z.enum([
  "subject_lift",
  "describe_image",
  "identify_image",
]);
export type ImageProcessingJobKind = z.infer<typeof imageProcessingJobKind>;

export const imageProcessingJobState = z.enum([
  "pending",
  "waiting_for_device",
  "leased",
  "ready",
  "skipped",
  "failed",
]);
export type ImageProcessingJobState = z.infer<typeof imageProcessingJobState>;

/** Read-only job actionability; cloud satisfaction never becomes a stored outcome. */
export const activityKind = z.enum([
  ...runPurpose.options,
  ...imageProcessingJobKind.options,
]);
export type ActivityKind = z.infer<typeof activityKind>;

/** The label of each run purpose; `runWorkLabel` names one run's actual work. */
// SAFETY: one entry per manifest purpose, each its own declared label.
export const RUN_PURPOSE_LABEL = Object.fromEntries(
  purposes.map((purpose) => [purpose, RUN_KINDS[purpose].label]),
) as { [P in RunPurpose]: RunKinds[P]["label"] };

/** The Runs list's name for each kind of work, for rows and the kind filter. */
export const ACTIVITY_KIND_LABEL = {
  ...RUN_PURPOSE_LABEL,
  subject_lift: "Subject lift",
  describe_image: "Image description",
  identify_image: "Image identification",
} as const satisfies Record<ActivityKind, string>;

export const runTargetState = z.enum([
  "pending",
  "prepared",
  "completed",
  "skipped",
  "unresolved",
  "needs_evidence",
  "unavailable",
]);
export type RunTargetState = z.infer<typeof runTargetState>;

/** Declared target presentation for every client. */
export const runTargetStateOptions = [
  { value: "pending", label: "Pending", stage: "waiting" },
  { value: "prepared", label: "Prepared", stage: "working" },
  { value: "completed", label: "Completed", stage: "done" },
  { value: "skipped", label: "Skipped", stage: "ended" },
  { value: "unresolved", label: "Unresolved", stage: "needs_you" },
  { value: "needs_evidence", label: "Needs evidence", stage: "waiting" },
  { value: "unavailable", label: "Unavailable", stage: "stuck" },
] as const;
export const imageProcessingJobStateOptions = [
  { value: "pending", label: "Queued", stage: "waiting" },
  {
    value: "waiting_for_device",
    label: "Waiting for Apple device",
    stage: "waiting",
  },
  { value: "leased", label: "Processing", stage: "working" },
  { value: "ready", label: "Done", stage: "done" },
  { value: "skipped", label: "Skipped", stage: "ended" },
  { value: "failed", label: "Needs attention", stage: "stuck" },
] as const;
