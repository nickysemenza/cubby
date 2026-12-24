import {
  financialTransactionKind,
  financialTransactionStatus,
  parseBankDescriptor,
} from "@cubby/schemas/financial-transaction-fields";
import type { SenderAttribution } from "@cubby/schemas/mail-coverage";
import type { MailboxScopedQuery } from "@cubby/schemas/mailbox-research";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import {
  and,
  eq,
  isNotNull,
  isNull,
  or,
  sql,
  desc,
  gt,
  between,
} from "drizzle-orm";

import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { purchaseMissingItemizationSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { loadPurchasePurchasers } from "~/domains/purchase/server/repo/purchase-purchaser";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { senderAddress, distinctSenderDomain } from "~/lib/vendor/domains";
import { account } from "~/server/db/auth.schema";
import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  purchase,
  vendorAccount,
  ledgerParty,
  email,
  vendor,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";

import { vendorSearchTerms } from "./vendor-identity";
import { vendorMailQueries } from "./vendor-mail-scope";

export type GmailSyncTarget = {
  ledgerPartyId: string;
  userId: string;
  mailboxId: string;
  scopedQueries: MailboxScopedQuery[];
  recentChargeKeys?: string[];
};

/**
 * Members whose login has connected Google, one row per mailbox: the
 * mailboxes a scheduled discovery pass reads. A member who never connected
 * Gmail gets no pass (and no failing Run) until they do.
 */
export const listMemberMailboxes = (db: Database) =>
  getDb(db)
    .selectDistinct({
      ledgerPartyId: ledgerParty.id,
      memberShortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
      userId: ledgerParty.userId,
      mailboxId: account.accountId,
    })
    .from(ledgerParty)
    .innerJoin(
      account,
      and(
        eq(account.userId, ledgerParty.userId),
        eq(account.providerId, "google"),
      ),
    )
    .where(and(isNotNull(ledgerParty.userId), notDeleted(ledgerParty)))
    .orderBy(ledgerParty.name, account.accountId);

/**
 * Transactions with no Purchase allocation. Unmatched-charge mail searches and
 * Mail coverage's charge counts read these same rows.
 */
export const listUnallocatedCharges = (db: Database) =>
  getDb(db)
    .select({
      merchant: financialTransaction.merchant,
      rawDescription: financialTransaction.rawDescription,
      ledgerPartyId: financialAccount.ledgerPartyId,
      kind: financialTransaction.kind,
      status: financialTransaction.status,
      amount: financialTransaction.amount,
      transactionDate: financialTransaction.transactionDate,
      postedDate: financialTransaction.postedDate,
    })
    .from(financialTransaction)
    .innerJoin(
      financialAccount,
      and(
        eq(financialAccount.id, financialTransaction.accountId),
        notDeleted(financialAccount),
      ),
    )
    .leftJoin(
      financialTransactionAllocation,
      and(
        eq(
          financialTransactionAllocation.transactionId,
          financialTransaction.id,
        ),
        notDeleted(financialTransactionAllocation),
      ),
    )
    .where(
      and(
        notDeleted(financialTransaction),
        isNull(financialTransactionAllocation.id),
        or(
          isNotNull(financialTransaction.merchant),
          isNotNull(financialTransaction.rawDescription),
        ),
      ),
    );
export type UnallocatedCharge = Awaited<
  ReturnType<typeof listUnallocatedCharges>
>[number];

export type UnallocatedChargeSummary = {
  ledgerPartyId: UnallocatedCharge["ledgerPartyId"];
  merchant: string | null;
  rawDescription: string | null;
  purchaseCount: number;
  purchaseMinor: bigint;
  recentPurchaseDay: string | null;
};

/**
 * SQL-grouped summary of unallocated transactions per `(member, merchant, rawDescription)`.
 * Preserves exact `chargeSearchKey`, purchase-gap sums, and 30-day recency while
 * transferring one row per distinct merchant instead of every historical charge.
 */
export async function listUnallocatedChargeSummaries(
  db: Database,
  today = householdLocalDate(),
): Promise<UnallocatedChargeSummary[]> {
  const since = shiftPlainDate(today, -29);
  const day = sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})`;
  const purchaseKind = sqlEnumConstant(
    financialTransactionKind,
    financialTransactionKind.enum.purchase,
  );
  const voidStatus = sqlEnumConstant(
    financialTransactionStatus,
    financialTransactionStatus.enum.void,
  );
  const expectedStatus = sqlEnumConstant(
    financialTransactionStatus,
    financialTransactionStatus.enum.expected,
  );
  const pendingStatus = sqlEnumConstant(
    financialTransactionStatus,
    financialTransactionStatus.enum.pending,
  );
  const postedStatus = sqlEnumConstant(
    financialTransactionStatus,
    financialTransactionStatus.enum.posted,
  );
  const rows = await getDb(db)
    .select({
      ledgerPartyId: financialAccount.ledgerPartyId,
      merchant: financialTransaction.merchant,
      rawDescription: financialTransaction.rawDescription,
      purchaseCount: sql<number>`count(*) FILTER (WHERE ${financialTransaction.kind} = ${purchaseKind} AND ${financialTransaction.status} NOT IN (${voidStatus}, ${expectedStatus}))::int`,
      purchaseMinor: sql<string>`coalesce(sum(${financialTransaction.amount}) FILTER (WHERE ${financialTransaction.kind} = ${purchaseKind} AND ${financialTransaction.status} NOT IN (${voidStatus}, ${expectedStatus})), 0)::text`,
      recentPurchaseDay: sql<
        string | null
      >`max(${day}) FILTER (WHERE ${financialTransaction.kind} = ${purchaseKind} AND ${financialTransaction.status} IN (${pendingStatus}, ${postedStatus}) AND ${financialTransaction.amount} > 0 AND ${day} BETWEEN ${since}::date AND ${today}::date)::text`,
    })
    .from(financialTransaction)
    .innerJoin(
      financialAccount,
      and(
        eq(financialAccount.id, financialTransaction.accountId),
        notDeleted(financialAccount),
      ),
    )
    .where(
      and(
        notDeleted(financialTransaction),
        or(
          isNotNull(financialTransaction.merchant),
          isNotNull(financialTransaction.rawDescription),
        ),
        sql`NOT EXISTS (
          SELECT 1 FROM ${financialTransactionAllocation} fta
          WHERE fta."transactionId" = ${financialTransaction.id}
            AND ${notDeleted("fta")}
        )`,
      ),
    )
    .groupBy(
      financialAccount.ledgerPartyId,
      financialTransaction.merchant,
      financialTransaction.rawDescription,
    );
  return rows.map((row) => ({
    ledgerPartyId: row.ledgerPartyId,
    merchant: row.merchant,
    rawDescription: row.rawDescription,
    purchaseCount: row.purchaseCount,
    purchaseMinor: BigInt(row.purchaseMinor),
    recentPurchaseDay: row.recentPurchaseDay,
  }));
}

/**
 * One search per distinct merchant (case- and space-insensitive): many
 * unallocated charges share a merchant, and Gmail search ignores case. The key
 * derives from the normalized merchant alone, so allocating one spelling never
 * changes the query text and resets its saved coverage. A charge without a
 * provider merchant searches its cleaned bank descriptor instead
 * (`parseBankDescriptor`), keyed apart from merchants.
 */
export function chargeSearchKey(charge: {
  merchant: string | null;
  rawDescription: string | null;
}): `merchant:${string}` | `descriptor:${string}` | null {
  const merchant = charge.merchant ? statementMerchantKey(charge.merchant) : "";
  if (merchant) return `merchant:${merchant}`;
  const descriptor = parseBankDescriptor(charge.rawDescription).merchant;
  return descriptor ? `descriptor:${descriptor}` : null;
}

/** A card lead can move an already authorized search forward, never add a query. */
export function recentChargeSearchKeys(
  charges: readonly UnallocatedCharge[],
  memberId: string,
  today = householdLocalDate(),
) {
  const since = shiftPlainDate(today, -29);
  const latest = new Map<string, string>();
  for (const charge of charges) {
    if (
      charge.ledgerPartyId !== memberId ||
      charge.kind !== "purchase" ||
      (charge.status !== "pending" && charge.status !== "posted") ||
      charge.amount <= 0n
    )
      continue;
    const day = charge.transactionDate ?? charge.postedDate;
    if (!day || day < since || day > today) continue;
    const key = chargeSearchKey(charge);
    if (key && day > (latest.get(key) ?? "")) latest.set(key, day);
  }
  return [...latest]
    .sort(([a, x], [b, y]) => y.localeCompare(x) || a.localeCompare(b))
    .map(([key]) => key);
}

// An allocation settles money, but the purchase may still need its receipt.
// Only rank already authorized vendor queries. Never turn a linked descriptor
// into another search or count it again in unmatched charges.
async function recentReceiptGaps(db: Database, today = householdLocalDate()) {
  const day = sql<string>`coalesce(${financialTransaction.transactionDate},${financialTransaction.postedDate})`;
  const since = shiftPlainDate(today, -29);
  return getDb(db)
    .select({
      id: purchase.id,
      vendorId: purchase.vendorId,
      member: financialAccount.ledgerPartyId,
    })
    .from(financialTransaction)
    .innerJoin(
      financialAccount,
      eq(financialAccount.id, financialTransaction.accountId),
    )
    .innerJoin(
      financialTransactionAllocation,
      eq(financialTransactionAllocation.transactionId, financialTransaction.id),
    )
    .innerJoin(
      purchase,
      eq(purchase.id, financialTransactionAllocation.purchaseId),
    )
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .where(
      and(
        notDeleted(financialAccount),
        notDeleted(financialTransaction),
        notDeleted(financialTransactionAllocation),
        notDeleted(purchase),
        eq(financialTransaction.kind, "purchase"),
        eq(financialTransaction.status, "posted"),
        gt(financialTransaction.amount, 0n),
        gt(financialTransactionAllocation.amountMinor, 0n),
        or(
          between(financialTransaction.transactionDate, since, today),
          and(
            isNull(financialTransaction.transactionDate),
            between(financialTransaction.postedDate, since, today),
          ),
        ),
        isNull(purchase.orderId),
        or(
          isNull(purchase.purchaserOverrideId),
          eq(purchase.purchaserOverrideId, financialAccount.ledgerPartyId),
        ),
        or(
          isNull(purchase.vendorAccountId),
          eq(vendorAccount.ledgerPartyId, financialAccount.ledgerPartyId),
        ),
        purchaseMissingItemizationSql(
          "Purchase",
          sql`${financialTransaction.itemizationExpectation}`,
        ),
      ),
    )
    .orderBy(desc(day), purchase.id);
}

type MemberMailboxRow = Awaited<ReturnType<typeof listMemberMailboxes>>[number];

type SyncTargetVendorRow = {
  id: (typeof vendor.$inferSelect)["id"];
  shortcode: (typeof vendor.$inferSelect)["shortcode"];
  website: string | null;
  orderEmailSenders: readonly string[];
};

type RelatedSenderRow = {
  sender: string | null;
  mailboxId: string;
  ledgerPartyId: string;
};

export type GmailSyncTargetPreload = {
  members?: readonly MemberMailboxRow[];
  vendors?: readonly SyncTargetVendorRow[];
  receiptSenders?: readonly RelatedSenderRow[];
  chargeSummaries?: readonly UnallocatedChargeSummary[];
  today?: string;
};

function recentChargeSearchKeysFromSummaries(
  summaries: readonly UnallocatedChargeSummary[],
  memberId: string,
) {
  const latest = new Map<string, string>();
  for (const summary of summaries) {
    if (summary.ledgerPartyId !== memberId || !summary.recentPurchaseDay)
      continue;
    const key = chargeSearchKey(summary);
    if (key && summary.recentPurchaseDay > (latest.get(key) ?? ""))
      latest.set(key, summary.recentPurchaseDay);
  }
  return [...latest]
    .sort(([a, x], [b, y]) => y.localeCompare(x) || a.localeCompare(b))
    .map(([key]) => key);
}

/** Each member mailbox with the targeted searches discovery runs in it. */
export async function listGmailSyncTargets(
  db: Database,
  knownAttributions?: readonly SenderAttribution[],
  knownCharges?: readonly UnallocatedCharge[],
  preloaded?: GmailSyncTargetPreload,
): Promise<GmailSyncTarget[]> {
  const members = preloaded?.members ?? (await listMemberMailboxes(db));
  const vendors =
    preloaded?.vendors ??
    (await getDb(db)
      .select({
        id: vendor.id,
        shortcode: vendor.shortcode,
        website: vendor.website,
        orderEmailSenders: vendor.orderEmailSenders,
      })
      .from(vendor)
      .where(and(notDeleted(vendor), isNull(vendor.systemKey)))
      .orderBy(vendor.id));
  const chargeSummaries = preloaded?.chargeSummaries;
  const charges = chargeSummaries
    ? undefined
    : (knownCharges ?? (await listUnallocatedCharges(db)));
  const receiptSenders =
    preloaded?.receiptSenders ??
    (await getDb(db)
      .selectDistinct({
        sender: email.sender,
        mailboxId: email.mailboxId,
        ledgerPartyId: email.ledgerPartyId,
      })
      .from(email)
      .where(and(notDeleted(email), eq(email.classification, "related"))));
  const attributions =
    knownAttributions ??
    (await readSenderAttributions(db, [
      ...new Set(vendors.flatMap((row) => row.orderEmailSenders)),
    ]));
  const trustedSenders = new Map(
    attributions.map((row) => [row.sender, row.vendorId]),
  );
  const quote = (value: string) => `"${value.replaceAll('"', " ")}"`;
  const merchantQueries = (
    rows: readonly { merchant: string | null; rawDescription: string | null }[],
  ) =>
    [
      ...new Set(
        rows.flatMap((charge) => {
          const key = chargeSearchKey(charge);
          return key ? [key] : [];
        }),
      ),
    ].map((key) => ({
      key,
      query: quote(key.slice(key.indexOf(":") + 1)),
    }));
  // A Vendor without a verified sender or website domain waits for research.
  const byVendor = new Map(
    vendors.map(
      (row) =>
        [
          row.id,
          vendorMailQueries(
            row.id,
            vendorSearchTerms({
              ...row,
              orderEmailSenders: row.orderEmailSenders.filter(
                (address) =>
                  trustedSenders.get(address.trim().toLowerCase()) ===
                  row.shortcode,
              ),
            }),
          ),
        ] as const,
    ),
  );
  const vendorQueries = [...byVendor.values()].flat();
  const gaps = members.length
    ? await recentReceiptGaps(db, preloaded?.today)
    : [];
  const purchasers = await loadPurchasePurchasers(
    db,
    gaps.map((gap) => gap.id),
  );
  return members.flatMap((row) =>
    row.userId && row.mailboxId
      ? [
          {
            ledgerPartyId: row.ledgerPartyId,
            userId: row.userId,
            mailboxId: row.mailboxId,
            recentChargeKeys: [
              ...(chargeSummaries
                ? recentChargeSearchKeysFromSummaries(
                    chargeSummaries,
                    row.ledgerPartyId,
                  )
                : recentChargeSearchKeys(
                    charges ?? [],
                    row.ledgerPartyId,
                    preloaded?.today,
                  )),
              ...new Set(
                gaps.flatMap((gap) =>
                  gap.member === row.ledgerPartyId &&
                  purchasers.get(gap.id) === row.memberShortcode &&
                  gap.vendorId
                    ? (byVendor.get(gap.vendorId)?.map((q) => q.key) ?? [])
                    : [],
                ),
              ),
            ],
            scopedQueries: [
              ...vendorQueries,
              ...[
                ...new Set(
                  receiptSenders
                    .filter(
                      (sender) =>
                        sender.mailboxId === row.mailboxId &&
                        sender.ledgerPartyId === row.ledgerPartyId,
                    )
                    .flatMap(({ sender }) => {
                      const address = senderAddress(sender);
                      return address && !distinctSenderDomain(address)
                        ? [address]
                        : [];
                    }),
                ),
              ]
                .sort()
                .map((address) => ({
                  key: `sender:${address}`,
                  query: `from:${quote(address)}`,
                })),
              ...merchantQueries(
                (chargeSummaries ?? charges ?? []).filter(
                  (charge) => charge.ledgerPartyId === row.ledgerPartyId,
                ),
              ),
            ],
          },
        ]
      : [],
  );
}
