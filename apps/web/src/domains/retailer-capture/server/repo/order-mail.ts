import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { ORDER_BANK_MATCH_WINDOW_DAYS } from "@cubby/schemas/financial-transaction";
import {
  parseEntityId,
  parseShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  emailStatus,
  mailboxClassification,
  MAIL_READ_TEXT_MAX_BYTES,
  mailEvent,
  type RetainedMailContent,
} from "@cubby/schemas/mailbox-research";
import type { ItemizePurchaseRequest } from "@cubby/schemas/purchase-itemization";
import { moneyToMinor } from "@cubby/schemas/values/money";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";

import { emailPurchaseAssociationsSql } from "~/domains/email/server/repo/email-sql";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import {
  currentOrderKeys,
  hydrateRetainedMailRows,
  matchesPreloadedMail,
  retainedMailJoin,
} from "~/domains/mail/server/repo/retained-mail";
import { readCompleteMail } from "~/domains/purchase-import/server/repo/gmail/read-content";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { findPurchasesForEmailViaShipment } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import { purchaseOwnerMatchesPartySql } from "~/domains/purchase-money/server/repo/fulfillment-owner-sql";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import { senderProofVendors } from "~/domains/purchase-money/server/repo/sender-vendors";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { householdDateTime, shiftPlainDate } from "~/lib/household-date";
import {
  distinctSenderDomain,
  senderAddress,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  orderMail,
  orderMailEvent,
  purchase,
  sourceOrderObservation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { createLogger } from "~/server/observability/log";

import type { RepairScope } from "../operations/repair-target";
import { senderDoubt } from "../policy/mail-authentication";
import { printsAmount, refuse } from "../policy/printed-order";
import { isUnattended } from "../policy/unattended-repair";
import type { CaptureMember } from "./grants";
import { memberOwnsPurchase } from "./purchase-scope";
import {
  onAnothersCard,
  recordedPayments,
  soleCharge,
} from "./recorded-payments";
import {
  freeReceipt,
  mailReceivedOn,
  type RepairReceiptPdfTarget,
  repairReceiptSourcesSql,
  retainedOrderMailPdfs,
  settledReceipt,
} from "./repair-receipt";

/** A receipt mail as the evidence for an itemization, in place of a page or of
 * a payment. */

const log = createLogger("order-mail");

type Scope = Pick<RepairScope, "target"> & {
  loaded: Pick<RepairScope["loaded"], "member" | "run">;
};

/** More mails than this near a purchase are too many to tell apart. */
const MAX_MAILS = 12;

/**
 * The mails read to tell which is the cited purchase's receipt. An order number
 * settles that alone, so then no other mail is a rival.
 */
const comparedMails = <T extends { shortcode: string }>(
  mails: readonly T[],
  { target }: Scope,
  cited: ItemizePurchaseRequest["emailShortcode"],
) =>
  target.orderId === null
    ? mails
    : mails.filter(({ shortcode }) => shortcode === cited);

/**
 * Whether `senderProofVendors` could give a sender to one of `vendorIds`, read
 * by the same domain rules.
 */
async function storeSenderTest(tx: Database, vendorIds: VendorId[]) {
  const stores = await repositoryQueries(tx)
    .select({
      orderEmailSenders: vendor.orderEmailSenders,
      website: vendor.website,
    })
    .from(vendor)
    .where(and(inArray(vendor.id, vendorIds), notDeleted(vendor)));
  const addresses = new Set(
    stores.flatMap((row) => row.orderEmailSenders.map(senderAddress)),
  );
  const domains = new Set(
    stores.map(({ website }) => vendorWebsiteDomain(website)),
  );
  return (sender: string | null) => {
    const address = senderAddress(sender);
    if (!address) return false;
    if (addresses.has(address)) return true;
    const domain = distinctSenderDomain(address);
    return !!domain && domains.has(domain);
  };
}

/**
 * The order numbers that all mails of a purchase without one name. A mail that
 * its parcel came from is one of them. One that is also another purchase's says
 * nothing.
 */
async function namedOrders(
  tx: Database,
  {
    loaded,
    target,
  }: Pick<Parameters<typeof storeMails>[1], "loaded" | "target">,
) {
  if (target.orderId !== null) return [];
  const { rows } = await repositoryQueries(tx).execute<{ keys: string[] }>(sql`
    SELECT DISTINCT "Email".id, ${currentOrderKeys} AS keys
    FROM (${repairReceiptSourcesSql(sql`SELECT ${target.id}::uuid AS id`, loaded.member)}) source
    JOIN "Email" ON "Email".id = source."emailId"
    WHERE jsonb_array_length(coalesce(${currentOrderKeys}, '[]')) > 0 AND NOT EXISTS (
      SELECT 1 FROM (${emailPurchaseAssociationsSql(false, "ignore")}) held
      WHERE held."purchaseId" <> ${target.id})`);
  const [first, ...more] = rows.map(({ keys }) => keys);
  return (first ?? []).filter((key) =>
    more.every((keys) => keys.includes(key)),
  );
}

/**
 * The mails linked to a purchase, and the store's free mails near its date
 * that could be its receipt: those with its order number or, when it has none,
 * those without another purchase's. A cited linked mail comes with those of its
 * address whoever sent them, as the purchase's charge may stand for it.
 */
async function storeMails(
  tx: Database,
  {
    loaded,
    target,
  }: {
    loaded: { member: CaptureMember; run: { trigger: string | null } };
    target: Pick<
      typeof purchase.$inferSelect,
      "id" | "date" | "vendorId" | "orderId"
    >;
  },
  cited?: ItemizePurchaseRequest["emailShortcode"],
) {
  const { member, run } = loaded;
  const day = (days: number) =>
    householdDateTime(shiftPlainDate(target.date!, days));
  const [siblingIds, named, linkedRows] = await Promise.all([
    loadSiblingVendorIds(tx, target.vendorId),
    namedOrders(tx, { loaded, target }),
    repositoryQueries(tx).execute<{
      emailId: string;
      shortcode: string;
      sender: string | null;
    }>(
      sql`SELECT DISTINCT e.id AS "emailId", e.shortcode, e.sender FROM (${repairReceiptSourcesSql(sql`SELECT ${target.id}::uuid AS id`, member, "navigate")}) source JOIN "Email" e ON e.id = source."emailId"`,
    ),
  ]);
  const vendorIds = [target.vendorId, ...siblingIds];
  const linkedEmailIds = linkedRows.rows.map(({ emailId }) => emailId);
  const linkedIdSet = new Set(linkedEmailIds);
  const citedSender = senderAddress(
    linkedRows.rows.find(({ shortcode }) => shortcode === cited)?.sender ??
      null,
  );
  const own = and(
    eq(email.ledgerPartyId, member.ledgerPartyId),
    notDeleted(email),
  );
  const near = target.date
    ? and(
        gte(email.receivedAt, day(-ORDER_BANK_MATCH_WINDOW_DAYS)),
        lt(email.receivedAt, day(ORDER_BANK_MATCH_WINDOW_DAYS + 1)),
      )
    : null;

  // Narrow unbound candidates before evaluating `freeReceipt` and before calling
  // `senderProofVendors`: an order key probes `Email_live_orderKeys_gin_idx`,
  // and without one only a sender the store could own is a candidate.
  const related = sql`${email.classification} IS DISTINCT FROM ${mailboxClassification.enum.unrelated}`;
  const orderKey = target.orderId ? normalizeOrderKey(target.orderId) : null;
  let unboundCandidateIds: string[] = [];
  if (near) {
    const nearby = repositoryQueries(tx)
      .select({ id: email.id, sender: email.sender })
      .from(email);
    const candidates =
      orderKey !== null
        ? await nearby.where(
            and(
              own,
              near,
              related,
              sql`${email.mailKeysChecksum} = ${email.checksum}`,
              sql`jsonb_typeof(${email.orderKeys}) = 'array'`,
              sql`${email.orderKeys} ? ${orderKey}`,
            ),
          )
        : await Promise.all([
            nearby.where(and(own, near, related)),
            storeSenderTest(tx, vendorIds),
          ]).then(([mails, couldBeStores]) =>
            mails.filter(
              ({ sender }) =>
                couldBeStores(sender) ||
                (citedSender && senderAddress(sender) === citedSender),
            ),
          );
    unboundCandidateIds = candidates
      .map(({ id }) => id)
      .filter((id) => !linkedIdSet.has(id));
  }

  const allCandidateIds = [...linkedEmailIds, ...unboundCandidateIds];
  if (allCandidateIds.length === 0) {
    return { vendorIds, mails: [], unread: [] };
  }

  const linked = linkedEmailIds.length
    ? sql<boolean>`${email.id} = ANY(${uuidArrayParam(linkedEmailIds)})`
    : sql<boolean>`false`;
  // Uncorrelated, so the store's orders are read once and not for every mail.
  const otherOrders = sql`ARRAY(SELECT ${normalizedOrderIdSql(purchase.orderId)} FROM ${purchase} WHERE ${and(
    notDeleted(purchase),
    ne(purchase.id, target.id),
    inArray(purchase.vendorId, vendorIds),
    isNotNull(purchase.orderId),
  )})`;
  const unbound =
    unboundCandidateIds.length > 0
      ? and(
          sql`${email.id} = ANY(${uuidArrayParam(unboundCandidateIds)})`,
          near ?? undefined,
          related,
          // Checked again: a refresh may have replaced the keys read above.
          orderKey !== null
            ? sql`coalesce(${currentOrderKeys} ? ${orderKey}, false)`
            : sql`NOT coalesce(${currentOrderKeys} ?| ${otherOrders}, false)`,
          freeReceipt,
        )
      : sql`false`;
  const rows = await repositoryQueries(tx)
    .select({
      emailId: email.id,
      provider: email.provider,
      mailboxId: email.mailboxId,
      messageId: email.messageId,
      sender: email.sender,
      subject: email.subject,
      receivedAt: email.receivedAt,
      shortcode: email.shortcode,
      orderKeys: currentOrderKeys,
      status: email.status,
      linked,
      /** Fit to be cited though nothing links it. Others are only rivals. */
      offered: sql<
        boolean | null
      >`${currentOrderKeys} IS NOT NULL AND ${settledReceipt} AND ${email.classification} = ${mailboxClassification.enum.related} AND ${orderMail.rawChecksum} = ${email.checksum}`,
      stored: orderMail,
    })
    .from(email)
    .leftJoin(orderMail, retainedMailJoin)
    .where(
      and(
        own,
        sql`${email.id} = ANY(${uuidArrayParam(allCandidateIds)})`,
        or(and(linked, isNotNull(orderMail.contentObjectKey)), unbound),
      ),
    )
    .orderBy(email.id);
  const senders = await senderProofVendors(
    tx,
    rows.map(({ sender }) => sender),
  );
  const sent: ((typeof rows)[number] & {
    isStores: boolean;
    /** For an unlinked mail from the store, the numbers it shares with the
     * purchase's own mails. */
    named: string[];
  })[] = [];
  for (const row of rows) {
    const address = senderAddress(row.sender) ?? "";
    const proven = senders.get(address);
    const isStores = !!proven && vendorIds.includes(proven.id);
    if (!isStores && (!address || address !== citedSender)) continue;
    // A parcel can make it another purchase's, as `reconcileEmail` links them.
    const shipped = row.linked
      ? []
      : await findPurchasesForEmailViaShipment(tx, row.emailId, true);
    if (!shipped.every((id) => id === target.id)) continue;
    const shared =
      isStores && !row.linked
        ? named.filter((key) => row.orderKeys?.includes(key))
        : [];
    // A Run Cubby starts itself takes no other unlinked mail.
    const offered = row.offered && (!isUnattended(run) || shared.length > 0);
    sent.push({ ...row, isStores, named: shared, offered });
  }
  return {
    vendorIds,
    mails: sent.flatMap(({ stored, ...mail }) =>
      stored?.contentObjectKey
        ? [{ ...stored, ...mail, contentObjectKey: stored.contentObjectKey }]
        : [],
    ),
    /** Mails that could be its receipt too, but have no stored copy. */
    unread: sent.filter(({ stored }) => !stored?.contentObjectKey),
  };
}
type StoreMail = Awaited<ReturnType<typeof storeMails>>["mails"][number];
export type LoadedMail = StoreMail & {
  content: RetainedMailContent;
  /** What the PDFs attached to a cited linked mail say. */
  pdfText?: string;
};

/** The mails a Run may read and cite though nothing links them to its
 * purchase. */
export async function offeredMails(
  db: Database,
  { member, run }: Pick<RepairScope["loaded"], "member" | "run">,
  purchaseId: string,
) {
  const [target] = await repositoryQueries(db)
    .select()
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", purchaseId)),
        memberOwnsPurchase(member),
        notDeleted(purchase),
      ),
    );
  if (!target) return [];
  const { mails } = await storeMails(db, { loaded: { member, run }, target });
  if (target.orderId === null && mails.length > MAX_MAILS) return [];
  return mails
    .filter(({ linked, offered }) => offered && !linked)
    .map((mail) => ({
      emailId: mail.emailId,
      shortcode: mail.shortcode,
      subject: mail.subject?.slice(0, 240) ?? null,
      /** Unless the purchase's own mails name its order. */
      unlinked: mail.named.length ? undefined : (true as const),
      orderMailId: mail.id,
      checksum: mail.rawChecksum,
      contentObjectKey: mail.contentObjectKey,
    }));
}

/**
 * Whether another purchase of the store, with the same amount and no other
 * order number, was made or paid nearer to the day a mail came. Renewals can
 * share a number, an amount and the printed day. Either order's tip may have
 * been charged apart. A purchase whose own mails all name another order is of
 * that one.
 */
async function nearerPurchase(
  tx: Database,
  { loaded, target }: Scope,
  vendorIds: VendorId[],
  order: ItemizePurchaseRequest["order"],
  rest: bigint | undefined,
  came: string,
) {
  const day = sql`${came}::date`;
  const key = normalizeOrderKey(order.orderId ?? "");
  const total = sql`${String(moneyToMinor(order.total))}::numeric`;
  const { rows } = await repositoryQueries(tx).execute<{ id: string }>(sql`
    WITH facts AS (
      SELECT p.id, p."orderId" AS number, p."statedTotalMinor" AS stated, sum(a."amountMinor") AS paid,
        (SELECT sum(e."costMinor") FROM "Expense" e WHERE e."purchaseId" = p.id AND ${notDeleted("e")}) AS spent,
        least(abs(p.date - ${day}), min(abs(coalesce(t."transactionDate", t."postedDate") - ${day}))) AS off
      FROM "Purchase" p
      LEFT JOIN "VendorAccount" account ON account.id = p."vendorAccountId" AND ${notDeleted("account")}
      LEFT JOIN "FinancialTransactionAllocation" a ON a."purchaseId" = p.id AND ${notDeleted("a")}
      LEFT JOIN "FinancialTransaction" t ON t.id = a."transactionId"
      WHERE ${notDeleted("p")} AND ${inArray(sql`p."vendorId"`, vendorIds)}
        AND (p."orderId" IS NULL OR ${normalizedOrderIdSql(sql`p."orderId"`)} = ${key})
        AND ${purchaseOwnerMatchesPartySql({
          purchaserOverrideId: sql`p."purchaserOverrideId"`,
          accountPartyId: sql`account."ledgerPartyId"`,
          partyId: sql`${loaded.member.ledgerPartyId}::uuid`,
        })}
      GROUP BY p.id
    )
    SELECT other.id FROM facts own JOIN facts other
      ON other.off < own.off AND ARRAY[other.stated, other.spent, other.paid]
        && ARRAY[own.paid, ${total}, CASE WHEN own.paid = ${total} THEN ${rest === undefined ? null : String(rest)}::numeric END]
    WHERE own.id = ${target.id}::uuid AND (other.number IS NOT NULL OR other.id NOT IN (
      SELECT source."purchaseId"
      FROM (${repairReceiptSourcesSql(sql`SELECT id FROM facts`, loaded.member, "navigate")}) source
      JOIN "Email" ON "Email".id = source."emailId" AND ${notDeleted("Email")}
      GROUP BY source."purchaseId"
      HAVING bool_and(jsonb_array_length(coalesce(${currentOrderKeys}, '[]')) > 0 AND NOT ${currentOrderKeys} ? ${key})
    )) LIMIT 1`);
  return rows.length > 0;
}

/** What the bank and the links say of a cited mail. */
async function mailTies(
  tx: Database,
  { loaded, target }: Scope,
  { emailId, linked, named }: StoreMail,
  order: ItemizePurchaseRequest["order"],
) {
  const charge = await soleCharge(tx, target.id, loaded.member.ledgerPartyId);
  const { rows } = await repositoryQueries(tx).execute<
    Record<string, unknown>
  >(sql`
    SELECT 1 FROM "Email", LATERAL (${emailPurchaseAssociationsSql(false, "ignore")}) held
    WHERE "Email".id = ${emailId} AND held."purchaseId" <> ${target.id} LIMIT 1`);
  const paidWhole = charge?.amountMinor === moneyToMinor(order.total);
  const isShared = rows.length > 0;
  return {
    charge,
    paidWhole,
    isShared,
    /** Linked to this purchase alone, or of the order its own mails name, and
     * its one final charge is the total. The money is then the bank's. */
    vouched:
      (linked || named.includes(normalizeOrderKey(order.orderId ?? ""))) &&
      paidWhole &&
      !isShared,
  };
}

/** What else a mail needs when no member asked for the Run, or when nothing but
 * mail says whose purchase this is. */
async function checkUnasked(
  tx: Database,
  { loaded, target }: Scope,
  { paidWhole, isShared }: Awaited<ReturnType<typeof mailTies>>,
) {
  const { ledgerPartyId } = loaded.member;
  const unasked = isUnattended(loaded.run);
  if (
    unasked
      ? !paidWhole
      : !(target.purchaserOverrideId ?? target.vendorAccountId) &&
        (await onAnothersCard(
          tx,
          await recordedPayments(tx, target.id),
          ledgerPartyId,
        ))
  )
    refuse(
      "needs_member",
      "Another member alone uses the card that paid, or no single final charge paid this whole order.",
      "payments",
    );
  if (unasked && isShared)
    refuse(
      "several_matches",
      "This mail is linked to another purchase too, so a member must choose.",
    );
}

/** Read the mails a request needs. Runs outside every transaction and lock. */
export async function loadOrderMails(
  enter: <T>(work: (tx: Database, scope: Scope) => Promise<T>) => Promise<T>,
  cited: ItemizePurchaseRequest["emailShortcode"],
  readPdf: (
    pdf: RepairReceiptPdfTarget,
  ) => Promise<{ markdown: string } | null> = async () => null,
): Promise<LoadedMail[]> {
  const { mails, pdfs } = await enter(async (tx, scope) => {
    const mails = comparedMails(
      (await storeMails(tx, scope, cited)).mails,
      scope,
      cited,
    );
    const own = mails.find(
      ({ shortcode, linked, named }) =>
        (linked || named.length) && shortcode === cited,
    );
    return { mails, pdfs: own ? await retainedOrderMailPdfs(tx, own.id) : [] };
  });
  const [loaded, texts] = await Promise.all([
    hydrateRetainedMailRows(mails.slice(0, MAX_MAILS + 1)),
    Promise.all(
      pdfs.map((pdf) =>
        readPdf(pdf).catch((error: unknown) => {
          log.warn("attached PDF unreadable", { ...pdf, error });
          return null;
        }),
      ),
    ),
  ]);
  const pdfText = texts.flatMap((read) => read?.markdown ?? []).join("\n\n");
  return loaded.map((mail) =>
    mail.shortcode === cited ? { ...mail, pdfText } : mail,
  );
}

/** Whether the store itself sent this mail. A stored copy never
 * changes, so its answer holds for as long as the mail names that copy. Reads
 * storage, so call it outside every transaction. */
export async function isSentByStore({ mail }: OrderConfirmation) {
  try {
    const [loaded] = await hydrateRetainedMailRows([mail]);
    return !!loaded && !senderDoubt(loaded, mailPage(loaded).text);
  } catch (error) {
    log.warn("stored mail unreadable", { emailId: mail.emailId, error });
    return false;
  }
}

export type OrderConfirmation = NonNullable<
  Awaited<ReturnType<typeof orderConfirmation>>
>;

/** How often these mails are known to say that an order was taken back. */
const countUndone = (tx: Database, mails: readonly Pick<StoreMail, "id">[]) =>
  repositoryQueries(tx).$count(
    orderMailEvent,
    and(
      inArray(
        orderMailEvent.orderMailId,
        mails.map(({ id }) => id),
      ),
      inArray(orderMailEvent.event, [
        mailEvent.enum.cancelled,
        mailEvent.enum.refunded,
      ]),
      isNull(orderMailEvent.supersededAt),
    ),
  );

/**
 * The one mail in the member's own mailbox that confirms this order as Cubby
 * recorded it: its number, total and day. A mail that prints no day counts for
 * the household's day it came on. Nothing else about the order may be open: no
 * second confirmation, no cancellation or refund, and no mail still unread.
 * Whether the store sent it is for `isSentByStore`; the digest ties that answer
 * to this copy and these facts.
 */
export async function orderConfirmation(
  tx: Database,
  member: CaptureMember,
  target: Parameters<typeof storeMails>[1]["target"] &
    Pick<typeof purchase.$inferSelect, "statedTotal">,
) {
  const key = normalizeOrderKey(target.orderId ?? "");
  if (!key || target.statedTotal === null) return null;
  const { mails, unread, vendorIds } = await storeMails(tx, {
    loaded: { member, run: { trigger: null } },
    target,
  });
  if (!mails.length || unread.length) return null;
  const { cancelled, refunded, confirmation } = mailEvent.enum;
  const q = repositoryQueries(tx);
  const [undone, observations] = await Promise.all([
    countUndone(tx, mails),
    // Whoever's mailbox it came to, and also where it is on no purchase yet.
    q
      .selectDistinctOn([sourceOrderObservation.sourceExternalKey], {
        source: sourceOrderObservation.sourceExternalKey,
        checksum: sourceOrderObservation.checksum,
        purchaseId: sourceOrderObservation.purchaseId,
        extraction: sourceOrderObservation.extraction,
      })
      .from(sourceOrderObservation)
      .where(
        and(
          eq(sourceOrderObservation.sourceKind, "mail_message"),
          or(
            eq(sourceOrderObservation.purchaseId, target.id),
            and(
              inArray(sourceOrderObservation.vendorId, vendorIds),
              sql`${normalizedOrderIdSql(sql`${sourceOrderObservation.extraction}#>>'{candidate,orderId}'`)} = ${key}`,
            ),
          ),
        ),
      )
      .orderBy(
        sourceOrderObservation.sourceExternalKey,
        desc(sourceOrderObservation.createdAt),
      ),
  ]);
  const eventOf = ({ extraction }: (typeof observations)[number]) =>
    extraction.candidate?.sourceEvent ?? confirmation;
  const [found, ...more] = observations.filter(
    (one) => eventOf(one) === confirmation,
  );
  if (
    !found ||
    more.length ||
    undone ||
    observations.some(
      (one) => eventOf(one) === cancelled || eventOf(one) === refunded,
    )
  )
    return null;
  const mail = mails.find(
    ({ provider, mailboxId, messageId, rawChecksum }) =>
      `${provider}:${mailboxId}:${messageId}` === found.source &&
      rawChecksum === found.checksum,
  );
  const { extraction } = found;
  const { candidate } = extraction;
  if (
    !mail?.linked ||
    !mail.receivedAt ||
    mails.some(
      (other) => other !== mail && other.status !== emailStatus.enum.completed,
    ) ||
    found.purchaseId !== target.id ||
    candidate?.currency !== "USD" ||
    candidate.printedGrandTotal === null ||
    extraction.browserReviewHold ||
    !(
      extraction.status === "ready" ||
      (extraction.status === "needs_review" &&
        ["open_total", "unpriced_itemization"].includes(extraction.reason))
    )
  )
    return null;
  const total = moneyToMinor(candidate.printedGrandTotal);
  const day = candidate.orderedAt ?? mailReceivedOn(mail.receivedAt);
  if (
    normalizeOrderKey(candidate.orderId ?? "") !== key ||
    total !== target.statedTotal ||
    day !== target.date
  )
    return null;
  const { emailId, contentObjectKey, rawChecksum, sender, subject } = mail;
  return {
    mail,
    total,
    day,
    digest: digestValue([
      emailId,
      contentObjectKey,
      rawChecksum,
      sender,
      subject,
      key,
      String(total),
      day,
    ]),
  };
}

/**
 * The cited mail as a page, once it is unchanged, from the purchase's own
 * store and, for a purchase without an order number, the only one that fits.
 */
export async function citedOrderMail(
  tx: Database,
  scope: Scope,
  { emailShortcode, order }: ItemizePurchaseRequest,
  loaded: readonly LoadedMail[],
  /** The order's total without its tip, if it has one. */
  rest: bigint | undefined,
  writing: boolean,
) {
  const { target } = scope;
  // Email before OrderMail, as mail import and disposal lock them.
  if (writing)
    await repositoryQueries(tx)
      .select({ id: email.id })
      .from(email)
      .innerJoin(orderMail, retainedMailJoin)
      .where(eq(email.shortcode, emailShortcode!))
      .for("update");
  const {
    mails: all,
    unread,
    vendorIds,
  } = await storeMails(tx, scope, emailShortcode);
  const mails = comparedMails(all, scope, emailShortcode);
  if (mails.length > MAX_MAILS)
    refuse(
      "several_matches",
      "The store sent too many mails near this purchase to tell which is its receipt.",
    );
  if (
    mails.length !== loaded.length ||
    mails.some((row, at) => !matchesPreloadedMail(row, loaded[at]!))
  )
    refuse("page_unusable", "The purchase's mails changed while being read.");
  // Only the text was read before the lock. The rest is as it is now.
  const current = mails.map((row, index) => ({
    ...row,
    content: loaded[index]!.content,
  }));
  const at = current.findIndex(
    ({ shortcode, linked, offered }) =>
      (linked || offered) && shortcode === emailShortcode,
  );
  const mail = current[at];
  const ties = mail && (await mailTies(tx, scope, mail, order));
  const isUnasked = !mail?.linked && isUnattended(scope.loaded.run);
  if (!mail || !ties || !((mail.isStores && !isUnasked) || ties.vouched))
    return refuse(
      "wrong_store",
      "This is not a receipt mail of this purchase that its store is proven to have sent. Without that proof, it must be linked to this purchase alone, whose one final charge is its total.",
    );
  const sameOrder = ({ orderKeys }: Pick<StoreMail, "orderKeys">) =>
    orderKeys?.includes(normalizeOrderKey(order.orderId ?? ""));
  // Another mail may say so of the order an unlinked one is of.
  const ofOrder = mail.named.length ? current.filter(sameOrder) : [];
  if (await countUndone(tx, [mail, ...ofOrder]))
    refuse(
      "order_unclear",
      "This mail is about a cancellation or refund, not the order's receipt.",
    );
  const pages = current.map((entry) => mailPage(entry));
  const page = pages[at]!;
  // A forger would have to know a vouched mail's one charge, and its link or
  // the order number.
  const doubt = ties.vouched ? null : senderDoubt(mail, page.text);
  if (doubt) refuse(...doubt);
  if (!mail.receivedAt)
    refuse("page_unusable", "The stored mail does not say when it came.");
  // The charge and the link already say which purchase a vouched mail is of. A
  // rival is mostly a second copy of the same receipt.
  if (
    !ties.vouched &&
    target.orderId === null &&
    (unread.some((other) => !sameOrder(other)) ||
      current.some(
        (other, index) =>
          index !== at &&
          !sameOrder(other) &&
          (pages[index]!.truncated || printsAmount(pages[index]!, order.total)),
      ))
  )
    refuse(
      "several_matches",
      "Another mail from this store near that day prints the same total or cannot be read, so a member must choose.",
    );
  const receivedOn = page.observedAt.slice(0, 10);
  if (await nearerPurchase(tx, scope, vendorIds, order, rest, receivedOn))
    refuse(
      "several_matches",
      "Another purchase of the same amount is nearer to the day this mail came, so it may be a renewal's.",
    );
  const [store] = await repositoryQueries(tx)
    .select({
      vendorShortcode: vendor.shortcode,
      name: vendor.name,
      aliases: vendor.aliases,
      ownerId: vendorAccount.ledgerPartyId,
    })
    .from(vendor)
    .leftJoin(
      vendorAccount,
      sql`${vendorAccount.id} = ${target.vendorAccountId}::uuid`,
    )
    .where(and(eq(vendor.id, target.vendorId), notDeleted(vendor)));
  if (!store) return refuse("wrong_store", "The purchase's store is gone.");
  if (
    target.vendorAccountId &&
    store.ownerId !== scope.loaded.member.ledgerPartyId
  )
    refuse(
      "account_conflict",
      "The purchase is on another member's store account.",
    );
  await checkUnasked(tx, scope, ties);
  return {
    page,
    pdfText: loaded[at]!.pdfText,
    receivedOn,
    linked: mail.linked,
    vouched: ties.vouched,
    charge: ties.charge,
    mail: {
      emailId: mail.emailId,
      checksum: mail.rawChecksum,
      status: mail.status,
      externalKey: `${mail.provider}:${mail.mailboxId}:${mail.messageId}`,
    },
    vendor: {
      vendorId: target.vendorId,
      vendorShortcode: parseShortcodeFor("vendor", store.vendorShortcode),
      vendorName: store.name,
      vendorIds,
    },
  };
}

/** A mail in a page's shape. Its links are left out: Cubby follows none. Its
 * text is whole, so it may be as long as what one read shows Pi. */
function mailPage(mail: LoadedMail): BrowserCommandObservation {
  const { text, truncated } = readCompleteMail(mail.content);
  const address = `email:${mail.shortcode}`;
  const received = mailReceivedOn(mail.receivedAt ?? mail.createdAt);
  return {
    url: address,
    finalUrl: address,
    origin: address,
    title: mail.subject ?? "",
    kind: "order",
    headings: [],
    text,
    tables: [],
    identifiers: {},
    links: [],
    images: [],
    challenge: { detected: false },
    truncated:
      truncated || !text.trim() || text.length > MAIL_READ_TEXT_MAX_BYTES,
    observedAt: `${received}T00:00:00.000Z`,
  };
}
