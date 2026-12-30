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
import {
  MAX_CITED_ORDER_MAILS,
  type ItemizePurchaseRequest,
} from "@cubby/schemas/purchase-itemization";
import { moneyToMinor } from "@cubby/schemas/values/money";
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";

import {
  emailPurchaseAssociationsSql,
  purchaseEmailSourcesSql,
} from "~/domains/email/server/repo/email-sql";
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
import {
  printsName,
  type SenderProofCache,
  senderProofVendors,
} from "~/domains/purchase-money/server/repo/sender-vendors";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import {
  distinctSenderDomain,
  senderAddress,
  senderDomain,
  SHARED_PLATFORM_DOMAINS,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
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
import {
  isSameReceipt,
  printedLines,
  printsAmount,
  printsNumber,
  refuse,
} from "../policy/printed-order";
import type { CaptureMember } from "./grants";
import {
  investigationReceiptOriginals,
  type ReceiptRepairRun,
} from "./investigation-receipt";
import { memberOwnsPurchase, ownedByReceipt } from "./purchase-scope";
import {
  freeReceipt,
  readableReceipt,
  type RepairReceiptPdfTarget,
  repairReceiptSourcesSql,
  retainedOrderMailPdfs,
  settledReceipt,
} from "./repair-receipt";

const log = createLogger("order-mail");

type Scope = Pick<RepairScope, "target"> & {
  loaded: ReceiptRepairRun;
  generation?: string;
};

/** More mails than this near a purchase are too many to tell apart. */
const MAX_MAILS = MAX_CITED_ORDER_MAILS;

/** Normalize single or multi-email citations from an itemization request. */
export function citedMailShortcodes(
  request: Pick<ItemizePurchaseRequest, "emailShortcode" | "emailShortcodes">,
): readonly string[] {
  if (request.emailShortcodes?.length) return request.emailShortcodes;
  return request.emailShortcode ? [request.emailShortcode] : [];
}

/**
 * The mails read to tell which is the cited purchase's receipt. An order number
 * settles that alone. Other mails can still record a cancellation or refund
 * for that number without supplying content for the claim.
 */
const comparedMails = <T extends { shortcode: string }>(
  mails: readonly T[],
  { target }: Scope,
  cited: readonly string[],
) => {
  const citedSet = new Set(cited);
  return target.orderId === null
    ? mails
    : mails.filter(({ shortcode }) => citedSet.has(shortcode));
};

type MailHead = { sender: string | null; subject: string | null };

/**
 * Whether `senderProofVendors` could give a sender to one of `vendorIds`, read
 * by the same domain rules, and whether a mail from a platform that many shops
 * send from names one of them, or of `ids`.
 */
async function storeSenderTest(tx: Database, vendorIds: VendorId[]) {
  const stores = await repositoryQueries(tx)
    .select({
      id: vendor.id,
      name: vendor.name,
      aliases: vendor.aliases,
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
  const namesStore = ({ sender, subject }: MailHead, ids = vendorIds) =>
    SHARED_PLATFORM_DOMAINS.has(
      senderDomain(senderAddress(sender) ?? "") ?? "",
    ) &&
    stores.some(
      ({ id, name, aliases }) =>
        ids.includes(id) &&
        [name, ...aliases].some((one) =>
          printsName(`${sender} ${subject ?? ""}`, one),
        ),
    );
  const couldBeStores = (mail: MailHead) => {
    const address = senderAddress(mail.sender);
    if (!address) return false;
    if (addresses.has(address) || namesStore(mail)) return true;
    const domain = distinctSenderDomain(address);
    return !!domain && domains.has(domain);
  };
  return { namesStore, couldBeStores };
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
 * those without another purchase's. A cited linked mail counts whoever sent it.
 */
async function storeMails(
  tx: Database,
  {
    loaded,
    target,
    generation,
    acquiredOnly = false,
  }: {
    loaded: ReceiptRepairRun;
    generation?: string;
    acquiredOnly?: boolean;
    target: Pick<
      typeof purchase.$inferSelect,
      "id" | "shortcode" | "date" | "vendorId" | "orderId"
    >;
  },
  cited: readonly string[] = [],
  senderProofs?: SenderProofCache,
  writing = false,
) {
  const { member } = loaded;
  const day = (days: number) =>
    householdDateTime(shiftPlainDate(target.date!, days));
  const [siblingIds, named, linkedRows, unsettled, acquired] =
    await Promise.all([
      loadSiblingVendorIds(tx, target.vendorId),
      namedOrders(tx, { loaded, target }),
      repositoryQueries(tx).execute<{
        emailId: string;
      }>(
        sql`SELECT DISTINCT source."emailId" FROM (${repairReceiptSourcesSql(sql`SELECT ${target.id}::uuid AS id`, member, "navigate")}) source`,
      ),
      // Linked to it too, but their import still works on them.
      repositoryQueries(tx).execute<
        Pick<typeof email.$inferSelect, "orderKeys">
      >(
        sql`SELECT ${currentOrderKeys} AS "orderKeys" FROM (${purchaseEmailSourcesSql(sql`SELECT ${target.id}::uuid AS id`)}) source
        JOIN "Email" ON "Email".id = source."emailId" AND ${notDeleted("Email")}
        WHERE "Email".status IN (${emailStatus.enum.pending}, ${emailStatus.enum.researching})`,
      ),
      !generation || generation === loaded.run?.dispatchEventId
        ? investigationReceiptOriginals(tx, loaded, target, writing)
        : [],
    ]);
  const vendorIds = [target.vendorId, ...siblingIds];
  const { namesStore, couldBeStores } = await storeSenderTest(tx, vendorIds);
  const linkedEmailIds = linkedRows.rows.map(({ emailId }) => emailId);
  const linkedIdSet = new Set(linkedEmailIds);
  const own = and(
    eq(email.ledgerPartyId, member.ledgerPartyId),
    notDeleted(email),
  );
  // The bound original enters the same unlinked-receipt checks as other
  // candidates. Its mailbox owner and exact retained pointer must still match.
  const originals = requestedRows(
    acquired,
    {
      emailId: "uuid",
      ledgerPartyId: "uuid",
      mailboxId: "text",
      messageId: "text",
      shortcode: "text",
      checksum: "text",
      orderMailId: "uuid",
      contentObjectKey: "text",
    },
    "original",
  );
  const matchingOriginal = acquired.length
    ? sql`(${readableReceipt}
        AND ${email.provider} = ${"gmail"}
        AND ${email.status} IN (${emailStatus.enum.pending}, ${emailStatus.enum.completed}, ${emailStatus.enum.unsettled})
        AND EXISTS (
          SELECT FROM ${originals.from}
          WHERE ${email.id} = ${originals.col("emailId")}
            AND ${email.ledgerPartyId} = ${originals.col("ledgerPartyId")}
            AND ${email.mailboxId} = ${originals.col("mailboxId")}
            AND ${email.messageId} = ${originals.col("messageId")}
            AND ${email.shortcode} = ${originals.col("shortcode")}
            AND ${email.checksum} = ${originals.col("checksum")}
            AND ${email.orderMailId} = ${originals.col("orderMailId")}
            AND ${orderMail.contentObjectKey} = ${originals.col("contentObjectKey")}
        ))`
    : sql`false`;
  const relatedOriginal = sql`${email.classification} = ${mailboxClassification.enum.related}
    AND ${orderMail.rawChecksum} = ${email.checksum}`;
  const selected = and(matchingOriginal, relatedOriginal);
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
  const candidateIds = new Set(
    near ? acquired.map(({ emailId }) => emailId) : [],
  );
  if (near && !acquiredOnly) {
    const nearby = repositoryQueries(tx)
      .select({ id: email.id, sender: email.sender, subject: email.subject })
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
        : (await nearby.where(and(own, near, related))).filter(couldBeStores);
    for (const { id } of candidates) candidateIds.add(id);
  }

  const unboundCandidateIds = [...candidateIds].filter(
    (id) => !linkedIdSet.has(id),
  );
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
      offered: sql<boolean | null>`${currentOrderKeys} IS NOT NULL AND
        (${settledReceipt} OR ${matchingOriginal}) AND ${relatedOriginal}`,
      stored: orderMail,
    })
    .from(email)
    .leftJoin(orderMail, retainedMailJoin)
    .where(
      and(
        sql`${email.id} = ANY(${uuidArrayParam(allCandidateIds)})`,
        or(
          and(own, linked, isNotNull(orderMail.contentObjectKey)),
          and(acquiredOnly ? selected : or(own, selected), unbound),
        ),
      ),
    )
    .orderBy(email.id);
  const senders = await senderProofVendors(
    tx,
    rows.map(({ sender }) => sender),
    undefined,
    senderProofs,
  );
  const sent: ((typeof rows)[number] & {
    isStores: boolean;
    /** For an unlinked mail from the store, the numbers it shares with the
     * purchase's own mails. */
    named: string[];
  })[] = [];
  const citedSet = new Set(cited);
  for (const row of rows) {
    const address = senderAddress(row.sender) ?? "";
    const proven = senders.get(address);
    const isStores =
      (!!proven && vendorIds.includes(proven.id)) || namesStore(row);
    if (!isStores && !(row.linked && citedSet.has(row.shortcode))) continue;
    // A parcel can make it another purchase's, as `reconcileEmail` links them.
    const shipped = row.linked
      ? []
      : await findPurchasesForEmailViaShipment(tx, row.emailId, true);
    if (!shipped.every((id) => id === target.id)) continue;
    const shared =
      isStores && !row.linked
        ? named.filter((key) => row.orderKeys?.includes(key))
        : [];
    // Only the order's number makes a sibling store's mail this purchase's.
    const stores =
      orderKey !== null || shared.length ? vendorIds : [target.vendorId];
    const recorded = row.stored?.vendorId;
    // It comes from the store alone, or names it.
    const isTrusted =
      namesStore(row, stores) ||
      (!!proven &&
        stores.includes(proven.id) &&
        !!distinctSenderDomain(address));
    // Any other unlinked mail may be another order's, and is if it has a number
    // while the purchase's own mails give theirs.
    const isAnothers = named.length > 0 && !!row.orderKeys?.length;
    const offered =
      row.offered &&
      (!recorded || stores.includes(recorded)) &&
      (shared.length > 0 || (isTrusted && !isAnothers));
    if (
      row.stored &&
      row.stored.ledgerPartyId !== member.ledgerPartyId &&
      !offered
    )
      continue;
    sent.push({ ...row, isStores, named: shared, offered });
  }
  return {
    vendorIds,
    mails: sent.flatMap(({ stored, ...mail }) =>
      stored?.contentObjectKey
        ? [{ ...stored, ...mail, contentObjectKey: stored.contentObjectKey }]
        : [],
    ),
    /** Mails that could be its receipt too, but have no stored copy or are
     * still being imported. */
    unread: [
      ...sent.filter(({ stored }) => !stored?.contentObjectKey),
      ...unsettled.rows,
    ],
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
  loaded: ReceiptRepairRun,
  purchaseId: string,
  senderProofs?: SenderProofCache,
) {
  const { member } = loaded;
  const [owned] = await repositoryQueries(db)
    .select({
      target: getTableColumns(purchase),
      // Linked mail establishes ownership for this repair. Any extra source
      // must be an exact acquisition authorized by its active Run.
      acquiredOnly: sql<boolean>`${memberOwnsPurchase(member)} IS NOT TRUE`,
    })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", purchaseId)),
        ownedByReceipt(member),
        notDeleted(purchase),
      ),
    );
  if (!owned) return [];
  const { target, acquiredOnly } = owned;
  const { mails } = await storeMails(
    db,
    { loaded, target, acquiredOnly },
    undefined,
    senderProofs,
  );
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
 * order number, was made or paid nearer to the day a mail came. A mail without
 * a number may be of any of them, so all count. Renewals can
 * share a number, an amount and the printed day. For a mail that nothing ties
 * to the purchase, any such purchase of the household near that day counts. One
 * whose own mails all name another order is of that one.
 */
async function nearerPurchase(
  tx: Database,
  { loaded, target }: Scope,
  vendorIds: VendorId[],
  order: ItemizePurchaseRequest["order"],
  came: string,
  isTied: boolean,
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
        AND (${!key} OR p."orderId" IS NULL OR ${normalizedOrderIdSql(sql`p."orderId"`)} = ${key})
        AND (${!isTied} OR ${purchaseOwnerMatchesPartySql({
          purchaserOverrideId: sql`p."purchaserOverrideId"`,
          accountPartyId: sql`account."ledgerPartyId"`,
          partyId: sql`${loaded.member.ledgerPartyId}::uuid`,
        })})
      GROUP BY p.id
    )
    SELECT other.id FROM facts own JOIN facts other
      ON other.id <> own.id AND ${total} IN (other.stated, other.spent, other.paid)
        AND (other.off < own.off OR (${!isTied && target.orderId === null} AND other.off <= ${ORDER_BANK_MATCH_WINDOW_DAYS}))
    WHERE own.id = ${target.id}::uuid AND (${!key} OR other.number IS NOT NULL OR other.id NOT IN (
      SELECT source."purchaseId"
      FROM (${repairReceiptSourcesSql(sql`SELECT id FROM facts`, loaded.member, "navigate")}) source
      JOIN "Email" ON "Email".id = source."emailId" AND ${notDeleted("Email")}
      GROUP BY source."purchaseId"
      HAVING bool_and(jsonb_array_length(coalesce(${currentOrderKeys}, '[]')) > 0 AND NOT ${currentOrderKeys} ? ${key})
    )) LIMIT 1`);
  return rows.length > 0;
}

/** Whether the member owns this purchase only through linked mail, so unlinked
 * candidates must come from exact acquisitions authorized by the active Run. */
async function isAcquiredOnlyPurchase(
  tx: Database,
  member: CaptureMember,
  purchaseId: string,
): Promise<boolean> {
  const [row] = await repositoryQueries(tx)
    .select({
      acquiredOnly: sql<boolean>`${memberOwnsPurchase(member)} IS NOT TRUE`,
    })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", purchaseId)),
        notDeleted(purchase),
      ),
    );
  return row?.acquiredOnly === true;
}

/** Read the mails a request needs. Runs outside every transaction and lock. */
export async function loadOrderMails(
  enter: <T>(work: (tx: Database, scope: Scope) => Promise<T>) => Promise<T>,
  cited: readonly string[],
  readPdf: (
    pdf: RepairReceiptPdfTarget,
  ) => Promise<{ markdown: string } | null> = async () => null,
): Promise<LoadedMail[]> {
  const citedSet = new Set(cited);
  const { mails, pdfsByShortcode } = await enter(async (tx, scope) => {
    const acquiredOnly = await isAcquiredOnlyPurchase(
      tx,
      scope.loaded.member,
      scope.target.id,
    );
    const mails = comparedMails(
      (await storeMails(tx, { ...scope, acquiredOnly }, cited)).mails,
      scope,
      cited,
    );
    const ownMails = mails.filter(
      ({ shortcode, linked, offered }) =>
        (linked || offered) && citedSet.has(shortcode),
    );
    const entries = await Promise.all(
      ownMails.map(
        async (own) =>
          [own.shortcode, await retainedOrderMailPdfs(tx, own.id)] as const,
      ),
    );
    return { mails, pdfsByShortcode: new Map(entries) };
  });
  const [loaded, pdfTextEntries] = await Promise.all([
    hydrateRetainedMailRows(mails.slice(0, MAX_MAILS + 1)),
    Promise.all(
      [...pdfsByShortcode.entries()].map(async ([shortcode, pdfs]) => {
        const texts = await Promise.all(
          pdfs.map((pdf) =>
            readPdf(pdf).catch((error: unknown) => {
              log.warn("attached PDF unreadable", { ...pdf, error });
              return null;
            }),
          ),
        );
        return [
          shortcode,
          texts.flatMap((read) => read?.markdown ?? []).join("\n\n"),
        ] as const;
      }),
    ),
  ]);
  const pdfTextByShortcode = new Map(pdfTextEntries);
  return loaded.map((mail) => {
    const pdfText = pdfTextByShortcode.get(mail.shortcode);
    return pdfText !== undefined ? { ...mail, pdfText } : mail;
  });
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
  mails.length === 0
    ? Promise.resolve(0)
    : repositoryQueries(tx).$count(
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

/** Whether any active cancellation or refund event names this order number on
 * the purchase's linked mail or another mail from the same store/member — even
 * when `Email.orderKeys` is stale or empty. */
async function hasOrderNumberUndoneEvent(
  tx: Database,
  scope: Scope,
  vendorIds: readonly VendorId[],
  key: string,
): Promise<boolean> {
  if (!key) return false;
  const { rows } = await repositoryQueries(tx).execute<{ hit: number }>(sql`
    SELECT 1 AS hit
    FROM "OrderMailEvent" ev
    JOIN "OrderMail" om ON om.id = ev."orderMailId"
    JOIN "Email" e ON e."orderMailId" = om.id AND ${notDeleted("e")}
    WHERE ev."supersededAt" IS NULL
      AND ev.event IN (${mailEvent.enum.cancelled}, ${mailEvent.enum.refunded})
      AND ev."orderId" IS NOT NULL
      AND ${normalizedOrderIdSql(sql`ev."orderId"`)} = ${key}
      AND (
        e.id IN (SELECT source."emailId" FROM (${purchaseEmailSourcesSql(sql`SELECT ${scope.target.id}::uuid AS id`)}) source)
        OR (e."ledgerPartyId" = ${scope.loaded.member.ledgerPartyId}::uuid
            AND (om."vendorId" IS NULL OR om."vendorId" = ANY(${uuidArrayParam(vendorIds)})))
      )
    LIMIT 1`);
  return rows.length > 0;
}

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
    loaded: { member },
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
  const day = candidate.orderedAt ?? householdLocalDate(mail.receivedAt);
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

const isTiedToOrderKey = (
  entry: Pick<StoreMail, "linked" | "named">,
  key: string,
) => entry.linked || entry.named.includes(key);

/**
 * The cited mail as a page, once it is unchanged, from the purchase's own
 * store and, for a purchase without an order number, the only one that fits.
 */
function resolveCitedIndices(
  citedCodes: readonly string[],
  current: readonly (StoreMail & { pdfText?: string })[],
  key: string,
  multiMail: boolean,
): number[] {
  const indices: number[] = [];
  for (const code of citedCodes) {
    const at = current.findIndex(
      ({ shortcode, linked, offered }) =>
        (linked || offered) && shortcode === code,
    );
    const entry = at >= 0 ? current[at] : undefined;
    const entryTied = !!entry && isTiedToOrderKey(entry, key);
    if (
      !entry ||
      (entry.named.length && !entryTied) ||
      (multiMail && !entry.isStores)
    )
      return refuse(
        "wrong_store",
        "This is not a receipt mail of this purchase and does not come from its store.",
      );
    if (multiMail && entry.orderKeys?.length && !entry.orderKeys.includes(key))
      return refuse(
        "wrong_target",
        "One of the cited emails belongs to a different order number.",
        "orderId",
      );
    indices.push(at);
  }
  return indices;
}

function assertMultiMailCitations(
  citedIndices: readonly number[],
  current: readonly LoadedMail[],
  pages: readonly BrowserCommandObservation[],
  key: string,
  rawOrderId: string,
): void {
  for (const at of citedIndices) {
    const entry = current[at]!;
    const page = pages[at]!;
    const doubt = senderDoubt(entry, page.text);
    if (doubt) refuse("wrong_store", doubt);
    const identifiesOrder =
      (entry.orderKeys?.includes(key) ?? false) ||
      printsNumber(printedLines(page).join(" "), rawOrderId);
    if (!identifiesOrder)
      refuse(
        "unclear_evidence",
        "Every cited email must identify the same order number.",
        "orderId",
      );
  }
}

export async function citedOrderMail(
  tx: Database,
  scope: Scope,
  request: ItemizePurchaseRequest,
  loaded: readonly LoadedMail[],
  writing: boolean,
) {
  const { order } = request;
  const citedCodes = citedMailShortcodes(request);
  const multiMail = citedCodes.length > 1;
  const { target } = scope;
  // Lock Email before OrderMail in deterministic ID order, matching mail import.
  if (writing && citedCodes.length > 0)
    await repositoryQueries(tx)
      .select({ id: email.id })
      .from(email)
      .innerJoin(orderMail, retainedMailJoin)
      .where(inArray(email.shortcode, [...citedCodes]))
      .orderBy(asc(email.id))
      .for("update");
  const acquiredOnly = await isAcquiredOnlyPurchase(
    tx,
    scope.loaded.member,
    target.id,
  );
  const {
    mails: all,
    unread,
    vendorIds,
  } = await storeMails(
    tx,
    { ...scope, acquiredOnly },
    citedCodes,
    undefined,
    writing,
  );
  const mails = comparedMails(all, scope, citedCodes);
  if (mails.length > MAX_MAILS)
    refuse(
      "unclear_evidence",
      "The store sent too many mails near this purchase to tell which is its receipt.",
    );
  if (
    mails.length !== loaded.length ||
    mails.some((row, at) => !matchesPreloadedMail(row, loaded[at]!))
  )
    refuse("source_unusable", "The purchase's mails changed while being read.");
  // Only the text was read before the lock. The rest is as it is now.
  const current = mails.map((row, index) => ({
    ...row,
    content: loaded[index]!.content,
    pdfText: loaded[index]!.pdfText,
  }));
  const key = normalizeOrderKey(order.orderId ?? target.orderId ?? "");
  if (multiMail && !key)
    refuse(
      "unclear_evidence",
      "Combining several emails requires an order number printed on the emails.",
      "orderId",
    );

  const citedIndices = resolveCitedIndices(citedCodes, current, key, multiMail);

  const citedEmailIds = citedIndices.map((at) => current[at]!.emailId);
  const { rows: others } = await repositoryQueries(tx).execute<
    Record<string, unknown>
  >(sql`
    SELECT 1 FROM "Email", LATERAL (${emailPurchaseAssociationsSql(false, "ignore")}) held
    WHERE "Email".id = ANY(${uuidArrayParam(citedEmailIds)}) AND held."purchaseId" <> ${target.id} LIMIT 1`);
  if (others.length)
    refuse(
      "unclear_evidence",
      "This mail is linked to another purchase too, so a member must choose.",
    );

  const pages = current.map((entry) => mailPage(entry));
  const citedSetIndices = new Set(citedIndices);
  if (multiMail) {
    assertMultiMailCitations(
      citedIndices,
      current,
      pages,
      key,
      order.orderId ?? target.orderId ?? "",
    );
  }
  const sameOrder = ({ orderKeys }: Pick<StoreMail, "orderKeys">) =>
    orderKeys?.includes(key);
  const isTied = citedIndices.every((at) =>
    isTiedToOrderKey(current[at]!, key),
  );

  const copies = new Set<StoreMail>();
  for (const at of citedIndices) {
    const page = pages[at]!;
    for (let index = 0; index < current.length; index++) {
      if (citedSetIndices.has(index)) continue;
      if (isSameReceipt(pages[index]!, page, order.orderId)) {
        copies.add(current[index]!);
      }
    }
  }
  // Check cancellations/refunds on every cited email and any sibling mail of the order.
  const numbers = key
    ? [key]
    : [...new Set(citedIndices.flatMap((at) => current[at]!.orderKeys ?? []))];
  const anyUnlinked = citedIndices.some((at) => !current[at]!.linked);
  const ofOrder =
    multiMail || anyUnlinked
      ? [
          ...all.filter(({ orderKeys }) =>
            numbers.some((number) => orderKeys?.includes(number)),
          ),
          ...copies,
        ]
      : [];
  const undoCheckMails = [
    ...new Map(
      [...citedIndices.map((at) => current[at]!), ...ofOrder].map((row) => [
        row.id,
        row,
      ]),
    ).values(),
  ];
  if (
    (await countUndone(tx, undoCheckMails)) ||
    ((multiMail || anyUnlinked) &&
      (await hasOrderNumberUndoneEvent(tx, scope, vendorIds, key)))
  )
    refuse(
      "unclear_evidence",
      "This mail is about a cancellation or refund, not the order's receipt.",
    );

  for (const at of citedIndices) {
    if (!current[at]!.receivedAt)
      refuse("source_unusable", "The stored mail does not say when it came.");
  }

  // For a tied mail, a rival is mostly a second copy of the same receipt.
  if (
    !isTied &&
    target.orderId === null &&
    (unread.some((other) => !sameOrder(other)) ||
      current.some(
        (other, index) =>
          !citedSetIndices.has(index) &&
          !sameOrder(other) &&
          !copies.has(other) &&
          (pages[index]!.truncated || printsAmount(pages[index]!, order.total)),
      ))
  )
    refuse(
      "unclear_evidence",
      "Another mail from this store near that day prints the same total or cannot be read, so a member must choose.",
    );

  // Order cited entries deterministically by receivedAt ASC, then emailId ASC.
  const orderedCited = citedIndices
    .map((at) => ({ entry: current[at]!, page: pages[at]! }))
    .toSorted((left, right) => {
      const timeDiff =
        left.entry.receivedAt!.getTime() - right.entry.receivedAt!.getTime();
      return timeDiff !== 0
        ? timeDiff
        : left.entry.emailId.localeCompare(right.entry.emailId);
    });
  const receivedOn = orderedCited[0]!.page.observedAt.slice(0, 10);
  if (await nearerPurchase(tx, scope, vendorIds, order, receivedOn, isTied))
    refuse(
      "unclear_evidence",
      "This store has another purchase of the same amount near the day this mail came, so it may be that one's.",
    );
  const [store] = await repositoryQueries(tx)
    .select({
      vendorShortcode: vendor.shortcode,
      name: vendor.name,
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

  const mailRecords = orderedCited.map(({ entry }) => ({
    emailId: entry.emailId,
    orderMailId: entry.id,
    checksum: entry.rawChecksum,
    status: entry.status,
    externalKey: `${entry.provider}:${entry.mailboxId}:${entry.messageId}`,
  }));
  const [primaryMail, ...extraMails] = mailRecords;
  const evidencePages = orderedCited.map(({ entry, page }) => ({
    entry,
    page: entry.pdfText ? mailPage(entry, entry.pdfText) : page,
  }));
  const page = multiMail
    ? combinedMailPage(evidencePages)
    : evidencePages[0]!.page;
  const sourceExternalKey = multiMail
    ? `multi:${digestValue(mailRecords.map((m) => m.externalKey).toSorted())}`
    : primaryMail!.externalKey;
  const sourceChecksum = multiMail
    ? digestValue(
        mailRecords
          .map(({ emailId, checksum }) => ({ emailId, checksum }))
          .toSorted((a, b) => a.emailId.localeCompare(b.emailId)),
      )
    : primaryMail!.checksum;

  return {
    page,
    multiMail,
    isTied,
    receivedOn,
    mail: primaryMail!,
    extraMails,
    sourceExternalKey,
    sourceChecksum,
    vendor: {
      vendorId: target.vendorId,
      vendorShortcode: parseShortcodeFor("vendor", store.vendorShortcode),
      vendorName: store.name,
      vendorIds,
    },
  };
}

const encoder = new TextEncoder();
const exceedsMailBudget = (text: string) =>
  encoder.encode(text).length > MAIL_READ_TEXT_MAX_BYTES;

function buildMailObservation(input: {
  address: string;
  title: string;
  text: string;
  observedAt: string;
  sourceTruncated: boolean;
}): BrowserCommandObservation {
  return {
    url: input.address,
    finalUrl: input.address,
    origin: input.address,
    title: input.title,
    kind: "order",
    headings: [],
    text: input.text,
    tables: [],
    identifiers: {},
    links: [],
    images: [],
    challenge: { detected: false },
    truncated:
      input.sourceTruncated ||
      !input.text.trim() ||
      exceedsMailBudget(input.text),
    observedAt: input.observedAt,
  };
}

/** Combine multiple chronological emails of the same order into one deterministic observation. */
function combinedMailPage(
  entries: readonly {
    entry: StoreMail & { pdfText?: string };
    page: BrowserCommandObservation;
  }[],
): BrowserCommandObservation {
  const total = entries.length;
  const parts = entries.map(({ entry, page }, index) => {
    const day = page.observedAt.slice(0, 10);
    const subject = entry.subject?.trim() || "(no subject)";
    return `--- Email ${index + 1} of ${total} (${entry.shortcode} · ${day} · Subject: ${subject}) ---\n${page.text}`;
  });
  return buildMailObservation({
    address: `email:${entries.map(({ entry }) => entry.shortcode).join("+")}`,
    title: entries[0]?.entry.subject ?? "",
    text: parts.join("\n\n"),
    observedAt: entries[0]!.page.observedAt,
    sourceTruncated: entries.some(({ page }) => page.truncated),
  });
}

/** A mail in a page's shape. Its links are left out: Cubby follows none. Its
 * text is whole, so it may be as long as what one read shows Pi. */
function mailPage(
  mail: LoadedMail,
  pdfText?: string,
): BrowserCommandObservation {
  const { text: body, truncated } = readCompleteMail(mail.content);
  const withPdf = pdfText?.trim()
    ? `${body}\n\nAttached PDF:\n${pdfText}`
    : body;
  const text = exceedsMailBudget(withPdf) ? body : withPdf;
  const received = householdLocalDate(mail.receivedAt ?? mail.createdAt);
  return buildMailObservation({
    address: `email:${mail.shortcode}`,
    title: mail.subject ?? "",
    text,
    observedAt: `${received}T00:00:00.000Z`,
    sourceTruncated: truncated,
  });
}
