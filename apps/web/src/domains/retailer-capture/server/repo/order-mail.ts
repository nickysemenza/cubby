import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { ORDER_BANK_MATCH_WINDOW_DAYS } from "@cubby/schemas/financial-transaction";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  mailboxClassification,
  type RetainedMailContent,
} from "@cubby/schemas/mailbox-research";
import type { ItemizePurchaseRequest } from "@cubby/schemas/purchase-itemization";
import { BROWSER_COMMAND_MAX_TEXT_CHARS } from "@cubby/schemas/values/browser-capture";
import { and, eq, isNotNull, or, sql } from "drizzle-orm";

import {
  hydrateRetainedMailRows,
  matchesPreloadedMail,
  retainedMailJoin,
} from "~/domains/mail/server/repo/retained-mail";
import { hasMailForwardingEvidence } from "~/domains/purchase-import/server/policy/mail-owner";
import { readCompleteMail } from "~/domains/purchase-import/server/repo/gmail/read-content";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { senderProofVendors } from "~/domains/purchase-money/server/repo/sender-vendors";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { distinctSenderDomain, senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email,
  orderMail,
  purchase,
  vendor,
  vendorAccount,
} from "~/server/db/schema";

import type { RepairScope } from "../operations/repair-target";
import { senderAuthentication } from "../policy/mail-authentication";
import { printsAmount, refuse } from "../policy/printed-order";
import { isUnattended } from "../policy/unattended-repair";
import { memberOwnsPurchase } from "./purchase-scope";
import {
  repairReceiptSourcesSql,
  settledReceipt,
  unboundReceipt,
} from "./repair-receipt";

/** A receipt mail as the evidence for an itemization, in place of a page. */

type Scope = Pick<RepairScope, "target"> & {
  loaded: Pick<RepairScope["loaded"], "member">;
};

/** More mails than this near a purchase are too many to tell apart. */
const MAX_MAILS = 12;

/**
 * The mails linked to a purchase, and the store's mails nothing is linked to
 * that could be its receipt: those with its order number or, when it has none,
 * those near its date.
 */
async function storeMails(tx: Database, { loaded, target }: Scope) {
  const { member } = loaded;
  const linked = sql<boolean>`${email.id} IN (SELECT source."emailId" FROM (${repairReceiptSourcesSql(sql`SELECT ${target.id}::uuid AS id`, member, "navigate")}) source)`;
  const day = (days: number) =>
    householdDateTime(shiftPlainDate(target.date!, days));
  const near = target.orderId
    ? sql`${email.mailKeysChecksum} = ${email.checksum} AND jsonb_typeof(${email.orderKeys}) = 'array' AND ${email.orderKeys} ? ${normalizeOrderKey(target.orderId)}`
    : target.date
      ? sql`${email.receivedAt} >= ${day(-ORDER_BANK_MATCH_WINDOW_DAYS)} AND ${email.receivedAt} < ${day(ORDER_BANK_MATCH_WINDOW_DAYS + 1)}`
      : sql`false`;
  const unbound = and(
    near,
    sql`${email.classification} IS DISTINCT FROM ${mailboxClassification.enum.unrelated}`,
    unboundReceipt,
  );
  const own = and(
    eq(email.ledgerPartyId, member.ledgerPartyId),
    notDeleted(email),
  );
  const vendorIds = [
    target.vendorId,
    ...(await loadSiblingVendorIds(tx, target.vendorId)),
  ];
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
      orderKeys: email.orderKeys,
      status: email.status,
      linked,
      /** Fit to be cited though nothing links it. Others are only rivals. */
      offered: sql<
        boolean | null
      >`${settledReceipt} AND ${email.classification} = ${mailboxClassification.enum.related} AND ${orderMail.rawChecksum} = ${email.checksum}`,
      stored: orderMail,
    })
    .from(email)
    .leftJoin(orderMail, retainedMailJoin)
    .where(
      and(own, or(and(linked, isNotNull(orderMail.contentObjectKey)), unbound)),
    )
    .orderBy(email.id);
  const senders = await senderProofVendors(
    tx,
    rows.map(({ sender }) => sender),
  );
  const sent = rows.filter(({ sender }) => {
    const proven = senders.get(senderAddress(sender) ?? "");
    return !!proven && vendorIds.includes(proven.id);
  });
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
export type LoadedMail = StoreMail & { content: RetainedMailContent };

/**
 * The mails a Run may read and cite though nothing links them to its purchase.
 * A Run Cubby starts itself needs the order's own page while the purchase has
 * no number, so it is offered none.
 */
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
  if (!target || (!target.orderId && isUnattended(run))) return [];
  const { mails } = await storeMails(db, { loaded: { member }, target });
  if (mails.length > MAX_MAILS) return [];
  return mails
    .filter(({ linked, offered }) => offered && !linked)
    .map(({ id: orderMailId, rawChecksum: checksum, ...mail }) => ({
      ...mail,
      orderMailId,
      checksum,
    }));
}

/** Read the mails a request needs. Runs outside every transaction and lock. */
export async function loadOrderMails(
  enter: <T>(work: (tx: Database, scope: Scope) => Promise<T>) => Promise<T>,
): Promise<LoadedMail[]> {
  const { mails } = await enter(storeMails);
  return hydrateRetainedMailRows(mails.slice(0, MAX_MAILS + 1));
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
  const { mails, unread, vendorIds } = await storeMails(tx, scope);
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
  const at = mails.findIndex(
    ({ shortcode, linked, offered }) =>
      (linked || offered) && shortcode === emailShortcode,
  );
  const mail = loaded[at];
  if (!mail)
    return refuse(
      "wrong_store",
      "This is not a receipt mail of this purchase that its store is proven to have sent.",
    );
  const pages = loaded.map((entry) => mailPage(entry));
  const page = pages[at]!;
  // Only the full stored copy keeps the provider's result.
  const headers = mail.contentObjectKey ? (mail.content.headers ?? {}) : {};
  // On a forwarded copy the result speaks for the forwarder.
  if (
    hasMailForwardingEvidence({
      headers,
      subject: mail.subject,
      bodyText: mail.content.bodyText,
      htmlText: page.text,
    })
  )
    refuse("sender_unproven", "This mail is a forwarded copy.");
  const address = senderAddress(mail.sender)!;
  if (!distinctSenderDomain(address))
    refuse(
      "sender_unproven",
      "The mail came through a service that many senders share.",
    );
  const seen = senderAuthentication(headers, address);
  if (seen === "missing")
    refuse(
      "sender_unproven",
      "The stored mail has no result from the member's mail provider about who sent it.",
    );
  if (seen === "fail")
    refuse(
      "wrong_store",
      "The member's mail provider could not confirm that the store sent this mail.",
    );
  if (!mail.receivedAt)
    refuse("page_unusable", "The stored mail does not say when it came.");
  const sameOrder = ({ orderKeys }: Pick<StoreMail, "orderKeys">) =>
    orderKeys?.includes(normalizeOrderKey(order.orderId));
  if (
    target.orderId === null &&
    (unread.some((other) => !sameOrder(other)) ||
      loaded.some(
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
  const [store] = await repositoryQueries(tx)
    .select({
      vendorShortcode: vendor.shortcode,
      vendorName: vendor.name,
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
  return {
    page,
    receivedOn: page.observedAt.slice(0, 10),
    mail: {
      emailId: mail.emailId,
      checksum: mail.rawChecksum,
      status: mail.status,
      externalKey: `${mail.provider}:${mail.mailboxId}:${mail.messageId}`,
    },
    vendor: {
      vendorId: target.vendorId,
      vendorShortcode: parseShortcodeFor("vendor", store.vendorShortcode),
      vendorName: store.vendorName,
      vendorIds,
    },
  };
}

/** A mail in a page's shape. Its links are left out: Cubby follows none. */
function mailPage(mail: LoadedMail): BrowserCommandObservation {
  const { text, truncated } = readCompleteMail(mail.content);
  const address = `email:${mail.shortcode}`;
  // The household's day, not the server's, is the day the member received it.
  const received = householdLocalDate(mail.receivedAt ?? mail.createdAt);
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
      truncated || !text.trim() || text.length > BROWSER_COMMAND_MAX_TEXT_CHARS,
    observedAt: `${received}T00:00:00.000Z`,
  };
}
