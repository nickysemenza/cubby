import {
  emailImportOutcomeDetail,
  type EmailImportOutcomeDetail,
} from "@cubby/schemas/email-fields";
import {
  emailPurchaseFact,
  emailRelationshipResult,
} from "@cubby/schemas/email-relationship-facts";
import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  emailStatus,
  type MailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { and, desc, eq, inArray } from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { distinctSenderDomain } from "~/lib/vendor/domains";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { emailReadSnapshot } from "~/server/db/read-snapshot-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  emailClassificationObservation,
  ledgerParty,
  purchase,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  foldScopedEmailPurchaseFacts,
  strongestLinkState,
} from "~/server/domains/email/repo/email-purchase-links";
import {
  dismissNeedsYouForRecord,
  upsertNeedsYouQuestion,
} from "~/server/domains/needs-you/repo/needs-you";
import { findPurchasesForEmailViaShipment } from "~/server/domains/purchase-money/repo/fulfillment-graph";

const CONSUMER_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "yahoo.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "proton.me",
  "protonmail.com",
  "fastmail.com",
]);

type EmailPurchaseFact = z.infer<typeof emailPurchaseFact>;

const classificationDecisionValue = z.object({
  classification: z.enum(["related", "unrelated", "uncertain"]),
  reason: z.string().nullable().optional(),
});

const linkDecisionValue = z.object({
  decision: z.enum(["linked", "suggested", "distinct"]),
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

function resolveEmailClassification(
  row: typeof email.$inferSelect,
  latestBySlot: ReadonlyMap<string, typeof decision.$inferSelect>,
  latestPrediction:
    | typeof emailClassificationObservation.$inferSelect
    | undefined,
) {
  const memberClassRow = latestBySlot.get("assignment:classification");
  const memberClassParsed =
    memberClassRow?.kind === "set"
      ? classificationDecisionValue.safeParse(memberClassRow.value)
      : null;

  if (memberClassParsed?.success) {
    return {
      classification: memberClassParsed.data.classification,
      stage: "decision" as const,
      reason: memberClassParsed.data.reason ?? "Classified by household member",
      version: row.classificationVersion,
    };
  }
  if (latestPrediction) {
    return {
      classification: latestPrediction.classification,
      stage: latestPrediction.stage ?? row.classificationStage,
      reason: latestPrediction.reason ?? row.classificationReason,
      version:
        latestPrediction.classificationVersion ?? row.classificationVersion,
    };
  }
  return {
    classification: row.classification,
    stage: row.classificationStage,
    reason: row.classificationReason,
    version: row.classificationVersion,
  };
}

function buildEmailOutcomeDetail(input: {
  linked: boolean;
  classification: MailboxClassification | null;
  status: typeof email.$inferSelect.status;
  reason: string | null;
  askPurchaser: boolean;
  hasPurchaserDecision: boolean;
  exhausted: boolean;
  sender: string | null;
  subject: string | null;
}): EmailImportOutcomeDetail {
  if (input.linked) {
    return emailImportOutcomeDetail.parse({
      outcome: "imported",
      category: null,
      executor: null,
      reason: null,
      waitingOn: null,
      runId: null,
    });
  }
  if (
    input.classification === "unrelated" ||
    input.status === emailStatus.enum.excluded
  ) {
    return emailImportOutcomeDetail.parse({
      outcome: "unrelated",
      category: null,
      executor: null,
      reason: input.reason,
      waitingOn: null,
      runId: null,
    });
  }
  if (input.askPurchaser && !input.hasPurchaserDecision) {
    return emailImportOutcomeDetail.parse({
      outcome: "needs_member",
      category: "identity_ambiguity",
      executor: "human",
      reason: purchaserPromptSubject(input.sender, input.subject),
      waitingOn: null,
      runId: null,
    });
  }
  if (input.exhausted) {
    return emailImportOutcomeDetail.parse({
      outcome: "unresolved_exhausted",
      category: null,
      executor: null,
      reason: "Import attempts exhausted for this email revision.",
      waitingOn: null,
      runId: null,
    });
  }
  return emailImportOutcomeDetail.parse({
    outcome: "not_imported",
    category: null,
    executor: null,
    reason: null,
    waitingOn: null,
    runId: null,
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
      .where(eq(emailClassificationObservation.emailId, row.id))
      .orderBy(
        desc(emailClassificationObservation.createdAt),
        desc(emailClassificationObservation.id),
      )
      .limit(5),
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
    predictions[0],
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
  let nextStatus = row.status;
  if (
    row.status !== emailStatus.enum.excluded &&
    row.status !== emailStatus.enum.deleted
  ) {
    if (linked || nextClassification === "unrelated") {
      nextStatus = emailStatus.enum.completed;
    }
  }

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
  const attemptCount =
    row.importAttempts &&
    typeof row.importAttempts === "object" &&
    "count" in row.importAttempts &&
    typeof row.importAttempts.count === "number"
      ? row.importAttempts.count
      : 0;
  const outcomeDetail = buildEmailOutcomeDetail({
    linked,
    classification: nextClassification,
    status: nextStatus,
    reason: nextReason,
    askPurchaser: Boolean(options?.askPurchaser),
    hasPurchaserDecision,
    exhausted: attemptCount >= 2,
    sender: row.sender,
    subject: row.subject,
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
