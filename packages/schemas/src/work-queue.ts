import { gapCause } from "./field-provenance";
import { z } from "zod";

import { incompleteWorkDiagnosticSource } from "./work-diagnostic-facts";

import { plainDate } from "./base-entity";
import { dataCheck, dataQuality, dataException } from "./data-quality";
import { displayImagesField } from "./display-images";
import { shortcodeEntities } from "./generated/entity-roster.gen";
import { entityRoster } from "./generated/entity-roster.gen";
import { projectShortcode, runShortcode } from "./identifier-fields";
import { anyShortcodeSchema } from "./identifier-fields";
import { nonEmptyTuple } from "./identifiers";
import { ledgerPartyRefOut } from "./ledger-party-fields";
import { productResearchActionInput } from "./product-capture-research";
import {
  defineRelationList,
  relationGroupChoice,
  unsupportedGroupChoice,
} from "./relation-list";

/**
 * Who acts on a row: Cubby on its own, an agent session, a household member,
 * or something outside the household (a bank posting window, a paused Run).
 * Each work source declares it; the saved views are its values.
 */
export const workExecutor = z.enum(["automatic", "agent", "human", "external"]);
export type WorkExecutor = z.infer<typeof workExecutor>;

/**
 * What only a member may decide (ADR 0028 §1): merging or deleting a record,
 * booking money on a judgment, moving stock, contradicting what a person
 * recorded, or the member's own authority (a sign-in, a physical errand, a
 * file only they hold). Every work reason declares which one its resolution
 * takes, or null when Cubby or an agent can settle it with a reversible write.
 */
const memberDecision = z.enum([
  "merge",
  "delete",
  "money",
  "stock",
  "contradiction",
  "personal",
]);
export type MemberDecision = z.infer<typeof memberDecision>;

/** Needs you holds member decisions; everything else is the agent backlog. */
export const decisionExecutor = (
  decision: MemberDecision | null,
): Extract<WorkExecutor, "human" | "agent"> =>
  decision === null ? "agent" : "human";

/** The kind of work a source contributes; Group by Family sections by it. */
const workFamily = z.enum([
  "research",
  "email",
  "reconciliation",
  "execution",
  "account",
  "problem",
]);
export type WorkFamily = z.infer<typeof workFamily>;

const humanLabels = {
  automatic: "Automatic",
  agent: "Agent",
  human: "Review",
  external: "Waiting",
  research: "Research",
  email: "Email",
  reconciliation: "Reconciliation",
  execution: "Execution",
  account: "Account",
  problem: "Problem",
} as const satisfies Record<WorkExecutor | WorkFamily, string>;

const optionsOf = <const T extends readonly (keyof typeof humanLabels)[]>(
  values: T,
) => values.map((value) => ({ value, label: humanLabels[value] }));
const workExecutorOptions = optionsOf(workExecutor.options);
const workFamilyOptions = optionsOf(workFamily.options);
/** A row's record type; a Problems diagnostic count has none. */
const workRecordTypeOptions = shortcodeEntities.map((value) => ({
  value,
  label: entityRoster[value].singular,
}));

/**
 * A remediation a source declares for its rows (`item`) or for its whole
 * reason group (`group`). `canonical-query` re-runs the source's query for
 * its ids; `global-backfill` is broader than the group; `guided-flow` opens
 * the owning domain's dialog.
 */
const workAction = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  scope: z.enum(["item", "group"]),
  target: z.enum(["item", "canonical-query", "global-backfill", "guided-flow"]),
  destructive: z.boolean().optional(),
});
export type WorkAction = z.infer<typeof workAction>;

/** Actions a work source declares outside Problems, whose ids are namespaced
 * by `problemActionId`; the web fills one handler for each. */
const workSourceActionIds = ["open-list", "review-order-lines"] as const;
export type WorkSourceActionId = (typeof workSourceActionIds)[number];

/** Where a row opens; route paths are client knowledge. */
const workLink = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("record") }),
  /** Filters the queue to the row's reason group (a diagnostic count). */
  z.object({ kind: z.literal("reason") }),
]);
export type WorkLink = z.infer<typeof workLink>;

/** Saved views whose rows state their own data-quality gaps; the view's
 * `dataGaps` filter is the set of checks such a row can carry. */
export const workQueueGapViews = [
  { entity: "product", family: "research", view: "research-queue" },
  { entity: "vendor", family: "research", view: "research-queue" },
  { entity: "purchase", family: "research", view: "research-queue" },
  { entity: "expense", family: "research", view: "research-queue" },
  { entity: "email", family: "email", view: "pipeline-worklist" },
] as const satisfies readonly {
  entity: (typeof shortcodeEntities)[number];
  family: WorkFamily;
  view: string;
}[];

const workQueueGapSchema = z.object({
  check: dataCheck,
  message: z.string().min(1),
});

const workQueueRowSchema = z
  .object({
    key: z.string().min(1),
    entity: z.enum(shortcodeEntities).nullable(),
    id: anyShortcodeSchema(nonEmptyTuple(shortcodeEntities)).nullable(),
    name: z.string(),
    family: workFamily,
    executor: workExecutor,
    /** Plain text; a gap row's is its gap messages as sentences. */
    reason: z.string(),
    cause: gapCause.nullable().optional(),
    /** Any-of memberships: data checks, problem keys, or a source's keys. */
    reasonKeys: z.array(z.string().min(1)),
    /** The members who can act; shared work lists every member. Empty is
     * unresolved routing. */
    owners: z.array(ledgerPartyRefOut),
    shared: z.boolean(),
    /** The saved view's checks this record currently fails. */
    gaps: z.array(workQueueGapSchema),
    /** Only the checks this source is authorized to explain. No free-form notes. */
    assessments: z
      .array(
        z.object({
          check: dataCheck,
          state: z.enum([
            "passed",
            "confirmed_absent",
            "not_applicable",
            "excepted",
            "waiting",
            "unresolved",
            "unknown",
          ]),
          reason: dataException.shape.reason.optional(),
          recordedAt: z.iso.datetime().optional(),
        }),
      )
      .optional(),
    dataQuality: dataQuality
      .pick({
        status: true,
        score: true,
        passed: true,
        missing: true,
        exempt: true,
        gaps: true,
      })
      .nullable(),
    /** The record's own money (a Purchase's SUM(Expense.cost)); null when
     * it has none. */
    amount: z.number().nullable(),
    /** The record's own calendar day, never when it entered the queue. */
    date: plainDate.nullable(),
    link: workLink,
    actions: z.array(workAction),
    /** Resolved thumbnails on household reads; empty on member reads. */
    displayImages: displayImagesField,
  })
  .refine((row) => (row.entity === null) === (row.id === null), {
    message: "A work row names both a record type and its id, or neither.",
  });

/**
 * The household queue: filters, sorts, Group by choices and saved views over
 * the work sources' union. Missing facts and Problems are the `research` and
 * `problem` families' views.
 */
export const workQueueList = defineRelationList({
  filters: [
    {
      columnId: "entity",
      label: "Type",
      kind: "multiselect",
      options: workRecordTypeOptions,
      nullable: { label: "type" },
    },
    {
      columnId: "owner",
      label: "Owner",
      kind: "multiselect",
      column: "owner_codes",
      array: true,
      reference: "ledgerParty",
      currentMember: true,
      nullable: { label: "owner" },
    },
    {
      columnId: "family",
      label: "Family",
      kind: "multiselect",
      options: workFamilyOptions,
    },
    {
      columnId: "executor",
      label: "Executor",
      kind: "multiselect",
      options: workExecutorOptions,
    },
    {
      columnId: "reason",
      label: "Reason",
      kind: "multiselect",
      column: "reason_keys",
      array: true,
    },
  ],
  sorts: [
    { key: "executor", label: "Executor" },
    { key: "name", label: "Name" },
    { key: "entity", label: "Type" },
    { key: "family", label: "Family" },
    { key: "owner", label: "Owner", column: "owner_label" },
    { key: "amount", label: "Amount" },
    { key: "date", label: "Date" },
  ],
  defaultSort: { orderBy: "executor", direction: "asc" },
  grouping: [
    relationGroupChoice({
      key: "recordType",
      label: "Type",
      icon: "kind",
      column: "entity",
      noValueLabel: "Problem",
      filter: { columnId: "entity", noValue: true },
      options: workRecordTypeOptions,
    }),
    relationGroupChoice({
      key: "owner",
      label: "Owner",
      icon: "person",
      column: "owner_key",
      noValueLabel: "Unresolved",
      filter: null,
    }),
    relationGroupChoice({
      key: "family",
      label: "Family",
      icon: "work",
      filter: { columnId: "family", noValue: false },
      options: workFamilyOptions,
    }),
    relationGroupChoice({
      key: "executor",
      label: "Executor",
      icon: "agent",
      filter: { columnId: "executor", noValue: false },
      options: workExecutorOptions,
    }),
    relationGroupChoice({
      key: "reason",
      label: "Reason",
      icon: "info",
      column: "primary_reason",
      filter: { columnId: "reason", noValue: false },
    }),
    unsupportedGroupChoice({
      key: "date",
      label: "Date",
      icon: "date",
      section: "dates",
      reason:
        "Work dates belong to different record types; sort by Date instead.",
    }),
    unsupportedGroupChoice({
      key: "amount",
      label: "Amount",
      icon: "money",
      reason: "Amounts have no sections; sort by Amount instead.",
    }),
  ],
  views: [
    {
      key: "automatic",
      label: "Automatic",
      filters: { executor: "automatic" },
    },
    {
      key: "research",
      label: "Missing facts",
      filters: { family: "research" },
    },
    { key: "human", label: "Review", filters: { executor: "human" } },
    { key: "external", label: "Waiting", filters: { executor: "external" } },
    { key: "problems", label: "Problems", filters: { family: "problem" } },
  ],
  pageSize: { default: 25, max: 100 },
});

export const workQueueInput = workQueueList.input.extend({
  /** Zero requests full-population Reason × Type counts without record hydration. */
  pageSize: z
    .number()
    .int()
    .min(0)
    .max(workQueueList.pageSize.max)
    .default(workQueueList.pageSize.default)
    .describe(
      "Items per page; 0 returns full-filter Reason × Type counts without record rows.",
    ),
});
export type WorkQueueInput = z.input<typeof workQueueInput>;

export const workResearchInput = z.strictObject({
  view: z.enum(["open", "history"]).default("open"),
  entity: z.enum(shortcodeEntities).optional(),
  query: z.string().trim().max(200).optional(),
  pageIndex: z.int().min(0).max(100_000).default(0),
  pageSize: z.int().min(1).max(100).default(25),
});

const researchReason = z.object({
  message: z.string(),
  code: z.string(),
});

const workResearchRow = z.object({
  entity: z.enum(shortcodeEntities),
  id: anyShortcodeSchema(nonEmptyTuple(shortcodeEntities)),
  name: z.string(),
  score: z.int().min(0).max(100).nullable(),
  status: z.enum(["open", "running", "waiting", "needs_member", "resolved"]),
  automatic: z.enum([
    "eligible",
    "in_progress",
    "waiting",
    "member",
    "unassessed",
    "unavailable",
  ]),
  reason: researchReason,
  moreCount: z.int().nonnegative(),
  nextStep: z.string(),
  gaps: z.array(researchReason.extend({ executor: workExecutor })),
  attempts: z.array(
    z.object({
      runId: runShortcode,
      status: z.string(),
      at: z.iso.datetime(),
      reason: researchReason.nullable(),
    }),
  ),
  /** Additional attempts exist beyond the rows shown. */
  moreAttempts: z.literal(true).optional(),
  evidence: z.array(
    z.object({
      label: z.string(),
      host: z.string(),
      url: z.url({ protocol: /^https$/u }),
    }),
  ),
  handoff: z
    .object({
      host: z.string(),
      accountId: z.string(),
      accountLabel: z.string(),
      deviceId: z.uuid(),
      deviceLabel: z.string(),
    })
    .nullable(),
  actions: z.array(
    z.object({
      id: productResearchActionInput.shape.action,
      label: z.string(),
      runId: runShortcode,
    }),
  ),
});

export const workResearchOutput = z.object({
  items: z.array(workResearchRow),
  totalCount: z.int().nonnegative(),
});

export type WorkResearchInput = z.output<typeof workResearchInput>;
export type WorkResearchRow = z.output<typeof workResearchRow>;
export type WorkResearchOutput = z.output<typeof workResearchOutput>;

const workCauseKey = z.string().min(1).max(512);
const workCauseOrder = z.enum(["valuable", "oldest", "newest"]);
const workCausePartialReason = z.enum([
  "time_budget",
  "statement_budget",
  "incomplete_sources",
]);
export const workCause = z.object({
  key: workCauseKey,
  source: z.string(),
  reconciler: gapCause.shape.reconciler.nullable(),
  gapKind: gapCause.shape.gapKind.nullable(),
  workClass: gapCause.shape.workClass,
  label: z.string(),
  count: z.number().int().nonnegative().nullable(),
  partialReason: workCausePartialReason.optional(),
});

export const workCauseQueueInput = workQueueInput
  .omit({
    pageIndex: true,
    pageSize: true,
    sort: true,
    group: true,
  })
  .extend({
    cause: workCauseKey.optional(),
    order: workCauseOrder.default("valuable"),
    limit: z.number().int().min(1).max(100).default(25),
    cursor: z.string().max(2048).optional(),
  });

const count = z.number().int().nonnegative();
const workInputCoverage = z.object({
  /** Projects still awaiting publication. */
  incompleteProjectIds: z.array(projectShortcode).optional(),
  /** Missing or stale diagnostic publications. */
  incompleteDiagnosticSources: z
    .array(incompleteWorkDiagnosticSource)
    .max(64)
    .optional(),
  /** Incomplete inputs; null count means a global warning of unknown extent. */
  incompleteSources: z
    .array(
      z.object({
        source: z.string().min(1),
        label: z.string().min(1),
        count: count.nullable(),
        message: z.string().min(1),
      }),
    )
    .optional(),
});

export const workQueueOutSchema = z.object({
  items: z.array(workQueueRowSchema),
  meta: workInputCoverage,
});

/** One record's rows of the same projection, for its detail strip. */
export const workQueueRecordInput = z.object({
  id: anyShortcodeSchema(nonEmptyTuple([...shortcodeEntities])),
});

const canonicalWorkKey = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u);
const cubbyRecordPath = z.string().regex(/^\/(?!\/)[^\s?#]+$/u);

/** Scoped open Work check read for one record; no names, free-form text, unrelated ids or raw URLs. */
export const workRecordChecksInput = z.strictObject({
  id: anyShortcodeSchema(nonEmptyTuple([...shortcodeEntities])),
});

export const workRecordChecksOutput = z.strictObject({
  entity: z.enum(shortcodeEntities),
  id: anyShortcodeSchema(nonEmptyTuple([...shortcodeEntities])),
  href: cubbyRecordPath.nullable(),
  checks: z.array(canonicalWorkKey),
  counts: z.strictObject({
    checks: count,
    rows: count,
    byExecutor: z.strictObject({
      automatic: count,
      agent: count,
      human: count,
      external: count,
    }),
  }),
  coverage: z.strictObject({
    complete: z.boolean(),
    incompleteProjectCount: count,
    incompleteDiagnosticSources: z.array(
      z.strictObject({
        key: canonicalWorkKey,
        state: z.enum(["stale", "unavailable"]),
        pending: z.boolean(),
      }),
    ),
    incompleteSources: z.array(
      z.strictObject({
        source: canonicalWorkKey,
        count: count.nullable(),
      }),
    ),
  }),
});
export type WorkRecordChecksOutput = z.infer<typeof workRecordChecksOutput>;

const workCauseReadStatus = z.object({
  partialReason: z.enum(["time_budget", "incomplete_sources"]).optional(),
  coverage: workInputCoverage,
  totalCount: count
    .optional()
    .describe("Sum of overlapping cause counts. Omitted on partial reads."),
});

export const workCauseQueueOutput = workCauseReadStatus.extend({
  causes: z.array(
    workCause.extend({
      types: z.array(
        z.object({ entity: z.enum(shortcodeEntities).nullable(), count }),
      ),
      actions: z.array(workAction),
    }),
  ),
  items: z.array(workQueueRowSchema),
  nextCursor: z.string().nullable(),
});
export type WorkCauseQueueInput = z.input<typeof workCauseQueueInput>;
export type WorkCauseQueueOutput = z.infer<typeof workCauseQueueOutput>;

export type WorkQueueRow = z.infer<typeof workQueueRowSchema>;
export type WorkQueueGap = z.infer<typeof workQueueGapSchema>;
export type WorkQueueOut = z.infer<typeof workQueueOutSchema>;
