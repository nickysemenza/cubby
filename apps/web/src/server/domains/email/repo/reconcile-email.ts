import {
  emailImportOutcomeDetail,
  type EmailImportOutcomeDetail,
  MAIL_IMPORT_GAP_EXECUTOR,
  MAIL_IMPORT_GAP_OUTCOME,
} from "@cubby/schemas/email-fields";
import {
  emailPurchaseFact,
  emailRelationshipResult,
} from "@cubby/schemas/email-relationship-facts";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  emailStatus,
  mailboxClassification,
  type MailboxClassification,
  mailboxClassificationStage,
} from "@cubby/schemas/mailbox-research";
import { runStatusEnded } from "@cubby/schemas/run-work-progress";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { distinctSenderDomain } from "~/lib/vendor/domains";
import type { Database } from "~/server/db/database";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { emailReadSnapshot } from "~/server/db/read-snapshot-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  emailClassificationObservation,
  ledgerParty,
  purchase,
  run,
  runOperation,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { emailLinkDecisionsReadForEmail } from "~/server/domains/email/repo/email-decision-sql";
import {
  foldScopedEmailPurchaseFacts,
  readEmailPurchaseEvidence,
  strongestLinkState,
} from "~/server/domains/email/repo/email-purchase-links";
import {
  dismissNeedsYouForRecord,
  upsertNeedsYouQuestion,
} from "~/server/domains/needs-you/repo/needs-you";
import {
  importAttemptsExhausted,
  MAIL_IMPORT_ATTEMPTS_PER_REVISION,
} from "~/server/domains/purchase-import/repo/mail-run-membership";
import { findPurchasesForEmailViaShipment } from "~/server/domains/purchase-money/repo/fulfillment-graph";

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
  decision: z.enum(["linked", "suggested", "dismissed", "distinct"]),
  evidenceChecksum: z.string().nullable().optional(),
  proposedBy: z
    .enum(["agent", "heuristic", "import", "member", "system"])
    .nullable()
    .optional(),
});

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
  const domain = sender ? distinctSenderDomain(sender) : null;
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
function resolveEmailClassification(
  row: typeof email.$inferSelect,
  latestBySlot: ReadonlyMap<string, typeof decision.$inferSelect>,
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
function chosenMailOutcome(
  row: typeof email.$inferSelect,
  latestBySlot: ReadonlyMap<string, typeof decision.$inferSelect>,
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
    return null;
  const parsed = mailImportOutcome.safeParse(chosen.value);
  return parsed.success ? parsed.data : null;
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
  latestBySlot: ReadonlyMap<string, typeof decision.$inferSelect>;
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
  row: typeof email.$inferSelect;
  latestBySlot: ReadonlyMap<string, typeof decision.$inferSelect>;
  prediction: typeof emailClassificationObservation.$inferSelect | undefined;
  recorded: readonly RecordedOutcome[];
  holder: (HoldingRun & { shortcode: string }) | undefined;
  codeOf: ReadonlyMap<string, string>;
  classification: MailboxClassification | null;
  accepted: boolean;
  linked: boolean;
  askPurchaser: boolean;
  hasPurchaserDecision: boolean;
}): EmailImportOutcomeDetail {
  const { row, latestBySlot, prediction, holder, codeOf } = input;
  const recorded = input.recorded[0];
  const chosen = chosenMailOutcome(row, latestBySlot, recorded);
  const judgment = chosen ?? recorded?.judgment;
  const recordedAt = recorded?.completedAt;
  const reclassifiedUnrelated =
    !chosen &&
    input.classification === "unrelated" &&
    prediction?.classification === "unrelated" &&
    (!recordedAt || prediction.createdAt >= recordedAt);
  if (
    input.askPurchaser &&
    !input.hasPurchaserDecision &&
    !input.accepted &&
    !input.linked
  )
    return emailImportOutcomeDetail.parse({
      outcome: "needs_member",
      category: "identity_ambiguity",
      executor: "human",
      reason: purchaserPromptSubject(row.sender, row.subject),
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

async function syncEmailNeedsYou(
  db: Database,
  row: typeof email.$inferSelect,
  input: {
    settled: boolean;
    askPurchaser: boolean;
    hasPurchaserDecision: boolean;
    ambiguousPurchaseIds?: readonly string[];
  },
): Promise<void> {
  if (input.settled) {
    await dismissNeedsYouForRecord(db, "email", row.id);
    return;
  }
  const q = repositoryQueries(db);
  if (input.askPurchaser && !input.hasPurchaserDecision) {
    const members = await q
      .select({
        id: ledgerParty.id,
        shortcode: ledgerParty.shortcode,
        name: ledgerParty.name,
      })
      .from(ledgerParty)
      .where(and(eq(ledgerParty.kind, "member"), notDeleted(ledgerParty)));
    if (members.length > 0) {
      await upsertNeedsYouQuestion(db, {
        dedupeKey: `purchaser:email:${row.id}`,
        kind: "ambiguous_purchaser",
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
        },
      });
    }
    return;
  }
  if (input.ambiguousPurchaseIds?.length) {
    const tieIds = input.ambiguousPurchaseIds.map((pid) =>
      parseEntityId("purchase", pid),
    );
    const tiePurchases = await q
      .select({ id: purchase.id, shortcode: purchase.shortcode })
      .from(purchase)
      .where(and(inArray(purchase.id, tieIds), notDeleted(purchase)));
    for (const candidate of tiePurchases) {
      await upsertNeedsYouQuestion(db, {
        dedupeKey: `duplicate:email_purchase:${row.id}|${candidate.id}`,
        kind: "duplicate_or_conflict",
        clusterKey: `email-purchase-tie:${row.id}`,
        prompt: "Does this email confirm this purchase?",
        primaryEntity: "email",
        primaryEntityId: row.id,
        primaryShortcode: row.shortcode,
        secondaryEntity: "purchase",
        secondaryEntityId: candidate.id,
        secondaryShortcode: candidate.shortcode,
        memberPartyId: row.ledgerPartyId,
        actions: [
          {
            id: `link:${candidate.id}`,
            label: `Link to ${candidate.shortcode}`,
            kind: "merge_same",
            payload: { emailId: row.id, purchaseId: candidate.id },
          },
          {
            id: `distinct:${candidate.id}`,
            label: "Different purchase",
            kind: "keep_distinct",
            payload: { emailId: row.id, purchaseId: candidate.id },
          },
        ],
      });
    }
  }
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
          sql`${runOperation.result}->'mailOutcome' IS NOT NULL`,
          sql`${runOperation.result} #>> '{target,entityId}' = ${row.id}::text`,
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
 * `EmailReadSnapshot`, and `NeedsYouQuestion` (strict 3-item contract).
 */
export async function reconcileEmail(
  db: Database,
  emailId: string,
  options?: {
    askPurchaser?: boolean;
    ambiguousPurchaseIds?: readonly string[];
  },
): Promise<ReconcileEmailResult> {
  const q = repositoryQueries(db);
  const id = parseEntityId("email", emailId);
  const [row] = await q
    .select()
    .from(email)
    .where(and(eq(email.id, id), notDeleted(email)))
    .limit(1);

  if (!row) return { kind: "missing" };

  const subjectKey = `email:${row.id}`;
  const [
    predictions,
    decisions,
    observations,
    shipmentLinksMap,
    existingSnapshots,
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
      .from(decision)
      .where(eq(decision.subject, subjectKey))
      .orderBy(desc(decision.at), desc(decision.id)),
    q
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.emailId, row.id)),
    findPurchasesForEmailViaShipment(db, [row.id]),
    q
      .select()
      .from(emailReadSnapshot)
      .where(eq(emailReadSnapshot.entityId, row.id))
      .limit(1),
  ]);

  const latestBySlot = new Map<string, typeof decision.$inferSelect>();
  for (const d of decisions) {
    const k = `${d.channel}:${d.slot}`;
    if (!latestBySlot.has(k)) latestBySlot.set(k, d);
  }

  // 1. Resolve classification (member override wins over latest prediction).
  const resolvedClass = resolveEmailClassification(
    row,
    latestBySlot,
    predictions,
  );
  const nextClassification = resolvedClass.classification;
  const nextStage = resolvedClass.stage;
  const nextReason = resolvedClass.reason;
  const nextVersion = resolvedClass.version;

  // 2. Gather Purchase links from SourceOrderObservation, Decision link:*, and Shipments.
  const linkedPurchaseIds = new Set<string>();
  const factInputs: Array<{
    purchaseId: string;
    eventId: string | null;
    decisionId: string | null;
    kind: EmailPurchaseFact["kind"];
    changed: boolean;
    proposedBy: EmailPurchaseFact["proposedBy"];
  }> = [];

  for (const obs of observations) {
    if (!obs.purchaseId) continue;
    linkedPurchaseIds.add(obs.purchaseId);
    factInputs.push({
      purchaseId: obs.purchaseId,
      eventId: null,
      decisionId: null,
      kind: "accepted",
      changed: false,
      proposedBy: "import",
    });
  }

  for (const [k, d] of latestBySlot) {
    if (!k.startsWith("assignment:link:") || d.kind !== "set") continue;
    const rawTarget = k.slice("assignment:link:".length);
    const [purchaseId, eventId] = rawTarget.split(":");
    if (!purchaseId) continue;
    const parsed = linkDecisionValue.safeParse(d.value);
    if (!parsed.success) continue;
    linkedPurchaseIds.add(purchaseId);
    factInputs.push({
      purchaseId,
      eventId: eventId || null,
      decisionId: d.id,
      kind: parsed.data.decision,
      changed:
        parsed.data.evidenceChecksum != null &&
        row.checksum != null &&
        parsed.data.evidenceChecksum !== row.checksum,
      proposedBy: normalizeLinkProposer(parsed.data.proposedBy ?? d.actorKind),
    });
  }
  // A choice on a retained event follows the event's original to the Email
  // that holds it now, whichever Email it was recorded on.
  const eventLinks = emailLinkDecisionsReadForEmail(sql`${row.id}::uuid`);
  for (const held of await q
    .select()
    .from(eventLinks)
    .where(and(eq(eventLinks.emailId, row.id), eq(eventLinks.active, true)))) {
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

  const shipmentLinks = shipmentLinksMap.get(row.id) ?? [];
  for (const sl of shipmentLinks) {
    linkedPurchaseIds.add(sl.purchaseId);
    factInputs.push({
      purchaseId: sl.purchaseId,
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

  // A merged Purchase's links, evidence and dismissals follow its survivor.
  const survivorOf = await mergeSurvivors(q, [...linkedPurchaseIds]);
  for (const fact of factInputs)
    fact.purchaseId = survivorOf.get(fact.purchaseId) ?? fact.purchaseId;
  for (const survivor of survivorOf.values()) linkedPurchaseIds.add(survivor);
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

  const vendorAccountIds = [
    ...new Set(
      purchaseRows
        .map((p) => p.vendorAccountId)
        .filter((v): v is NonNullable<typeof v> => v !== null),
    ),
  ];
  const vendorAccounts = vendorAccountIds.length
    ? await q
        .select({
          id: vendorAccount.id,
          ledgerPartyId: vendorAccount.ledgerPartyId,
        })
        .from(vendorAccount)
        .where(
          and(
            inArray(vendorAccount.id, vendorAccountIds),
            notDeleted(vendorAccount),
          ),
        )
    : [];
  const accountOwnerById = new Map(
    vendorAccounts.map((va) => [va.id, va.ledgerPartyId]),
  );

  const facts: EmailPurchaseFact[] = [];
  for (const f of factInputs) {
    const p = purchaseById.get(parseEntityId("purchase", f.purchaseId));
    if (!p) continue;
    facts.push(
      emailPurchaseFact.parse({
        purchaseId: p.id,
        purchaseShortcode: p.shortcode,
        vendorId: p.vendorId,
        eventId: f.eventId,
        decisionId: f.decisionId,
        kind: f.kind,
        changed: f.changed,
        proposedBy: f.proposedBy,
      }),
    );
  }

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

  const links = foldScopedEmailPurchaseFacts({
    facts,
    emailId: row.id,
    ownerId: row.ledgerPartyId,
    purchases: gates,
    scope: null,
  });
  const linked = links.some((l) => l.state === "linked");

  // 3. Determine Email status and dismiss/open NeedsYouQuestion.
  // Import operations own an Email's status; reconciliation only settles an
  // `unsettled` import once its outcome is linked, and a `pending` Email that
  // a correction or prediction reclassified `unrelated` (ingest completes
  // unrelated mail on arrival, so pending would strand it outside every queue).
  const nextStatus =
    (row.status === emailStatus.enum.unsettled && linked) ||
    (row.status === emailStatus.enum.pending &&
      nextClassification === "unrelated" &&
      !linked)
      ? emailStatus.enum.completed
      : row.status;

  const hasPurchaserDecision =
    latestBySlot.get("assignment:purchaser")?.kind === "set";

  await syncEmailNeedsYou(db, row, {
    settled:
      nextStatus === emailStatus.enum.completed ||
      nextStatus === emailStatus.enum.excluded ||
      nextStatus === emailStatus.enum.deleted ||
      linked,
    askPurchaser: Boolean(options?.askPurchaser),
    hasPurchaserDecision,
    ambiguousPurchaseIds: options?.ambiguousPurchaseIds,
  });

  // 4. Persist Email updates if changed.
  if (
    nextClassification !== row.classification ||
    nextStage !== row.classificationStage ||
    nextReason !== row.classificationReason ||
    nextVersion !== row.classificationVersion ||
    nextStatus !== row.status
  ) {
    await q
      .update(email)
      .set({
        classification: nextClassification,
        classificationStage: nextStage,
        classificationReason: nextReason,
        classificationVersion: nextVersion,
        status: nextStatus,
        updatedAt: new Date(),
      })
      .where(eq(email.id, row.id));
  }

  // 5. Refresh EmailReadSnapshot.relationshipFacts directly.
  const { recorded, holder, codeOf } = await loadOutcomeContext(q, row);
  const outcomeDetail = emailOutcomeDetail({
    row,
    latestBySlot,
    prediction: predictions[0],
    recorded,
    holder,
    codeOf,
    classification: nextClassification,
    accepted: facts.some((fact) => fact.kind === "accepted"),
    linked,
    askPurchaser: Boolean(options?.askPurchaser),
    hasPurchaserDecision,
  });

  const relationshipFacts = emailRelationshipResult.parse({
    facts,
    evidence: facts.map((fact) => ({
      purchaseId: fact.purchaseShortcode,
      kind: fact.kind,
      changed: fact.changed,
      proposedBy: fact.proposedBy,
    })),
    linked,
    linkState: strongestLinkState(links),
    purchaseLinks: links,
    outcome: outcomeDetail,
  });

  const now = new Date();
  const existingSnapshot = existingSnapshots[0];
  const computedAt =
    existingSnapshot &&
    isEqual(existingSnapshot.relationshipFacts, relationshipFacts)
      ? existingSnapshot.relationshipFactsComputedAt
      : now;

  await q
    .insert(emailReadSnapshot)
    .values({
      entityId: row.id,
      relationshipFacts,
      relationshipFactsComputedAt: computedAt,
      relationshipFactsDecision: {
        outcome: { kind: "value" },
        provenance: { kind: "computed" },
      },
      relationshipFactsSort: null,
    })
    .onConflictDoUpdate({
      target: emailReadSnapshot.entityId,
      set: {
        relationshipFacts,
        relationshipFactsComputedAt: computedAt,
        relationshipFactsDecision: {
          outcome: { kind: "value" },
          provenance: { kind: "computed" },
        },
        relationshipFactsSort: null,
      },
    });

  return {
    kind: "reconciled",
    emailId: row.id,
    shortcode: row.shortcode,
    classification: nextClassification,
    status: nextStatus,
    linked,
  };
}
