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
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import type { MailResolveInput } from "@cubby/schemas/mailbox-research";
import { mailImportOutcome } from "@cubby/schemas/suggestion";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  emailLinkDecisionsForPurchasesSql,
  emailLinkDecisionsReadForEmail,
  emailLinkDecisionHistoryReadForEmail,
} from "~/domains/email/server/repo/email-decision-sql";
import { readEmailFinancialAssociations } from "~/domains/email/server/repo/email-financial-associations";
import {
  emailLinkWithdrawals,
  publishEmailLinkDecision,
  retractAutomaticEmailLinks,
} from "~/domains/email/server/repo/email-link-write";
import { readEmailAcceptedSourceOrders } from "~/domains/email/server/repo/email-purchase-associations";
import {
  emailPurchaseChoiceBasis,
  linkWithdrawalSql,
  offerPurchases,
  readEmailPurchaseEvidence,
  readExactOrderLinkCandidates,
} from "~/domains/email/server/repo/email-purchase-links";
import { writeEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import { reopenMissingOriginalResearchForOrders } from "~/domains/email/server/repo/missing-original-disposition";
import {
  reconcileEmail,
  reconcileEmails,
} from "~/domains/email/server/repo/reconcile-email";
import { settleableExpenseTotal } from "~/domains/financial-transaction/server/repo/financial-reconciliation";
import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { mailReadContent } from "~/domains/purchase-import/server/repo/gmail/read-content";
import { acceptedOrdersBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { onlyRefusedMailSql } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { otherMemberPurchaseSql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  mailOutcomeOfEmailSql,
  storedMailOutcome,
  outcomeDecision,
} from "~/domains/purchase-money/server/repo/mail-outcome";
import {
  findVendorOrderOwner,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import { matchingOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { readSoleOwnOrder } from "~/domains/purchase-money/server/repo/order-purchase-review";
import { undoneSinceSql } from "~/domains/purchase-money/server/repo/purchase-itemization";
import { senderWebsiteVendors } from "~/domains/purchase-money/server/repo/sender-vendors";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { renameChargeOrderId } from "~/domains/purchase/server/repo/order-number-correction";
import { contradictsTotal } from "~/domains/retailer-capture/server/policy/printed-order";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import { shipmentTrackingComparisonKeySql } from "~/domains/shipment/server/repo/shipment-identity-sql";
import { updateShipmentWhere } from "~/domains/shipment/server/repo/shipment-mutations";
import type { Database } from "~/server/db";
import { boundTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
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
  shipment,
  vendorAccount,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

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
    senderWebsiteVendors(db, mail.sender, { shared: true }),
  ]);
  const target = await readSoleOwnOrder(db, {
    mail,
    vendorIds: [vendorId, ...siblings, ...sameSite.map(({ id }) => id)],
    orderKeys,
  });
  if (target?.vendorId !== vendorId) return null;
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

const isAnotherMembers = (emailId: string) =>
  otherMemberPurchaseSql(
    purchase.id,
    sql`(SELECT "ledgerPartyId" FROM "Email" WHERE id = ${emailId}::uuid)`,
  );

/** A link counts only while the Email's member may still see its Purchase, and
 * until an undo of what was booked there. */
async function memberTargets(
  db: Database,
  mail: MailLinkEvidence,
  decided: "linked" | "distinct",
) {
  if (!mail.emailId || !mail.rawChecksum) return new Map<PurchaseId, string>();
  const links = emailLinkDecisionsReadForEmail(sql`${mail.emailId}::uuid`);
  const rows = await repositoryQueries(db)
    .select({ purchaseId: links.purchaseId, code: purchase.shortcode })
    .from(links)
    .innerJoin(
      purchase,
      and(eq(purchase.id, links.purchaseId), isNull(purchase.deletedAt)),
    )
    .where(
      and(
        eq(links.active, true),
        eq(links.authority, "member"),
        eq(links.decision, decided),
        eq(links.evidenceChecksum, mail.rawChecksum),
        decided === "linked"
          ? sql`NOT ${isAnotherMembers(mail.emailId)} AND NOT ${undoneSinceSql(purchase.id, links.createdAt)}`
          : undefined,
      ),
    );
  return new Map(rows.map((row) => [row.purchaseId, row.code]));
}

const memberDistinctTargets = (db: Database, mail: MailLinkEvidence) =>
  memberTargets(db, mail, "distinct");

/** The one Purchase a member linked this Email to. */
export async function memberChosenCharge(db: Database, mail: MailLinkEvidence) {
  const [chosen, ...others] = (await memberTargets(db, mail, "linked")).keys();
  return chosen && !others.length ? chosen : null;
}

const MAIL_NUMBER = "mailOrderNumber";
const mailNumberSlot = (purchaseId: PurchaseId) => ({
  channel: "assignment" as const,
  subject: `purchase:${purchaseId}`,
  slot: MAIL_NUMBER,
  field: MAIL_NUMBER,
});

/** The charge its member chose for this Email, with the order number the Email
 * proves if it had none. The receipt names the Email, whose next answer takes
 * the number back. */
export async function numberChosenCharge(
  db: Database,
  mail: MailLinkEvidence,
  proven: { vendorId: VendorId; orderKey: string } | null,
  actor: ActorContext,
) {
  const chosen = await memberChosenCharge(db, mail);
  const tx = boundTransaction(db);
  if (!chosen || !proven || !tx) return chosen;
  const isUnnumbered = await repositoryQueries(db).$count(
    purchase,
    and(
      eq(purchase.id, chosen),
      eq(purchase.vendorId, proven.vendorId),
      isNull(purchase.orderId),
      isNull(purchase.statedTotal),
    ),
  );
  if (
    isUnnumbered &&
    (await renameChargeOrderId(tx, chosen, proven.orderKey, actor))
  )
    await tx.insert(decision).values({
      ...mailNumberSlot(chosen),
      ...decisionActor(actor),
      kind: "set",
      value: { emailId: mail.emailId, orderKey: proven.orderKey },
    });
  return chosen;
}

/**
 * The member took back this link: parcels that no other Email, import or line
 * puts here leave. If it gave this charge its order number, that goes too, with
 * the parcels and Emails that followed it. The charge and its line stay as they
 * are. An order imported there proves the number itself, so then it stays.
 */
async function takeMailNumberBack(
  db: Database,
  actor: ActorContext,
  purchaseId: PurchaseId,
  emailId: string,
) {
  const tx = boundTransaction(db);
  const q = repositoryQueries(db);
  const { value, ...state } = decisionCurrentState;
  const [held] = await q
    .select({
      orderId: sql<string>`${purchase.orderId}`,
      vendorId: purchase.vendorId,
    })
    .from(decisionCurrentState)
    .innerJoin(purchase, eq(purchase.id, purchaseId))
    .where(
      and(
        eq(state.channel, "assignment"),
        eq(state.subject, `purchase:${purchaseId}`),
        eq(state.slot, MAIL_NUMBER),
        eq(state.kind, "set"),
        sql`${value} = jsonb_build_object('emailId', ${emailId}::text, 'orderKey', ${purchase.orderId})`,
        sql`NOT EXISTS (SELECT 1 FROM "SourceOrderObservation" o WHERE o."purchaseId" = ${purchase.id})`,
      ),
    );
  if (!tx) return false;
  if (held) await renameChargeOrderId(tx, purchaseId, null, actor);
  await updateShipmentWhere(
    db,
    { purchaseId: null },
    and(
      eq(shipment.purchaseId, purchaseId),
      eq(shipment.purchaseAssociationReviewed, false),
      or(
        held && vendorOrderIdsSql(shipment.orderId, [held.orderId]),
        sql`${onlyRefusedMailSql(purchaseId)}
          AND NOT EXISTS (SELECT 1 FROM "ShipmentItem" item
            WHERE item."shipmentId" = ${shipment.id} AND item."expenseId" IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM "SourceOrderObservation" o,
              jsonb_path_query(o.extraction, '$.candidate.shipments[*]') sent
            WHERE o."purchaseId" = ${purchaseId} AND (${shipment.trackingNumber} IS NULL
              OR ${shipmentTrackingComparisonKeySql(sql`sent->>'trackingNumber'`)}
                = ${shipmentTrackingComparisonKeySql(shipment.trackingNumber)}))
          AND NOT EXISTS (SELECT 1
            FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT ${purchaseId}::uuid AS id`)} link
            JOIN "EmailTrackingRef" ref ON ref."emailId" = link."emailId"
            JOIN "ShipmentTrackingKey" parcel
              ON ${shipmentTrackingComparisonKeySql(sql`parcel."trackingKey"`)}
                = ${shipmentTrackingComparisonKeySql(sql`ref."normalizedNumber"`)}
            WHERE parcel."shipmentId" = ${shipment.id}
              AND link.active AND link.decision = ${"linked"})`,
      ),
      notDeleted(shipment),
    ),
  );
  if (!held) return false;
  const { orderId, vendorId } = held;
  const { rows } = await q.execute<{
    id: string;
    originalId: string;
    checksum: string;
    eventId: string;
  }>(sql`
    SELECT mail.id, mail."orderMailId" AS "originalId", mail.checksum, link."eventId"
    FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT ${purchaseId}::uuid AS id`)} link
    JOIN "Email" mail ON mail.id = link."emailId"
    JOIN "OrderMailEvent" event ON event.id = link."eventId"
    WHERE link."purchaseId" = ${purchaseId} AND link.active AND link.decision = ${"linked"}
      AND (mail.id = ${emailId}::uuid OR (link.authority = ${"automatic"}
        AND ${vendorOrderIdsSql(sql`event."orderId"`, [orderId])}))`);
  const others = rows.filter(({ id }) => id !== emailId);
  await tx.insert(decision).values([
    {
      ...mailNumberSlot(purchaseId),
      ...decisionActor(actor),
      kind: "none",
      value: { orderKey: orderId },
    },
    ...rows.flatMap((mail) => {
      const field = `link:${purchaseId}:${mail.eventId}`;
      const link = { subject: `email:${mail.id}`, field };
      return emailLinkWithdrawals([link], mail, actor.userId);
    }),
    // These wait until the order starts again without the charge.
    ...others.map(({ id, checksum }) =>
      outcomeDecision(
        { emailId: id, checksum },
        { actorKind: "system", actorId: null },
        {
          kind: "unresolved",
          category: "missing_evidence",
          reason: "A member took this order's number off its charge.",
          waitingOn: { kind: "order", orderId, vendorId },
        },
      ),
    ),
  ]);
  if (others.length)
    await writeEmailStateWhere(
      db,
      { status: "unsettled" },
      sql`${email.id} = ANY(${uuidArrayParam(others.map(({ id }) => id))})`,
    );
  return true;
}

/** The charges a member took this order number off, so no Email of that order
 * asks about them until the member links one again. */
export async function chargesNotOfOrder(db: Database, orderKey: string) {
  const state = decisionCurrentState;
  const rows = await repositoryQueries(db)
    .select({ code: purchase.shortcode })
    .from(state)
    .innerJoin(purchase, eq(state.subject, sql`'purchase:' || ${purchase.id}`))
    .where(
      and(
        eq(state.channel, "assignment"),
        eq(state.field, MAIL_NUMBER),
        eq(state.kind, "none"),
        sql`${state.value}->>'orderKey' = ${orderKey}`,
      ),
    );
  return rows.map(({ code }) => code);
}

/** Purchases named distinct, at prepare also by the Email's member, but none
 * that this member links it to now. */
export async function distinctPurchases(
  db: Database,
  mail: MailLinkEvidence | null | undefined,
  phase: "prepare" | "commit",
  named: readonly string[] = [],
) {
  if (!mail) return [...named];
  const [distinct, linked] = await Promise.all([
    phase === "prepare" ? memberDistinctTargets(db, mail) : new Map(),
    memberTargets(db, mail, "linked"),
  ]);
  const together = new Set<string>(linked.values());
  return [...new Set<string>([...named, ...distinct.values()])].filter(
    (code) => !together.has(code),
  );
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

/** Whether a Purchase this Email was ever tied to is left for its member to
 * name: also one whose link an undo withdrew. */
async function hasChargeLeft(db: Database, emailId: EmailId) {
  const links = emailLinkDecisionHistoryReadForEmail(sql`${emailId}::uuid`);
  const [left] = await repositoryQueries(db)
    .select({ id: purchase.id })
    .from(links)
    .innerJoin(purchase, eq(purchase.id, links.purchaseId))
    .where(
      and(isNull(purchase.deletedAt), sql`NOT ${isAnotherMembers(emailId)}`),
    )
    .limit(1);
  return Boolean(left);
}

/** A historical Purchase-link wait can import as distinct only after the member
 * names that target, or once no charge is left to name. A member's link permits
 * only the import into that charge. */
export async function assertMemberDistinctForImport(
  db: Database,
  input: {
    emailId: EmailId;
    checksum: string;
    /** Null for a new Purchase; undefined before review chose. */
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
  if (!hadPurchaseLinkWait || latest?.checksum !== input.checksum) return;
  const mail = { emailId: input.emailId, rawChecksum: input.checksum };
  const linked = await memberChosenCharge(db, mail);
  if (
    linked &&
    input.targetPurchaseId !== undefined &&
    input.targetPurchaseId !== linked
  )
    throw createAppError(
      "MAIL_MEMBER_DECISION_REQUIRED",
      "A member linked this Email to a charge, and this import would not fill that one. Leave the Email unresolved.",
    );
  if (latest.judgment.kind !== "unresolved") return;
  const distinct = await memberDistinctTargets(db, mail);
  if (
    !distinct.size &&
    !linked &&
    (latest.judgment.question === "purchase_link" ||
      (await hasChargeLeft(db, input.emailId)))
  )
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

/**
 * What a member's answer does to the question Cubby asked. Another charge it
 * asked about keeps the question open. An answer in place of their Dismiss, or
 * a link in place of their Distinct, counts as one to that question. Returns
 * whether the answer closed it, so the Email can be read again.
 */
async function settleLinkQuestion(
  db: Database,
  mail: typeof email.$inferSelect,
  { decision: answer, expectedChecksum }: EmailPurchaseDecisionInput,
  by: ReturnType<typeof decisionActor>,
  {
    hasOtherOffer,
    wasRefused,
    tookNumberBack,
  }: Record<"hasOtherOffer" | "wasRefused" | "tookNumberBack", boolean>,
) {
  const history = await mailOutcomeHistory(db, mail.id);
  const question = history.findIndex(
    ({ checksum, judgment }) =>
      checksum === expectedChecksum &&
      judgment.kind === "unresolved" &&
      judgment.question === "purchase_link",
  );
  const asked =
    question === 0 ||
    tookNumberBack ||
    (question > 0 &&
      wasRefused &&
      answer !== "dismissed" &&
      history[0]!.judgment.kind === "unresolved");
  if (asked && answer === "linked")
    await offerPurchases(db, mail.orderMailId!, []);
  if (asked ? answer !== "linked" && hasOtherOffer : answer !== "distinct")
    return false;
  const said = {
    channel: "assignment" as const,
    kind: "set" as const,
    subject: `email:${mail.id}`,
    ...by,
  };
  await repositoryQueries(db)
    .insert(decision)
    .values([
      outcomeDecision({ emailId: mail.id, checksum: expectedChecksum }, by, {
        kind: "unresolved",
        category:
          answer === "dismissed" ? "missing_evidence" : "identity_ambiguity",
        waitingOn: null,
        reason: {
          linked:
            "A member linked this Email to its charge; read it again to add its items.",
          distinct:
            "A member marked this order distinct from the selected Purchase; resume research from the retained Email.",
          dismissed: "A member dismissed the charge Cubby asked about.",
        }[answer],
      }),
      {
        ...said,
        slot: "classification",
        field: "classification",
        value: "related",
      },
    ]);
  await writeEmailStateWhere(
    db,
    { status: "unsettled" },
    eq(email.id, mail.id),
  );
  return asked && answer !== "dismissed";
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
              .select({
                id: orderMailEvent.id,
                withdrawnId: linkWithdrawalSql(
                  sql`${orderMailEvent.id}`,
                  sql`${purchaseId}::uuid`,
                ),
              })
              .from(orderMailEvent)
              .innerJoin(email, eq(email.id, mail.row.id))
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
                decisionId: event.withdrawnId,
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
        owner: sql<
          string | null
        >`coalesce(${purchase.purchaserOverrideId}, ${vendorAccount.ledgerPartyId})`,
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
    const tookNumberBack =
      input.decision !== "linked" &&
      (await takeMailNumberBack(database, actor, purchaseId, mail.row.id));
    if (input.decision === "linked" && target.row.orderId && target.vendorId)
      await reopenMissingOriginalResearchForOrders(database, {
        ledgerPartyId: mail.row.ledgerPartyId,
        orders: [{ orderId: target.row.orderId, vendorId: target.vendorId }],
      });
    const by = decisionActor(actor);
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
          ...by,
        });
    const isAnswered = await settleLinkQuestion(database, mail.row, input, by, {
      hasOtherOffer: currentEvidence.some(
        (link) => link.kind === "suggested" && link.purchaseId !== purchaseId,
      ),
      wasRefused: currentEvidence.some(
        ({ kind, purchaseId: id }) =>
          id === purchaseId &&
          (kind === "dismissed" ||
            (kind === "distinct" && input.decision === "linked")),
      ),
      tookNumberBack,
    });
    await republishEmailRelationship(database, mail.row.id, actor);
    return {
      decided: emailPurchaseDecisionOut.parse({
        id: input.id,
        purchaseId: input.purchaseId,
        state: input.decision,
      }),
      /** The answer closed Cubby's question, so the Email can be read again. */
      isAnswered,
    };
  });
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

/** Reconcile Emails, and close a question once the member may choose none of the
 * charges it offered: the Email waits again. */
export async function reconcileEmailStates(
  db: Database,
  emailIds: readonly string[],
) {
  const asked = await repositoryQueries(db)
    .select({
      emailId: email.id,
      checksum: email.checksum,
      original: orderMailEvent.orderMailId,
    })
    .from(email)
    .innerJoin(
      orderMailEvent,
      eq(orderMailEvent.orderMailId, email.orderMailId),
    )
    .where(
      and(
        sql`${email.id} = ANY(${uuidArrayParam(emailIds)})`,
        eq(email.latestOutcome, "needs_member"),
        sql`jsonb_array_length(${orderMailEvent.payload}->'offeredPurchaseIds') > 0`,
      ),
    );
  for (const { emailId, checksum, original } of asked)
    await withMoneyLock(db, async (tx) => {
      const links = await readEmailPurchaseEvidence(
        tx,
        [emailId],
        null,
        "respect",
        "live",
      );
      if (
        !checksum ||
        links.some(({ kind }) => kind === "suggested") ||
        !(await pendingPurchaseLinkQuestion(tx, emailId, checksum))
      )
        return;
      await repositoryQueries(tx)
        .insert(decision)
        .values(
          outcomeDecision(
            { emailId, checksum },
            { actorKind: "system", actorId: null },
            {
              kind: "unresolved",
              reason: "The charges Cubby asked about are gone.",
              category: "missing_evidence",
            },
          ),
        );
      await offerPurchases(tx, original, []);
    });
  await reconcileEmails(db, emailIds);
}
