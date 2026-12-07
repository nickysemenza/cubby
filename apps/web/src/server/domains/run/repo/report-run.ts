import { targetOutcomeSummary } from "@cubby/schemas/activity";
import type { AiRunUsage } from "@cubby/schemas/ai";
import type { AuditJsonValue, AuditLogListOut } from "@cubby/schemas/audit";
import type {
  ReportChoice,
  ReportCommand,
  ReportBlock,
} from "@cubby/schemas/entity-report";
import { kernelStageLabel } from "@cubby/schemas/field-envelope-presentation";
import type { RunWork } from "@cubby/schemas/kernel/work";
import {
  countRunTargets,
  runTargetState,
} from "@cubby/schemas/purchase-import";
import {
  hasImportRunReports,
  runStepDeclaration,
} from "@cubby/schemas/run-fields";
import {
  formatRunWorkEstimate,
  runWorkEstimate,
} from "@cubby/schemas/run-work-progress";
import type { SuggestionCountsOut } from "@cubby/schemas/suggestion-list";
import { TRADE_LABELS, tradeValues } from "@cubby/schemas/task-fields";
import { AI_USAGE_TRANSPORT_LABELS } from "@cubby/schemas/telemetry";
import { ACTIVE_RUN_STATUSES } from "@cubby/shared/client-constants";
import { sentenceCase } from "@cubby/shared/text-case";
import { z } from "zod";

import { operationCommandRequest } from "~/contracts/define";
import { purchaseImportContract } from "~/contracts/purchase-import.contract";
import { runContract } from "~/contracts/run.contract";
import type { RunDetail, RunLogEntry } from "~/contracts/run.contract";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { formatAiCost, formatAiCostSubtotal } from "~/lib/number-format";
import {
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";
import { runPlanBlocks } from "~/lib/run-plan";
import { PRODUCT_IDENTITY_REVIEW_REASON } from "~/server/domains/product/repo/resolve-names";
import { findingHasExpired } from "~/server/domains/run/repo/import-review-read";
import { runHasCapability } from "~/server/domains/run/repo/purpose-policy";
import type { getRunLiveProgress } from "~/server/domains/run/repo/run-progress";
import type { RunStepRead } from "~/server/domains/run/repo/run-step";
import { sanitizeRunErrorText } from "~/server/domains/run/run-phrases";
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

type RunLiveProgress = NonNullable<
  Awaited<ReturnType<typeof getRunLiveProgress>>
>;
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
const isLiveRunStatus = (status: string): boolean => LIVE_STATUSES.has(status);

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
  figures: ReadonlyArray<readonly [label: string, value: number]>,
): Block<"stats"> => ({
  kind: "stats",
  figures: figures.map(([label, value]) => ({
    label,
    value,
    format: "count" as const,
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

const targetCounts = (run: RunDetail) =>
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

const isResearchRun = (run: RunDetail) =>
  run.targets.some(
    (target) => target.outcome && researchOutcomes.has(target.outcome),
  ) || run.purpose === "product_enrichment";
const researchCounts = (run: RunDetail) => ({
  total: run.targets.length,
  verified: run.targets.filter((target) => target.outcome === "verified")
    .length,
  gaps: run.targets.filter(
    (target) =>
      target.outcome !== "verified" &&
      ["completed", "skipped", "unresolved", "unavailable"].includes(
        target.state,
      ),
  ).length,
  pending: run.targets.filter(
    (target) =>
      target.state === "pending" ||
      target.state === "prepared" ||
      target.state === "needs_evidence",
  ).length,
});
const researchSummary = (run: RunDetail) => {
  const tally = researchCounts(run);
  return [
    `${tally.verified}/${tally.total} verified`,
    tally.gaps ? `${tally.gaps} with gaps` : null,
    tally.pending ? `${tally.pending} to go` : null,
  ]
    .filter(Boolean)
    .join(" · ");
};
const targetBadge = (target: RunDetail["targets"][number], research: boolean) =>
  target.outcome && researchOutcomes.has(target.outcome)
    ? badge(
        phaseLabel(target.outcome),
        target.outcome === "verified" ? "positive" : "warning",
      )
    : research
      ? badge(
          phaseLabel(target.outcome ?? target.state),
          ["completed", "skipped", "unresolved", "unavailable"].includes(
            target.state,
          )
            ? "warning"
            : undefined,
        )
      : badge(target.state, toneForState(target.state));

/** Counts in the unit the run works in: Products for enrichment, orders otherwise. */
const importStats = (run: RunDetail): ReportBlock[] => {
  if (!isResearchRun(run))
    return [
      counts([
        ["Orders seen", run.ordersSeen],
        ["Imported", run.imported],
        ["Updated", run.updated],
        ["Skipped", run.skipped],
      ]),
    ];
  const tally = researchCounts(run);
  return [
    counts([
      ["Targets", tally.total],
      ["Verified", tally.verified],
      ["With gaps", tally.gaps],
      ["To go", tally.pending],
    ]),
  ];
};

function importProgress(run: RunDetail): ReportBlock[] {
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

const importPurchases = (run: RunDetail): ReportBlock[] => [
  records(
    run.affectedPurchases.map((purchase) =>
      row(purchase.shortcode, {
        title: purchase.displayName ?? purchase.orderId ?? purchase.shortcode,
        ref: { entity: "purchase", id: purchase.shortcode },
      }),
    ),
    { empty: "No purchases were changed by this run." },
  ),
];

function findingFix(finding: RunDetail["reportedWork"][number]) {
  const fix = finding.proposedFix;
  const lines: Line[] = [];
  if (fix === null || fix.kind === "receive_purchase")
    return { lines, applyConfirm: null };
  if (fix.kind === "reconcile_source_order") {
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
      lines.push(
        line(`Recorded · ${expense.title} · ${amount(expense.amount)}`),
      );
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
  if (fix.kind !== "replace_aggregate_line")
    return { lines, applyConfirm: "Apply this correction to your records?" };
  const snapshot = fix.reviewSnapshot;
  if (!snapshot) {
    if (fix.lines.length === 0) {
      lines.push(
        line(
          "Receipt replacement needs a fresh server review before it can be applied.",
        ),
      );
      return { lines, applyConfirm: null };
    }
    for (const replacement of fix.lines)
      lines.push(
        line(
          `${replacement.title} · ${formatCurrency(replacement.amount ?? 0)}`,
        ),
      );
    return {
      lines,
      applyConfirm:
        "Replace the aggregate Expense with the receipt lines shown? Allocation invariance is verified on commit.",
    };
  }
  lines.push(
    line(
      `Replace ${snapshot.title} (${formatCurrency(snapshot.amount)}) with the receipt lines below.`,
    ),
  );
  const meta = [
    snapshot.date,
    snapshot.projectName,
    snapshot.categoryName,
    snapshot.costType,
    snapshot.trade,
    snapshot.notes,
  ].filter(Boolean);
  if (meta.length) lines.push(line(meta.join(" · "), "muted"));
  for (const replacement of fix.lines)
    lines.push(
      line(`${replacement.title} · ${formatCurrency(replacement.amount ?? 0)}`),
    );
  for (const share of fix.reviewedLineAttributions ?? [])
    lines.push(
      line(
        `Line ${share.lineIndex + 1} · ${share.role} · ${share.partyCode} · ${formatCurrency(share.amount)}`,
        "muted",
      ),
    );
  return {
    lines,
    applyConfirm: `Replace ${snapshot.title} (${formatCurrency(snapshot.amount)}) with the receipt lines shown? This changes the ledger.`,
  };
}

/** Apply (when the fix is reviewable) and dismiss, for a finding still open. */
function findingActions(
  finding: RunDetail["reportedWork"][number],
  applyConfirm: string | null,
): ReportCommand[] {
  if (finding.status !== "open" || !finding.proposedFix) return [];
  const reviewedFingerprint =
    finding.proposedFix?.kind === "replace_aggregate_line"
      ? (finding.proposedFix.reviewSnapshot?.fingerprint ?? null)
      : finding.proposedFix?.kind === "reconcile_source_order"
        ? (finding.proposedFix.review?.reviewedFingerprint ?? null)
        : null;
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
      label:
        finding.proposedFix?.kind === "reconcile_source_order"
          ? "Keep recorded lines"
          : "Dismiss",
      prominent: false,
      confirm: null,
      request: operationCommandRequest(
        purchaseImportContract,
        "reviewImportEvidence",
        {
          id: finding.id,
          action: "dismiss",
          ...(finding.proposedFix?.kind === "reconcile_source_order" &&
          finding.proposedFix.retainedPreparation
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

const importTargets = (run: RunDetail): ReportBlock[] =>
  run.targets.length === 0
    ? []
    : [
        note(
          (isResearchRun(run)
            ? researchSummary(run)
            : targetOutcomeSummary(targetCounts(run))) ??
            "The selected source and target are frozen for this run.",
        ),
        records(
          run.targets.map((target) =>
            row(target.id, {
              title:
                target.targetName ??
                target.targetShortcode ??
                target.targetType,
              badges: [targetBadge(target, isResearchRun(run))],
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
          { empty: "No explicit targets were recorded for this run." },
        ),
      ];

export const runTimelineBlocks = (
  run: Pick<RunDetail, "operations">,
): ReportBlock[] => [
  records(
    run.operations.map((operation) => {
      const state = statusState(operation.state, operation.state);
      return row(operation.operationId, {
        title: operation.kind,
        at: operation.startedAt,
        state,
        // A state with no mark keeps its own word as a chip.
        badges: state ? [] : [badge(operation.state)],
        lines: [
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

const COMMITTED = "Prepared import approved and committed.";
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
  run: RunDetail,
  prepareOperationId: string,
  orders: PreparedOrder[],
  title: string | undefined,
): Block<"records"> {
  const committed = orders.every((order) => order.committed);
  const blocked =
    run.status !== "running" ||
    !runHasCapability(run.purpose, "commit_purchase_import");
  const disabledReason = committed
    ? COMMITTED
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
      doneText: COMMITTED,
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

/** Prepared orders grouped by the batch that prepared them, each reviewed and approved alone. */
function importPreparedOrders(run: RunDetail): ReportBlock[] {
  const batches = new Map<string, PreparedOrder[]>();
  for (const order of run.preparedOrders)
    batches.set(order.prepareOperationId, [
      ...(batches.get(order.prepareOperationId) ?? []),
      order,
    ]);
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

/** The import-workflow slots built from the run detail alone. */
const IMPORT_BUILDERS = {
  "run.import-stats": importStats,
  "run.import-progress-live": (run: RunDetail) =>
    isLiveRunStatus(run.status) ? importProgress(run) : [],
  "run.import-progress-stopped": (run: RunDetail) =>
    isLiveRunStatus(run.status) ? [] : importProgress(run),
  "run.import-purchases": importPurchases,
  "run.open-work": (run) => runFindingBlocks(run.reportedWork),
  "run.import-targets": importTargets,
  "run.import-prepared-orders": importPreparedOrders,
  "run.import-timeline": runTimelineBlocks,
} as const satisfies Record<string, (run: RunDetail) => ReportBlock[]>;
export type ImportReportSlot = keyof typeof IMPORT_BUILDERS;

/**
 * Durable operations are evidence for every Run purpose. Other import slots
 * remain restricted to workflows that use the purchase-import reports.
 */
export function importReportBlocks(
  slot: ImportReportSlot,
  run: RunDetail,
): ReportBlock[] {
  if (slot === "run.import-timeline") return runTimelineBlocks(run);
  return hasImportRunReports(run.purpose) ? IMPORT_BUILDERS[slot](run) : [];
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
): ReportBlock[] {
  const workflow = progress.workflow;
  if (!workflow) return [];
  const state = workflow.instance
    ? phaseLabel(workflow.instance.state).toLowerCase()
    : "status unavailable";
  const actions: ReportCommand[] =
    progress.status === "running"
      ? [
          {
            id: "cancel",
            label: "Cancel run",
            prominent: false,
            confirm: "Cancel this Run? Work already saved stays saved.",
            request: operationCommandRequest(runContract, "control", {
              runId,
              action: "cancel",
            }),
          },
        ]
      : progress.status === "failed"
        ? [
            {
              id: "retry",
              label: "Retry run",
              prominent: true,
              confirm: null,
              request: operationCommandRequest(runContract, "control", {
                runId,
                action: "retry",
              }),
            },
          ]
        : [];
  return [
    records(
      [
        row("workflow", {
          title: `Attempt ${workflow.attempt} · ${workflow.instanceId}`,
          body: `Execution ${state}${workflow.instance?.error ? `: ${sanitizeRunErrorText(workflow.instance.error)}` : ""}`,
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

/** The selected orders and charges a targeted mail or charge-search run works through. */

/** A step-ledger Run's steps as read for its Steps section. */
export type RunStepsReport = {
  code: RunDetail["publicId"];
  purpose: string;
  status: string;
  steps: RunStepRead[];
  input?: unknown;
};

const STEP_STATE = {
  queued: { kind: "not_reached", label: "Not started" },
  running: { kind: "running", label: "Running" },
  waiting: { kind: "running", label: "Waiting" },
  paused: { kind: "warning", label: "Paused" },
  done: { kind: "done", label: "Done" },
  failed: { kind: "failed", label: "Failures" },
} as const satisfies Record<RunStepRead["state"], NonNullable<Row["state"]>>;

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
  const running = ACTIVE_RUN_STATUSES.some(
    (status) => status === report.status,
  );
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
        !running && (step.failed > 0 || step.state === "failed")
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
    ...runPlanBlocks({ ...report, runId: report.code, input: report.input }),
  ];
}

function workProgressBlocks(
  progress: RunLiveProgress["workProgress"],
): ReportBlock[] {
  if (!progress) return [];
  const phase = progress.current;
  const range = runWorkEstimate(phase);
  const summary = (work: typeof phase) =>
    `${formatCount(work.processed)} / ${work.total === null ? "unknown" : formatCount(work.total)} ${work.unit} · ${formatCount(work.failures)} failed`;
  const rate =
    phase.ratePerSecond === null
      ? null
      : `${formatCount(Math.round(phase.ratePerSecond * 60))} ${phase.unit}/min`;
  const estimate = phase.finished
    ? phase.state === "failed"
      ? "Phase ended with failures"
      : "Phase complete"
    : `Step ETA: ${range && phase.estimateState === "current" && phase.state === "running" ? formatRunWorkEstimate(range) : phase.total === null ? "Unknown — input total unknown" : phase.estimateState === "paused" || phase.estimateState === "stale" ? "Unknown — rate paused or stale" : "Unknown — collecting progress intervals"}`;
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
          ? `${formatPercent(phase.total > 0 ? Math.min(1, phase.processed / phase.total) : phase.finished ? 1 : 0, { maximumFractionDigits: 0 })} · ${formatCount(Math.max(0, phase.total - phase.processed))} ${phase.unit} left`
          : null,
        rate,
        estimate,
        phase.estimateState === "paused" || phase.estimateState === "stale"
          ? `Using ${phase.estimateState} rate · last progress ${formatInstant(phase.sampledAt, "dateShortTime")}`
          : null,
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
): ReportBlock[] {
  const active = progress.status === "running";
  const age = progressAge(progress);
  return [
    ...workProgressBlocks(progress.workProgress),
    note(progressHeadline(progress), undefined, true),
    ...(age ? [note(age)] : []),
    ...workflowBlocks(runId, progress),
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
          title: entry.event,
          at: entry.occurredAt,
          ...(entry.level === "error"
            ? { state: { kind: "failed" as const, label: "Error" } }
            : {}),
          lines: [
            line(entry.source, "muted"),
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

/** A sweep Run's stored Suggestion outcomes across families; review happens on web or over MCP. */
export function suggestionBlocks(counts: SuggestionCountsOut): ReportBlock[] {
  const total = (key: "pending" | "applied" | "rejected" | "superseded") =>
    counts.families.reduce((sum, row) => sum + row[key], 0);
  const figure = (label: string, value: number) => ({
    label,
    value,
    format: "count" as const,
  });
  return [
    {
      kind: "stats",
      figures: [
        figure("Pending", total("pending")),
        figure("Accepted", total("applied")),
        figure("Rejected", total("rejected")),
        figure("Superseded", total("superseded")),
      ],
    },
  ];
}

/** A Run's kernel scopes, producer requests and resumable Passes. */
export function runDiagnosticsBlocks(work: RunWork): ReportBlock[] {
  return [
    {
      kind: "table",
      title: "Kernel work",
      columns: ["Work", "Stage", "Detail"],
      rows: [
        // Stages, wait causes and states are stored keys; the table reads
        // them as words (`scheduled` → Scheduled), never raw codes.
        ...work.scopes.map((row) => ({
          id: `scope:${row.kind}:${row.key}`,
          cells: [row.label, kernelStageLabel(row.stage), row.firstGap ?? ""],
        })),
        ...work.asks.map((row) => ({
          id: row.inputHash,
          cells: [
            row.label,
            kernelStageLabel(row.stage),
            sentenceCase(row.waitCause ?? row.state),
          ],
        })),
        ...work.passes.map((row) => ({
          id: `${row.name}:${row.key}`,
          cells: [
            row.name,
            kernelStageLabel(row.stage),
            row.lastError
              ? sanitizeRunErrorText(row.lastError)
              : row.waitCause
                ? sentenceCase(row.waitCause)
                : "",
          ],
        })),
      ],
      empty: "No kernel work is recorded for this Run.",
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
  const groups = new Map<string, AiCall[]>();
  for (const call of usage.records) {
    const key = [
      call.operation,
      call.feature,
      call.provider,
      call.model,
      call.transport,
      call.status,
    ].join("|");
    groups.set(key, [...(groups.get(key) ?? []), call]);
  }
  const text = (label: string, value: string) => ({
    label,
    value: null,
    format: "text" as const,
    text: value,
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
        if (!first) throw new Error("An AI usage group has no calls.");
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
  const plain = z.union([z.string(), z.number(), z.boolean()]).safeParse(value);
  const text = plain.success ? String(plain.data) : JSON.stringify(value);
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
export type RunReportSlot =
  | ImportReportSlot
  | "run.steps"
  | "run.live-progress"
  | "run.import-debug-log"
  | "run.ai-usage"
  | "run.suggestions"
  | "run.results"
  | "run.decisions"
  | "run.diagnostics"
  | "run.changes";

export const isImportReportSlot = (slot: string): slot is ImportReportSlot =>
  Object.hasOwn(IMPORT_BUILDERS, slot);
