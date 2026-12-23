import type { ActorContext } from "@cubby/schemas/context";
import {
  emailPurchaseDecisionInput,
  emailPurchaseDecisionOut,
  type EmailPurchaseDecisionInput,
} from "@cubby/schemas/email-actions";
import {
  parseEntityId,
  parseShortcodeFor,
  type EmailId,
  type LedgerPartyId,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import type { MailResolveInput } from "@cubby/schemas/mailbox-research";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  emailLinkDecisionsReadForEmail,
  emailLinkDecisionsReadForEmails,
  emailLinkDecisionHistoryReadForEmail,
  emailLinkDecisionHistoryReadForEmails,
} from "~/domains/email/server/repo/email-decision-sql";
import { readEmailFinancialAssociations } from "~/domains/email/server/repo/email-financial-associations";
import {
  publishEmailLinkDecision,
  retractAutomaticEmailLinks,
} from "~/domains/email/server/repo/email-link-write";
import { readEmailAcceptedSourceOrders } from "~/domains/email/server/repo/email-purchase-associations";
import {
  emailPurchaseChoiceBasis,
  readEmailPurchaseEvidence,
  readExactOrderLinkCandidates,
} from "~/domains/email/server/repo/email-purchase-links";
import { writeEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import { reopenMissingOriginalResearchForOrders } from "~/domains/email/server/repo/missing-original-disposition";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { settleableExpenseTotal } from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { mailReadContent } from "~/domains/purchase-import/server/repo/gmail/read-content";
import { ORDER_ID_REUSE_DAYS } from "~/domains/purchase-money/server/policy/order-identity";
import { acceptedOrdersBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  mailOutcomeOfEmailSql,
  storedMailOutcome,
} from "~/domains/purchase-money/server/repo/mail-outcome";
import { findVendorOrderOwner } from "~/domains/purchase-money/server/repo/order-identity";
import { matchingOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { readSoleOwnOrder } from "~/domains/purchase-money/server/repo/order-purchase-review";
import { senderWebsiteVendors } from "~/domains/purchase-money/server/repo/sender-vendors";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { contradictsTotal } from "~/domains/retailer-capture/server/policy/printed-order";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import { householdLocalDate, plainDateDaysBetween } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  decision,
  decisionCurrentState,
  email,
  ledgerParty,
  orderMailEvent,
  purchase,
  run as runTable,
  runOperation,
  vendorAccount,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

type PurchaseLinkGapAction = {
  channel: "assignment";
  kind: "set";
  subject: string;
  field: string;
  value: {
    purchaseId: string;
    choiceBasis: string;
    expectedChecksum: string;
    decision: "linked" | "distinct";
  };
  label: string;
};

type OrderedMailOutcome = {
  checksum: string;
  judgment: unknown;
  purpose: string;
  timestampMicros: string;
  /** Opaque link between one Run receipt and its root decision projection. */
  actKey?: string;
  tiePriority: number;
  receiptId: string;
};

const mailOutcomeProjectionValue = z.object({
  mailOutcomeProjection: z.object({
    actKey: z.string().regex(/^[a-f0-9]{64}$/u),
    judgment: mailImportOutcome,
  }),
});

const compareMailOutcomes = (a: OrderedMailOutcome, b: OrderedMailOutcome) => {
  const leftAt = BigInt(a.timestampMicros);
  const rightAt = BigInt(b.timestampMicros);
  if (leftAt !== rightAt) return leftAt > rightAt ? -1 : 1;
  return (
    a.tiePriority - b.tiePriority || b.receiptId.localeCompare(a.receiptId)
  );
};

function orderMailOutcomeHistory<T extends OrderedMailOutcome>(
  entries: readonly T[],
): T[] {
  const ordered = [...entries].sort(compareMailOutcomes);
  const receiptKeys = new Set(
    ordered
      .filter((entry) => entry.tiePriority === 0 && entry.actKey)
      .map((entry) => entry.actKey),
  );
  return ordered.filter((entry) => {
    return (
      entry.tiePriority === 0 || !entry.actKey || !receiptKeys.has(entry.actKey)
    );
  });
}

async function mailOutcomeHistory(db: Database, emailId: EmailId) {
  const q = repositoryQueries(db);
  const [rows, explicitRows] = await Promise.all([
    q
      .select({
        id: runOperation.id,
        result: runOperation.result,
        purpose: runTable.purpose,
        timestampMicros: sql<string>`
          coalesce(floor(extract(epoch from ${runOperation.completedAt}) * 1000000)::bigint, 0)::text
        `,
      })
      .from(runOperation)
      .innerJoin(runTable, eq(runTable.id, runOperation.runId))
      .where(
        and(
          mailOutcomeOfEmailSql(emailId),
          eq(runOperation.state, "completed"),
        ),
      )
      .orderBy(desc(runOperation.completedAt), desc(runOperation.id)),
    q
      .select({
        id: decision.id,
        value: decision.value,
        field: decision.field,
        at: decision.at,
        timestampMicros: sql<string>`
          coalesce(floor(extract(epoch from ${decision.at}) * 1000000)::bigint, 0)::text
        `,
        kind: decision.kind,
        actorKind: decision.actorKind,
      })
      .from(decision)
      .where(
        and(
          eq(decision.subject, `email:${emailId}`),
          eq(decision.channel, "assignment"),
          sql`${decision.field} LIKE 'outcome:%'`,
        ),
      )
      .orderBy(desc(decision.at), desc(decision.id)),
  ]);
  const receipts = (
    await Promise.all(
      rows.map(async (row) => {
        const parsed = storedMailOutcome.safeParse(row.result);
        return parsed.success
          ? [
              {
                checksum: parsed.data.mailOutcome.checksum,
                judgment: parsed.data.mailOutcome.judgment,
                producer: parsed.data.mailOutcome.producer,
                purpose: row.purpose,
                timestampMicros: row.timestampMicros,
                actKey: await sha256Hex(parsed.data.mailOutcome.id),
                tiePriority: 0,
                receiptId: row.id,
              },
            ]
          : [];
      }),
    )
  ).flat();
  const explicit = explicitRows.flatMap((row) => {
    const projection = mailOutcomeProjectionValue.safeParse(row.value);
    const judgment = mailImportOutcome.safeParse(
      projection.success
        ? projection.data.mailOutcomeProjection.judgment
        : row.value,
    );
    const checksum = row.field?.startsWith("outcome:")
      ? row.field.slice("outcome:".length)
      : null;
    return row.kind === "set" && checksum && judgment.success
      ? [
          {
            checksum,
            judgment: judgment.data,
            producer:
              row.actorKind === "member"
                ? { kind: "member" }
                : row.actorKind === "agent"
                  ? { kind: "agent" }
                  : null,
            purpose: "member_decision",
            timestampMicros: row.timestampMicros,
            actKey: projection.success
              ? projection.data.mailOutcomeProjection.actKey
              : undefined,
            tiePriority: 1,
            receiptId: `decision:${row.id}`,
          },
        ]
      : [];
  });
  // Pair only a root projection with its explicit Run act key. Repeated
  // identical judgments from later Runs remain separate history entries.
  return orderMailOutcomeHistory([...receipts, ...explicit]);
}

type MailOutcomeHistory = Awaited<ReturnType<typeof mailOutcomeHistory>>;
type MailLinkEvidence = Pick<RetainedMail, "emailId" | "rawChecksum">;

function hasAmbiguousMailOutcomeOrder(
  history: MailOutcomeHistory,
  checksum: string,
) {
  const judgmentsByTime = new Map<string, string>();
  for (const entry of history) {
    if (entry.checksum !== checksum) continue;
    const judgment = JSON.stringify(entry.judgment);
    const previous = judgmentsByTime.get(entry.timestampMicros);
    if (previous !== undefined && previous !== judgment) return true;
    judgmentsByTime.set(entry.timestampMicros, judgment);
  }
  return false;
}

function purchaseLinkWait(history: MailOutcomeHistory, checksum: string) {
  const [latest, previous, beforeLink, beforeWait] = history;
  if (
    latest?.checksum !== checksum ||
    latest.judgment.kind !== "unresolved" ||
    hasAmbiguousMailOutcomeOrder(history, checksum)
  )
    return null;

  const isAgentAmbiguity = (entry: MailOutcomeHistory[number] | undefined) =>
    entry?.checksum === checksum &&
    entry.judgment.kind === "unresolved" &&
    entry.judgment.category === "identity_ambiguity" &&
    entry.producer?.kind === "agent";
  const question = latest.judgment.question === "purchase_link";
  const previousSessionLink =
    previous?.checksum === checksum &&
    previous.judgment.kind === "linked" &&
    previous.producer?.kind === "agent" &&
    previous.purpose === "member_session";
  const linkAfterQuestion =
    previousSessionLink &&
    beforeLink?.checksum === checksum &&
    beforeLink.judgment.kind === "unresolved" &&
    beforeLink.judgment.question === "purchase_link" &&
    isAgentAmbiguity(beforeWait);
  const retracted =
    linkAfterQuestion &&
    latest.purpose === "member_session" &&
    isAgentAmbiguity(latest);
  if (!question && !retracted) return null;
  return {
    judgment: latest.judgment,
    timestampMicros: latest.timestampMicros,
    validPrevious:
      isAgentAmbiguity(previous) ||
      retracted ||
      linkAfterQuestion ||
      (previousSessionLink && isAgentAmbiguity(beforeLink)),
  };
}

async function currentPurchaseLinkWait(
  db: Database,
  emailId: EmailId,
  checksum: string,
) {
  return purchaseLinkWait(await mailOutcomeHistory(db, emailId), checksum);
}

/** Retract only a session link whose original ambiguity is still proved. */
export async function reopenAmbiguousAgentLink(
  db: Database,
  input: {
    mail: RetainedMail;
    expected: MailResolveInput["expected"];
    disposition: Extract<
      MailResolveInput["disposition"],
      { kind: "unresolved" }
    >;
    actor: ActorContext;
    history: MailOutcomeHistory;
  },
) {
  if (
    input.disposition.question !== "purchase_link" ||
    input.disposition.category !== "identity_ambiguity" ||
    input.disposition.waitingOn?.kind !== "order" ||
    !input.disposition.waitingOn.vendorId ||
    !input.expected ||
    input.expected.status !== "completed" ||
    input.expected.outcome !== "linked"
  )
    return false;
  if (!input.actor.agentId)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Only an authenticated member session can correct an Agent-created Email link.",
    );
  const { history } = input;
  const latest = history[0];
  const priorAmbiguity =
    history[1]?.judgment.kind === "unresolved" &&
    history[1].judgment.category === "identity_ambiguity"
      ? history[1]
      : history[1]?.judgment.kind === "unresolved" &&
          history[1].judgment.question === "purchase_link" &&
          history[2]?.judgment.kind === "unresolved" &&
          history[2].judgment.category === "identity_ambiguity"
        ? history[2]
        : null;
  if (
    hasAmbiguousMailOutcomeOrder(history, input.mail.rawChecksum) ||
    latest?.checksum !== input.mail.rawChecksum ||
    latest.judgment.kind !== "linked" ||
    !latest.producer ||
    latest.producer.kind !== "agent" ||
    latest.purpose !== "member_session" ||
    priorAmbiguity?.checksum !== input.mail.rawChecksum ||
    priorAmbiguity.judgment.kind !== "unresolved" ||
    priorAmbiguity.judgment.category !== "identity_ambiguity" ||
    priorAmbiguity.producer?.kind !== "agent"
  ) {
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Only a session-created Agent link over a retained same-checksum ambiguity can be reopened.",
    );
  }
  await assertNoAcceptedAssociations(db, input.mail.emailId);
  const outcome = `outcome:${input.mail.rawChecksum}`;
  const memberJudgments = await repositoryQueries(db)
    .selectDistinctOn([decision.slot], {
      slot: decision.slot,
      actorKind: decision.actorKind,
      kind: decision.kind,
      checksum: sql<string | null>`${decision.value}->>'checksum'`,
    })
    .from(decision)
    .where(
      and(
        eq(decision.subject, `email:${input.mail.emailId}`),
        eq(decision.channel, "assignment"),
        inArray(decision.slot, [outcome, "purchaser"]),
      ),
    )
    .orderBy(decision.slot, desc(decision.at), desc(decision.id));
  const outcomeDecision = memberJudgments.find((row) => row.slot === outcome);
  const purchaserDecision = memberJudgments.find(
    (row) => row.slot === "purchaser",
  );
  if (
    outcomeDecision?.actorKind === "member" ||
    (purchaserDecision?.actorKind === "member" &&
      purchaserDecision.kind === "set" &&
      purchaserDecision.checksum === input.mail.rawChecksum)
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A member outcome or purchaser decision protects this Email; review it in the Email grid.",
    );
  const links = emailLinkDecisionsReadForEmail(
    sql`${input.mail.emailId}::uuid`,
  );
  const active = await repositoryQueries(db)
    .select()
    .from(links)
    .where(eq(links.active, true));
  if (
    !active.length ||
    active.some(
      (link) =>
        link.decision !== "linked" ||
        link.evidenceChecksum !== input.mail.rawChecksum ||
        link.authority !== "automatic" ||
        link.proposedBy !== "agent",
    )
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A member decision or non-Agent link protects this Email.",
    );
  await retractAutomaticEmailLinks(db, {
    emailId: parseEntityId("email", input.mail.emailId),
    evidenceChecksum: input.mail.rawChecksum,
    decidedByUserId: input.actor.userId,
  });
  return true;
}

/**
 * The Purchase that answers a Purchase-link question without the member: the
 * only one across the store's sibling Vendors with the Email's one order
 * number, on its owner's own account and dated near it. An accepted source or
 * the member's own choice proves the number, and no order total the Email
 * prints contradicts the Purchase's.
 */
export async function answeredPurchaseLink(
  db: Database,
  mail: RetainedMail,
  vendorId: VendorId,
  orderKeys: readonly string[],
): Promise<PurchaseId | null> {
  const [siblings, sameSite] = await Promise.all([
    loadSiblingVendorIds(db, vendorId),
    senderWebsiteVendors(db, mail.sender),
  ]);
  const target = await readSoleOwnOrder(db, {
    ledgerPartyId: mail.ledgerPartyId,
    vendorIds: [vendorId, ...siblings, ...sameSite.map(({ id }) => id)],
    orderKeys,
  });
  if (
    target?.vendorId !== vendorId ||
    !target.date ||
    !mail.receivedAt ||
    Math.abs(
      plainDateDaysBetween(target.date, householdLocalDate(mail.receivedAt)),
    ) > ORDER_ID_REUSE_DAYS
  )
    return null;
  const links = emailLinkDecisionsReadForEmail(sql`${mail.emailId}::uuid`);
  const q = repositoryQueries(db);
  const orderId = sql`${orderKeys[0]}::text`;
  const [[decided], [proven]] = await Promise.all([
    q
      .select({ id: links.id })
      .from(links)
      .where(eq(links.active, true))
      .limit(1),
    q
      .select({
        id: purchase.id,
        total: sql<number>`coalesce(${purchase.statedTotal}::numeric / 100, ${settleableExpenseTotal(sql`${purchase.id}`)})`,
      })
      .from(purchase)
      .where(
        and(
          eq(purchase.shortcode, target.purchaseId),
          sql`(EXISTS (
            SELECT 1 FROM ${acceptedOrdersBoundToSql((id) => sql`${id} = ${purchase.id}`)} receipt
            WHERE receipt."vendorId" = ${vendorId}::uuid
              AND ${matchingOrderIdSql(sql`receipt.extraction#>>'{candidate,orderId}'`, orderId)}
          ) OR EXISTS (
            SELECT 1 FROM ${decisionCurrentState} choice
            WHERE choice.subject = 'purchase:' || ${purchase.id}::text AND choice.channel = ${"assignment"}
              AND choice.slot = ${"orderId"} AND choice.kind = ${"set"} AND choice."actorKind" = ${"member"}
              AND ${matchingOrderIdSql(sql`choice.value#>>'{}'`, orderId)}
          ))`,
        ),
      ),
  ]);
  if (decided || !proven) return null;
  const total = Number(proven.total ?? 0);
  const { bodyText } = mailReadContent(mail.content, {});
  return total && contradictsTotal(bodyText ?? "", total) ? null : proven.id;
}

async function assertNoAcceptedAssociations(db: Database, emailId: EmailId) {
  if (
    (await readEmailAcceptedSourceOrders(db, emailId)).length ||
    (await readEmailFinancialAssociations(db, emailId)).length
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "An accepted import or financial association must be reviewed by its owning workflow.",
    );
}

export async function assertPurchaseLinkQuestion(
  db: Database,
  input: {
    mail: MailLinkEvidence;
    purchaseIds: readonly string[];
    memberSessionReceipt: boolean;
    verifyOrderEvidence?: (
      vendorId: VendorId,
      orderId: string,
    ) => Promise<boolean>;
    history: MailOutcomeHistory;
  },
) {
  if (hasAmbiguousMailOutcomeOrder(input.history, input.mail.rawChecksum))
    throw createAppError(
      "MAIL_MEMBER_DECISION_REQUIRED",
      "This Email has conflicting outcomes at the same time. A member must review its Purchase link.",
    );
  const wait = purchaseLinkWait(input.history, input.mail.rawChecksum);
  if (!wait) return;
  // The question already names the sole retained order and verified seller.
  // A later signed receipt can answer it without an earlier agent link.
  const held = wait.judgment.waitingOn;
  if (
    input.verifyOrderEvidence &&
    input.purchaseIds.length === 1 &&
    held?.kind === "order" &&
    held.vendorId &&
    input.history[0]?.producer?.kind !== "member"
  ) {
    const owner = await findVendorOrderOwner(db, {
      vendorId: held.vendorId,
      orderId: held.orderId,
    });
    if (
      owner.kind === "one" &&
      owner.purchase.id === input.purchaseIds[0] &&
      (await input.verifyOrderEvidence(held.vendorId, held.orderId))
    ) {
      const decisions = emailLinkDecisionsReadForEmail(
        sql`${input.mail.emailId}::uuid`,
      );
      const [existing] = await repositoryQueries(db)
        .select({ id: decisions.id })
        .from(decisions)
        .where(eq(decisions.active, true))
        .limit(1);
      if (!existing) {
        await assertNoAcceptedAssociations(db, input.mail.emailId);
        return;
      }
    }
  }
  if (!wait.validPrevious)
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "The current Purchase-link wait has no same-original identity research and Agent link receipt; a Member must review it.",
    );
  const waitingOn = wait.judgment.waitingOn;
  if (waitingOn?.kind === "order" && waitingOn.vendorId) {
    const exact = await readExactOrderLinkCandidates(
      db,
      {
        emailIds: [input.mail.emailId],
        order: { vendorId: waitingOn.vendorId, orderId: waitingOn.orderId },
      },
      "same-event",
    );
    if (
      exact.length === 1 &&
      input.purchaseIds.length === 1 &&
      input.purchaseIds[0] === exact[0]!.purchaseId
    )
      return;
  }
  const links = emailLinkDecisionsReadForEmail(
    sql`${input.mail.emailId}::uuid`,
  );
  const currentLinks = await repositoryQueries(db)
    .select()
    .from(links)
    .where(eq(links.active, true));
  const memberChoices = currentLinks.filter(
    (link) =>
      link.authority === "member" &&
      ["linked", "dismissed", "distinct"].includes(link.decision),
  );
  if (
    memberChoices.length &&
    !memberChoices.some(
      (link) =>
        link.decision === "linked" &&
        input.purchaseIds.includes(link.purchaseId),
    )
  )
    throw createAppError(
      "MAIL_MEMBER_DECISION_REQUIRED",
      "A member's Purchase-link decision takes precedence over Agent research.",
    );
  if (input.memberSessionReceipt || memberChoices.length) return;
  throw createAppError(
    "MAIL_MEMBER_DECISION_REQUIRED",
    "This Email is held on an unresolved Purchase-link choice. A Member must choose the existing or distinct Purchase until exact order evidence settles the question.",
  );
}

/** Include explicit member outcomes, which can supersede the last Run receipt. */
export async function pendingPurchaseLinkQuestion(
  db: Database,
  emailId: EmailId,
  checksum: string,
) {
  const [latest] = await mailOutcomeHistory(db, emailId);
  return (
    latest?.checksum === checksum &&
    latest.judgment.kind === "unresolved" &&
    latest.judgment.question === "purchase_link"
  );
}

export async function readPurchaseLinkResolutionHistory(
  db: Database,
  mail: MailLinkEvidence,
  disposition: MailResolveInput["disposition"],
) {
  const history = await mailOutcomeHistory(db, mail.emailId);
  const [current] = history;
  const mayContinue =
    current?.checksum !== mail.rawChecksum ||
    current.judgment.kind !== "unresolved" ||
    current.judgment.question !== "purchase_link" ||
    disposition.kind === "linked" ||
    (disposition.kind === "unresolved" &&
      disposition.question === "purchase_link");
  if (!mayContinue)
    throw createAppError(
      "MAIL_MEMBER_DECISION_REQUIRED",
      "This Email is waiting for a member's Purchase-link decision; unrelated and other agent outcomes cannot close it.",
    );
  return history;
}

async function memberDistinctTargets(db: Database, mail: MailLinkEvidence) {
  if (!mail.emailId || !mail.rawChecksum) return new Set<PurchaseId>();
  const links = emailLinkDecisionsReadForEmail(sql`${mail.emailId}::uuid`);
  const rows = await repositoryQueries(db)
    .select({ purchaseId: links.purchaseId })
    .from(links)
    .where(
      and(
        eq(links.active, true),
        eq(links.authority, "member"),
        eq(links.decision, "distinct"),
        eq(links.evidenceChecksum, mail.rawChecksum),
      ),
    );
  return new Set(rows.map((row) => row.purchaseId));
}

export async function assertNoMemberDistinctForStandaloneCompletion(
  db: Database,
  mail: MailLinkEvidence,
) {
  if ((await memberDistinctTargets(db, mail)).size)
    throw createAppError(
      "MAIL_MEMBER_DECISION_REQUIRED",
      "A member marked this Email distinct from a Purchase; keep it in Agent research until the member changes that link decision.",
    );
}

export async function assertNoMemberDistinctForTargets(
  db: Database,
  mail: MailLinkEvidence,
  purchaseIds: readonly PurchaseId[],
) {
  const distinct = await memberDistinctTargets(db, mail);
  if (purchaseIds.some((purchaseId) => distinct.has(purchaseId)))
    throw createAppError(
      "MAIL_MEMBER_DECISION_REQUIRED",
      "A member marked this Email distinct from the selected Purchase; research it as a separate order or ask the member to change the choice.",
    );
}

/** A historical Purchase-link wait can import as distinct only after the member names that target. */
export async function assertMemberDistinctForImport(
  db: Database,
  input: {
    emailId: EmailId;
    checksum: string;
    targetPurchaseId?: PurchaseId | null;
  },
) {
  const history = await mailOutcomeHistory(db, input.emailId);
  const hadPurchaseLinkWait = history.some(
    (entry) =>
      entry.checksum === input.checksum &&
      entry.judgment.kind === "unresolved" &&
      entry.judgment.question === "purchase_link",
  );
  const latest = history[0];
  if (
    !hadPurchaseLinkWait ||
    latest?.checksum !== input.checksum ||
    latest.judgment.kind !== "unresolved"
  )
    return;
  const distinct = await memberDistinctTargets(db, {
    emailId: input.emailId,
    rawChecksum: input.checksum,
  });
  if (!distinct.size)
    throw createAppError(
      "MAIL_MEMBER_DECISION_REQUIRED",
      "This Email has a Purchase-link question. A member must mark it distinct from the candidate before importing it as a new Purchase.",
    );
  if (input.targetPurchaseId && distinct.has(input.targetPurchaseId))
    throw createAppError(
      "MAIL_MEMBER_DECISION_REQUIRED",
      "The member marked this order distinct from that Purchase; prepare it as a new Purchase or choose another target.",
    );
}

/** The reviewed checksum guards the member's root decision against stale source evidence. */
async function loadOwnedMailForDecision(
  q: ReturnType<typeof repositoryQueries>,
  input: z.infer<typeof emailPurchaseDecisionInput>,
  actor: ActorContext,
  originalId?: string | null,
) {
  const [mail] = await q
    .select({ row: email, owner: ledgerParty.userId })
    .from(email)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, email.ledgerPartyId),
        isNull(ledgerParty.deletedAt),
      ),
    )
    .where(
      and(
        eq(email.shortcode, parseShortcodeFor("email", input.id)),
        isNull(email.deletedAt),
      ),
    )
    .limit(1);
  if (!mail || mail.owner !== actor.userId)
    throw createAppError(
      "EMAIL_NOT_FOUND",
      "Only the Email's owner can review its Purchase link.",
    );
  if (
    mail.row.checksum !== input.expectedChecksum ||
    (originalId && mail.row.orderMailId !== originalId)
  )
    throw createAppError(
      "MAIL_EVIDENCE_STALE",
      "Email evidence changed; refresh before deciding.",
    );
  return mail;
}

export async function decideEmailPurchase(
  db: Database,
  raw: EmailPurchaseDecisionInput,
  actor: ActorContext,
  options: {
    eventId?: string;
    originalId?: string;
  } = {},
) {
  const input = emailPurchaseDecisionInput.parse(raw);
  requireMemberControl(actor);
  return withMoneyLock(db, async (database) => {
    const q = repositoryQueries(database);
    const purchaseId = await resolveOrThrow(
      database,
      "purchase",
      input.purchaseId,
    );
    const mail = await loadOwnedMailForDecision(
      q,
      input,
      actor,
      options.originalId,
    );
    const historyView = emailLinkDecisionHistoryReadForEmail(
      sql`${mail.row.id}::uuid`,
    );
    const historyLinks = await q
      .select()
      .from(historyView)
      .where(eq(historyView.emailId, mail.row.id));
    const basisMatches = historyLinks.filter(
      (link) =>
        link.emailId === mail.row.id &&
        link.purchaseId === purchaseId &&
        link.evidenceChecksum === input.expectedChecksum &&
        link.eventId !== null &&
        emailPurchaseChoiceBasis({
          emailId: mail.row.id,
          purchaseId: link.purchaseId,
          eventId: link.eventId,
          decisionId: link.id,
        }) === input.choiceBasis,
    );
    const currentEvidence = await readEmailPurchaseEvidence(
      database,
      [parseEntityId("email", mail.row.id)],
      null,
      "respect",
      "live",
    );
    const currentBasisMatch = currentEvidence.find(
      (link) =>
        link.emailId === mail.row.id &&
        link.purchaseId === purchaseId &&
        link.eventId !== null &&
        emailPurchaseChoiceBasis({
          emailId: mail.row.id,
          purchaseId: link.purchaseId,
          eventId: link.eventId,
          decisionId: link.decisionId,
          frontier: link.kind === "suggested" ? currentEvidence : undefined,
        }) === input.choiceBasis,
    );
    const selectedHistoryLink = basisMatches[0] ?? null;
    const latestTargetChoice = selectedHistoryLink
      ? historyLinks
          .filter(
            (link) =>
              link.emailId === mail.row.id &&
              link.purchaseId === purchaseId &&
              link.eventId === selectedHistoryLink.eventId &&
              link.evidenceChecksum === input.expectedChecksum,
          )
          .sort(
            (left, right) =>
              (right.createdAt?.getTime() ?? 0) -
                (left.createdAt?.getTime() ?? 0) ||
              right.id.localeCompare(left.id),
          )[0]
      : null;
    if (
      selectedHistoryLink &&
      latestTargetChoice?.id !== selectedHistoryLink.id
    )
      throw createAppError(
        "MAIL_EVIDENCE_STALE",
        "A newer Purchase-link choice exists; refresh before deciding.",
      );
    const currentEventMatch =
      !selectedHistoryLink && !currentBasisMatch && mail.row.orderMailId
        ? (
            await q
              .select({ id: orderMailEvent.id })
              .from(orderMailEvent)
              .where(
                and(
                  eq(orderMailEvent.orderMailId, mail.row.orderMailId),
                  isNull(orderMailEvent.supersededAt),
                ),
              )
          ).find(
            (event) =>
              !currentEvidence.some(
                (link) =>
                  link.eventId === event.id &&
                  link.purchaseId === purchaseId &&
                  link.kind !== "suggested",
              ) &&
              emailPurchaseChoiceBasis({
                emailId: mail.row.id,
                purchaseId,
                eventId: event.id,
                frontier: currentEvidence,
              }) === input.choiceBasis,
          )
        : undefined;
    const selectedEventId =
      selectedHistoryLink?.eventId ??
      currentBasisMatch?.eventId ??
      currentEventMatch?.id ??
      null;
    if (
      !selectedEventId ||
      (options.eventId && options.eventId !== selectedEventId)
    )
      throw createAppError(
        "MAIL_EVIDENCE_STALE",
        "The Email's Purchase-link choice changed; read it again before deciding.",
      );
    if (
      currentEvidence.some(
        (link) => link.kind === "accepted" && link.purchaseId === purchaseId,
      )
    ) {
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "An accepted import source must be corrected through its Purchase evidence.",
      );
    }
    if (input.decision === "distinct") {
      const currentChoice =
        Boolean(currentBasisMatch) || selectedHistoryLink?.active === true;
      if (!currentChoice) {
        const wait = await currentPurchaseLinkWait(
          database,
          parseEntityId("email", mail.row.id),
          input.expectedChecksum,
        );
        if (
          !wait?.validPrevious ||
          !selectedHistoryLink ||
          selectedHistoryLink.decision !== "linked" ||
          selectedHistoryLink.authority !== "automatic" ||
          selectedHistoryLink.proposedBy !== "agent"
        )
          throw createAppError(
            "MAIL_EVIDENCE_STALE",
            "The member Purchase-link choice is no longer current; read the Email again.",
          );
      }
    }
    const [target] = await q
      .select({
        row: purchase,
        owner: vendorAccount.ledgerPartyId,
        vendorId: vendorAccount.vendorId,
      })
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          isNull(vendorAccount.deletedAt),
        ),
      )
      .where(and(eq(purchase.id, purchaseId), isNull(purchase.deletedAt)))
      .limit(1);
    if (!target || (target.owner && target.owner !== mail.row.ledgerPartyId))
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "The Purchase must be live and available to the Email's owner.",
      );
    const events = mail.row.orderMailId
      ? await q
          .select({ id: orderMailEvent.id })
          .from(orderMailEvent)
          .where(
            and(
              eq(orderMailEvent.orderMailId, mail.row.orderMailId),
              isNull(orderMailEvent.supersededAt),
              selectedEventId
                ? eq(orderMailEvent.id, selectedEventId)
                : undefined,
            ),
          )
          .limit(2)
      : [];
    const event = events[0];
    if (!event || events.length !== 1)
      throw createAppError(
        "MAIL_REQUEST_REFUSED",
        "Name the order event when an Email describes several orders.",
      );
    await publishEmailLinkDecision(
      database,
      {
        eventId: event.id,
        purchaseId: parseEntityId("purchase", purchaseId),
        decision: input.decision,
        evidenceChecksum: input.expectedChecksum,
        decidedByUserId: actor.userId,
        proposedBy: "member",
        emailId: mail.row.id,
      },
      "member",
      selectedHistoryLink?.id && selectedHistoryLink.active
        ? {
            decisionId: selectedHistoryLink.id,
            emailId: mail.row.id,
          }
        : undefined,
    );
    if (input.decision === "linked" && target.row.orderId && target.vendorId)
      await reopenMissingOriginalResearchForOrders(database, {
        ledgerPartyId: mail.row.ledgerPartyId,
        orders: [{ orderId: target.row.orderId, vendorId: target.vendorId }],
      });
    const decisionActorKind =
      actor.channel === "system"
        ? ("system" as const)
        : actor.agentId
          ? ("agent" as const)
          : ("member" as const);
    const decisionActorId = actor.agentId ?? actor.userId;
    if (input.decision === "linked")
      await repositoryQueries(database)
        .insert(decision)
        .values({
          channel: "assignment",
          kind: "set",
          subject: `email:${mail.row.id}`,
          slot: "classification",
          field: "classification",
          value: "related",
          other: null,
          actorKind: decisionActorKind,
          actorId: decisionActorId,
        });
    if (input.decision === "distinct") {
      const judgment = {
        kind: "unresolved" as const,
        category: "identity_ambiguity" as const,
        waitingOn: null,
        reason:
          "A member marked this order distinct from the selected Purchase; resume research from the retained Email.",
      };
      await repositoryQueries(database)
        .insert(decision)
        .values([
          {
            channel: "assignment",
            kind: "set",
            subject: `email:${mail.row.id}`,
            slot: `outcome:${input.expectedChecksum}`,
            field: `outcome:${input.expectedChecksum}`,
            value: judgment,
            other: null,
            actorKind: decisionActorKind,
            actorId: decisionActorId,
          },
          {
            channel: "assignment",
            kind: "set",
            subject: `email:${mail.row.id}`,
            slot: "classification",
            field: "classification",
            value: "related",
            other: null,
            actorKind: decisionActorKind,
            actorId: decisionActorId,
          },
        ]);
      await writeEmailStateWhere(
        database,
        { status: "unsettled" },
        eq(email.id, mail.row.id),
      );
    }
    await republishEmailRelationship(database, mail.row.id, actor);
    return emailPurchaseDecisionOut.parse({
      id: input.id,
      purchaseId: input.purchaseId,
      state: input.decision,
    });
  });
}

/** A current typed Purchase-link wait offers a member both supported answers. */
export async function purchaseLinkQuestionActions(
  db: Database,
  shortcodes: readonly string[],
  memberPartyId?: LedgerPartyId,
): Promise<Map<string, PurchaseLinkGapAction[]>> {
  if (!shortcodes.length) return new Map();
  const q = repositoryQueries(db);
  const emails = await q
    .select({
      id: email.id,
      shortcode: email.shortcode,
      checksum: email.checksum,
      purchaserAtMicros: sql<string | null>`(
        SELECT floor(extract(epoch from max(purchaser.at)) * 1000000)::bigint::text
        FROM "Decision" purchaser
        WHERE purchaser.subject = 'email:' || "Email".id::text
          AND purchaser.channel = ${"assignment"}
          AND purchaser.slot = ${"purchaser"}
          AND purchaser.kind = ${"set"}
          AND purchaser.value->>'checksum' = "Email".checksum
      )`,
    })
    .from(email)
    .where(
      and(
        inArray(email.shortcode, [...shortcodes]),
        isNull(email.deletedAt),
        memberPartyId ? eq(email.ledgerPartyId, memberPartyId) : undefined,
      ),
    );
  if (!emails.length) return new Map();
  const links = emailLinkDecisionsReadForEmails(
    uuidArrayParam(emails.map((row) => row.id)),
  );
  const historyView = emailLinkDecisionHistoryReadForEmails(
    uuidArrayParam(emails.map((row) => row.id)),
  );
  const [candidates, historyLinks] = await Promise.all([
    q
      .select()
      .from(links)
      .where(
        and(
          inArray(
            links.emailId,
            emails.map((row) => row.id),
          ),
          eq(links.active, true),
        ),
      ),
    q
      .select()
      .from(
        emails.length === 1
          ? emailLinkDecisionHistoryReadForEmail(sql`${emails[0]!.id}::uuid`)
          : historyView,
      )
      .where(
        inArray(
          historyView.emailId,
          emails.map((row) => row.id),
        ),
      ),
  ]);
  const waits = await mapConcurrently(
    emails,
    2,
    async (mail) =>
      [
        mail.id,
        mail.checksum
          ? await currentPurchaseLinkWait(
              db,
              parseEntityId("email", mail.id),
              mail.checksum,
            )
          : null,
      ] as const,
  );
  const waitByEmail = new Map(waits);
  const purchaserAnsweredAfterWait = (mail: (typeof emails)[number]) => {
    if (mail.purchaserAtMicros === null) return false;
    const wait = waitByEmail.get(mail.id);
    return (
      !wait || BigInt(mail.purchaserAtMicros) >= BigInt(wait.timestampMicros)
    );
  };
  const eligibleEmails = new Set(
    emails.flatMap((mail) => {
      if (purchaserAnsweredAfterWait(mail)) return [];
      const currentDistinctChoice = historyLinks.some(
        (link) =>
          link.emailId === mail.id &&
          link.evidenceChecksum === mail.checksum &&
          link.active &&
          link.authority === "member" &&
          link.decision === "distinct",
      );
      return waitByEmail.get(mail.id)?.validPrevious || currentDistinctChoice
        ? [mail.id]
        : [];
    }),
  );
  const historicalOptions = await Promise.all(
    emails.map(async (mail) => {
      if (!mail.checksum || purchaserAnsweredAfterWait(mail)) return [];
      const wait = waitByEmail.get(mail.id);
      const currentMemberChoices = historyLinks.filter(
        (link) =>
          link.emailId === mail.id &&
          link.active &&
          link.authority === "member" &&
          ["linked", "dismissed", "distinct"].includes(link.decision),
      );
      const hasCurrentDistinctChoice = currentMemberChoices.some(
        (link) =>
          link.evidenceChecksum === mail.checksum &&
          link.decision === "distinct",
      );
      if (!wait?.validPrevious && !hasCurrentDistinctChoice) return [];
      return historyLinks.flatMap((link) => {
        const memberChoice = currentMemberChoices.find(
          (choice) => choice.purchaseId === link.purchaseId,
        );
        const agentLink =
          link.decision === "linked" &&
          link.authority === "automatic" &&
          link.proposedBy === "agent";
        const memberDistinct =
          link.active &&
          link.decision === "distinct" &&
          link.authority === "member";
        const currentLink = candidates.some(
          (current) =>
            current.emailId === mail.id &&
            current.purchaseId === link.purchaseId,
        );
        return link.emailId === mail.id &&
          link.evidenceChecksum === mail.checksum &&
          Boolean(link.eventId) &&
          (agentLink || memberDistinct) &&
          (!memberChoice || memberChoice.id === link.id) &&
          (!currentLink || memberDistinct)
          ? [link]
          : [];
      });
    }),
  ).then((rows) => rows.flat());
  const targetIds = [
    ...new Set([
      ...candidates.map((row) => row.purchaseId),
      ...historicalOptions.map((row) => row.purchaseId),
    ]),
  ];
  const targets = targetIds.length
    ? await q
        .select({ id: purchase.id, shortcode: purchase.shortcode })
        .from(purchase)
        .where(inArray(purchase.id, targetIds))
    : [];
  return new Map(
    emails.flatMap((row) => {
      if (!row.checksum || !eligibleEmails.has(row.id)) return [];
      const actions = candidates
        .filter(
          (link) =>
            link.emailId === row.id &&
            link.evidenceChecksum === row.checksum &&
            link.decision === "linked" &&
            link.authority === "automatic" &&
            link.proposedBy === "agent" &&
            link.eventId !== null,
        )
        .concat(
          historicalOptions.filter(
            (link) => link.emailId === row.id && link.eventId,
          ),
        )
        .flatMap((link) => {
          const target = targets.find(
            (candidate) => candidate.id === link.purchaseId,
          );
          if (!target) return [];
          const common = {
            channel: "assignment" as const,
            kind: "set" as const,
            subject: `email:${row.id}`,
            field: "emailPurchaseLink",
          };
          const valueFor = (decision: "linked" | "distinct") => ({
            purchaseId: parseShortcodeFor("purchase", target.shortcode),
            choiceBasis: emailPurchaseChoiceBasis({
              emailId: row.id,
              purchaseId: link.purchaseId,
              eventId: link.eventId,
              decisionId: link.id,
            }),
            expectedChecksum: row.checksum,
            decision,
          });
          return [
            {
              ...common,
              value: valueFor("linked"),
              label: `Link to ${target.shortcode}`,
            },
            {
              ...common,
              value: valueFor("distinct"),
              label: `Mark distinct from ${target.shortcode}`,
            },
          ];
        });
      return actions.length ? [[row.shortcode, actions] as const] : [];
    }),
  );
}

async function republishEmailRelationship(
  db: Database,
  emailId: string,
  _actor: ActorContext,
) {
  await reconcileEmail(db, emailId);
}

/** Exact links are derived from evidence; this entry point only dirties and settles their scopes. */
export async function reconcileEmailOrderInputs(
  db: Database,
  scope: { emailIds: readonly string[] } | { purchaseIds: readonly string[] },
): Promise<number> {
  const candidates = await readExactOrderLinkCandidates(db, scope);
  const purchaseIds =
    "purchaseIds" in scope
      ? scope.purchaseIds
      : [...new Set(candidates.map((row) => row.purchaseId))];
  if (purchaseIds.length) {
    const orders = await repositoryQueries(db)
      .select({
        orderId: purchase.orderId,
        vendorId: vendorAccount.vendorId,
        ledgerPartyId: sql<
          string | null
        >`coalesce(${purchase.purchaserOverrideId}, ${vendorAccount.ledgerPartyId})`,
      })
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          isNull(vendorAccount.deletedAt),
        ),
      )
      .where(
        inArray(
          purchase.id,
          purchaseIds.map((id) => parseEntityId("purchase", id)),
        ),
      );
    for (const order of orders)
      if (order.orderId && order.vendorId && order.ledgerPartyId)
        await reopenMissingOriginalResearchForOrders(db, {
          ledgerPartyId: order.ledgerPartyId,
          orders: [{ orderId: order.orderId, vendorId: order.vendorId }],
        });
  }
  const ids =
    "emailIds" in scope
      ? scope.emailIds
      : [...new Set(candidates.map((row) => row.emailId))];
  for (const id of ids) {
    await reconcileEmail(db, id);
  }
  return candidates.length;
}
