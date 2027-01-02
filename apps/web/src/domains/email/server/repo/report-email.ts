import type { ActorContext } from "@cubby/schemas/context";
import {
  emailImportOutcomeLabel,
  EMAIL_LINK_STATE_LABEL,
  mailImportGapLabel,
  type EmailImportOutcomeDetail,
  type EmailPurchaseLink,
} from "@cubby/schemas/email-fields";
import type {
  ReportBlock,
  ReportCommand,
  ReportRecordRow,
  ReportRowState,
} from "@cubby/schemas/entity-report";
import {
  parseEntityId,
  parseShortcodeFor,
  runEntityId,
  type ShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  MAILBOX_CLASSIFICATION_LABEL,
  mailboxClassification,
  mailboxClassificationLabel,
  mailboxClassificationStageLabel,
} from "@cubby/schemas/mailbox-research";
import {
  mailResearchRunInput,
  runStatusLabel,
  runWorkLabel,
} from "@cubby/schemas/run-fields";
import { minorToMoney } from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sentenceCase } from "@cubby/schemas/values/text-case";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  notInArray,
  sql,
} from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { operationCommandRequest } from "~/contracts/define";
import {
  readEmailAssociations,
  readEmailAssociationsForOwnedEmail,
} from "~/domains/email/server/repo/email";
import {
  emailReviewsReadForEmail,
  type EmailReviewRow,
} from "~/domains/email/server/repo/email-decision-sql";
import { readEmailPurchaseLinks } from "~/domains/email/server/repo/email-purchase-links";
import { emailAcceptedEvidenceSql } from "~/domains/email/server/repo/email-sql";
import { loadEmailImportOutcomes } from "~/domains/email/server/repo/import-outcome";
import {
  mailboxDisplay,
  readMailboxLabels,
} from "~/domains/email/server/repo/mailbox-labels";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { purchaseImportContract } from "~/domains/purchase-import/purchase-import.contract";
import { hasRetainedEmailImportContent } from "~/domains/purchase-import/server/repo/email-content";
import { memberSelectionStartsImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import { mailImportEnabled } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { formatCalendarDay } from "~/lib/date-format";
import {
  formatAiCost,
  formatAiCostSubtotal,
  formatCurrency,
  formatSmallCurrency,
} from "~/lib/number-format";
import type { Database } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  aiUsage,
  emailCandidateObservation,
  emailClassificationObservation,
  emailRetrievalFailure,
  ledgerParty,
  email as emailTable,
  orderMail,
  purchase,
  run,
} from "~/server/db/schema";
import { runRowState } from "~/server/generic/entity-report/repo/record-items";
import type { ReportViewer } from "~/server/generic/entity-report/repo/records";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { isDirectMember } from "~/server/lib/member-actor";

/**
 * One count per association, then a ledger for each non-empty one; an empty association is only
 * its zero. Thread context never associates a Purchase; Purchase links have their own ledger.
 * The Purchases' Expenses, Products and other Emails are declared derived relations, rendered as
 * relation sections (#2264).
 */
function emailAssociationBlocks(
  email: EmailRow,
  associations: Awaited<ReturnType<typeof readEmailAssociations>>,
): ReportBlock[] {
  const emails = (rows: typeof associations.threadEmails) =>
    rows.map((row): ReportRecordRow => ({
      entity: "email",
      id: row.shortcode,
      title: row.subject ?? "Email",
      lines: row.sender ? [{ text: row.sender }] : [],
      trailing: null,
      at: row.receivedAt?.toISOString(),
    }));
  const reviews = associations.financialAssociations.filter(
    (row) => "reviewedAt" in row,
  );
  const matches = associations.financialAssociations.filter(
    (row) => "match" in row,
  );
  const sets: [label: string, title: string, rows: ReportRecordRow[]][] = [
    [
      "Reviewed refunds",
      "Reviewed refunds",
      reviews.map((row): ReportRecordRow => ({
        entity: row.transactionDeleted ? null : "financialTransaction",
        id: row.transactionDeleted ? null : row.transactionId,
        title: row.transactionId,
        trailing: row.sourceAccountLabel,
        at: row.reviewedAt,
        badges: [
          { label: "Reviewed evidence", tone: "muted" },
          ...(row.transactionDeleted
            ? [{ label: "Transaction deleted", tone: "warning" as const }]
            : []),
          ...(row.accountChanged
            ? [
                {
                  label: "Account changed since review",
                  tone: "warning" as const,
                },
              ]
            : []),
        ],
        lines: [
          ...(row.reviewReason ? [{ text: row.reviewReason }] : []),
          { text: `Reviewed account: ${row.reviewedAccountId}`, tone: "muted" },
          {
            text: row.currentAccountId
              ? `Current account: ${row.currentAccountId}`
              : "No live current account",
            tone: row.currentAccountId ? "muted" : "warning",
          },
        ],
        detail: {
          label: "Reviewed evidence checksum",
          text: row.evidenceChecksum,
        },
      })),
    ],
    [
      "Reviewed financial accounts",
      "Reviewed financial accounts",
      reviews.map((row): ReportRecordRow => ({
        entity: row.reviewedAccountDeleted ? null : "financialAccount",
        id: row.reviewedAccountDeleted ? null : row.reviewedAccountId,
        title: row.reviewedAccountId,
        lines: row.sourceAccountLabel ? [{ text: row.sourceAccountLabel }] : [],
        trailing: row.transactionId,
        at: row.reviewedAt,
        badges: [
          { label: "Account at review", tone: "muted" },
          ...(row.reviewedAccountDeleted
            ? [{ label: "Reviewed account deleted", tone: "warning" as const }]
            : []),
          ...(row.accountChanged
            ? [
                {
                  label: "Account changed since review",
                  tone: "warning" as const,
                },
              ]
            : []),
        ],
      })),
    ],
    [
      "Gmail thread",
      "Gmail thread context",
      emails(associations.threadEmails).map((row) => ({
        ...row,
        badges: [{ label: "Thread context only", tone: "muted" }],
      })),
    ],
  ];
  if (matches.length)
    sets.unshift([
      "Payment notices",
      "Matched payment notices",
      matches.map((row) => ({
        entity: row.transactionDeleted ? null : "financialTransaction",
        id: row.transactionDeleted ? null : row.transactionId,
        title: row.transactionId,
        at: row.matchedAt,
        trailing: row.matchedAccountId,
        badges: [{ label: "Matched by Cubby", tone: "muted" }],
        lines: [
          { text: row.sourceAccountLabel },
          { text: formatSmallCurrency(row.match.amountMinor / 100) },
        ],
        detail: { label: "Evidence checksum", text: row.evidenceChecksum },
        commands:
          row.evidenceChecksum === email.checksum
            ? [
                {
                  id: `correct-payment:${row.transactionId}`,
                  label: "Correct payment link",
                  prominent: false,
                  confirm: null,
                  inputs: [
                    {
                      kind: "record",
                      key: "transaction",
                      label: "Posted transaction",
                      entity: "financialTransaction",
                    },
                    {
                      kind: "record",
                      key: "account",
                      label: "Reviewed account",
                      entity: "financialAccount",
                    },
                    {
                      kind: "text",
                      key: "label",
                      label: "Account label in the Email",
                      initial: row.sourceAccountLabel,
                    },
                    {
                      kind: "text",
                      key: "reason",
                      label: "Reason",
                      initial: null,
                    },
                  ],
                  request: operationCommandRequest(
                    purchaseImportContract,
                    "mailResolve",
                    {
                      mailboxId: email.mailboxId,
                      messageId: email.messageId,
                      checksum: email.checksum,
                      disposition: {
                        kind: "financial",
                        transactionId: row.transactionId,
                        reason: "",
                        review: {
                          reviewedAccountId: row.matchedAccountId,
                          sourceAccountLabel: row.sourceAccountLabel,
                        },
                      },
                    },
                    {
                      transaction: "disposition.transactionId",
                      account: "disposition.review.reviewedAccountId",
                      label: "disposition.review.sourceAccountLabel",
                      reason: "disposition.reason",
                    },
                  ),
                },
              ]
            : [],
      })),
    ]);
  if (sets.every(([, , rows]) => rows.length === 0)) return [];
  return [
    {
      kind: "stats",
      title: "Associations",
      figures: sets.map(([label, , rows]) => ({
        label,
        value: rows.length,
        format: "count",
        icon: "link",
        tone: rows.length ? undefined : ("muted" as const),
      })),
    },
    ...sets.map(([, title, rows]): ReportBlock => ({
      kind: "records",
      title,
      rows,
      empty: "",
    })),
  ];
}

type Observation = typeof emailClassificationObservation.$inferSelect;
type PipelineState =
  | "Ran"
  | "Running"
  | "Paused"
  | "Skipped"
  | "Not reached"
  | "Failed";
const stateKind = {
  Ran: "done",
  Running: "running",
  Paused: "warning",
  Skipped: "skipped",
  "Not reached": "not_reached",
  Failed: "failed",
} as const satisfies Record<PipelineState, ReportRowState>;
/** The import Run's own status as the stage's state: a paused Run needs someone, so it warns. */
const IMPORT_RUN_STATE = {
  done: "Ran",
  running: "Running",
  warning: "Paused",
  failed: "Failed",
  skipped: "Skipped",
  not_reached: "Not reached",
} as const satisfies Record<ReportRowState, PipelineState>;
const automatedStages = ["rule", "decision", "model"] as const;
const stageStep = {
  rule: "Rule",
  decision: "Decision model",
  model: "Relevance model",
} as const satisfies Record<(typeof automatedStages)[number], string>;

const EXECUTOR_LABEL: Record<string, string> = {
  human: "a member",
  agent: "an agent",
  system: "Cubby",
};

const plainReason = (text: string | null | undefined) =>
  text
    ? text
        .replace(/^#{1,6}\s+/gmu, "")
        .replace(/\*\*([^*]+)\*\*/gu, "$1")
        .replace(/__([^_]+)__/gu, "$1")
        .replace(/`([^`]+)`/gu, "$1")
        .trim()
    : null;

const conflictText = (conflict: Observation["conflict"]) =>
  conflict?.kind === "member_review"
    ? `Disagrees with member: ${mailboxClassificationLabel(conflict.memberClassification)}`
    : conflict?.kind === "accepted_unrelated"
      ? "Unrelated despite an accepted Purchase"
      : "";

function pipelineRow(
  step: string,
  state: PipelineState,
  input: {
    lines?: (string | null | undefined)[];
    at?: Date | null;
    conflict?: Observation["conflict"];
    entity?: string;
    id?: string;
    commands?: ReportCommand[];
  } = {},
): ReportRecordRow {
  const conflict = conflictText(input.conflict ?? null);
  const row: ReportRecordRow = {
    entity: input.entity ?? null,
    id: input.id ?? null,
    title: step,
    // A stage that ran leads with its result; one that did not shows its state, so its lines are evidence.
    lines: (input.lines ?? [])
      .filter((line): line is string => Boolean(line))
      .map((text, index) =>
        index === 0 && state === "Ran" ? { text } : { text, tone: "muted" },
      ),
    trailing: null,
    state: { kind: stateKind[state], label: state },
    badges: conflict ? [{ label: conflict, tone: "warning" }] : [],
  };
  if (input.at) row.at = input.at.toISOString();
  if (input.commands?.length) row.commands = input.commands;
  return row;
}

/** Each automated stage: its own result, or why it did not decide this original. */
function stageRow(
  stage: (typeof automatedStages)[number],
  email: typeof emailTable.$inferSelect,
  latest: Observation | undefined,
  decidedBy: (typeof automatedStages)[number] | null,
  classifier?: typeof run.$inferSelect,
): ReportRecordRow {
  const step = stageStep[stage];
  if (latest)
    return pipelineRow(step, "Ran", {
      lines: [
        `${MAILBOX_CLASSIFICATION_LABEL[latest.classification]}${latest.model ? ` · ${latest.model}` : ""}`,
        plainReason(latest.reason),
      ],
      at: latest.createdAt,
      conflict: latest.conflict,
    });
  if (classifier)
    return pipelineRow(
      step,
      IMPORT_RUN_STATE[runRowState(classifier.status) ?? "done"],
      {
        entity: "run",
        id: classifier.shortcode,
        lines: [
          `${classifier.shortcode} · ${runStatusLabel(classifier.status)}`,
          classifier.dispatchError,
        ],
        at: classifier.endedAt ?? classifier.startedAt,
      },
    );
  const order = automatedStages.indexOf(stage);
  if (decidedBy && automatedStages.indexOf(decidedBy) > order)
    return pipelineRow(step, "Ran", {
      lines: ["Left Relevance uncertain; not recorded separately"],
    });
  if (decidedBy && email.classification !== "uncertain")
    return pipelineRow(step, "Skipped", {
      lines: [`${stageStep[decidedBy]} decided first`],
    });
  return pipelineRow(step, "Not reached", {
    lines:
      stage === "model" && email.classification === "uncertain"
        ? [
            "Uncertain mail waits for relevance classification; inspect its Run for progress or a funding pause.",
          ]
        : [],
  });
}

const knownCost = (calls: (typeof aiUsage.$inferSelect)[]) =>
  calls.every((call) => call.chargedCost !== null)
    ? calls.reduce((sum, call) => sum + (call.chargedCost ?? 0), 0)
    : null;

type EmailRow = typeof emailTable.$inferSelect;
type EmailShortcode = ShortcodeFor<"email">;
type ReportClient = ReturnType<typeof getDb>;

/** A recent per-Email estimate, and the actual Run that admitted this exact source. */
async function loadImportCosts(client: ReportClient, email: EmailRow) {
  const recent = await client
    .select({ id: run.id, status: run.status, input: run.input })
    .from(run)
    .where(
      and(
        eq(run.ledgerPartyId, email.ledgerPartyId),
        eq(run.purpose, "mail_import"),
        notDeleted(run),
      ),
    )
    .orderBy(desc(run.endedAt))
    .limit(50);
  const usageFor = (ids: readonly (typeof run.$inferSelect.id)[]) =>
    ids.length
      ? client
          .select()
          .from(aiUsage)
          .where(and(inArray(aiUsage.runId, [...ids])))
      : Promise.resolve([]);
  const calls = await usageFor(recent.map((item) => item.id));
  const comparable = recent.flatMap((item) => {
    const input = mailResearchRunInput.safeParse(item.input);
    const usage = calls.filter((call) => call.runId === item.id);
    const cost = knownCost(usage);
    if (item.status !== "completed" || !input.success || !usage.length)
      return [];
    return cost === null ? [] : [cost / input.data.sources.length];
  });
  // Actual billing follows the exact frozen source, independently of the
  // bounded recent sample used to estimate a future import.
  if (!email.orderMailId) return { comparable, importRun: null, usage: [] };
  const sources = JSON.stringify({
    kind: "mail_research",
    sources: [{ orderMailId: email.orderMailId, checksum: email.checksum }],
  });
  const actualRuns = await client
    .select()
    .from(run)
    .where(
      and(
        eq(run.ledgerPartyId, email.ledgerPartyId),
        eq(run.purpose, "mail_import"),
        notDeleted(run),
        sql`${run.input} @> ${sources}::jsonb`,
      ),
    )
    .orderBy(desc(run.endedAt), desc(run.id));
  const importRun =
    actualRuns.find((item) =>
      mailResearchRunInput
        .safeParse(item.input)
        .data?.sources.some(
          (source) =>
            source.orderMailId === email.orderMailId &&
            source.checksum === email.checksum,
        ),
    ) ?? null;
  return {
    comparable,
    importRun,
    usage: importRun ? await usageFor([importRun.id]) : [],
  };
}

function retrievedRow(
  email: EmailRow,
  retained: boolean,
  latestFailure: typeof emailRetrievalFailure.$inferSelect | undefined,
  latestPrediction: Observation | undefined,
) {
  if (
    latestFailure &&
    (!latestPrediction || latestFailure.createdAt > latestPrediction.createdAt)
  )
    return pipelineRow("Retrieved", "Failed", {
      lines: [
        `${latestFailure.httpStatus ?? "Provider error"}: ${latestFailure.error}`,
      ],
      at: latestFailure.createdAt,
    });
  const content = retained
    ? "Original content retained"
    : email.contentClearedAt
      ? "Content cleared; metadata and checksum kept. Reclassify refetches it from Gmail."
      : "Metadata only; Reclassify refetches the original from Gmail.";
  return pipelineRow("Retrieved", "Ran", {
    lines: [content],
    at: email.contentClearedAt ?? email.createdAt,
  });
}

const correctRelevanceCommand = (
  email: EmailRow,
  shortcode: EmailShortcode,
): ReportCommand => ({
  id: `correct:${shortcode}:${email.checksum}`,
  label: "Correct relevance",
  prominent: false,
  confirm:
    "Record your Relevance for this Email? Cubby retrieves its original from Gmail and keeps your decision over later reruns.",
  inputs: [
    {
      kind: "choice",
      key: "classification",
      label: "Relevance",
      options: [
        { value: "related", label: MAILBOX_CLASSIFICATION_LABEL.related },
        { value: "uncertain", label: MAILBOX_CLASSIFICATION_LABEL.uncertain },
      ],
      initial: "related",
    },
    { kind: "text", key: "reason", label: "Reason", initial: null },
  ],
  request: operationCommandRequest(
    purchaseImportContract,
    "correctEmailRelevance",
    {
      id: shortcode,
      expectedChecksum: email.checksum,
      reviewedChecksum: email.checksum,
      classification: "related",
      reason: "",
    },
  ),
});

function memberRow(
  email: EmailRow,
  review:
    | {
        label: EmailReviewRow;
        prediction: typeof emailClassificationObservation.$inferSelect;
      }
    | undefined,
  correct: ReportCommand,
) {
  if (email.classificationStage === "resolution")
    return pipelineRow("Member review", "Ran", {
      lines: [
        `Resolved ${MAILBOX_CLASSIFICATION_LABEL[mailboxClassification.parse(email.classification)]}`,
        email.classificationReason,
      ],
      commands: [correct],
    });
  if (review)
    return pipelineRow("Member review", "Ran", {
      lines: [
        `Reviewed ${MAILBOX_CLASSIFICATION_LABEL[mailboxClassification.parse(review.label.correction.present ? review.label.correction.value : review.prediction.classification)]}`,
        review.label.reason,
      ],
      at: review.label.createdAt,
      commands: [correct],
    });
  return pipelineRow("Member review", "Not reached", {
    lines: ["No member review of this original."],
    commands: [correct],
  });
}

function previewRow(
  email: EmailRow,
  shortcode: EmailShortcode,
  preview: typeof emailCandidateObservation.$inferSelect | undefined,
  current: boolean,
) {
  const related = email.classification === "related";
  const commands: ReportCommand[] =
    related && current
      ? [
          {
            id: `preview:${shortcode}:${email.checksum}`,
            label: "Rerun preview",
            prominent: false,
            confirm: "Rerun the cheap extraction preview for this Email?",
            request: operationCommandRequest(
              purchaseImportContract,
              "emailPreviewRerun",
              { id: shortcode, expectedChecksum: email.checksum },
            ),
          },
        ]
      : [];
  if (preview) {
    const result =
      preview.preview.status === "selected"
        ? `${sentenceCase(preview.preview.candidate.extraction.status)} candidate`
        : (plainReason(preview.preview.reason) ??
          sentenceCase(preview.preview.status));
    return pipelineRow("Extraction preview", "Ran", {
      lines: [`${result} · ${preview.preview.model ?? "No model call"}`],
      at: preview.createdAt,
      commands,
    });
  }
  return related
    ? pipelineRow("Extraction preview", "Not reached", { commands })
    : pipelineRow("Extraction preview", "Skipped", {
        lines: ["Only a related Email is previewed."],
      });
}

/** What an open import waits on, in public codes. */
function waitingOnLine(
  waiting: NonNullable<EmailImportOutcomeDetail["waitingOn"]>,
): string {
  const at = (vendor: string | null) => (vendor ? ` at ${vendor}` : "");
  switch (waiting.kind) {
    case "email":
      return `Waiting on ${waiting.emailId}`;
    case "order":
      return `Waiting on order ${waiting.orderId}${at(waiting.vendorId)}`;
    case "payment":
      return `Waiting on a ${minorToMoney(BigInt(waiting.amountMinor))} ${waiting.currency} bank charge near ${waiting.on}${at(waiting.vendorId)}`;
    case "purchase":
      return `Waiting on evidence for ${waiting.purchaseId ?? "a removed Purchase"}`;
    case "receipt":
      return `Waiting on a ${minorToMoney(BigInt(waiting.totalMinor))} receipt on ${waiting.on}${at(waiting.vendorId)}`;
  }
}

/** The import outcome with who settles a gap, its reason and what it waits on. */
function outcomeRow(
  detail: EmailImportOutcomeDetail | undefined,
  accepted: boolean,
  /** The Run another row on the page already links. */
  linkedRunId: string | null = null,
  /** Set when another household member owns the Email, so wording names them instead of "you". */
  ownerName: string | null = null,
) {
  if (!detail) return null;
  const state: PipelineState =
    detail.outcome === "importing"
      ? "Running"
      : detail.outcome === "failed"
        ? "Failed"
        : detail.outcome === "needs_member" ||
            detail.outcome === "needs_research"
          ? "Paused"
          : detail.outcome === "not_imported"
            ? "Not reached"
            : "Ran";
  return pipelineRow("Import outcome", state, {
    ...(detail.runId && detail.runId !== linkedRunId
      ? { entity: "run", id: detail.runId }
      : {}),
    lines: [
      [
        emailImportOutcomeLabel(detail.outcome, ownerName),
        detail.category
          ? (mailImportGapLabel(detail.category, ownerName) ??
            sentenceCase(detail.category))
          : null,
        detail.executor
          ? `settled by ${
              detail.executor === "human" && ownerName
                ? ownerName
                : (EXECUTOR_LABEL[detail.executor] ??
                  sentenceCase(detail.executor))
            }`
          : null,
      ]
        .filter(Boolean)
        .join(" · "),
      detail.outcome === "imported" && !accepted
        ? "The recorded import has no current accepted Purchase source. Review the original before importing again."
        : null,
      plainReason(detail.reason),
      detail.waitingOn ? waitingOnLine(detail.waitingOn) : null,
    ],
  });
}

function importRow(
  email: EmailRow,
  shortcode: EmailShortcode,
  costs: Awaited<ReturnType<typeof loadImportCosts>>,
  canImport: boolean,
  automaticImport: boolean,
) {
  const { importRun, usage } = costs;
  const estimate =
    email.classification === "related" ? [estimateLine(costs.comparable)] : [];
  if (importRun) {
    // One line per model and route: a Run total, including retries and failed
    // calls, never attributed wholly to this Email; unknown routes stay unknown.
    const usageLines = Object.values(
      groupBy(usage, (call) => JSON.stringify([call.model, call.transport])),
    ).map((group) => {
      const compared = group.filter(
        (call) => call.standardCost !== null && call.chargedCost !== null,
      );
      const subtotal = (field: "standardCost" | "chargedCost") =>
        formatAiCostSubtotal(
          group.reduce((sum, call) => sum + (call[field] ?? 0), 0),
          group.filter((call) => call[field] === null).length,
          group.length,
        );
      const failed = group.filter((call) => call.status === "failed").length;
      return [
        group[0]!.model,
        group[0]!.transport,
        `${group.length} call(s)${failed ? `, ${failed} failed` : ""}`,
        `Charged ${subtotal("chargedCost")}`,
        `Standard ${subtotal("standardCost")}`,
        `Savings ${compared.length === 0 ? "unavailable" : formatAiCost(compared.reduce((sum, call) => sum + call.standardCost! - call.chargedCost!, 0))} (${compared.length}/${group.length} calls compared)`,
      ].join(" · ");
    });
    const sources =
      mailResearchRunInput.safeParse(importRun.input).data?.sources.length ?? 1;
    return pipelineRow(
      "Import Run",
      IMPORT_RUN_STATE[runRowState(importRun.status) ?? "done"],
      {
        entity: "run",
        id: importRun.shortcode,
        lines: [
          `${importRun.shortcode} · ${runStatusLabel(importRun.status)} · ${sources} Email(s) in Run`,
          ...usageLines,
          ...estimate,
        ],
        at: importRun.endedAt ?? importRun.startedAt,
      },
    );
  }
  if (email.classification !== "related")
    return pipelineRow("Import Run", "Skipped", {
      lines: ["Only a related Email is imported."],
    });
  if (!canImport)
    return pipelineRow("Import Run", "Not reached", {
      lines: [
        "Import needs related, retained, current content and an unclaimed Email.",
        ...estimate,
      ],
    });
  return pipelineRow("Import Run", "Not reached", {
    lines: [
      automaticImport
        ? "Awaiting automatic import."
        : "Awaiting import — automatic import is off. Classification continues; you can import this Email explicitly.",
      ...estimate,
    ],
    commands: [
      {
        id: `import:${shortcode}:${email.checksum}`,
        label: "Import this Email",
        prominent: true,
        confirm: null,
        request: operationCommandRequest(
          purchaseImportContract,
          "emailImport",
          { items: [{ id: shortcode, expectedChecksum: email.checksum }] },
        ),
      },
    ],
  });
}

function purchaseRow(
  email: EmailRow,
  purchases: Awaited<ReturnType<typeof readEmailAssociations>>["purchases"],
) {
  if (!purchases.length)
    return pipelineRow(
      "Linked Purchase",
      email.classification === "related" ? "Not reached" : "Skipped",
    );
  const first = purchases.find((row) => !row.purchaseDeleted);
  return pipelineRow("Linked Purchase", "Ran", {
    entity: first ? "purchase" : undefined,
    id: first?.shortcode,
    lines: purchases.map(
      (item) =>
        `${item.shortcode}${item.orderId ? ` · ${item.orderId}` : ""}${item.purchaseDeleted ? " · Deleted Purchase" : ""}`,
    ),
  });
}

/** A future import's per-Email cost from recent settled Runs; an absent estimate never means free. */
function estimateLine(comparable: readonly number[]) {
  if (!comparable.length)
    return "Cost unknown: no comparable settled Run has a complete known billing route. An absent estimate never means free.";
  const [low, high] = [Math.min(...comparable), Math.max(...comparable)].map(
    formatSmallCurrency,
  );
  return `Est. ${low === high ? low : `${low}–${high}`} per Email from ${comparable.length} comparable settled Run(s); failed calls included, ChatGPT plan and cache calls count as zero. An estimate, not a cap.`;
}

/** The Runs that touched this Email, for the pipeline footer. */
async function runMembership(
  client: ReportClient,
  email: EmailRow,
  runIds: readonly (string | null)[],
) {
  const ids = [
    ...new Set(
      [email.runId, ...runIds].flatMap((value) =>
        value === null ? [] : [runEntityId.parse(value)],
      ),
    ),
  ];
  if (!ids.length) return undefined;
  const runs = await client
    .select({
      id: run.id,
      code: run.shortcode,
      purpose: run.purpose,
      input: run.input,
    })
    .from(run)
    .where(inArray(run.id, ids));
  return `Runs: ${runs
    .map(
      (item) =>
        `${item.code} (${runWorkLabel(item)}${item.id === email.runId ? ", processing" : ""})`,
    )
    .join(", ")}`;
}

/** The Gmail original, by thread when Gmail grouped it. */
const gmailOriginal = (
  email: EmailRow,
  mailboxLabels: ReadonlyMap<string, string>,
) => ({
  label: "Open in Gmail",
  hint: `Mailbox ${mailboxDisplay(mailboxLabels, email.mailboxId)}`,
  url: `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(email.threadId ?? email.messageId)}`,
});

const LINK_STATE = {
  linked: "done",
  suggested: "warning",
  dismissed: "skipped",
  distinct: "skipped",
} as const satisfies Record<string, ReportRowState>;

/** Link and Dismiss for one pair, offered only to the Email's owner. */
function linkCommands(
  email: EmailRow,
  shortcode: EmailShortcode,
  link: EmailPurchaseLink,
): ReportCommand[] {
  if (!link.choiceBasis) return [];
  const isAsked = email.latestOutcome === "needs_member";
  const request = (decision: "linked" | "dismissed" | "distinct") =>
    operationCommandRequest(purchaseImportContract, "emailPurchaseDecide", {
      id: shortcode,
      expectedChecksum: email.checksum,
      purchaseId: link.purchaseId,
      choiceBasis: link.choiceBasis,
      decision,
    });
  const replaces = link.replacesPurchaseIds.join(", ");
  const link_: ReportCommand = {
    id: `link:${shortcode}:${link.purchaseId}`,
    label: "Link",
    prominent: link.state === "suggested",
    // Only a link that takes another Purchase's place, or adds items, asks first.
    confirm: replaces
      ? `Link this Email to ${link.purchaseId}? This replaces its link to ${replaces}.`
      : isAsked
        ? `Link this Email to ${link.purchaseId}? Cubby reads it again and adds its items to that charge. The amount and date stay. If the Email's total isn't clear, or the charge was edited or paid only a part, Cubby only links it.`
        : null,
    request: request("linked"),
  };
  const dismiss: ReportCommand = {
    id: `dismiss:${shortcode}:${link.purchaseId}`,
    label: "Dismiss",
    prominent: false,
    confirm: null,
    request: request("dismissed"),
  };
  const distinct: ReportCommand = {
    id: `distinct:${shortcode}:${link.purchaseId}`,
    label: "Mark distinct",
    prominent: false,
    confirm: `Mark this Email as a separate order from ${link.purchaseId}? Cubby can then import it as its own Purchase, which adds its total to your spending. If that's wrong, delete that Purchase and its expenses.`,
    request: request("distinct"),
  };
  if (link.state === "suggested") return [link_, dismiss, distinct];
  if (link.state === "distinct") return [link_];
  if (link.state === "dismissed") return [link_, distinct];
  // An import-accepted source is corrected through reconciliation instead.
  return link.accepted ? [] : [dismiss, distinct];
}

/**
 * Every Purchase this Email relates to, strongest first, with who proposed
 * the link and whether the original changed after it was reviewed.
 */
async function purchaseLinksBlock(
  client: ReportClient,
  email: EmailRow,
  links: readonly EmailPurchaseLink[],
  owned: boolean,
  /** Accepted or linked Purchases since deleted: history, never a link. */
  deleted: readonly {
    shortcode: string;
    orderId: string | null;
    date: string | null;
  }[] = [],
): Promise<ReportBlock> {
  const purchases = links.length
    ? await client
        .select({
          shortcode: purchase.shortcode,
          orderId: purchase.orderId,
          date: purchase.date,
          statedTotal: sql<
            number | null
          >`${minorToDollarsSql(purchase.statedTotal, "numeric")}`.mapWith(
            Number,
          ),
        })
        .from(purchase)
        .where(
          inArray(
            purchase.shortcode,
            links.map((link) => link.purchaseId),
          ),
        )
    : [];
  const shortcode = parseShortcodeFor("email", email.shortcode);
  return {
    kind: "records",
    title: "Purchase links",
    rows: links
      .map((link): ReportRecordRow => {
        const target = purchases.find(
          (row) => row.shortcode === link.purchaseId,
        );
        const row: ReportRecordRow = {
          entity: "purchase",
          id: link.purchaseId,
          title: target?.orderId ? `Order ${target.orderId}` : link.purchaseId,
          trailing:
            target?.statedTotal == null
              ? null
              : formatCurrency(target.statedTotal, 2, { fixedCents: true }),
          state: {
            kind: LINK_STATE[link.state],
            label: EMAIL_LINK_STATE_LABEL[link.state],
          },
          badges: [
            ...(link.accepted
              ? [{ label: "Imported from this Email", tone: "muted" as const }]
              : []),
            ...(link.changedSinceReview
              ? [{ label: "Changed since review", tone: "warning" as const }]
              : []),
          ],
          lines: [
            ...(target?.date
              ? [{ text: formatCalendarDay(target.date, "dateShort") }]
              : []),
            ...(link.proposedBy
              ? [
                  {
                    text: `Proposed by ${PROPOSER_LABEL[link.proposedBy]}`,
                    tone: "muted" as const,
                  },
                ]
              : []),
            ...(link.changedSinceReview
              ? [
                  {
                    text: "The original changed after this was reviewed; the earlier decision stands until you decide again.",
                    tone: "warning" as const,
                  },
                ]
              : []),
          ],
        };
        if (owned) row.commands = linkCommands(email, shortcode, link);
        return row;
      })
      .concat(
        deleted.map((row) => ({
          entity: null,
          id: null,
          title: row.orderId ? `Order ${row.orderId}` : row.shortcode,
          lines: row.date
            ? [{ text: formatCalendarDay(row.date, "dateShort") }]
            : [],
          trailing: null,
          state: { kind: "warning", label: "Purchase deleted" },
        })),
      ),
    empty: "No Purchase relates to this Email.",
  };
}

const PROPOSER_LABEL = {
  member: "a member",
  agent: "an agent session or Pi",
  import: "an import",
  heuristic: "an order-number or amount match",
} as const;

/**
 * What a household member may do with another member's Email: start its import
 * as its owner (`startEmailImport`), and nothing that shows its content. Null
 * for a caller that is not a member acting directly; no block when an import
 * would be refused or would only return the Run that already holds or booked it.
 */
export async function householdEmailImport(
  db: Database,
  code: string,
  actor: ActorContext,
): Promise<{ blocks: ReportBlock[] } | null> {
  if (!isDirectMember(actor) || !(await currentMemberLedgerParty(db, actor)))
    return null;
  const client = getDb(db);
  const [row] = await client
    .select({
      id: emailTable.id,
      shortcode: emailTable.shortcode,
      checksum: emailTable.checksum,
      orderMailId: emailTable.orderMailId,
      hasRetainedText: orderMail.hasRetainedText,
      ownerName: ledgerParty.name,
      holderPurpose: run.purpose,
      isBooked: sql<boolean>`EXISTS (
        SELECT FROM (${emailAcceptedEvidenceSql()}) accepted
        WHERE accepted."evidenceChecksum" = ${emailTable.checksum}
      )`,
      status: emailTable.status,
    })
    .from(emailTable)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, emailTable.ledgerPartyId),
        eq(ledgerParty.kind, "member"),
        isNotNull(ledgerParty.userId),
        notDeleted(ledgerParty),
      ),
    )
    .innerJoin(
      orderMail,
      and(
        eq(orderMail.id, emailTable.orderMailId),
        eq(orderMail.rawChecksum, emailTable.checksum),
      ),
    )
    .leftJoin(run, eq(run.id, emailTable.runId))
    .where(
      and(
        eq(emailTable.shortcode, code),
        eq(emailTable.classification, "related"),
        notInArray(emailTable.status, ["deleted", "excluded"]),
        notDeleted(emailTable),
      ),
    )
    .limit(1);
  if (
    !row ||
    (row.status === "completed" && row.isBooked) ||
    !(await hasRetainedEmailImportContent(
      client,
      row.orderMailId,
      row.hasRetainedText,
    )) ||
    !(await memberSelectionStartsImport(db, row.id))
  )
    return { blocks: [] };
  const isRepeat = row.holderPurpose === "mail_import";
  return {
    blocks: [
      {
        kind: "records",
        key: "email:household-import",
        title: "Import",
        rows: [],
        empty: `You can import this Email for ${row.ownerName}. The import runs as ${row.ownerName}.`,
        commands: [
          {
            id: `import:${row.shortcode}:${row.checksum}`,
            label: isRepeat ? "Reprocess email" : "Import this Email",
            prominent: true,
            confirm: isRepeat
              ? "Start a new import of this Email at its current original? Member decisions and accepted evidence are kept."
              : null,
            request: operationCommandRequest(
              purchaseImportContract,
              "emailImport",
              {
                items: [
                  {
                    id: parseShortcodeFor("email", row.shortcode),
                    expectedChecksum: row.checksum,
                  },
                ],
              },
            ),
          },
        ],
      },
    ],
  };
}

/**
 * Another member's Email: its metadata, import outcome and Purchase links
 * stay readable, and a household member may import it, while its content and
 * review belong to its owner.
 */
async function foreignEmailReport(
  db: Database,
  email: EmailRow,
  ownerName: string,
  links: readonly EmailPurchaseLink[],
  outcome: ReportRecordRow | null,
  actor: ActorContext,
): Promise<ReportBlock[]> {
  const client = getDb(db);
  const household = await householdEmailImport(db, email.shortcode, actor);
  return [
    {
      kind: "note",
      text: household
        ? `${ownerName}'s Email. Its content and Relevance review belong to ${ownerName}; only they can link or dismiss it.`
        : `${ownerName}'s Email. Its content, Relevance review and import belong to ${ownerName}; only they can link or dismiss it.`,
    },
    ...(outcome
      ? [
          {
            kind: "records" as const,
            title: "Import status",
            presentation: "timeline" as const,
            rows: [outcome],
            empty: "",
          },
        ]
      : []),
    ...(household?.blocks ?? []),
    await purchaseLinksBlock(client, email, links, false),
  ];
}

export async function emailReviewReport(
  db: Database,
  code: string,
  _viewer: ReportViewer | null,
  actor: ActorContext,
): Promise<ReportBlock[]> {
  const client = getDb(db);
  const id = await resolveOrThrow(db, "email", code);
  const [selected] = await client
    .select({
      email: emailTable,
      hasAcceptedSource: sql<boolean>`EXISTS (${emailAcceptedEvidenceSql()})`,
      hasRetainedText: orderMail.hasRetainedText,
      rawChecksum: orderMail.rawChecksum,
      ownerUserId: ledgerParty.userId,
      ownerName: ledgerParty.name,
      ownerDeletedAt: ledgerParty.deletedAt,
    })
    .from(emailTable)
    .innerJoin(ledgerParty, eq(ledgerParty.id, emailTable.ledgerPartyId))
    .leftJoin(orderMail, eq(orderMail.id, emailTable.orderMailId))
    .where(eq(emailTable.id, id))
    .limit(1);
  if (!selected) throw new Error(`${code} was not found.`);
  const { email } = selected;
  const links =
    (
      await readEmailPurchaseLinks(db, [parseEntityId("email", email.id)], null)
    ).get(email.id) ?? [];
  const outcome = (
    await loadEmailImportOutcomes(db, [
      { id: email.id, accepted: links.some((link) => link.accepted) },
    ])
  ).get(email.id);
  if (selected.ownerUserId !== actor.userId)
    return foreignEmailReport(
      db,
      email,
      selected.ownerName,
      links,
      outcomeRow(outcome, selected.hasAcceptedSource, null, selected.ownerName),
      actor,
    );
  const shortcode = parseShortcodeFor("email", email.shortcode);
  const costs = await loadImportCosts(client, email);
  const [predictions, candidates, failures, reviews] = await Promise.all([
    client
      .select()
      .from(emailClassificationObservation)
      .where(eq(emailClassificationObservation.emailId, id))
      .orderBy(
        desc(emailClassificationObservation.createdAt),
        desc(emailClassificationObservation.id),
      )
      .limit(20),
    client
      .select()
      .from(emailCandidateObservation)
      .where(eq(emailCandidateObservation.emailId, id))
      .orderBy(desc(emailCandidateObservation.createdAt))
      .limit(5),
    client
      .select()
      .from(emailRetrievalFailure)
      .where(eq(emailRetrievalFailure.emailId, id))
      .orderBy(desc(emailRetrievalFailure.createdAt))
      .limit(5),
    (() => {
      const scopedReviews = emailReviewsReadForEmail(sql`${id}`);
      return client
        .select({
          label: scopedReviews._.selectedFields,
          prediction: emailClassificationObservation,
        })
        .from(scopedReviews)
        .innerJoin(
          emailClassificationObservation,
          eq(emailClassificationObservation.id, scopedReviews.subjectId),
        )
        .where(
          and(
            eq(emailClassificationObservation.emailId, id),
            eq(scopedReviews.actorUserId, actor.userId),
            eq(scopedReviews.authority, "member"),
            isNotNull(scopedReviews.classification),
          ),
        )
        .orderBy(desc(scopedReviews.createdAt), desc(scopedReviews.id))
        .limit(20);
    })(),
  ]);
  const retained = await hasRetainedEmailImportContent(
    client,
    email.orderMailId,
    selected.hasRetainedText,
  );
  const current = retained && selected.rawChecksum === email.checksum;
  const canImport =
    email.classification === "related" &&
    current &&
    !["deleted", "excluded", "researching"].includes(email.status);
  const [classifier] =
    email.classification === "uncertain"
      ? await client
          .select({ owner: run })
          .from(run)
          .where(
            and(
              eq(run.purpose, "mail_reclassify"),
              sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${run.input}->${"emails"}) selected
              WHERE selected->>${"emailId"} = ${email.id}::text
                AND selected->>${"checksum"} IS NOT DISTINCT FROM ${email.checksum})`,
              eq(run.ledgerPartyId, email.ledgerPartyId),
              notDeleted(run),
            ),
          )
          .orderBy(desc(run.startedAt), desc(run.id))
          .limit(1)
      : [];
  const [automaticImport, mailboxLabels] = await Promise.all([
    mailImportEnabled(db, email.mailboxId),
    readMailboxLabels(db, [email.mailboxId]),
  ]);
  if (email.deletedAt !== null || selected.ownerDeletedAt !== null) {
    throw new Error("Email was not found for this member.");
  }
  const associations = await readEmailAssociationsForOwnedEmail(
    db,
    email,
    actor,
  );
  // Per-stage results for the current original, newest first.
  const currentPredictions = predictions.filter(
    (item) => item.checksum === email.checksum,
  );
  const decidedBy =
    automatedStages.find((stage) => stage === email.classificationStage) ??
    null;
  const latestAutomated = currentPredictions.find(
    (item) => item.stage !== "resolution",
  );
  const footer = await runMembership(client, email, [
    ...predictions.map((item) => item.runId),
    ...candidates.map((item) => item.runId),
    classifier?.owner.id ?? null,
  ]);
  const awaitingAcceptance =
    email.classificationStage !== "resolution" &&
    latestAutomated !== undefined &&
    latestAutomated.classification !== email.classification;
  return [
    await purchaseLinksBlock(
      client,
      email,
      links,
      true,
      associations.purchases.filter((row) => row.purchaseDeleted),
    ),
    {
      kind: "records",
      title: "Email pipeline",
      presentation: "timeline",
      rows: [
        {
          ...retrievedRow(email, retained, failures[0], predictions[0]),
          externalLink: gmailOriginal(email, mailboxLabels),
        },
        ...automatedStages.map((stage) =>
          stageRow(
            stage,
            email,
            currentPredictions.find((item) => item.stage === stage),
            decidedBy,
            stage ===
              (currentPredictions.some((item) => item.stage === "decision")
                ? "model"
                : "decision")
              ? classifier?.owner
              : undefined,
          ),
        ),
        memberRow(
          email,
          reviews.find(
            ({ prediction }) => prediction.checksum === email.checksum,
          ),
          correctRelevanceCommand(email, shortcode),
        ),
        previewRow(
          email,
          shortcode,
          candidates.find((item) => item.preview.checksum === email.checksum),
          current,
        ),
        importRow(email, shortcode, costs, canImport, automaticImport),
        ...[
          outcomeRow(
            outcome,
            selected.hasAcceptedSource,
            costs.importRun?.shortcode,
          ),
        ].filter((row) => row !== null),
        purchaseRow(email, associations.purchases),
      ],
      empty: "No pipeline steps.",
      footer,
      commands: [
        {
          id: `reclassify:${shortcode}`,
          label: "Reclassify",
          prominent: true,
          confirm:
            "Rerun rule, the decision model and the relevance model from this Email's Gmail original? The result is recorded; it replaces Relevance only when nothing retained is dropped.",
          request: operationCommandRequest(
            purchaseImportContract,
            "emailReclassify",
            { ids: [shortcode] },
          ),
        },
      ],
    },
    ...(awaitingAcceptance
      ? [
          {
            kind: "note" as const,
            tone: "warning" as const,
            text: `The latest ${mailboxClassificationStageLabel(latestAutomated.stage).toLowerCase()} result is ${mailboxClassificationLabel(latestAutomated.classification)}; Relevance stays ${mailboxClassificationLabel(email.classification)} until you accept it. Resolve the Email unrelated to accept, or correct its relevance.`,
          },
        ]
      : []),
    {
      kind: "note",
      text: "Member-wide accuracy and review conflicts by stage and model are in the Emails list's Accuracy view.",
    },
    ...emailAssociationBlocks(email, associations),
    {
      kind: "table",
      title: "Classification history",
      disclosureLabel: predictions.length
        ? `Classification history · ${countLabel(predictions.length, "entry")} (latest: ${mailboxClassificationLabel(predictions[0]?.classification)})`
        : "Classification history · None",
      columns: ["Relevance", "Stage", "Model", "Reason", "Conflict"],
      rows: predictions.map((item) => ({
        id: item.id,
        cells: [
          mailboxClassificationLabel(item.classification),
          mailboxClassificationStageLabel(item.stage),
          item.model ?? "Unknown",
          plainReason(item.reason) ?? "Unknown",
          conflictText(item.conflict),
        ],
      })),
      empty: "No historical prediction is inferred from a retained Email.",
    },
    {
      kind: "table",
      title: "Member reviews",
      disclosureLabel: reviews.length
        ? `Member reviews · ${countLabel(reviews.length, "review")}`
        : "Member reviews · None",
      columns: ["Reviewed", "Predicted", "Evidence", "Reason"],
      rows: reviews.map(({ label, prediction }) => {
        const corrected = label.correction.present
          ? mailboxClassification.safeParse(label.correction.value)
          : null;
        return {
          id: label.id,
          cells: [
            corrected?.success
              ? mailboxClassificationLabel(corrected.data)
              : mailboxClassificationLabel(prediction.classification),
            mailboxClassificationLabel(prediction.classification),
            prediction.checksum === email.checksum ? "Current" : "Stale",
            plainReason(label.reason) ?? "Unknown",
          ],
        };
      }),
      empty: "No member review label is recorded for this Email.",
    },
    {
      kind: "table",
      title: "Extraction previews",
      disclosureLabel: candidates.length
        ? `Extraction previews · ${countLabel(candidates.length, "preview")}`
        : "Extraction previews · None",
      columns: ["Result", "Model", "Evidence", "Decision"],
      rows: candidates.map((item) => ({
        id: item.id,
        cells: [
          sentenceCase(item.preview.status),
          item.preview.model ?? "No model call",
          item.preview.checksum === email.checksum ? "Current" : "Stale",
          item.preview.status === "selected"
            ? `${sentenceCase(item.preview.candidate.extraction.status)} candidate; review before import`
            : (plainReason(item.preview.reason) ?? "Unknown"),
        ],
      })),
      empty: "No extraction preview has been recorded.",
    },
  ];
}
