import { targetOutcomeSummary } from "@cubby/schemas/activity";
import type { AiRunUsage } from "@cubby/schemas/ai";
import type { AuditJsonValue, AuditLogListOut } from "@cubby/schemas/audit";
import type {
  ReportChoice,
  ReportCommand,
  ReportBlock,
} from "@cubby/schemas/entity-report";
import {
  countRunTargets,
  runTargetState,
} from "@cubby/schemas/purchase-import";
import type { RunCommand } from "@cubby/schemas/run-commands";
import { runStepDeclaration } from "@cubby/schemas/run-fields";
import { formatRunWorkPhaseEstimate } from "@cubby/schemas/run-work-progress";
import { TRADE_LABELS, tradeValues } from "@cubby/schemas/task-fields";
import { AI_USAGE_TRANSPORT_LABELS } from "@cubby/schemas/telemetry";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { sentenceCase } from "@cubby/schemas/values/text-case";

import { operationCommandRequest } from "~/contracts/define";
import { PRODUCT_IDENTITY_REVIEW_REASON } from "~/domains/product/server/repo/identity-review-reason";
import { purchaseImportContract } from "~/domains/purchase-import/purchase-import.contract";
import { runContract } from "~/domains/run/run.contract";
import type { RunDetail, RunLogEntry } from "~/domains/run/run.contract";
import { findingHasExpired } from "~/domains/run/server/repo/import-review-expiry";
import { runHasCapability } from "~/domains/run/server/repo/purpose-policy-rules";
import type {
  RunLiveProgress,
  RunStepReportRow,
} from "~/domains/run/server/repo/run-report-types";
import {
  humanizeRunLogEvent,
  humanizeRunLogSource,
} from "~/domains/run/server/repo/run-work-presentation";
import { sanitizeRunErrorText } from "~/domains/run/server/run-phrases";
import { formatCalendarDay, formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatAiCost, formatAiCostSubtotal } from "~/lib/number-format";
import {
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";
import { runPlanBlocks } from "~/lib/run-plan";
import {
  phaseLabel,
  runRowState,
} from "~/server/generic/entity-report/repo/record-items";

/**
 * The Run detail's report blocks: progress, findings, transcript, log, AI usage and
 * changes, composed once for web and native. Every sentence, empty-state line, visibility rule
 * and action below is written here; a client lays the blocks out. A report that does not apply
 * to the run (the other progress variant, targets a run never had) is no blocks, so the client
 * hides its section. The builders are pure over declared dependency results.
 */

type Block<Kind extends ReportBlock["kind"]> = Extract<
  ReportBlock,
  { kind: Kind }
>;
type Row = Block<"records">["rows"][number];
type Tone = NonNullable<NonNullable<Row["badges"]>[number]["tone"]>;
type Line = NonNullable<Row["lines"]>[number];

/** What a run builder says about one record row; `row` lays it out as the shared row shape. */
interface RowFields {
  state?: Row["state"];
  title?: string | undefined;
  body?: string | undefined;
  trailing?: string | undefined;
  at?: string | undefined;
  badges?: Array<{ label: string; tone?: Tone | undefined }>;
  lines?: Line[];
  ref?: { entity: string; id: string } | undefined;
  detail?: { label: string; text: string } | undefined;
  actions?: ReportCommand[];
  externalLink?: Row["externalLink"];
}

const LIVE_STATUSES: ReadonlySet<string> = new Set(ACTIVE_RUN_STATUSES);

/** A Run that still has an active workflow or can resume from a pause. */
export const isLiveRunStatus = (status: string): boolean =>
  LIVE_STATUSES.has(status);

const toneForState = (state: string): Tone | undefined => {
  if (state === "completed") return "positive";
  if (state === "failed" || state === "cancelled" || state === "aborted")
    return "destructive";
  if (state.startsWith("paused")) return "warning";
  return undefined;
};

/**
 * A status with a settled meaning is the row's state, so a failed phase reads as one and its
 * detail wraps in full instead of clipping (a ledger clips only quiet rows).
 */
const statusState = (status: string, label = phaseLabel(status)) => {
  const kind = runRowState(status);
  return kind ? { kind, label } : undefined;
};

const line = (text: string, tone?: Tone): Line =>
  tone ? { text, tone } : { text };

const badge = (label: string, tone?: Tone) =>
  tone ? { label, tone } : { label };

/** A record row of the shared `records` block; `id` is its stable key. */
const row = (id: string, fields: RowFields = {}): Row => ({
  entity: fields.ref?.entity ?? null,
  id: fields.ref?.id ?? null,
  title: fields.title ?? "",
  trailing: fields.trailing ?? null,
  key: id,
  at: fields.at,
  ...(fields.state ? { state: fields.state } : {}),
  badges: fields.badges ?? [],
  // The body's first line is the row's result; the rest is evidence.
  lines: [
    ...(fields.body ?? "")
      .split("\n")
      .filter((text) => text !== "")
      .map((text, index) => line(text, index === 0 ? undefined : "muted")),
    ...(fields.lines ?? []),
  ],
  detail: fields.detail,
  commands: fields.actions ?? [],
  externalLink: fields.externalLink,
});

/** `empty` is the copy for no rows; an empty string hides the block. */
const records = (
  rows: Row[],
  fields: {
    title?: string;
    empty?: string;
    presentation?: Block<"records">["presentation"];
  } = {},
): Block<"records"> => ({
  kind: "records",
  title: fields.title,
  rows,
  empty: fields.empty ?? "",
  presentation: fields.presentation,
});

const counts = (
  figures: ReadonlyArray<
    readonly [label: string, value: number, icon: CrossPlatformIconName]
  >,
): Block<"stats"> => ({
  kind: "stats",
  figures: figures.map(([label, value, icon]) => ({
    label,
    value,
    format: "count" as const,
    icon,
  })),
});

const note = (text: string, tone?: Tone, strong?: boolean): Block<"note"> => ({
  kind: "note",
  text,
  tone,
  strong,
});

const minutesSeconds = (seconds: number) =>
  `${Math.floor(seconds / 60)}m ${seconds % 60}s`;

const memberName = (member: RunDetail["actor"]) =>
  member.name ?? member.ledgerParty?.name ?? "Household member";

/** What a target says about how the run is going, without its name or source. */
type TargetVerdict = Pick<RunDetail["targets"][number], "state" | "outcome">;
type TargetedRun<Target extends TargetVerdict = TargetVerdict> = Pick<
  RunDetail,
  "purpose"
> & { targets: readonly Target[] };

const targetCounts = (run: TargetedRun) =>
  countRunTargets(
    run.targets.map((target) => runTargetState.parse(target.state)),
  );

const researchOutcomes = new Set([
  "verified",
  "partially_verified",
  "researched_with_gaps",
  "ambiguous",
  "temporarily_blocked",
  "no_source_found",
  "unrelated",
]);

const researchGapStates = new Set<string>([
  "completed",
  "skipped",
  "unresolved",
  "unavailable",
]);

const isResearchRun = (run: TargetedRun) =>
  run.targets.some(
    (target) => target.outcome && researchOutcomes.has(target.outcome),
  ) || run.purpose === "product_enrichment";
const researchCounts = (run: TargetedRun) => ({
  total: run.targets.length,
  verified: run.targets.filter((target) => target.outcome === "verified")
    .length,
  gaps: run.targets.filter(
    (target) =>
      target.outcome !== "verified" && researchGapStates.has(target.state),
  ).length,
  pending: run.targets.filter(
    (target) =>
      target.state === "pending" ||
      target.state === "prepared" ||
      target.state === "needs_evidence",
  ).length,
});
const researchSummary = (run: TargetedRun) => {
  const tally = researchCounts(run);
  return [
    `${tally.verified}/${tally.total} verified`,
    tally.gaps ? `${tally.gaps} with gaps` : null,
    tally.pending ? `${tally.pending} to go` : null,
  ]
    .filter(Boolean)
    .join(" · ");
};
const targetBadge = (target: TargetVerdict, research: boolean) =>
  target.outcome && researchOutcomes.has(target.outcome)
    ? badge(
        phaseLabel(target.outcome),
        target.outcome === "verified" ? "positive" : "warning",
      )
    : research
      ? badge(
          phaseLabel(target.outcome ?? target.state),
          researchGapStates.has(target.state) ? "warning" : undefined,
        )
      : badge(target.state, toneForState(target.state));

/** Counts in the unit the run works in: Products for enrichment, orders otherwise. */
export const importStatsBlocks = (
  run: TargetedRun &
    Pick<RunDetail, "ordersSeen" | "imported" | "updated" | "skipped">,
): ReportBlock[] => {
  if (!isResearchRun(run))
    return [
      counts([
        ["Orders seen", run.ordersSeen, "shopOrder"],
        ["Imported", run.imported, "fileImport"],
        ["Updated", run.updated, "update"],
        ["Skipped", run.skipped, "excluded"],
      ]),
    ];
  const tally = researchCounts(run);
  return [
    counts([
      ["Targets", tally.total, "target"],
      ["Verified", tally.verified, "verified"],
      ["With gaps", tally.gaps, "warning"],
      ["To go", tally.pending, "pending"],
    ]),
  ];
};

export function importProgressBlocks(
  run: Pick<
    RunDetail,
    "progress" | "latestProgress" | "controllingMembers" | "controlHistory"
  >,
): ReportBlock[] {
  const latest = run.latestProgress;
  const blocks: ReportBlock[] = [
    note(
      latest
        ? `${latest.phase}${latest.detail ? ` · ${latest.detail}` : ""}`
        : "No progress updates have been recorded.",
    ),
  ];
  if (run.controllingMembers.length)
    blocks.push(
      note(
        `Controlled by ${run.controllingMembers.map(memberName).join(", ")}.`,
      ),
    );
  if (run.controlHistory.length)
    blocks.push(
      records(
        run.controlHistory.map((event) =>
          row(`${event.action}-${event.createdAt}`, {
            title: `${memberName(event)} ${event.action.replaceAll("_", " ")}`,
            at: event.createdAt,
          }),
        ),
        { title: "Control history" },
      ),
    );
  if (run.progress.length)
    blocks.push(
      records(
        [...run.progress].reverse().map((progress) =>
          row(progress.eventId, {
            title: `${progress.phase}${progress.currentItem ? ` · ${progress.currentItem}` : ""}${progress.detail ? ` · ${progress.detail}` : ""}`,
            at: progress.createdAt,
            state: statusState(progress.phase),
          }),
        ),
        { title: "Run progress history", presentation: "timeline" },
      ),
    );
  return blocks;
}

type RunAffectedPurchase = RunDetail["affectedPurchases"][number] & {
  vendorName?: string | null;
  date?: string | null;
  purchaserName?: string | null;
  expenseTotal?: number | null;
  financialReconciliationStatus?:
    | "unknown"
    | "pending"
    | "partly_settled"
    | "match"
    | "mismatch"
    | null;
  financialReconciliationLabel?: string | null;
};

const settlementRowState = (
  status: RunAffectedPurchase["financialReconciliationStatus"],
): NonNullable<Row["state"]>["kind"] | null => {
  switch (status) {
    case "match":
      return "done";
    case "pending":
    case "partly_settled":
      return "running";
    case "mismatch":
      return "warning";
    case "unknown":
      return "not_reached";
    default:
      return null;
  }
};

export const importPurchasesBlocks = (run: {
  affectedPurchases: readonly RunAffectedPurchase[];
}): ReportBlock[] => [
  {
    kind: "table",
    columns: ["Purchase", "Vendor", "Date", "Purchaser", "Spend", "Settlement"],
    rows: run.affectedPurchases.map((purchase) => {
      const settlementState = settlementRowState(
        purchase.financialReconciliationStatus,
      );
      const settlementText = purchase.financialReconciliationLabel ?? "";
      return {
        id: purchase.shortcode,
        ref: { entity: "purchase", id: purchase.shortcode },
        cells: [
          purchase.displayName,
          purchase.vendorName ?? "—",
          purchase.date ? formatCalendarDay(purchase.date, "dateShort") : "—",
          purchase.purchaserName ?? "—",
          purchase.expenseTotal == null
            ? "—"
            : formatCurrency(purchase.expenseTotal),
          settlementText || "—",
        ],
        presentation: {
          "4": { kind: "figure" },
          ...(settlementState && settlementText
            ? { "5": { kind: "status", state: settlementState } }
            : {}),
        },
      };
    }),
    empty: "No purchases were changed by this run.",
  },
];

function findingFix(finding: RunDetail["reportedWork"][number]) {
  const fix = finding.proposedFix;
  const lines: Line[] = [];
  if (fix === null) return { lines, applyConfirm: null };
  const candidate = fix.proposedExtraction.candidate;
  const amount = (value: number | null) =>
    value === null ? "Unknown" : formatCurrency(value);
  if (candidate?.currency === "USD") {
    for (const item of candidate.lines)
      lines.push(line(`Printed · ${item.title} · ${amount(item.amount)}`));
  }
  const review = fix.review;
  if (!review) {
    lines.push(
      line("Review the source-order reconciliation before applying it."),
    );
    return { lines, applyConfirm: null };
  }
  lines.push(
    line(
      `Recorded spend ${amount(review.spend.before)} → ${amount(review.spend.after)}`,
    ),
  );
  for (const expense of review.expenses)
    lines.push(line(`Recorded · ${expense.title} · ${amount(expense.amount)}`));
  if (review.resolution.kind === "replace_lines") {
    for (const change of review.classificationChanges ?? [])
      lines.push(line(change));
    for (const share of review.attributions)
      lines.push(
        line(
          `Proposed line ${share.lineIndex + 1} · ${share.role} · ${share.partyId ?? "Unattributed"} · ${amount(share.amount)}`,
        ),
      );
    for (const payment of review.proposedPayments)
      lines.push(
        line(
          `Printed payment · ${payment.tender ?? "Unknown tender"} · ${amount(payment.amount)}`,
        ),
      );
    for (const allocation of review.allocations)
      lines.push(
        line(
          `Allocated · ${allocation.transactionId} · ${amount(allocation.amount)}`,
        ),
      );
  }
  return {
    lines,
    applyConfirm: "Apply this reviewed source-order reconciliation?",
  };
}

/** Apply (when the fix is reviewable) and dismiss, for a finding still open. */
function findingActions(
  finding: RunDetail["reportedWork"][number],
  applyConfirm: string | null,
): ReportCommand[] {
  if (finding.status !== "open" || !finding.proposedFix) return [];
  const reviewedFingerprint =
    finding.proposedFix.review?.reviewedFingerprint ?? null;
  const apply: ReportCommand[] =
    applyConfirm === null || findingHasExpired(finding.expiresAt)
      ? []
      : [
          {
            id: `${finding.id}:apply`,
            label: "Apply fix",
            prominent: true,
            confirm: applyConfirm,
            request: operationCommandRequest(
              purchaseImportContract,
              "reviewImportEvidence",
              {
                id: finding.id,
                action: "apply",
                reviewedFingerprint: reviewedFingerprint,
              },
            ),
          },
        ];
  return [
    ...apply,
    {
      id: `${finding.id}:dismiss`,
      label: "Keep recorded lines",
      prominent: false,
      confirm: null,
      request: operationCommandRequest(
        purchaseImportContract,
        "reviewImportEvidence",
        {
          id: finding.id,
          action: "dismiss",
          ...(finding.proposedFix.retainedPreparation
            ? {
                reviewedFingerprint:
                  finding.proposedFix.retainedPreparation.evidenceFingerprint,
              }
            : {}),
        },
      ),
    },
  ];
}

export const runFindingBlocks = (
  findings: RunDetail["reportedWork"],
): ReportBlock[] => [
  records(
    findings.map((finding) => {
      const { lines, applyConfirm } =
        finding.status === "open"
          ? findingFix(finding)
          : { lines: [], applyConfirm: null };
      if (finding.probability != null)
        lines.push(
          line(
            `Probability ${formatPercent(finding.probability, { maximumFractionDigits: 0 })}`,
            "muted",
          ),
        );
      if (finding.expiresAt)
        lines.push(
          line(
            `Expires ${formatInstant(finding.expiresAt, "dateShortTime")}`,
            "muted",
          ),
        );
      return row(finding.id, {
        title: finding.kind,
        body: finding.summary,
        ref:
          finding.target?.entity === "run"
            ? undefined
            : (finding.target ?? undefined),
        at: finding.createdAt,
        badges: [badge(finding.status, toneForState(finding.status))],
        lines,
        actions: findingActions(finding, applyConfirm),
      });
    }),
    { empty: "No retained import reviews." },
  ),
];

export const importTargetsBlocks = (
  run: TargetedRun<RunDetail["targets"][number]>,
): ReportBlock[] => {
  if (run.targets.length === 0) return [];
  const research = isResearchRun(run);
  return [
    note(
      (research
        ? researchSummary(run)
        : targetOutcomeSummary(targetCounts(run))) ??
        "The selected source and target are frozen for this run.",
    ),
    records(
      run.targets.map((target) =>
        row(target.id, {
          title:
            target.targetName ?? target.targetShortcode ?? target.targetType,
          badges: [targetBadge(target, research)],
          lines: [
            line(
              `${target.sourceLabel ?? "No source selected"}${target.vendorAccountLabel ? ` · ${target.vendorAccountLabel}` : ""}`,
              "muted",
            ),
            ...(target.outcome
              ? [
                  line(
                    `Outcome: ${target.outcome}${target.category ? ` · ${target.category}` : ""}`,
                  ),
                ]
              : []),
            ...(target.warning ? [line(target.warning, "warning")] : []),
          ],
          detail:
            target.diff === null
              ? undefined
              : {
                  label: "Recorded difference",
                  text: JSON.stringify(target.diff, null, 2),
                },
          ref: target.targetShortcode
            ? { entity: target.targetType, id: target.targetShortcode }
            : undefined,
        }),
      ),
    ),
  ];
};

export const runTimelineBlocks = (
  run: Pick<RunDetail, "operations">,
): ReportBlock[] => [
  records(
    run.operations.map((operation) => {
      const state = statusState(operation.state, operation.state);
      const settlement = operation.kind === "ebay_settlement_evidence";
      return row(operation.operationId, {
        title: settlement ? "eBay seller settlement evidence" : operation.kind,
        at: operation.startedAt,
        state,
        // A state with no mark keeps its own word as a chip.
        badges: state ? [] : [badge(operation.state)],
        lines: [
          ...(settlement && operation.state === "completed"
            ? [
                line(
                  "Seller report retained for review. Payment allocations unchanged.",
                  "muted",
                ),
              ]
            : []),
          line(operation.operationId, "muted"),
          ...(operation.error
            ? [line(sanitizeRunErrorText(operation.error), "destructive")]
            : []),
        ],
      });
    }),
    { empty: "No durable operations have been recorded for this run." },
  ),
];

type PreparedOrder = RunDetail["preparedOrders"][number];
type PreparedLine = PreparedOrder["lines"][number];

const SUBMITTED =
  "Submission recorded. Check the order results for conflicts or missing evidence.";
const APPROVE_BLOCKED =
  "Prepared orders can be approved only while their import run is running.";
const TRADE_CHOICE_ID = "trade";

/** One decision per line; the id joins the ids' own character set, which excludes "/". */
const lineChoiceId = (order: PreparedOrder, prepared: PreparedLine) =>
  `${order.stableOrderId}/${prepared.stableLineId}`;

/** Required lines ask for a Product decision. Ranked candidates guide the choice. */
function productChoice(id: string, prepared: PreparedLine): ReportChoice {
  const newOption: ReportChoice["options"][number] = {
    id: "new",
    label: "Create a new Product",
    hint: "A new Product will use this prepared line’s title and identifiers.",
  };
  // The commit guard refuses a new Product beside these without Distinct-from evidence.
  const distinctFrom = prepared.candidates.flatMap((candidate) =>
    !candidate.exactIdentifierMatch &&
    (candidate.exactNameMatch ||
      candidate.matchReason === PRODUCT_IDENTITY_REVIEW_REASON)
      ? [{ entity: "product", id: candidate.productId, name: candidate.name }]
      : [],
  );
  if (distinctFrom.length) newOption.distinctFrom = distinctFrom;
  return {
    id,
    label: `Product decision for ${prepared.title}`,
    required: true,
    options: [
      {
        id: "existing",
        label: "Use an existing Product",
        pick: { entity: "product", label: `Product for ${prepared.title}` },
      },
      newOption,
      {
        id: "unresolved",
        label: "Leave Product unresolved",
        text: { label: `Reason for leaving ${prepared.title} unresolved` },
      },
      {
        id: "expense_only",
        label: "Record as an expense only",
        hint: "For a meal, ticket, ride, subscription, donation, or service: no Product is created.",
      },
    ],
    suggestions: prepared.candidates.map((candidate) => {
      const subtitle = [
        candidate.brandName,
        candidate.model,
        candidate.matchReason,
      ]
        .filter(Boolean)
        .join(" · ");
      const suggestion: NonNullable<ReportChoice["suggestions"]>[number] = {
        optionId: "existing",
        entity: "product",
        id: candidate.productId,
        name: candidate.name,
        label: `Use ${candidate.name}`,
        badges: [
          ...(candidate.exactIdentifierMatch ? ["Exact identifier"] : []),
          ...(candidate.exactNameMatch ? ["Exact name"] : []),
        ],
      };
      if (subtitle) suggestion.subtitle = subtitle;
      return suggestion;
    }),
  };
}

function preparedLineRow(
  order: PreparedOrder,
  prepared: PreparedLine,
  decidable: boolean,
): Row {
  const exactCount = prepared.candidates.filter(
    (candidate) => candidate.exactIdentifierMatch,
  ).length;
  const lines = [
    ...Object.entries(prepared.identifiers).map(([key, value]) =>
      line(`${key}: ${value}`, "muted"),
    ),
    ...(!prepared.requiresProductResolution
      ? [line("Purchase adjustment · no Product selection", "muted")]
      : decidable && exactCount > 1
        ? [
            line(
              "Conflicting exact matches. Choose the Product to use.",
              "warning",
            ),
          ]
        : []),
  ];
  const built: Row = {
    ...row(`line:${order.stableOrderId}:${prepared.stableLineId}`, {
      title: prepared.title,
      lines,
    }),
    trailing:
      prepared.amount === null ? "Unpriced" : formatCurrency(prepared.amount),
  };
  if (decidable && prepared.requiresProductResolution)
    built.choice = productChoice(lineChoiceId(order, prepared), prepared);
  return built;
}

function preparedBatch(
  run: PreparedRun,
  prepareOperationId: string,
  orders: PreparedOrder[],
  title: string | undefined,
): Block<"records"> {
  const committed = orders.every((order) => order.committed);
  const blocked =
    run.status !== "running" ||
    !runHasCapability(run.purpose, "commit_purchase_import");
  const disabledReason = committed
    ? SUBMITTED
    : blocked
      ? APPROVE_BLOCKED
      : null;
  const decidable = disabledReason === null;
  const required = orders.flatMap((order) =>
    order.lines
      .filter((prepared) => prepared.requiresProductResolution)
      .map((prepared) => ({ order, prepared })),
  );
  const lineCount = orders.reduce((sum, order) => sum + order.lines.length, 0);
  const rows = orders.flatMap((order) => [
    {
      ...row(`order:${order.stableOrderId}`, {
        title: `${order.sourceKind} · ${order.externalKey ?? order.stableOrderId}`,
      }),
      trailing: `${order.lineCount} lines`,
    },
    ...order.lines.map((prepared) =>
      preparedLineRow(order, prepared, decidable),
    ),
  ]);
  const orderWord = orders.length === 1 ? "order" : "orders";
  return {
    ...records(rows, { title }),
    form: {
      choices:
        decidable && required.length > 0
          ? [
              {
                id: TRADE_CHOICE_ID,
                label: "Trade for imported expenses",
                required: true,
                options: tradeValues.map((value) => ({
                  id: value,
                  label: TRADE_LABELS[value],
                })),
              },
            ]
          : [],
      note: "Approval imports the prepared orders and expenses.",
      noun: "Product decision",
      completeText: "All Product decisions reviewed.",
      disabledReason,
      doneText: SUBMITTED,
      command: {
        id: `commit:${prepareOperationId}`,
        label: "Approve and import",
        prominent: true,
        confirm: `Import ${orders.length} prepared ${orderWord} (${lineCount} lines) as purchases and expenses? Inventory is not changed.`,
        request: {
          kind: "commit-prepared",
          runId: run.publicId,
          prepareOperationId,
          tradeChoiceId: required.length > 0 ? TRADE_CHOICE_ID : null,
          lines: required.map(({ order, prepared }) => ({
            choiceId: lineChoiceId(order, prepared),
            stableOrderId: order.stableOrderId,
            stableLineId: prepared.stableLineId,
          })),
        },
      },
    },
  };
}

type PreparedRun = Pick<RunDetail, "publicId" | "status" | "purpose">;

/** Prepared orders grouped by the batch that prepared them, each reviewed and approved alone. */
export function importPreparedOrdersBlocks(
  run: PreparedRun & Pick<RunDetail, "preparedOrders">,
): ReportBlock[] {
  const batches = new Map<string, PreparedOrder[]>();
  for (const order of run.preparedOrders) {
    const batch = batches.get(order.prepareOperationId);
    if (batch) batch.push(order);
    else batches.set(order.prepareOperationId, [order]);
  }
  if (batches.size === 0) return [note("No orders were prepared.")];
  return [...batches].map(([id, orders], index) =>
    preparedBatch(
      run,
      id,
      orders,
      batches.size > 1 ? `Prepared batch ${index + 1}` : undefined,
    ),
  );
}

/** The status sentence over the progress rows: what the run is doing, or how it ended. */
function progressHeadline(progress: RunLiveProgress): string {
  const active = progress.status === "running";
  const last = progress.progress.at(-1);
  if (active) return last?.detail ?? "Working…";
  if (progress.status === "completed")
    return progress.discovery?.routine ? "Nothing new" : "Run completed";
  if (progress.status === "failed") return "Run failed";
  return phaseLabel(progress.status);
}

/** How long the run has gone quiet, while it is live. */
function progressAge(progress: RunLiveProgress): string | null {
  if (progress.status !== "running") return null;
  const last = progress.progress.at(-1);
  return last && last.ageSeconds > 10
    ? `Last update ${minutesSeconds(last.ageSeconds)} ago`
    : "Updating live";
}

/**
 * The execution behind a Run (its Pass, or the mail discovery Job): its
 * current generation and state with the raw error,
 * with cancel while it runs and retry once it failed. A retry starts a new
 * generation that resumes from the Run's saved progress.
 */
function workflowBlocks(
  runId: RunDetail["publicId"],
  progress: RunLiveProgress,
  commands: readonly RunCommand[],
): ReportBlock[] {
  const workflow = progress.workflow;
  if (!workflow) return [];
  const state = workflow.instance
    ? phaseLabel(workflow.instance.state).toLowerCase()
    : "status unavailable";
  const error = workflow.instance?.error;
  const shown =
    progress.status === "running"
      ? "cancel"
      : progress.status === "failed"
        ? "retry"
        : null;
  const actions = commands
    .filter((command) => command.id === shown)
    .map((command): ReportCommand => ({
      id: command.id,
      label: command.label,
      prominent: command.tone !== "destructive",
      confirm: command.confirm ? command.description : null,
      request: operationCommandRequest(runContract, "command", {
        runId,
        command: command.id,
        revision: command.revision,
      }),
    }));
  return [
    records(
      [
        row("workflow", {
          title: `Attempt ${workflow.attempt}`,
          body: `Execution ${state}`,
          lines: error
            ? [line(sanitizeRunErrorText(error), "destructive")]
            : [],
          actions,
        }),
      ],
      { title: "Execution" },
    ),
  ];
}

type DiscoveryProgress = NonNullable<RunLiveProgress["discovery"]>;

function discoveryCountsBlock(
  discovery: DiscoveryProgress,
  active: boolean,
): ReportBlock {
  const sentence = (id: string, text: string) => row(id, { title: text });
  return records([
    ...(active
      ? [
          sentence(
            "pages",
            `${discovery.pagesDone} mailbox ${discovery.pagesDone === 1 ? "page" : "pages"} processed`,
          ),
        ]
      : []),
    sentence(
      "saved",
      `${discovery.saved} ${discovery.saved === 1 ? "message" : "messages"} saved`,
    ),
    sentence("events", `${discovery.events} history changes recorded`),
    ...(discovery.unrelated
      ? [
          sentence(
            "unrelated",
            `${discovery.unrelated} messages unrelated to purchases`,
          ),
        ]
      : []),
    ...(discovery.excluded
      ? [
          sentence(
            "excluded",
            `${discovery.excluded} Spam or Trash messages excluded`,
          ),
        ]
      : []),
    ...(discovery.deleted
      ? [sentence("deleted", `${discovery.deleted} deleted before fetching`)]
      : []),
    ...(discovery.droppedEvents
      ? [
          sentence(
            "dropped",
            `${discovery.droppedEvents} changes about mail Cubby never saved`,
          ),
        ]
      : []),
  ]);
}

/** A step-ledger Run's steps as read for its Steps section. */
type RunStepsReport = {
  code: RunDetail["publicId"];
  purpose: string;
  status: string;
  /** Whether this viewer controls the Run. */
  canRetry: boolean;
  steps: RunStepReportRow[];
  input?: unknown;
};

const STEP_STATE = {
  queued: { kind: "not_reached", label: "Not started" },
  running: { kind: "running", label: "Running" },
  waiting: { kind: "running", label: "Waiting" },
  paused: { kind: "warning", label: "Paused" },
  done: { kind: "done", label: "Done" },
  failed: { kind: "failed", label: "Failures" },
} as const satisfies Record<
  RunStepReportRow["state"],
  NonNullable<Row["state"]>
>;

const words = (key: string) => key.replaceAll("_", " ");
const tallyText = (tallies: Record<string, number> | undefined) =>
  Object.entries(tallies ?? {})
    .filter(([, count]) => count > 0)
    .map(([key, count]) => `${formatCount(count)} ${words(key)}`)
    .join(" · ");

/**
 * The Steps ledger, one row per declared step: its purpose, current action,
 * input counts, tallies and no-result reasons, and raw errors. A `count`
 * step reads "done of N" against the population it froze when it started;
 * an estimate reads "about N" and a tally only its running counts, never a
 * percentage. A step that has not started reads "Not started", whatever its
 * count. "Retry failed" re-admits a stopped step's failures.
 */
export function runStepsBlocks(report: RunStepsReport): ReportBlock[] {
  const running = isLiveRunStatus(report.status);
  const rows = report.steps.map((step) => {
    const declaration = runStepDeclaration(report.purpose, step.key);
    const unit = declaration?.unit ?? "items";
    const input = step.meta?.input;
    const started = step.startedAt !== null || step.pages > 0;
    const elapsed =
      step.startedAt &&
      formatDuration(
        (step.endedAt ?? new Date()).getTime() - step.startedAt.getTime(),
      );
    const removed = step.meta?.tallies?.removed ?? 0;
    const counts = [
      `${formatCount(step.done)} done`,
      `${formatCount(step.failed)} failed`,
      `${formatCount(step.skipped)} skipped`,
      ...(removed ? [`${formatCount(removed)} removed`] : []),
      ...(step.left === null ? [] : [`${formatCount(step.left)} left`]),
      ...(elapsed ? [elapsed] : []),
      ...(step.meta?.timing && step.pages > 0
        ? [
            `${formatDuration(step.meta.timing.totalMs / step.pages)} per page over ${formatCount(step.pages)} pages`,
          ]
        : []),
    ].join(" · ");
    const trailing = !started
      ? undefined
      : input?.mode === "count"
        ? `${formatCount(step.done)} of ${formatCount(step.found)} ${unit}`
        : input?.mode === "estimate"
          ? input.total === null
            ? `${formatCount(step.done)} ${unit} · provider doesn't report a total`
            : `${formatCount(step.done)} of about ${formatCount(input.total)} ${unit}`
          : `${formatCount(step.done)} ${unit}`;
    const { removed: _removed, ...tallies } = step.meta?.tallies ?? {};
    const outcome = tallyText(tallies);
    const reasons = tallyText(step.meta?.reasons);
    const action =
      step.state === "running" || step.state === "waiting"
        ? (step.meta?.action ?? declaration?.action)
        : null;
    // Refs are internal retry keys (`image:<uuid>`); the raw message is the
    // diagnostic a member reads.
    const errors = step.errors.map((error) =>
      sanitizeRunErrorText(error.message),
    );
    return row(step.key, {
      title: step.label,
      trailing,
      state: STEP_STATE[step.state],
      lines: [
        ...(action ? [line(action)] : []),
        ...(started ? [line(counts)] : []),
        ...(outcome ? [line(outcome)] : []),
        ...(reasons ? [line(`No result: ${reasons}`, "muted")] : []),
        ...(declaration ? [line(declaration.purpose, "muted")] : []),
        ...(step.pausedReason
          ? [
              line(
                step.pausedUntil
                  ? `${step.pausedReason} · resumes after ${formatInstant(step.pausedUntil, "dateShortTime")}`
                  : step.pausedReason,
                "warning",
              ),
            ]
          : []),
        ...errors.slice(0, 3).map((text) => line(text, "destructive")),
      ],
      ...(errors.length > 3 && {
        detail: {
          label: `${errors.length} recent errors`,
          text: errors.join("\n"),
        },
      }),
      actions:
        report.canRetry &&
        !running &&
        (step.failed > 0 || step.state === "failed")
          ? [
              {
                id: `retry:${step.key}`,
                label: "Retry failed",
                prominent: true,
                confirm: null,
                request: operationCommandRequest(runContract, "retryStep", {
                  runId: report.code,
                  stepKey: step.key,
                }),
              },
            ]
          : [],
    });
  });
  return [
    records(rows, { title: "Steps" }),
    ...runPlanBlocks({ ...report, input: report.input }),
  ];
}

function workProgressBlocks(
  progress: RunLiveProgress["workProgress"],
): ReportBlock[] {
  if (!progress) return [];
  const phase = progress.current;
  const workEstimate = formatRunWorkPhaseEstimate(
    phase,
    formatInstant(phase.sampledAt, "dateShortTime"),
  );
  const summary = (work: typeof phase) =>
    `${formatCount(work.processed)} / ${work.total === null ? "unknown" : formatCount(work.total)} ${work.unit} · ${formatCount(work.failures)} failed`;
  const rate =
    phase.ratePerSecond === null ||
    phase.estimateState !== "current" ||
    phase.finished
      ? null
      : `${formatCount(Math.round(phase.ratePerSecond * 60))} ${phase.unit}/min`;
  const estimate = phase.finished
    ? phase.state === "failed"
      ? "Phase ended with failures"
      : "Phase complete"
    : (workEstimate ??
      (phase.total === null
        ? "Active work remaining unknown · input total unknown"
        : "Active work remaining unknown · collecting progress intervals"));
  return [
    {
      kind: "progress",
      label: phase.label,
      processed: phase.processed,
      total: phase.total,
      summary: summary(phase),
      detail: [
        phaseLabel(phase.state),
        !phase.finished && phase.activity
          ? {
              computing: "Computing decisions",
              publishing: "Publishing results",
              capacity: "Waiting for AI capacity",
              retry: "Waiting to retry",
              handoff: "Adopting deployment",
            }[phase.activity]
          : null,
        phase.total !== null && !phase.finished
          ? `${formatPercent(phase.total > 0 ? Math.min(1, phase.processed / phase.total) : 0, { maximumFractionDigits: 0 })} · ${formatCount(Math.max(0, phase.total - phase.processed))} ${phase.unit} left`
          : null,
        rate,
        estimate,
      ]
        .filter(Boolean)
        .join(" · "),
    },
    ...(progress.completed.length
      ? [
          records(
            progress.completed.map((completed, index) =>
              row(`phase:${index}`, {
                title: completed.label,
                body: summary(completed),
                state: {
                  kind: completed.failures ? "warning" : "done",
                  label: "Completed",
                },
              }),
            ),
            { title: "Completed phases" },
          ),
        ]
      : []),
  ];
}

function progressRows(events: RunLiveProgress["progress"]): Row[] {
  const rows: Row[] = [];
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!;
    const starts = (entry: typeof event) =>
      entry.phase === "attempt_started" &&
      entry.detail?.startsWith("Started Workflow instance ");
    const group = [event];
    if (starts(event)) {
      while (events[index + 1] && starts(events[index + 1]!))
        group.push(events[++index]!);
    }
    const last = group.at(-1)!;
    rows.push(
      group.length > 1
        ? row(event.id, {
            title: `${formatCount(group.length)} Workflow instances started`,
            at: last.createdAt,
            body: last.detail ?? undefined,
            detail: {
              label: "Show Workflow handoffs",
              text: group
                .map(
                  (entry) =>
                    `${formatInstant(entry.createdAt, "dateShortTime")} · ${entry.detail}`,
                )
                .join("\n"),
            },
          })
        : row(event.id, {
            title: phaseLabel(event.phase),
            body: event.detail ?? undefined,
            at: event.createdAt,
            state: statusState(event.phase),
          }),
    );
  }
  return rows;
}

/** Durable progress for every Run, including work done outside the page that opened it. */
export function liveProgressBlocks(
  runId: RunDetail["publicId"],
  progress: RunLiveProgress,
  commands: readonly RunCommand[],
): ReportBlock[] {
  const active = progress.status === "running";
  const age = progressAge(progress);
  return [
    ...workProgressBlocks(progress.workProgress),
    note(progressHeadline(progress), undefined, true),
    ...(age ? [note(age)] : []),
    ...workflowBlocks(runId, progress, commands),
    ...(progress.discovery
      ? [discoveryCountsBlock(progress.discovery, active)]
      : []),
    records(progressRows(progress.progress), {
      empty: active
        ? "Waiting for the first progress update…"
        : "No progress updates were recorded for this Run.",
      presentation: "timeline",
    }),
  ];
}

/** Server tool calls and Mac bridge events, oldest first. */
export function runLogBlocks(log: {
  entries: readonly RunLogEntry[];
  truncated: boolean;
}): ReportBlock[] {
  return [
    records(
      log.entries.map((entry) =>
        row(entry.id, {
          title: humanizeRunLogEvent(entry.event),
          at: entry.occurredAt,
          ...(entry.level === "error"
            ? { state: { kind: "failed" as const, label: "Error" } }
            : {}),
          lines: [
            line(humanizeRunLogSource(entry.source), "muted"),
            ...(entry.error
              ? [line(sanitizeRunErrorText(entry.error), "destructive")]
              : []),
          ],
        }),
      ),
      { empty: "No structured log entries were recorded." },
    ),
    ...(log.truncated
      ? [note("This view is limited to the first 2,000 events.", "warning")]
      : []),
  ];
}

/** A Run's steps and durable operations, read from `RunStep` and `RunOperation`. */
export type RunWork = {
  steps: readonly {
    key: string;
    label: string;
    state: string;
    pausedReason: string | null;
    lastError: string | null;
  }[];
  operations: readonly {
    operationId: string;
    kind: string;
    state: string;
    error: string | null;
  }[];
};

/** A Run's steps and durable operations, with their states and last errors. */
export function runDiagnosticsBlocks(work: RunWork): ReportBlock[] {
  return [
    {
      kind: "table",
      title: "Run work",
      columns: ["Work", "State", "Detail"],
      rows: [
        // States are stored keys; the table reads them as words
        // (`waiting` → Waiting), never raw codes.
        ...work.steps.map((row) => ({
          id: `step:${row.key}`,
          cells: [
            row.label,
            sentenceCase(row.state),
            row.lastError
              ? sanitizeRunErrorText(row.lastError)
              : row.pausedReason
                ? sentenceCase(row.pausedReason)
                : "",
          ],
        })),
        ...work.operations.map((row) => ({
          id: `operation:${row.operationId}`,
          cells: [
            sentenceCase(row.kind),
            sentenceCase(row.state),
            row.error ? sanitizeRunErrorText(row.error) : "",
          ],
        })),
      ],
      empty: "No work is recorded for this Run.",
    },
  ];
}

type AiCall = AiRunUsage["records"][number];

const sum = (calls: readonly AiCall[], read: (call: AiCall) => number | null) =>
  calls.reduce((total, call) => total + (read(call) ?? 0), 0);

/** A token total; unknown when no call reported one, never zero. */
const tokens = (
  calls: readonly AiCall[],
  read: (call: AiCall) => number | null,
) =>
  calls.every((call) => read(call) == null) ? "—" : String(sum(calls, read));

/** One call's evidence, a line of a group's detail. */
const aiCallText = (call: AiCall) =>
  [
    formatInstant(call.createdAt, "time"),
    `attempt ${call.attempt}`,
    `${call.inputTokens ?? "—"} in / ${call.outputTokens ?? "—"} out`,
    call.applicationCacheStatus === "hit"
      ? "Application hit · no model call"
      : `Application ${call.applicationCacheStatus ?? "—"}`,
    `Cache ${call.cacheStatus ?? "—"} · ${call.cacheReadTokens ?? "—"} read / ${call.cacheWriteTokens ?? "—"} write`,
    call.durationMs == null ? "—" : formatDuration(call.durationMs),
    `Charged ${formatAiCost(call.chargedCost)}`,
    `Standard ${formatAiCost(call.standardCost)}`,
    call.costEvidence?.billingReason ?? "unknown",
    ...(call.gatewayLogId ? [call.gatewayLogId] : []),
  ].join(" · ");

/**
 * Every AI call the run made, one row per operation, model, transport and outcome: a sweep makes
 * the same call hundreds of times, so each call is a line of its group's detail.
 */
export function aiUsageBlocks(usage: AiRunUsage): ReportBlock[] {
  const groups = new Map<string, [AiCall, ...AiCall[]]>();
  for (const call of usage.records) {
    const key = [
      call.operation,
      call.feature,
      call.provider,
      call.model,
      call.transport,
      call.status,
    ].join("|");
    const bucket = groups.get(key);
    if (bucket) bucket.push(call);
    else groups.set(key, [call]);
  }
  const text = (label: string, value: string) => ({
    label,
    value: null,
    format: "text" as const,
    text: value,
    icon: "money" as const,
  });
  return [
    // A run that made no calls has no totals to state, only its empty copy.
    ...(usage.count === 0
      ? []
      : [
          {
            kind: "stats" as const,
            figures: [
              text(
                "Charged",
                formatAiCostSubtotal(
                  usage.chargedCost,
                  usage.chargedUnpricedCount,
                  usage.count,
                  usage.chargedComplete,
                ),
              ),
              text(
                "Standard",
                formatAiCostSubtotal(
                  usage.standardCost,
                  usage.standardUnpricedCount,
                  usage.count,
                  usage.standardComplete,
                ),
              ),
              text(
                "Savings",
                usage.comparedCalls === 0
                  ? "unavailable"
                  : `${formatAiCost(usage.savings)} · ${usage.comparedCalls}/${usage.count} compared`,
              ),
            ],
          },
        ]),
    records(
      [...groups].map(([key, calls]) => {
        const [first] = calls;
        const unpriced = calls.filter((call) => call.chargedCost == null);
        return row(key, {
          title: `${first.operation} · ${first.feature} · ${first.provider}`,
          at: first.createdAt.toISOString(),
          state: {
            kind: first.status === "succeeded" ? "done" : "failed",
            label: first.status,
          },
          trailing:
            unpriced.length === calls.length
              ? "unpriced"
              : formatAiCostSubtotal(
                  sum(calls, (call) => call.chargedCost),
                  unpriced.length,
                ),
          lines: [
            line(
              `${tokens(calls, (call) => call.inputTokens)} in / ${tokens(calls, (call) => call.outputTokens)} out`,
            ),
            line(
              `${calls.length === 1 ? "1 call" : `${calls.length} calls`} · ${first.model} · ${AI_USAGE_TRANSPORT_LABELS[first.transport]}`,
              "muted",
            ),
          ],
          detail: {
            label: calls.length === 1 ? "Call" : "Calls",
            text: calls.map(aiCallText).join("\n"),
          },
        });
      }),
      { empty: "No AI calls were recorded for this run." },
    ),
  ];
}

const AUDIT_VERB = {
  create: "Created",
  update: "Updated",
  delete: "Deleted",
} as const;

/** How many changed fields one audit entry lists before summarizing the rest. */
const MAX_CHANGE_LINES = 6;

const changeText = (value: AuditJsonValue | undefined): string => {
  if (value === null || value === undefined || value === "") return "(empty)";
  const text =
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
      ? String(value)
      : JSON.stringify(value);
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
};

/** Every audit entry the run wrote. */
export function changesBlocks(list: AuditLogListOut): ReportBlock[] {
  return [
    records(
      list.entries.map((entry) => {
        const changes = Object.entries(entry.changes ?? {});
        return row(entry.entryKey, {
          title: `${AUDIT_VERB[entry.action]} ${entry.entityKind}${entry.entityName ? ` · ${entry.entityName}` : ""}`,
          at: entry.createdAt.toISOString(),
          badges: [badge(entry.channel, "muted")],
          ref:
            entry.entityId && entry.action !== "delete"
              ? { entity: entry.entityKind, id: entry.entityId }
              : undefined,
          lines: [
            ...changes
              .slice(0, MAX_CHANGE_LINES)
              .map(([field, change]) =>
                line(
                  `${field}: ${changeText(change.from)} → ${changeText(change.to)}`,
                  "muted",
                ),
              ),
            ...(changes.length > MAX_CHANGE_LINES
              ? [
                  line(
                    `+${changes.length - MAX_CHANGE_LINES} more fields`,
                    "muted",
                  ),
                ]
              : []),
          ],
        });
      }),
      { empty: "This run has not written any records." },
    ),
  ];
}

/** The run report slots (`run.*` in `reportSlots`). */
export const RUN_REPORT_SLOTS = [
  "run.import-stats",
  "run.import-progress-live",
  "run.import-progress-stopped",
  "run.import-purchases",
  "run.open-work",
  "run.import-targets",
  "run.import-prepared-orders",
  "run.import-timeline",
  "run.steps",
  "run.live-progress",
  "run.import-debug-log",
  "run.ai-usage",
  "run.results",
  "run.diagnostics",
  "run.changes",
] as const;

export type RunReportSlot = (typeof RUN_REPORT_SLOTS)[number];
