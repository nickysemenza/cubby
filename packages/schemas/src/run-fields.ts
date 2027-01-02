export type WorkClass = "routine" | "immediate";
import type { RunWorkSamples } from "./run-work-progress";
import {
  type AiRefreshRunInput,
  aiRefreshActivation,
  aiRefreshProgress,
  aiRefreshRunInput,
} from "./ai-evaluation";
import type { MailReclassificationCheckpoint } from "./email-actions.js";
import type { ProductCaptureInput } from "./product-capture-research";
import { z } from "zod";
import { entityIdSchema, sha256HexSchema } from "./identifier-fields";
import {
  ATTENTION_RUN_PURPOSES,
  RUN_KINDS,
  RUN_PURPOSE_LABEL,
  runPurpose,
} from "./activity-fields";
export {
  FUNDING_RECOVERABLE_PURPOSES,
  EXECUTED_RUN_PURPOSES,
  isExecutedRunPurpose,
  isStepRunPurpose,
  OWNED_AI_WORK_PURPOSES,
  RUN_KINDS,
  runStepDeclaration,
  STEP_RUN_PURPOSES,
  VISIBLE_RUN_PURPOSES,
  type ExecutedRunPurpose,
  type RunKindDeclaration,
  type RunStepDeclaration,
  type RunStepDeclarationOf,
  type RunStepInputMode,
  type RunStepKey,
  type StepRunPurpose,
} from "./activity-fields";
export {
  RUN_PURPOSE_LABEL,
  runPurpose,
  hasImportRunReports,
} from "./activity-fields";
export type { RunPurpose } from "./activity-fields";
import type { BrowserEvidenceRunInput } from "./browser-evidence.js";
import type { PurchaseRepairRunInput } from "./browser-repair.js";
import type { PhotoInventoryRunInput } from "./photo-run-input.js";
import { plainDate } from "./base-entity.js";
import { syncActivityBucket } from "./sync-activity";
import { financialTransactionNonZeroAmount } from "./financial-transaction-fields.js";
import {
  EMAIL_RECLASSIFY_LIMIT,
  MAIL_HISTORY_FALLBACK_LIMIT,
  mailboxDiscoveryInput,
  mailboxDiscoveryProgress,
} from "./mailbox-research.js";

/**
 * Cycle-safe enums for the `run` declaration. `purchase-import.ts`
 * re-exports them so existing consumers keep their import paths.
 */
export const runTrigger = z.enum([
  "foreground",
  "discovery",
  "manual",
  "backfill",
  // Scheduled work nobody started: the daily cron and app-open catch-up. A
  // completed one that found nothing is `routine` and hidden by default.
  "scheduled",
  // A short-lived run that only groups AI work: created already `completed`,
  // and never blocks ledger-party delete/merge.
  "ephemeral",
]);
const MEMBER_FACING_PURPOSES = new Set<string>(ATTENTION_RUN_PURPOSES);
/**
 * A Run a member or their agent started; its transitions ring open tabs. Only
 * member-facing kinds qualify: `ensureRun` defaults every unscheduled Run's
 * cause to `member_request`, including grouped AI and background work.
 */
export const isMemberStartedRun = (run: {
  purpose: string;
  trigger: string;
  cause?: string | null;
}) =>
  MEMBER_FACING_PURPOSES.has(run.purpose) && runWorkClass(run) === "immediate";

export const runStatus = z.enum([
  "running",
  "paused",
  "paused_auth",
  "paused_offline",
  "needs_review",
  "completed",
  "cancelled",
  "failed",
  "dispatch_failed",
]);
/**
 * The status a Run reads as: its stored status, except that a Run stopped for
 * review or failed whose open work moved to a retry successor reads
 * `retried`, and a funding stop reads `waiting_for_funding`.
 */
export const runDisplayStatus = z.enum([
  ...runStatus.options,
  "retried",
  "waiting_for_funding",
]);
type RunDisplayStatus = z.infer<typeof runDisplayStatus>;
const RUN_STATUS_LABEL = {
  running: "Running",
  paused: "Paused",
  paused_auth: "Agent authorization needed",
  paused_offline: "Paused offline",
  needs_review: "Needs review",
  completed: "Completed",
  cancelled: "Cancelled",
  failed: "Failed",
  dispatch_failed: "Dispatch failed",
  retried: "Retried",
  waiting_for_funding: "Waiting for funding",
} as const satisfies Record<RunDisplayStatus, string>;
export function runStatusLabel(status: string): string {
  const parsed = runDisplayStatus.safeParse(status);
  return parsed.success
    ? RUN_STATUS_LABEL[parsed.data]
    : status
        .replaceAll("_", " ")
        .replace(/^./u, (letter) => letter.toUpperCase());
}
export const runTargetEntityKind = z.enum([
  "purchase",
  "product",
  "image",
  "run",
]);
/** Permanent retirement prevents disposed coordinator history from being recreated. */
export const runRetirementReason = z.enum(["unrelated_source", "settled"]);
/**
 * Unrelated-source retirement erased the Run's input, progress and targets
 * with the Email they named; `settled` only disposed the coordinator, so a
 * settled Run keeps its inputs and can still be restarted.
 */
export const runInputsErased = (reason: string | null) =>
  reason === runRetirementReason.enum.unrelated_source;
/** What `run.control` can do to a Run; the report actions and the operation share it. */
export const runControlAction = z.enum([
  "pause",
  "resume",
  "cancel",
  "retry",
  "restart",
  "retry_dispatch",
  "wake_now",
  "retry_failed_slice",
]);
export type RunControlAction = z.infer<typeof runControlAction>;
/** Why a new immutable attempt was admitted; historical lineage remains unknown. */
export const runCause = z.enum([
  "member_request",
  "scheduled",
  "source_discovered",
  "import_completed",
  "evidence_changed",
  "retry",
]);
export type RunCause = z.infer<typeof runCause>;

/** Member requests can run immediately; automatic Runs use the work windows. */
export const runWorkClass = (run: {
  cause?: string | null;
  trigger?: string | null;
}): WorkClass =>
  run.cause === runCause.enum.member_request ||
  run.trigger === runTrigger.enum.manual ||
  run.trigger === runTrigger.enum.foreground
    ? "immediate"
    : "routine";

/**
 * The AI-written summary of a Run that ended: what it did and what is left
 * for a member, the model that wrote it, and when.
 */
export const runAiSummary = z
  .object({
    text: z.string().min(1),
    model: z.string().min(1),
    writtenAt: z.iso.datetime(),
  })
  .meta({ id: "RunAiSummary" });
export type RunAiSummary = z.infer<typeof runAiSummary>;

/** The AiAnalysis feature id a Run summary is written under. */
export const RUN_SUMMARY_FEATURE_ID = "run-summary";

/** The stored summary analysis: the text and the Run end it describes. */
export const runSummaryAnalysis = z.object({
  text: z.string().min(1),
  /** The summarized Run's `endedAt`, as ISO-8601. */
  generation: z.iso.datetime(),
});

/** Bounded acquisition and independent full/scoped mailbox coverage. */
type MailDiscoveryRunInput = z.infer<typeof mailboxDiscoveryInput>;
type MailDiscoveryRunProgress = z.infer<typeof mailboxDiscoveryProgress>;
/**
 * Admission freezes at most 50 targets; supporting originals a notice needs
 * append beyond them up to this backstop, so a full batch never strands a
 * notice. The bound only stops a runaway coordinator.
 */
export const MAIL_RUN_ROSTER_LIMIT = 150;
/**
 * What a Mail import can handle, stamped on each Run it admits as its
 * `skillRevision`. Raise it when the importer learns to settle evidence it
 * previously resolved unresolved: an agent-routed gap recorded under an older
 * revision is readmitted once (`importPendingEmails`).
 */
export const MAIL_IMPORT_SKILL_REVISION = "purchase-import@3";
const receiptRepairHandoff = z.object({
  generation: z.uuid(),
  grantId: z.string(),
  candidate: z.string().regex(/^mail_[a-f0-9]{32}$/u),
});
/** Why automatic mail admission chose a source set; omitted from replay key `sourceSet`. */
export const mailResearchSelection = z.enum([
  "new_mail",
  "confirmed_sender",
  "recheck",
  "backlog",
]);
export type MailResearchSelection = z.infer<typeof mailResearchSelection>;
/** Original retained sources; interpreted order identity remains a research decision. */
export const mailResearchRunInput = z.object({
  kind: z.literal("mail_research"),
  sources: z
    .array(
      z.object({
        orderMailId: z.uuid(),
        checksum: sha256HexSchema,
      }),
    )
    .min(1)
    .max(MAIL_RUN_ROSTER_LIMIT),
  /**
   * The evidence revision (sender mapping, accepted order evidence or new
   * retained bytes) this Run attempts. The revision fence reads it from every
   * frozen roster, independently of the replay `clientKey` a release clears.
   */
  evidenceRevision: sha256HexSchema.optional(),
  /** Why automatic admission picked these sources; never included in replay hashing. */
  selection: mailResearchSelection.optional(),
  receiptRepair: receiptRepairHandoff.optional(),
});
type MailResearchRunInput = z.infer<typeof mailResearchRunInput>;
export const productResearchRunInput = z.object({
  kind: z.literal("product_research"),
  instructionRevision: z.number().int().positive(),
  products: z
    .array(
      z.object({
        productId: z.uuid(),
        contextFingerprint: sha256HexSchema,
      }),
    )
    .min(1)
    .max(50),
});
type ProductResearchRunInput = z.infer<typeof productResearchRunInput>;
/** Purchase validation freezes recorded context and optional original-source preference. */
export const purchaseValidationResearchRunInput = z.strictObject({
  kind: z.literal("purchase_validation_research"),
  instructionRevision: z.number().int().positive(),
  purchases: z
    .array(
      z.strictObject({
        purchaseId: z.uuid(),
        manualEvidenceUnavailable: z.boolean().default(false),
        contextFingerprint: sha256HexSchema,
        selectedSource: z
          .strictObject({
            sourceOrderId: z.uuid(),
            checksum: sha256HexSchema,
          })
          .nullable(),
      }),
    )
    .min(1)
    .max(50),
});
type PurchaseValidationResearchRunInput = z.infer<
  typeof purchaseValidationResearchRunInput
>;
/** One saved placement confirmation a mail import run is assigned. */
const orderMailImportOrder = z.object({
  eventId: z.uuid(),
  evidenceChecksum: z.string().min(1),
  orderId: z.string().min(1),
});
type OrderMailImportOrder = z.infer<typeof orderMailImportOrder>;
/**
 * `Run.input` for mail-only imports. The single form (one confirmation) is
 * what every run started before multi-select carries and stays readable; the
 * `orders` form is one run over several selected confirmations of one member
 * and Vendor.
 */
export const orderMailImportRunInput = z.union([
  orderMailImportOrder.extend({ kind: z.literal("order_mail_import") }),
  z.object({
    kind: z.literal("order_mail_import"),
    orders: z.array(orderMailImportOrder).min(1).max(50),
  }),
]);
/** Every confirmation a mail import run was assigned, in claim order. */
export const orderMailImportRunOrders = (
  input: z.infer<typeof orderMailImportRunInput>,
): OrderMailImportOrder[] =>
  "orders" in input
    ? input.orders
    : [
        {
          eventId: input.eventId,
          evidenceChecksum: input.evidenceChecksum,
          orderId: input.orderId,
        },
      ];
/**
 * `Run.input` for an explicit historical backfill: list and import only
 * orders placed within the inclusive range, newest first. It never moves the
 * account's incremental cursor.
 */
export const orderBackfillRunInput = z
  .object({
    kind: z.literal("order_backfill"),
    from: z.iso.date(),
    to: z.iso.date(),
  })
  .refine((range) => range.from <= range.to, {
    message: "Backfill range must start on or before its end",
    path: ["from"],
  });
type OrderBackfillRunInput = z.infer<typeof orderBackfillRunInput>;
/**
 * `Run.input` of a retired browser run over selected charge hunts. Only
 * historical Runs carry it; it stays parseable so their detail still reads.
 */
export const chargeHuntRunInput = z.object({
  kind: z.literal("charge_hunts"),
  huntIds: z.array(z.uuid()).min(1).max(50),
});
const researchDateRange = z.strictObject({
  from: z.iso.date(),
  to: z.iso.date(),
});

const vendorPurchasesObjective = z.strictObject({
  kind: z.literal("vendor_purchases"),
  vendorId: z.uuid(),
  range: researchDateRange.nullable(),
});

/** Host-frozen objectives; source identity is never supplied by the researcher. */
const researchObjective = z.discriminatedUnion("kind", [
  vendorPurchasesObjective,
  z.object({
    kind: z.literal("account_history"),
    vendorAccountId: z.uuid(),
    range: researchDateRange.nullable(),
  }),
  z.strictObject({
    kind: z.literal("charge_hunt"),
    huntId: z.uuid(),
    financialTransactionId: z.uuid(),
    vendorAccountId: z.uuid().nullable(),
    range: z.strictObject({ from: plainDate, to: plainDate }),
    charge: z.strictObject({
      merchant: z.string().nullable(),
      rawDescription: z.string().nullable(),
      amount: financialTransactionNonZeroAmount,
      transactionDate: plainDate.nullable(),
      postedDate: plainDate.nullable(),
    }),
  }),
  z.strictObject({
    kind: z.literal("receipt_hunt"),
    huntId: z.uuid(),
    imageId: z.uuid(),
    checksum: sha256HexSchema,
  }),
]);
export const researchObjectivesRunInput = z.strictObject({
  kind: z.literal("research_objectives"),
  instructionRevision: z.number().int().positive(),
  objectives: z.array(researchObjective).min(1).max(50),
});
type ResearchObjectivesRunInput = z.infer<typeof researchObjectivesRunInput>;

/**
 * What a restart copies from `Run.input`, by public values only: a mail
 * import's order ids, a backfill's range, or how many charges a charge run
 * carries, or a retained mail source count. Source, mail-event and hunt ids
 * are private and never cross it.
 */
const runRestartOrderMailInput = z
  .object({
    kind: z.literal("order_mail_import"),
    orderIds: z.array(z.string()),
  })
  .meta({ id: "RunRestartOrderMailInput" });
const runRestartOrderBackfillInput = z
  .object({
    kind: z.literal("order_backfill"),
    from: z.iso.date(),
    to: z.iso.date(),
  })
  .meta({ id: "RunRestartOrderBackfillInput" });
const runRestartChargeHuntsInput = z
  .object({
    kind: z.literal("charge_hunts"),
    chargeCount: z.number().int().positive(),
  })
  .meta({ id: "RunRestartChargeHuntsInput" });
const runRestartVendorPurchasesInput = vendorPurchasesObjective
  .extend({ vendorId: z.string().min(1) })
  .meta({ id: "RunRestartVendorPurchasesInput" });
const runRestartMailResearchInput = mailResearchRunInput
  .pick({ kind: true })
  .extend({
    sourceCount: z.number().int().min(1).max(MAIL_RUN_ROSTER_LIMIT),
  })
  .meta({ id: "RunRestartMailResearchInput" });
export const runRestartInput = z.discriminatedUnion("kind", [
  runRestartOrderMailInput,
  runRestartOrderBackfillInput,
  runRestartChargeHuntsInput,
  runRestartVendorPurchasesInput,
  runRestartMailResearchInput,
]);
export type RunRestartInput = z.infer<typeof runRestartInput>;
/**
 * A member's Reclassify, extraction-preview rerun, or read-only triage preview
 * of selected Emails in one mailbox.
 */
export const mailReclassifyRunInput = z
  .strictObject({
    kind: z.literal("mail_reclassify"),
    fallback: z.literal(true).optional(),
    retained: z.literal(true).optional(),
    mode: z.enum(["relevance", "preview", "triage_preview"]),
    mailboxId: z.string().min(1),
    emails: z
      .array(
        z.strictObject({
          emailId: entityIdSchema("email"),
          checksum: z.string(),
          messageId: z.string().min(1).optional(),
          answerOnly: z.literal(true).optional(),
        }),
      )
      .min(1)
      .max(MAIL_HISTORY_FALLBACK_LIMIT),
  })
  .refine(
    (input) =>
      input.fallback ||
      input.retained ||
      input.emails.length <= EMAIL_RECLASSIFY_LIMIT,
  );
export type MailReclassifyRunInput = z.infer<typeof mailReclassifyRunInput>;
/** A member's Reclassify Run: classification-tier work that never admits import. */
export const isMailReclassifyRun = (run: { purpose: string; input: unknown }) =>
  (run.purpose === "background" || run.purpose === "mail_reclassify") &&
  mailReclassifyRunInput.safeParse(run.input).success;
export const isAiRefreshMailRun = (run: {
  purpose: string;
  input: unknown;
}) => {
  if (run.purpose !== "ai_refresh") return false;
  const input = aiRefreshRunInput.safeParse(run.input);
  return (
    input.success && Boolean(input.data.mailboxId && input.data.emails?.length)
  );
};
/** Entity and decision fields a field Sweep covers. */
export const sweepFieldTargets = z
  .array(
    z.strictObject({
      entity: z.string().min(1),
      fields: z.array(z.string().min(1)).min(1),
      filters: z.record(z.string(), z.json()).default({}),
    }),
  )
  .max(50);

export const RECONCILIATION_SWEEP_LIMIT = 50;

const reconciliationScopeRef = z.strictObject({
  kind: z.string().min(1),
  key: z.string().min(1),
});

/** The work families a Sweep can cover, each with its own scope. */
const sweepFamilyScope = z.discriminatedUnion("family", [
  z.strictObject({
    family: z.literal("reconciliation"),
    scope: z.union([
      z.strictObject({
        records: z
          .array(
            z.strictObject({
              entity: z.string().min(1),
              id: z.string().min(1),
            }),
          )
          .min(1)
          .max(RECONCILIATION_SWEEP_LIMIT),
      }),
      // An active Run admitted with resolved scopes can finish its selection.
      z.strictObject({ scopes: z.array(reconciliationScopeRef).min(1) }),
    ]),
  }),
  z.strictObject({
    family: z.literal("field"),
    scope: z
      .strictObject({
        /** Omitted covers every declared decision field. */
        targets: sweepFieldTargets.optional(),
      })
      .default({}),
  }),
]);
export type SweepFamilyScope = z.infer<typeof sweepFamilyScope>;
export const reconciliationSelection = (
  scope: Extract<SweepFamilyScope, { family: "reconciliation" }>["scope"],
) => ("records" in scope ? scope.records : scope.scopes);

export type SweepFamily = SweepFamilyScope["family"];
/**
 * Retained Sweep families parse and display as history. Their scopes are not
 * interpreted and they never plan executable steps.
 */
const retiredSweepFamilyScope = z.discriminatedUnion("family", [
  z.object({
    family: z.literal("statement_transaction"),
    scope: z.record(z.string(), z.json()).default({}),
  }),
  z.object({
    family: z.literal("transfer_pair"),
    scope: z.record(z.string(), z.json()).default({}),
  }),
  z.object({
    family: z.literal("recommendation"),
    scope: z.record(z.string(), z.json()).default({}),
  }),
]);
type RetiredSweepFamilyScope = z.infer<typeof retiredSweepFamilyScope>;
export const RETIRED_SWEEP_FAMILY_LABEL = {
  statement_transaction: "Statements",
  transfer_pair: "Transfer pairs",
  recommendation: "Connections",
} as const satisfies Record<RetiredSweepFamilyScope["family"], string>;
/** A stored Sweep input's family: executable or retired history. */
const storedSweepFamilyScope = z.discriminatedUnion("family", [
  ...sweepFamilyScope.options,
  ...retiredSweepFamilyScope.options,
]);
export type StoredSweepFamilyScope = z.infer<typeof storedSweepFamilyScope>;
export const isExecutableSweepFamily = (
  entry: StoredSweepFamilyScope,
): entry is SweepFamilyScope => entry.family in SWEEP_FAMILY_LABEL;
/** Each Sweep family's plural name, shared by Sweep steps, chips, and dialogs. */
export const SWEEP_FAMILY_LABEL = {
  field: "Fields",
  reconciliation: "Reconciliation",
} as const satisfies Record<SweepFamily, string>;
export const sweepRunInput = z.strictObject({
  kind: z.literal("sweep"),
  families: z.array(storedSweepFamilyScope).min(1).max(4),
});
type SweepRunInput = z.infer<typeof sweepRunInput>;
const maintenanceRunInput = z.strictObject({
  kind: z.literal("maintenance"),
});
type MaintenanceRunInput = z.infer<typeof maintenanceRunInput>;
/** The derived data families a routine refresh pass covers, one per Run. */
const derivedRefreshFamily = z.enum(
  // SAFETY: the declared steps are a non-empty literal list of these keys.
  RUN_KINDS.derived_refresh.steps.map((step) => step.key) as [
    (typeof RUN_KINDS.derived_refresh.steps)[number]["key"],
    ...(typeof RUN_KINDS.derived_refresh.steps)[number]["key"][],
  ],
);
const derivedRefreshRunInput = z.strictObject({
  kind: z.literal("derived_refresh"),
  family: derivedRefreshFamily,
});
type DerivedRefreshRunInput = z.infer<typeof derivedRefreshRunInput>;
/** The routine connection discovery pass, under the AI refresh generation it ran for. */
const connectionDiscoveryRunInput = z.strictObject({
  kind: z.literal("connection_discovery"),
  activation: aiRefreshActivation,
});
type ConnectionDiscoveryRunInput = z.infer<typeof connectionDiscoveryRunInput>;

const shopBackfillUnresolvedSampleSchema = z.object({
  shopOrder: z.string().min(1),
  sellerName: z.string().nullable(),
  reason: z.string().min(1),
});
export type ShopBackfillUnresolvedSample = z.infer<
  typeof shopBackfillUnresolvedSampleSchema
>;

export const shopBackfillSummarySchema = z.object({
  pagesFetched: z.int().nonnegative().default(0),
  nativeOrders: z.int().nonnegative().default(0),
  emailOrders: z.int().nonnegative().default(0),
  standaloneShipments: z.int().nonnegative().default(0),
  upstream429Count: z.int().nonnegative().default(0),
  localDeferralCount: z.int().nonnegative().default(0),
  unresolvedOrders: z.int().nonnegative().default(0),
  unresolvedSamples: z
    .array(shopBackfillUnresolvedSampleSchema)
    .max(10)
    .optional(),
  /** When pages landed; absent on Runs from before it was recorded. */
  activity: z.array(syncActivityBucket).optional(),
  oldestPlacedAt: z.iso.datetime({ offset: true }).nullable().default(null),
  lastPageAt: z.iso.datetime({ offset: true }).nullable().default(null),
});
export type ShopBackfillSummary = z.infer<typeof shopBackfillSummarySchema>;

export const shopSyncScope = z.enum(["all"]);

export const shopSyncInput = z
  .object({
    kind: z.literal("shop_sync"),
    /** `tracking` polls in-progress orders only; `backfill` with `scope: "all"` pages all available history without date bounds; otherwise pages date windows. */
    mode: z.enum(["incremental", "backfill", "tracking"]),
    scope: shopSyncScope.optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.scope === "all") {
      if (value.mode !== "backfill") {
        ctx.addIssue({
          code: "custom",
          path: ["scope"],
          message: 'Shop sync scope "all" is only valid for backfill runs',
        });
      }
      if (value.from !== undefined || value.to !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["from"],
          message: 'Shop sync scope "all" cannot carry date bounds',
        });
      }
      return;
    }
    if (!value.from) {
      ctx.addIssue({
        code: "custom",
        path: ["from"],
        message: "Shop sync requires a start date unless scope is all",
      });
    }
    if (!value.to) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message: "Shop sync requires an end date unless scope is all",
      });
    }
    if (value.from && value.to && value.from > value.to) {
      ctx.addIssue({
        code: "custom",
        path: ["from"],
        message: "Shop sync start date must be on or before end date",
      });
    }
  });
export type ShopSyncInput = z.infer<typeof shopSyncInput>;

export const isFullHistoryShopBackfill = (
  input: Pick<ShopSyncInput, "mode" | "scope">,
): boolean => input.mode === "backfill" && input.scope === "all";
export type RunInput =
  | z.infer<typeof shopSyncInput>
  | SweepRunInput
  | MaintenanceRunInput
  | DerivedRefreshRunInput
  | ConnectionDiscoveryRunInput
  | MailReclassifyRunInput
  | ResearchObjectivesRunInput
  | MailResearchRunInput
  | ProductResearchRunInput
  | PurchaseValidationResearchRunInput
  | MailDiscoveryRunInput
  | z.infer<typeof orderMailImportRunInput>
  | OrderBackfillRunInput
  | z.infer<typeof chargeHuntRunInput>
  | AiRefreshRunInput
  | PhotoInventoryRunInput
  | PurchaseRepairRunInput
  | ProductCaptureInput
  | BrowserEvidenceRunInput;
type ShopSyncRunProgress = {
  attempt: number;
  shopStepSeq?: number;
  waitingUntil?: string;
  shopBackstopAt?: string;
  shopCursor?: Record<string, unknown>;
  shopSummary?: ShopBackfillSummary;
  partialCoverage?: boolean;
  provenCoveredThrough?: string | null;
  skippedDays?: Array<{ day: string; detail: string | null }>;
};

export type RunProgress =
  | MailDiscoveryRunProgress
  | MailReclassificationCheckpoint
  | z.infer<typeof aiRefreshProgress>
  | ShopSyncRunProgress;

/**
 * What one run actually does, for every surface that names it (lists,
 * detail titles, MCP, the Mac, notifications). An `account_sync` run is
 * several kinds of work told apart by its input: mail imports, selected
 * charge searches and history backfills share the purpose with a plain
 * order-history sync, and a vendor-less run with no input only holds a
 * finding about mail from an unknown sender.
 */
export function runWorkLabel(run: {
  purpose: string;
  input: unknown;
  vendorId?: string | null;
}): string {
  const purpose = runPurpose.safeParse(run.purpose);
  if (!purpose.success) return run.purpose;
  if (isMailReclassifyRun(run)) return "Email reclassification";
  if (purpose.data !== "account_sync") return RUN_PURPOSE_LABEL[purpose.data];
  const kind = z.object({ kind: z.string() }).safeParse(run.input);
  switch (kind.success ? kind.data.kind : null) {
    case "research_objectives": {
      const parsed = researchObjectivesRunInput.safeParse(run.input);
      if (!parsed.success) {
        return run.vendorId ? "Order history sync" : "Unknown sender review";
      }
      const { objectives } = parsed.data;
      if (objectives.some((objective) => objective.kind === "receipt_hunt"))
        return "Receipt research";
      if (objectives.some((objective) => objective.kind === "charge_hunt"))
        return "Charge search";
      return objectives.some(
        (objective) => objective.kind === "account_history" && objective.range,
      )
        ? "Order history backfill"
        : "Order history sync";
    }
    case "mail_research":
      return "Email import";
    case "order_mail_import":
      return "Order mail import";
    case "charge_hunts":
      return "Charge search";
    case "order_backfill":
      return "Order history backfill";
    default:
      return run.vendorId ? "Order history sync" : "Unknown sender review";
  }
}

/** Delivery metadata and display state owned by the Run, separate from its checkpoint. */
export const runProgressStamp = z.object({
  generation: z.string().min(1),
  sequence: z.number().int().nonnegative(),
});
export type RunProgressStamp = z.infer<typeof runProgressStamp>;
export const runProgressEvent = runProgressStamp.extend({
  eventId: z.string().min(1),
  phase: z.string().min(1),
  currentItem: z.string().nullable(),
  awaitingApproval: z.boolean(),
  detail: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type RunProgressEvent = z.infer<typeof runProgressEvent>;
/** Live-only sampling metadata; history retains the original small event payload. */
export type RunLiveProgressEvent = RunProgressEvent & { work?: RunWorkSamples };
export type RunProgressHistory = RunProgressEvent[];
export type RunProgressEventIds = string[];

/** Historical target attribution is immutable operation evidence after roster retirement. */
export const runTargetOutcomeReceipt = z.object({
  target: z.object({
    entityKind: z.enum([...runTargetEntityKind.options, "email"]),
    entityId: z.uuid(),
    workKey: z.string(),
    state: z.string(),
    outcome: z.string().nullable(),
    warning: z.string().nullable(),
    diff: z.json().nullable(),
    completedAt: z.iso.datetime().nullable(),
    targetFingerprint: z.string(),
    sourceKind: z.string().nullable().optional(),
    sourceExternalKey: z.string().nullable().optional(),
    vendorAccountId: z.uuid().nullable().optional(),
    evidenceFingerprint: z.string().nullable().optional(),
    position: z.number().int().nullable().optional(),
  }),
});
export type RunTargetOutcomeReceipt = z.infer<typeof runTargetOutcomeReceipt>;
