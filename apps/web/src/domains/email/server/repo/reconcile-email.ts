import {
  emailImportOutcomeDetail,
  type EmailImportOutcomeDetail,
  MAIL_IMPORT_GAP_EXECUTOR,
  MAIL_IMPORT_GAP_OUTCOME,
} from "@cubby/schemas/email-fields";
import { emailPurchaseFact } from "@cubby/schemas/email-relationship-facts";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  emailStatus,
  mailboxClassification,
  type MailboxClassification,
  mailboxClassificationStage,
} from "@cubby/schemas/mailbox-research";
import type { NeedsYouMissingFact } from "@cubby/schemas/needs-you";
import { runStatusEnded } from "@cubby/schemas/run-work-progress";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { emailLinkDecisionsReadForEmail } from "~/domains/email/server/repo/email-decision-sql";
import {
  foldScopedEmailPurchaseFacts,
  readEmailPurchaseEvidence,
  strongestLinkState,
} from "~/domains/email/server/repo/email-purchase-links";
import {
  dismissNeedsYouByDedupeKey,
  upsertNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/needs-you";
import {
  importAttemptsExhausted,
  MAIL_IMPORT_ATTEMPTS_PER_REVISION,
} from "~/domains/purchase-import/server/repo/mail-run-membership";
import { scheduleVendorSenderNeedsYouSyncForEmail } from "~/domains/purchase-import/server/repo/vendor-sender-question";
import { emailOrderObservations } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { findPurchasesForEmailViaShipment } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { parcelPurchasesOfEmail } from "~/domains/purchase-money/server/repo/parcel-order-conflict";
import { openSourceReview } from "~/domains/run/server/repo/import-review-read";
import { loadVendorAccountOwners } from "~/domains/vendor-account/server/repo/vendor-account-owners";
import { householdLocalDate } from "~/lib/household-date";
import { distinctSenderDomain, senderAddress } from "~/lib/vendor/domains";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  email,
  emailCandidateObservation,
  emailClassificationObservation,
  emailPurchaseLink,
  ledgerParty,
  mailboxMessage,
  needsYouQuestion,
  orderMail,
  purchase,
  run,
  runOperation,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decisionCurrentState } from "~/server/db/tables/field-provenance";

/** A missing fact is worth asking for from `$250`, as on an assumed bank booking. */
export const MISSING_FACT_SINGLE_ROW_MIN_MINOR = 25_000n;

const CONSUMER_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "yahoo.com",
  "ymail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "proton.me",
  "protonmail.com",
  "fastmail.com",
  "sbcglobal.net",
  "att.net",
  "bellsouth.net",
  "comcast.net",
  "verizon.net",
  "aol.com",
  "cox.net",
  "charter.net",
  "earthlink.net",
]);

type EmailPurchaseFact = z.infer<typeof emailPurchaseFact>;

const classificationDecisionValue = z.object({
  classification: z.enum(["related", "unrelated", "uncertain"]),
  reason: z.string().nullable().optional(),
});

const linkDecisionValue = z.object({
  originalId: z.string().nullish(),
  decision: z.enum(["linked", "suggested", "dismissed", "distinct"]),
  evidenceChecksum: z.string().nullable().optional(),
  proposedBy: z
    .enum(["agent", "heuristic", "import", "member", "system"])
    .nullable()
    .optional(),
});

function readLinkDecisionForOriginal(
  value: unknown,
  originalId: string | null,
) {
  const { data } = linkDecisionValue.safeParse(value);
  // A decision with a retained original follows the original to its current holder.
  return data?.originalId && data.originalId !== originalId ? null : data;
}

function normalizeLinkProposer(
  raw:
    | "agent"
    | "heuristic"
    | "import"
    | "member"
    | "system"
    | null
    | undefined,
): EmailPurchaseFact["proposedBy"] {
  if (!raw || raw === "system") return "import";
  return raw;
}

export type ReconcileEmailResult =
  | { kind: "missing" }
  | {
      kind: "reconciled";
      emailId: string;
      shortcode: string;
      classification: MailboxClassification | null;
      status: typeof email.$inferSelect.status;
      linked: boolean;
    };

function purchaserPromptSubject(
  sender: string | null,
  subject: string | null,
): string {
  const domain = distinctSenderDomain(senderAddress(sender) ?? "");
  if (domain && !CONSUMER_MAIL_DOMAINS.has(domain.toLowerCase())) {
    return `Which member bought this order from ${domain}?`;
  }
  const cleanSubject = (subject ?? "")
    .replace(/^(?:(?:fwd|fw|re)\s*:\s*)+/iu, "")
    .trim();
  if (cleanSubject) {
    return `Which member bought "${cleanSubject.slice(0, 80)}"?`;
  }
  return "Which member bought this order?";
}

/**
 * The Email's classification: the latest applied prediction for its current
 * checksum, else the stored value, with each member Decision on a
 * classification field taking precedence (`none` clears it). A member's
 * classification is an Email resolution.
 */
type CurrentDecisionRow = typeof decisionCurrentState.$inferSelect;

function resolveEmailClassification(
  row: typeof email.$inferSelect,
  latestBySlot: ReadonlyMap<string, CurrentDecisionRow>,
  predictions: readonly (typeof emailClassificationObservation.$inferSelect)[],
) {
  const prediction = predictions.find(
    (value) =>
      value.checksum === row.checksum && value.application === "applied",
  );
  const held = (field: string) => latestBySlot.get(`assignment:${field}`);
  const text = (field: string, fallback: string | null): string | null => {
    const choice = held(field);
    if (!choice) return fallback;
    if (choice.kind === "none") return null;
    return typeof choice.value === "string" ? choice.value : fallback;
  };
  const member = held("classification");
  // Older member Decisions stored `{ classification, reason }`.
  const legacy =
    member?.kind === "set"
      ? classificationDecisionValue.safeParse(member.value)
      : null;
  const classification = legacy?.success
    ? legacy.data.classification
    : mailboxClassification
        .nullable()
        .catch(prediction?.classification ?? row.classification)
        .parse(
          text(
            "classification",
            prediction?.classification ?? row.classification,
          ),
        );
  const stage =
    member?.kind === "set"
      ? mailboxClassificationStage.enum.resolution
      : mailboxClassificationStage
          .nullable()
          .catch(prediction?.stage ?? row.classificationStage)
          .parse(
            text(
              "classificationStage",
              prediction?.stage ?? row.classificationStage,
            ),
          );
  return {
    classification,
    stage,
    reason:
      (legacy?.success ? legacy.data.reason : undefined) ??
      text(
        "classificationReason",
        prediction?.reason ?? row.classificationReason,
      ),
    version: text(
      "classificationVersion",
      prediction?.classificationVersion ?? row.classificationVersion,
    ),
  };
}

const recordedMailOutcome = z.object({
  target: z.object({ entityId: z.string() }),
  mailOutcome: z.object({
    checksum: z.string(),
    judgment: mailImportOutcome,
  }),
});

type MailOutcomeJudgment = z.infer<typeof mailImportOutcome>;
type RecordedOutcome = {
  runId: string;
  completedAt: Date | null;
  judgment: MailOutcomeJudgment;
};
type HoldingRun = Pick<
  typeof run.$inferSelect,
  "id" | "status" | "retiredAt" | "createdAt"
>;
type WaitingOn = Extract<
  MailOutcomeJudgment,
  { kind: "unresolved" }
>["waitingOn"];

/** The recorded Mail import outcomes of this Email's current checksum, newest first. */
function recordedMailOutcomes(
  operations: readonly Pick<
    typeof runOperation.$inferSelect,
    "runId" | "completedAt" | "result"
  >[],
  row: typeof email.$inferSelect,
): RecordedOutcome[] {
  return operations.flatMap((operation) => {
    const parsed = recordedMailOutcome.safeParse(operation.result);
    return parsed.success &&
      parsed.data.target.entityId === row.id &&
      parsed.data.mailOutcome.checksum === row.checksum
      ? [
          {
            runId: operation.runId,
            completedAt: operation.completedAt,
            judgment: parsed.data.mailOutcome.judgment,
          },
        ]
      : [];
  });
}

/** A member's outcome choice for this checksum, unless a later recorded outcome supersedes it. */
function currentMailJudgment(
  row: typeof email.$inferSelect,
  latestBySlot: ReadonlyMap<string, CurrentDecisionRow>,
  recorded: RecordedOutcome | undefined,
) {
  const checksumOutcome = latestBySlot.get(
    `assignment:outcome:${row.checksum}`,
  );
  const chosen = checksumOutcome ?? latestBySlot.get("assignment:outcome");
  if (
    chosen?.kind !== "set" ||
    (checksumOutcome &&
      recorded?.completedAt &&
      chosen.at < recorded.completedAt)
  )
    return { chosen: null, judgment: recorded?.judgment };
  const parsed = mailImportOutcome.safeParse(chosen.value);
  return {
    chosen: parsed.success ? parsed.data : null,
    judgment: parsed.success ? parsed.data : recorded?.judgment,
  };
}

/**
 * The outcome of an Email a Mail import Run holds without having judged its
 * current checksum: `importing` while that Run is active; once it ended, what
 * stays settled without it, else `failed` unless a member chose the outcome.
 * Null when no Run holds it this way.
 */
function heldOutcome(
  holder: HoldingRun | undefined,
  recorded: RecordedOutcome | undefined,
  prediction: typeof emailClassificationObservation.$inferSelect | undefined,
  flags: { linked: boolean; decided: boolean; reclassifiedUnrelated: boolean },
) {
  if (!holder || recorded?.runId === holder.id) return null;
  if (!holder.retiredAt && !runStatusEnded(holder.status)) return "importing";
  if (flags.linked) return "linked";
  if (flags.decided) return null;
  const kind = recorded?.judgment.kind;
  if (kind === "linked" || kind === "unrelated") return kind;
  return flags.reclassifiedUnrelated &&
    prediction &&
    prediction.createdAt >= holder.createdAt
    ? "unrelated"
    : "failed";
}

/** A waiting target with each named record shown by its shortcode. */
function waitingTarget(
  waiting: WaitingOn | null,
  codeOf: ReadonlyMap<string, string>,
) {
  const code = (id: string | null) => (id ? (codeOf.get(id) ?? null) : null);
  if (!waiting) return null;
  switch (waiting.kind) {
    case "email": {
      const id = code(waiting.emailId);
      return id ? { kind: "email" as const, emailId: id } : null;
    }
    case "order":
      return {
        kind: "order" as const,
        orderId: waiting.orderId,
        vendorId: code(waiting.vendorId),
      };
    case "payment":
      return {
        ...waiting,
        vendorId: code(waiting.vendorId),
        accountId: code(waiting.accountId),
      };
    case "purchase": {
      const id = code(waiting.purchaseId);
      return id ? { kind: "purchase" as const, purchaseId: id } : null;
    }
    default:
      return { ...waiting, vendorId: code(waiting.vendorId) };
  }
}

/** Record ids an outcome shows by shortcode: its Runs and waiting targets. */
function outcomeReferenceIds(
  recorded: readonly RecordedOutcome[],
  holderId: string | null,
) {
  const ids = new Set<string>(holderId ? [holderId] : []);
  for (const entry of recorded) {
    ids.add(entry.runId);
    if (entry.judgment.kind !== "unresolved" || !entry.judgment.waitingOn)
      continue;
    for (const [key, value] of Object.entries(entry.judgment.waitingOn))
      if (
        typeof value === "string" &&
        ["emailId", "vendorId", "purchaseId", "accountId"].includes(key)
      )
        ids.add(value);
  }
  return [...ids];
}

/** Which import outcome an Email shows before its waiting details apply. */
function importOutcomeKind(input: {
  latestBySlot: ReadonlyMap<string, CurrentDecisionRow>;
  prediction: typeof emailClassificationObservation.$inferSelect | undefined;
  holder: HoldingRun | undefined;
  recorded: RecordedOutcome | undefined;
  chosen: MailOutcomeJudgment | null;
  judgment: MailOutcomeJudgment | undefined;
  reclassifiedUnrelated: boolean;
  classification: MailboxClassification | null;
  accepted: boolean;
  linked: boolean;
}) {
  const { judgment, reclassifiedUnrelated } = input;
  if (input.accepted) return "imported";
  if (
    input.classification === "unrelated" &&
    input.latestBySlot.has("assignment:classification")
  )
    return "unrelated";
  const held = heldOutcome(input.holder, input.recorded, input.prediction, {
    linked: input.linked,
    decided: input.chosen !== null,
    reclassifiedUnrelated,
  });
  if (held) return held;
  if (input.linked) return "linked";
  if (judgment?.kind === "unresolved")
    return reclassifiedUnrelated
      ? "unrelated"
      : MAIL_IMPORT_GAP_OUTCOME[MAIL_IMPORT_GAP_EXECUTOR[judgment.category]];
  return (
    judgment?.kind ??
    (input.classification === "unrelated" ? "unrelated" : "not_imported")
  );
}

/**
 * An Email's import outcome: accepted order evidence imported it; otherwise
 * its holding Run, a member's choice or the latest recorded judgment of the
 * current checksum decides, and an unresolved judgment maps its category to
 * who acts next.
 */
function emailOutcomeDetail(input: {
  decision: ReturnType<typeof currentMailJudgment>;
  row: typeof email.$inferSelect;
  latestBySlot: ReadonlyMap<string, CurrentDecisionRow>;
  prediction: typeof emailClassificationObservation.$inferSelect | undefined;
  recorded: readonly RecordedOutcome[];
  holder: (HoldingRun & { shortcode: string }) | undefined;
  codeOf: ReadonlyMap<string, string>;
  classification: MailboxClassification | null;
  accepted: boolean;
  linked: boolean;
  /** A quiet missing-fact card is open asking who bought this order. */
  askingPurchaser: boolean;
  /** What an open review of this mail's own order asks. */
  openReview: string | null;
}): EmailImportOutcomeDetail {
  const { row, prediction, holder, codeOf } = input;
  const recorded = input.recorded[0];
  const { chosen, judgment } = input.decision;
  const recordedAt = recorded?.completedAt;
  const reclassifiedUnrelated =
    !chosen &&
    input.classification === "unrelated" &&
    prediction?.classification === "unrelated" &&
    (!recordedAt || prediction.createdAt >= recordedAt);
  if (input.askingPurchaser && !input.accepted && !input.linked)
    return emailImportOutcomeDetail.parse({
      outcome: "needs_member",
      category: "identity_ambiguity",
      executor: "human",
      reason: purchaserPromptSubject(row.sender, row.subject),
      waitingOn: null,
      runId: holder?.shortcode ?? null,
    });
  // Its evidence can be accepted while a member still has to settle its money.
  if (input.openReview !== null)
    return emailImportOutcomeDetail.parse({
      outcome: "needs_member",
      category: null,
      executor: "human",
      reason: input.openReview,
      waitingOn: null,
      runId: holder?.shortcode ?? null,
    });
  const outcome = importOutcomeKind({
    ...input,
    recorded,
    chosen,
    judgment,
    reclassifiedUnrelated,
  });
  const unresolved =
    judgment?.kind === "unresolved" &&
    !input.accepted &&
    !input.linked &&
    outcome !== "unrelated"
      ? judgment
      : null;
  const waitingOn = waitingTarget(unresolved?.waitingOn ?? null, codeOf);
  const missingTarget =
    outcome === "waiting" &&
    unresolved?.category === "missing_evidence" &&
    !waitingOn;
  const resolved = missingTarget ? "needs_research" : outcome;
  // Unresolved agent retries without new evidence stop after the attempt
  // budget at this checksum.
  const unresolvedRuns = new Set(
    input.recorded
      .filter((entry) => entry.judgment.kind === "unresolved")
      .map((entry) => entry.runId),
  ).size;
  const exhausted =
    resolved === "needs_research" &&
    !waitingOn &&
    (importAttemptsExhausted(row) ||
      unresolvedRuns >= MAIL_IMPORT_ATTEMPTS_PER_REVISION);
  return emailImportOutcomeDetail.parse({
    outcome: exhausted ? "unresolved_exhausted" : resolved,
    category: unresolved?.category ?? null,
    executor: exhausted
      ? null
      : missingTarget
        ? "agent"
        : unresolved
          ? MAIL_IMPORT_GAP_EXECUTOR[unresolved.category]
          : null,
    reason:
      unresolved?.reason ??
      (judgment?.kind === "unrelated" ? judgment.reason : null),
    waitingOn,
    runId:
      holder?.shortcode ??
      (recorded ? (codeOf.get(recorded.runId) ?? null) : null),
  });
}

export const EMAIL_PURCHASER_SEARCHES = [
  "email_mailbox_owner",
  "account_ownership",
] as const;

/** What `reconcileEmail` asks the member about one Email, if anything. */
export type EmailNeedsYouPlan =
  | { kind: "none" }
  | { kind: "ask_purchaser"; missingFact: NeedsYouMissingFact };

/**
 * Zero-review contract for one Email. Order-to-Email ties are reversible and
 * never ask. The purchaser is asked only when nothing can supply it: no
 * member choice, no mailbox owner to infer from, and an order material enough
 * to matter (at least `MISSING_FACT_SINGLE_ROW_MIN_MINOR`). Then it is one
 * quiet `missing_fact` card, never a blocking alert.
 */
export function planEmailNeedsYou(input: {
  settled: boolean;
  askPurchaser: boolean;
  hasPurchaserDecision: boolean;
  mailboxOwnerId: string | null;
  orderAmountMinor: bigint | null;
}): EmailNeedsYouPlan {
  if (
    input.settled ||
    !input.askPurchaser ||
    input.hasPurchaserDecision ||
    input.mailboxOwnerId !== null ||
    input.orderAmountMinor === null
  )
    return { kind: "none" };
  const magnitude =
    input.orderAmountMinor < 0n
      ? -input.orderAmountMinor
      : input.orderAmountMinor;
  if (magnitude < MISSING_FACT_SINGLE_ROW_MIN_MINOR) return { kind: "none" };
  return {
    kind: "ask_purchaser",
    missingFact: {
      fact: "Which household member made this purchase?",
      searchesTried: [...EMAIL_PURCHASER_SEARCHES],
      supplier: "member",
      unblocksCount: 1,
      materialityMinor: Number(magnitude),
    },
  };
}

/**
 * The largest order amount this Email evidences: its linked Purchases'
 * stated totals and its own USD order extractions.
 */
export function emailOrderAmountMinor(
  purchaseTotals: readonly (bigint | null)[],
  observations: readonly Pick<
    typeof sourceOrderObservation.$inferSelect,
    "extraction"
  >[],
): bigint | null {
  const amounts = [
    ...purchaseTotals,
    ...observations.map(({ extraction }) => {
      const candidate = extraction.candidate;
      return candidate?.currency === "USD" &&
        candidate.printedGrandTotal != null
        ? moneyToMinor(candidate.printedGrandTotal)
        : null;
    }),
  ]
    .filter((amount): amount is bigint => amount !== null)
    .map((amount) => (amount < 0n ? -amount : amount));
  return amounts.length
    ? amounts.reduce((max, amount) => (amount > max ? amount : max))
    : null;
}

/** The Email's mailbox owner when that owner is one household member. */
async function mailboxMemberOwnerId(
  q: ReturnType<typeof repositoryQueries>,
  row: typeof email.$inferSelect,
): Promise<string | null> {
  const [owner] = await q
    .select({ kind: ledgerParty.kind })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.id, row.ledgerPartyId), notDeleted(ledgerParty)))
    .limit(1);
  return owner?.kind === "member" ? row.ledgerPartyId : null;
}

/**
 * `planEmailNeedsYou` with its evidence loaded: a member mailbox owner is the
 * inferred purchaser (a shared household mailbox names no one).
 */
async function resolveEmailNeedsYouPlan(
  db: Database,
  row: typeof email.$inferSelect,
  input: {
    settled: boolean;
    askPurchaser: boolean;
    hasPurchaserDecision: boolean;
    orderAmountMinor: bigint | null;
  },
): Promise<EmailNeedsYouPlan> {
  const asking =
    input.askPurchaser && !input.hasPurchaserDecision && !input.settled;
  return planEmailNeedsYou({
    ...input,
    mailboxOwnerId: asking
      ? await mailboxMemberOwnerId(repositoryQueries(db), row)
      : row.ledgerPartyId,
  });
}

async function syncEmailNeedsYou(
  db: Database,
  row: typeof email.$inferSelect,
  plan: EmailNeedsYouPlan,
): Promise<void> {
  if (plan.kind === "none") {
    await dismissNeedsYouByDedupeKey(db, `purchaser:email:${row.id}`);
    return;
  }
  const members = await repositoryQueries(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
    })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.kind, "member"), notDeleted(ledgerParty)));
  if (members.length === 0) return;
  await upsertNeedsYouQuestion(db, {
    dedupeKey: `purchaser:email:${row.id}`,
    kind: "ambiguous_purchaser",
    urgency: "missing_fact",
    clusterKey: `purchaser:email:${row.id}`,
    prompt: purchaserPromptSubject(row.sender, row.subject),
    primaryEntity: "email",
    primaryEntityId: row.id,
    primaryShortcode: row.shortcode,
    memberPartyId: row.ledgerPartyId,
    actions: members.map((m) => ({
      id: `purchaser:${m.id}`,
      label: `Bought by ${m.name}`,
      kind: "set_purchaser",
      payload: {
        emailId: row.id,
        partyId: m.id,
        partyShortcode: m.shortcode,
        checksum: row.checksum,
      },
    })),
    metadata: {
      sender: row.sender,
      subject: row.subject,
      missingFact: plan.missingFact,
    },
  });
}

const suggestedFact = (purchaseId: string) => ({
  purchaseId,
  eventId: null,
  decisionId: null,
  kind: "suggested" as const,
  changed: false,
  proposedBy: "heuristic" as const,
});

/**
 * The tied Purchase closest to the Email's receipt date (then earliest, then
 * lowest id): a reversible suggestion, never a question.
 */
async function bestTiedPurchaseId(
  q: ReturnType<typeof repositoryQueries>,
  row: typeof email.$inferSelect,
  purchaseIds: readonly string[] | undefined,
): Promise<string | null> {
  if (!purchaseIds?.length) return null;
  const target = householdLocalDate(row.receivedAt ?? row.createdAt);
  const [best] = await q
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(
        inArray(
          purchase.id,
          purchaseIds.map((pid) => parseEntityId("purchase", pid)),
        ),
        notDeleted(purchase),
      ),
    )
    .orderBy(
      sql`abs(${purchase.date} - ${target}::date) NULLS LAST`,
      sql`${purchase.date} NULLS LAST`,
      asc(purchase.id),
    )
    .limit(1);
  return best?.id ?? null;
}

/** Each merged Purchase id's live survivor, following chained merges. */
async function mergeSurvivors(
  q: ReturnType<typeof repositoryQueries>,
  ids: readonly string[],
) {
  const survivorOf = new Map<string, string>();
  let pending = [...ids];
  for (let hop = 0; pending.length && hop < 8; hop++) {
    const redirects = await q
      .select({ id: entityIdentity.id, survivor: entityIdentity.mergedIntoId })
      .from(entityIdentity)
      .where(
        and(
          inArray(entityIdentity.id, pending),
          sql`${entityIdentity.mergedIntoId} IS NOT NULL`,
        ),
      );
    pending = [];
    for (const { id, survivor } of redirects) {
      if (!survivor) continue;
      for (const [from, to] of survivorOf)
        if (to === id) survivorOf.set(from, survivor);
      survivorOf.set(id, survivor);
      pending.push(survivor);
    }
  }
  return survivorOf;
}

/** The recorded Mail import outcomes, holding Run and shortcodes an outcome reads. */
async function loadOutcomeContext(
  q: ReturnType<typeof repositoryQueries>,
  row: typeof email.$inferSelect,
) {
  const [operations, holders] = await Promise.all([
    q
      .select({
        runId: runOperation.runId,
        completedAt: runOperation.completedAt,
        result: runOperation.result,
      })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.kind, "target_outcome"),
          eq(runOperation.hasMailOutcome, true),
          eq(runOperation.targetEntityId, row.id),
        ),
      )
      .orderBy(
        sql`${runOperation.completedAt} DESC NULLS LAST`,
        desc(runOperation.id),
      ),
    row.runId
      ? q
          .select({
            id: run.id,
            shortcode: run.shortcode,
            status: run.status,
            retiredAt: run.retiredAt,
            createdAt: run.createdAt,
          })
          .from(run)
          .where(
            and(
              eq(run.id, row.runId),
              eq(run.purpose, "mail_import"),
              notDeleted(run),
            ),
          )
      : Promise.resolve([]),
  ]);
  const recorded = recordedMailOutcomes(operations, row);
  const holder = holders[0];
  const referenceIds = outcomeReferenceIds(recorded, holder?.id ?? null);
  const codes = referenceIds.length
    ? await q
        .select({ id: entityIdentity.id, shortcode: entityIdentity.shortcode })
        .from(entityIdentity)
        .where(inArray(entityIdentity.id, referenceIds))
    : [];
  const codeOf = new Map(
    codes.flatMap((entry) =>
      entry.shortcode ? [[entry.id, entry.shortcode] as const] : [],
    ),
  );
  return { recorded, holder, codeOf };
}

async function appendSuggestedPurchaseEvidence(
  db: Database,
  emailId: typeof email.$inferSelect.id,
  linkedPurchaseIds: Set<string>,
  factInputs: Array<{
    purchaseId: string;
    eventId: string | null;
    decisionId: string | null;
    kind: EmailPurchaseFact["kind"];
    changed: boolean;
    proposedBy: EmailPurchaseFact["proposedBy"];
  }>,
) {
  const liveEvidence = await readEmailPurchaseEvidence(
    db,
    [emailId],
    null,
    "respect",
    "live",
  );
  for (const ev of liveEvidence) {
    if (ev.kind !== "suggested") continue;
    const eventId = ev.eventId ?? null;
    if (
      factInputs.some(
        (f) => f.purchaseId === ev.purchaseId && f.eventId === eventId,
      )
    ) {
      continue;
    }
    linkedPurchaseIds.add(ev.purchaseId);
    factInputs.push({
      purchaseId: ev.purchaseId,
      eventId,
      decisionId: ev.decisionId ?? null,
      kind: "suggested",
      changed: ev.changed,
      proposedBy: ev.proposedBy,
    });
  }
}

/**
 * Direct transactional replacement for `emailState` reconciler (ADR 0036).
 * Collapses email state reconciliation to direct updates of `Email`,
 * `EmailPurchaseLink`, and `NeedsYouQuestion`.
 */
type EmailLinkRowInput = {
  purchaseId: typeof purchase.$inferSelect.id;
  kind: EmailPurchaseFact["kind"];
  sourceOrderId: string | null;
  eventId: string | null;
  decisionId: string | null;
  source: EmailPurchaseFact["proposedBy"];
  acceptedAt: Date | null;
  changed: boolean;
  ownerEligible: boolean;
};

const normalizeLinkKey = (item: {
  purchaseId: string;
  kind: string;
  sourceOrderId: string | null;
  eventId: string | null;
  decisionId: string | null;
  source: string | null;
  acceptedAt: Date | null;
  changed: boolean;
  ownerEligible: boolean;
}) =>
  [
    item.purchaseId,
    item.kind,
    item.sourceOrderId ?? "",
    item.eventId ?? "",
    item.decisionId ?? "",
    item.source ?? "",
    item.acceptedAt?.toISOString() ?? "",
    item.changed ? "1" : "0",
    item.ownerEligible ? "1" : "0",
  ].join("\u001f");

async function persistEmailReconcileResult(
  q: ReturnType<typeof repositoryQueries>,
  params: {
    row: typeof email.$inferSelect;
    existingLinks: Array<{
      purchaseId: string;
      kind: string;
      sourceOrderId: string | null;
      eventId: string | null;
      decisionId: string | null;
      source: string | null;
      acceptedAt: Date | null;
      changed: boolean;
      ownerEligible: boolean;
    }>;
    nextLinkRows: EmailLinkRowInput[];
    nextClassification: typeof email.$inferSelect.classification;
    nextStage: typeof email.$inferSelect.classificationStage;
    nextReason: typeof email.$inferSelect.classificationReason;
    nextVersion: typeof email.$inferSelect.classificationVersion;
    nextStatus: typeof email.$inferSelect.status;
    nextAttributedVendorId: typeof email.$inferSelect.attributedVendorId;
    nextLinkState: typeof email.$inferSelect.linkState;
    nextFunnelAccepted: boolean;
    nextFunnelLinked: boolean;
    nextFunnelFailed: boolean;
    nextFunnelPreviewState: typeof email.$inferSelect.funnelPreviewState;
    nextLatestOutcome: typeof email.$inferSelect.latestOutcome;
    outcomeDetail: typeof email.$inferSelect.latestOutcomeDetail;
  },
) {
  const { row, existingLinks, nextLinkRows } = params;
  const existingKeys = existingLinks.map(normalizeLinkKey).sort();
  const nextKeys = nextLinkRows.map(normalizeLinkKey).sort();
  const linksChanged = !isEqual(existingKeys, nextKeys);

  const now = new Date();
  if (linksChanged) {
    await q
      .delete(emailPurchaseLink)
      .where(eq(emailPurchaseLink.emailId, row.id));
    if (nextLinkRows.length > 0) {
      await q.insert(emailPurchaseLink).values(
        nextLinkRows.map((link) => ({
          emailId: row.id,
          purchaseId: link.purchaseId,
          kind: link.kind,
          sourceOrderId: link.sourceOrderId,
          eventId: link.eventId,
          decisionId: link.decisionId,
          source: link.source,
          acceptedAt: link.acceptedAt,
          changed: link.changed,
          ownerEligible: link.ownerEligible,
          updatedAt: now,
        })),
      );
    }
  }

  const coreChanged =
    params.nextClassification !== row.classification ||
    params.nextStage !== row.classificationStage ||
    params.nextReason !== row.classificationReason ||
    params.nextVersion !== row.classificationVersion ||
    params.nextStatus !== row.status;

  const projectionChanged =
    linksChanged ||
    row.projectionComputedAt === null ||
    params.nextAttributedVendorId !== row.attributedVendorId ||
    params.nextLinkState !== row.linkState ||
    params.nextFunnelAccepted !== row.funnelAccepted ||
    params.nextFunnelLinked !== row.funnelLinked ||
    params.nextFunnelFailed !== row.funnelFailed ||
    params.nextFunnelPreviewState !== row.funnelPreviewState ||
    params.nextLatestOutcome !== row.latestOutcome ||
    !isEqual(row.latestOutcomeDetail, params.outcomeDetail);

  if (coreChanged || projectionChanged) {
    // Canonical lock order: update MailboxMessage before Email.
    if (
      coreChanged &&
      (row.classification !== params.nextClassification ||
        row.classificationVersion !== params.nextVersion)
    ) {
      await q
        .update(mailboxMessage)
        .set({
          classification: params.nextClassification,
          classificationVersion: params.nextVersion,
          lastSeenAt: now,
        })
        .where(
          and(
            eq(mailboxMessage.emailId, row.id),
            sql`(${mailboxMessage.classification} IS DISTINCT FROM ${params.nextClassification} OR ${mailboxMessage.classificationVersion} IS DISTINCT FROM ${params.nextVersion})`,
          ),
        );
    }
    await q
      .update(email)
      .set({
        ...(coreChanged
          ? {
              classification: params.nextClassification,
              classificationStage: params.nextStage,
              classificationReason: params.nextReason,
              classificationVersion: params.nextVersion,
              status: params.nextStatus,
              updatedAt: now,
            }
          : {
              // Projection-only updates must not bump updatedAt (Drizzle's $onUpdate
              // would otherwise advance it past RunOperation.completedAt and break
              // mail-import readmission checks).
              updatedAt: sql`${email.updatedAt}`,
            }),
        ...(projectionChanged
          ? {
              attributedVendorId: params.nextAttributedVendorId,
              linkState: params.nextLinkState,
              funnelAccepted: params.nextFunnelAccepted,
              funnelLinked: params.nextFunnelLinked,
              funnelFailed: params.nextFunnelFailed,
              funnelPreviewState: params.nextFunnelPreviewState,
              latestOutcome: params.nextLatestOutcome,
              latestOutcomeDetail: params.outcomeDetail,
              projectionComputedAt: now,
            }
          : {}),
      })
      .where(eq(email.id, row.id));
  }
}

async function loadEmailReconcileInputs(
  db: Database,
  q: ReturnType<typeof repositoryQueries>,
  row: typeof email.$inferSelect,
) {
  const subjectKey = `email:${row.id}`;
  const [
    predictions,
    decisions,
    observations,
    shipmentPurchaseIds,
    existingLinks,
    originals,
    latestPreviews,
  ] = await Promise.all([
    q
      .select()
      .from(emailClassificationObservation)
      .where(
        and(
          eq(emailClassificationObservation.emailId, row.id),
          eq(emailClassificationObservation.application, "applied"),
          sql`${emailClassificationObservation.checksum} IS NOT DISTINCT FROM ${row.checksum}`,
        ),
      )
      .orderBy(
        desc(emailClassificationObservation.createdAt),
        desc(emailClassificationObservation.id),
      )
      .limit(1),
    q
      .select()
      .from(decisionCurrentState)
      .where(eq(decisionCurrentState.subject, subjectKey)),
    q
      .select()
      .from(
        emailOrderObservations(
          sql`${row.id}::uuid`,
          sql`${row.ledgerPartyId}::uuid`,
        ),
      ),
    findPurchasesForEmailViaShipment(db, row.id),
    q
      .select({
        purchaseId: emailPurchaseLink.purchaseId,
        kind: emailPurchaseLink.kind,
        sourceOrderId: emailPurchaseLink.sourceOrderId,
        eventId: emailPurchaseLink.eventId,
        decisionId: emailPurchaseLink.decisionId,
        source: emailPurchaseLink.source,
        acceptedAt: emailPurchaseLink.acceptedAt,
        changed: emailPurchaseLink.changed,
        ownerEligible: emailPurchaseLink.ownerEligible,
      })
      .from(emailPurchaseLink)
      .where(eq(emailPurchaseLink.emailId, row.id)),
    row.orderMailId
      ? q
          .select({ vendorId: orderMail.vendorId })
          .from(orderMail)
          .where(
            and(
              eq(orderMail.id, row.orderMailId),
              eq(orderMail.ledgerPartyId, row.ledgerPartyId),
            ),
          )
          .limit(1)
      : Promise.resolve([]),
    q
      .select({
        status: sql<
          string | null
        >`${emailCandidateObservation.preview}->>'status'`,
      })
      .from(emailCandidateObservation)
      .where(
        and(
          eq(emailCandidateObservation.emailId, row.id),
          sql`${emailCandidateObservation.preview}->>'checksum' = ${row.checksum}`,
        ),
      )
      .orderBy(
        desc(emailCandidateObservation.createdAt),
        desc(emailCandidateObservation.id),
      )
      .limit(1),
  ]);
  return {
    predictions,
    decisions,
    observations,
    shipmentPurchaseIds,
    existingLinks,
    originals,
    latestPreviews,
  };
}

export async function reconcileEmail(
  db: Database,
  emailId: string,
  options?: {
    askPurchaser?: boolean;
    ambiguousPurchaseIds?: readonly string[];
  },
): Promise<ReconcileEmailResult> {
  const id = parseEntityId("email", emailId);
  return repositoryTransactionDatabase(db, async (txDb) => {
    const q = repositoryQueries(txDb);
    await advisoryXactLock(q, "email-reconcile", id);
    return reconcileEmailLocked(txDb, q, id, options);
  });
}

/**
 * Projection-only Email reconciliation: rebuilds `EmailPurchaseLink` and
 * derived `Email` projection columns without touching classification, status,
 * `MailboxMessage`, `NeedsYouQuestion`, or post-commit vendor-sender sync.
 */
export async function reconcileEmailProjection(
  db: Database,
  emailId: string,
): Promise<ReconcileEmailResult> {
  const id = parseEntityId("email", emailId);
  return repositoryTransactionDatabase(db, async (txDb) => {
    const q = repositoryQueries(txDb);
    await advisoryXactLock(q, "email-reconcile", id);
    return reconcileEmailLocked(txDb, q, id, { projectionOnly: true });
  });
}

async function resolveEmailStatusAndPurchaserAsk(
  db: Database,
  q: ReturnType<typeof repositoryQueries>,
  params: {
    row: typeof email.$inferSelect;
    nextClassification: typeof email.$inferSelect.classification;
    linked: boolean;
    latestBySlot: ReadonlyMap<string, CurrentDecisionRow>;
    purchaseRows: ReadonlyArray<typeof purchase.$inferSelect>;
    observations: Parameters<typeof emailOrderAmountMinor>[1];
    options?: { askPurchaser?: boolean; projectionOnly?: boolean };
  },
): Promise<{
  nextStatus: typeof email.$inferSelect.status;
  askingPurchaser: boolean;
}> {
  const { row, nextClassification, linked } = params;
  if (params.options?.projectionOnly) {
    const openAsk = await q
      .select({ id: needsYouQuestion.id })
      .from(needsYouQuestion)
      .where(
        and(
          eq(needsYouQuestion.dedupeKey, `purchaser:email:${row.id}`),
          eq(needsYouQuestion.status, "open"),
        ),
      )
      .limit(1);
    return { nextStatus: row.status, askingPurchaser: openAsk.length > 0 };
  }

  const nextStatus =
    (row.status === emailStatus.enum.unsettled && linked) ||
    (row.status === emailStatus.enum.pending &&
      nextClassification === "unrelated" &&
      !linked)
      ? emailStatus.enum.completed
      : row.status;

  const hasPurchaserDecision =
    params.latestBySlot.get("assignment:purchaser")?.kind === "set";
  const emailSettled =
    nextStatus === emailStatus.enum.completed ||
    nextStatus === emailStatus.enum.excluded ||
    nextStatus === emailStatus.enum.deleted ||
    linked;

  const needsYouPlan = await resolveEmailNeedsYouPlan(db, row, {
    settled: emailSettled,
    askPurchaser: Boolean(params.options?.askPurchaser),
    hasPurchaserDecision,
    orderAmountMinor: emailOrderAmountMinor(
      params.purchaseRows.map((p) => p.statedTotal),
      params.observations,
    ),
  });
  await syncEmailNeedsYou(db, row, needsYouPlan);
  return {
    nextStatus,
    askingPurchaser: needsYouPlan.kind === "ask_purchaser",
  };
}

async function reconcileEmailLocked(
  db: Database,
  q: ReturnType<typeof repositoryQueries>,
  id: ReturnType<typeof parseEntityId<"email">>,
  options?: {
    askPurchaser?: boolean;
    ambiguousPurchaseIds?: readonly string[];
    projectionOnly?: boolean;
  },
): Promise<ReconcileEmailResult> {
  const [row] = await q
    .select()
    .from(email)
    .where(and(eq(email.id, id), notDeleted(email)))
    .limit(1);

  if (!row) return { kind: "missing" };

  const {
    predictions,
    decisions,
    observations,
    shipmentPurchaseIds,
    existingLinks,
    originals,
    latestPreviews,
  } = await loadEmailReconcileInputs(db, q, row);

  const latestBySlot = new Map<string, CurrentDecisionRow>();
  for (const d of decisions) {
    latestBySlot.set(`${d.channel}:${d.slot}`, d);
  }

  // 1. Resolve classification (member override wins over latest prediction).
  const projectionOnly = Boolean(options?.projectionOnly);
  const resolvedClass = projectionOnly
    ? {
        classification: row.classification,
        stage: row.classificationStage,
        reason: row.classificationReason,
        version: row.classificationVersion,
      }
    : resolveEmailClassification(row, latestBySlot, predictions);
  const {
    classification: nextClassification,
    stage: nextStage,
    reason: nextReason,
    version: nextVersion,
  } = resolvedClass;

  // 2. Gather Purchase links from SourceOrderObservation, DecisionCurrentState link:*, and Shipments.
  const linkedPurchaseIds = new Set<string>();
  const factInputs: Array<{
    purchaseId: string;
    sourceOrderId?: string | null;
    eventId: string | null;
    decisionId: string | null;
    kind: EmailPurchaseFact["kind"];
    changed: boolean;
    proposedBy: EmailPurchaseFact["proposedBy"];
    acceptedAt?: Date | null;
  }> = [];

  for (const obs of observations) {
    if (!obs.purchaseId) continue;
    linkedPurchaseIds.add(obs.purchaseId);
    factInputs.push({
      purchaseId: obs.purchaseId,
      sourceOrderId: obs.id,
      eventId: null,
      decisionId: null,
      kind: "accepted",
      changed: obs.changed,
      proposedBy: "import",
      acceptedAt: obs.createdAt,
    });
  }

  for (const [k, d] of latestBySlot) {
    if (!k.startsWith("assignment:link:") || d.kind !== "set") continue;
    const rawTarget = k.slice("assignment:link:".length);
    const [purchaseId, eventId] = rawTarget.split(":");
    if (!purchaseId) continue;
    const value = readLinkDecisionForOriginal(d.value, row.orderMailId);
    if (!value) continue;
    linkedPurchaseIds.add(purchaseId);
    factInputs.push({
      purchaseId,
      eventId: eventId || null,
      decisionId: d.decisionId,
      kind: value.decision,
      changed:
        value.evidenceChecksum != null &&
        row.checksum != null &&
        value.evidenceChecksum !== row.checksum,
      proposedBy: normalizeLinkProposer(value.proposedBy ?? d.actorKind),
    });
  }
  // A choice on a retained event follows the event's original to the Email
  // that holds it now, whichever Email it was recorded on.
  const eventLinks = emailLinkDecisionsReadForEmail(sql`${row.id}::uuid`);
  const heldLinks = await q
    .select()
    .from(eventLinks)
    .where(and(eq(eventLinks.emailId, row.id), eq(eventLinks.active, true)));
  for (const held of heldLinks) {
    if (factInputs.some((fact) => fact.decisionId === held.id)) continue;
    const kind = linkDecisionValue.shape.decision.safeParse(held.decision);
    if (!kind.success) continue;
    linkedPurchaseIds.add(held.purchaseId);
    factInputs.push({
      purchaseId: held.purchaseId,
      eventId: held.eventId,
      decisionId: held.id,
      kind: kind.data,
      changed: row.checksum != null && held.evidenceChecksum !== row.checksum,
      proposedBy: normalizeLinkProposer(
        held.proposedBy ?? (held.authority === "member" ? "member" : "system"),
      ),
    });
  }

  const nextAttributedVendorId = originals[0]?.vendorId ?? null;
  const { recorded, holder, codeOf } = await loadOutcomeContext(q, row);
  const decision = currentMailJudgment(row, latestBySlot, recorded[0]);
  const parcelPurchaseIds = await parcelPurchasesOfEmail(
    db,
    row,
    nextAttributedVendorId,
    decision.judgment,
    shipmentPurchaseIds,
  );
  for (const purchaseId of parcelPurchaseIds) {
    linkedPurchaseIds.add(purchaseId);
    factInputs.push({
      purchaseId,
      eventId: null,
      decisionId: null,
      kind: "linked",
      changed: false,
      proposedBy: "import",
    });
  }

  // Include live heuristic Purchase suggestions (amount/date or exact-order matches
  // not already decided by a member choice or accepted observation).
  await appendSuggestedPurchaseEvidence(
    db,
    row.id,
    linkedPurchaseIds,
    factInputs,
  );
  // An order-to-Email tie suggests its best candidate instead of asking.
  const tieWinner = await bestTiedPurchaseId(
    q,
    row,
    options?.ambiguousPurchaseIds,
  );
  if (tieWinner && !linkedPurchaseIds.has(tieWinner)) {
    linkedPurchaseIds.add(tieWinner);
    factInputs.push(suggestedFact(tieWinner));
  }

  // A merged Purchase's links, evidence and dismissals follow its survivor.
  const survivorOf = await mergeSurvivors(q, [...linkedPurchaseIds]);
  for (const fact of factInputs)
    fact.purchaseId = survivorOf.get(fact.purchaseId) ?? fact.purchaseId;
  for (const survivor of survivorOf.values()) linkedPurchaseIds.add(survivor);
  // A member's refusal of a Purchase outlasts every automatic link to it, such
  // as one a parcel gives. Only the member's own link, or an accepted import
  // source, still ties the Email to it.
  const memberLinks = heldLinks.filter((held) => held.authority === "member");
  const refused = new Set(
    memberLinks
      .filter((held) => held.decision !== "linked")
      .map((held) => survivorOf.get(held.purchaseId) ?? held.purchaseId),
  );
  const linkFacts = factInputs.filter(
    (fact) =>
      fact.kind !== "linked" ||
      !refused.has(fact.purchaseId) ||
      memberLinks.some((held) => held.id === fact.decisionId),
  );
  const purchaseIdList = [...linkedPurchaseIds].map((pid) =>
    parseEntityId("purchase", pid),
  );
  const purchaseRows = purchaseIdList.length
    ? await q
        .select()
        .from(purchase)
        .where(and(inArray(purchase.id, purchaseIdList), notDeleted(purchase)))
    : [];
  const purchaseById = new Map(purchaseRows.map((p) => [p.id, p]));

  const accountOwnerById = await loadVendorAccountOwners(
    db,
    purchaseRows.map((p) => p.vendorAccountId),
  );

  const gates = new Map(
    purchaseRows.map((p) => [
      p.id,
      {
        id: p.id,
        vendorId: p.vendorId,
        ownerId:
          p.purchaserOverrideId ??
          (p.vendorAccountId
            ? (accountOwnerById.get(p.vendorAccountId) ?? null)
            : null),
      },
    ]),
  );

  const facts: EmailPurchaseFact[] = [];
  const nextLinkRows: EmailLinkRowInput[] = [];
  for (const f of linkFacts) {
    const p = purchaseById.get(parseEntityId("purchase", f.purchaseId));
    if (!p) continue;
    const parsedFact = emailPurchaseFact.parse({
      purchaseId: p.id,
      purchaseShortcode: p.shortcode,
      vendorId: p.vendorId,
      eventId: f.eventId,
      decisionId: f.decisionId,
      kind: f.kind,
      changed: f.changed,
      proposedBy: f.proposedBy,
    });
    facts.push(parsedFact);
    const gate = gates.get(p.id);
    nextLinkRows.push({
      purchaseId: p.id,
      kind: parsedFact.kind,
      sourceOrderId: f.sourceOrderId ?? null,
      eventId: parsedFact.eventId,
      decisionId: parsedFact.decisionId ?? null,
      source: parsedFact.proposedBy,
      acceptedAt: f.acceptedAt ?? null,
      changed: parsedFact.changed,
      ownerEligible:
        gate !== undefined &&
        (gate.ownerId === null || gate.ownerId === row.ledgerPartyId),
    });
  }

  const links = foldScopedEmailPurchaseFacts({
    facts,
    emailId: row.id,
    ownerId: row.ledgerPartyId,
    purchases: gates,
  });
  const linked = links.some((l) => l.state === "linked");

  // 3. Determine Email status and dismiss/open NeedsYouQuestion (skipped when projectionOnly).
  const { nextStatus, askingPurchaser } =
    await resolveEmailStatusAndPurchaserAsk(db, q, {
      row,
      nextClassification,
      linked,
      latestBySlot,
      purchaseRows,
      observations,
      options,
    });

  // 4. Compute outcome and relational projection / funnel fields.
  const nextFunnelAccepted = links.some((l) => l.accepted);
  const outcomeDetail = emailOutcomeDetail({
    decision,
    row,
    latestBySlot,
    prediction: predictions[0],
    recorded,
    holder,
    codeOf,
    classification: nextClassification,
    accepted: nextFunnelAccepted,
    linked,
    askingPurchaser,
    openReview: await openSourceReview(
      db,
      row.ledgerPartyId,
      observations.map(({ id }) => id),
    ),
  });

  const nextLinkState = strongestLinkState(links);
  const nextFunnelLinked = linked;
  const nextFunnelFailed = outcomeDetail.outcome === "failed";
  const nextFunnelPreviewState = latestPreviews[0]?.status ?? null;
  const nextLatestOutcome = outcomeDetail.outcome;

  await persistEmailReconcileResult(q, {
    row,
    existingLinks,
    nextLinkRows,
    nextClassification,
    nextStage,
    nextReason,
    nextVersion,
    nextStatus,
    nextAttributedVendorId,
    nextLinkState,
    nextFunnelAccepted,
    nextFunnelLinked,
    nextFunnelFailed,
    nextFunnelPreviewState,
    nextLatestOutcome,
    outcomeDetail,
  });

  if (!projectionOnly) {
    // Household-wide vendor_sender question reconciliation runs after the enclosing
    // transaction commits (outside `cubby:money`) under a per-sender advisory lock.
    await scheduleVendorSenderNeedsYouSyncForEmail(db, {
      emailId: row.id,
      sender: row.sender,
    });
  }

  return {
    kind: "reconciled",
    emailId: row.id,
    shortcode: row.shortcode,
    classification: nextClassification,
    status: nextStatus,
    linked,
  };
}

/**
 * Reconciles a set of Emails with bounded concurrency, skipping duplicates and
 * soft-deleted rows up front so `derived.drain` batches stay pool-safe.
 */
export async function reconcileEmails(
  db: Database,
  emailIds: readonly string[],
  concurrency = 4,
): Promise<ReconcileEmailResult[]> {
  const uniqueIds = [...new Set(emailIds)];
  if (uniqueIds.length === 0) return [];
  const liveRows = await repositoryQueries(db)
    .select({ id: email.id })
    .from(email)
    .where(
      and(
        inArray(
          email.id,
          uniqueIds.map((id) => parseEntityId("email", id)),
        ),
        notDeleted(email),
      ),
    );
  const liveIds = liveRows.map((r) => r.id);
  const results: ReconcileEmailResult[] = [];
  for (let start = 0; start < liveIds.length; start += concurrency) {
    const batch = liveIds.slice(start, start + concurrency);
    const batchResults = await Promise.all(
      batch.map((id) => reconcileEmail(db, id)),
    );
    results.push(...batchResults);
  }
  return results;
}
