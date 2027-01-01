import {
  financialTransactionKind,
  financialTransactionStatus,
  parseBankDescriptor,
} from "@cubby/schemas/financial-transaction-fields";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { SenderAttribution } from "@cubby/schemas/mail-coverage";
import {
  scopedPositionKey,
  type MailboxScopedQuery,
  type MailSearchPriority,
} from "@cubby/schemas/mailbox-research";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { minorToMoney } from "@cubby/schemas/values/money";
import {
  priorityScore,
  workOutcomeKey,
  type WorkOutcome,
} from "@cubby/schemas/work-priority";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  desc,
  gt,
  between,
} from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { purchaseMissingItemizationSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { loadPurchasePurchasers } from "~/domains/purchase/server/repo/purchase-purchaser";
import {
  readWorkPriorities,
  workPrioritySubjectSql,
} from "~/domains/work/server/repo/work-priority";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { senderAddress, distinctSenderDomain } from "~/lib/vendor/domains";
import { account } from "~/server/db/auth.schema";
import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  purchase,
  decisionCurrentState,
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
  searchPriorities?: MailSearchPriority;
};

const hasMemberWorkPriority = () => sql<boolean>`exists (
  select 1 from ${decisionCurrentState}
  where ${decisionCurrentState.subject} = ${workPrioritySubjectSql(ledgerParty.id)}
    and ${decisionCurrentState.channel} = ${"assignment"}
    and ${decisionCurrentState.kind} = ${"set"}
)`;

/**
 * Members whose login has connected Google, one row per mailbox: the
 * mailboxes a scheduled discovery pass reads. A member who never connected
 * Gmail gets no pass (and no failing Run) until they do.
 */
export const listMemberMailboxes = (
  db: Database,
  includeWorkPriority = false,
) =>
  getDb(db)
    .selectDistinct({
      ledgerPartyId: ledgerParty.id,
      memberShortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
      userId: ledgerParty.userId,
      mailboxId: account.accountId,
      hasWorkPriority: includeWorkPriority
        ? hasMemberWorkPriority()
        : sql<boolean>`false`,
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
const listUnallocatedCharges = (db: Database, memberIds?: LedgerPartyId[]) =>
  getDb(db)
    .select({
      shortcode: financialTransaction.shortcode,
      createdAt: financialTransaction.createdAt,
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
        memberIds
          ? inArray(financialAccount.ledgerPartyId, memberIds)
          : undefined,
        isNull(financialTransactionAllocation.id),
        or(
          isNotNull(financialTransaction.merchant),
          isNotNull(financialTransaction.rawDescription),
        ),
      ),
    );
type ChargeSearchLead = Awaited<
  ReturnType<typeof listUnallocatedCharges>
>[number];
export type UnallocatedCharge = Omit<
  ChargeSearchLead,
  "shortcode" | "createdAt"
>;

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
async function recentReceiptGaps(
  db: Database,
  today = householdLocalDate(),
  memberId?: LedgerPartyId,
) {
  const day = sql<string>`coalesce(${financialTransaction.transactionDate},${financialTransaction.postedDate})`;
  const since = shiftPlainDate(today, -29);
  return getDb(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      date: purchase.date,
      createdAt: purchase.createdAt,
      amount: financialTransactionAllocation.amountMinor,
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
        memberId ? eq(financialAccount.ledgerPartyId, memberId) : undefined,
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

type GmailSyncTargetPreload = {
  members?: readonly MemberMailboxRow[];
  vendors?: readonly SyncTargetVendorRow[];
  receiptSenders?: readonly RelatedSenderRow[];
  chargeSummaries?: readonly UnallocatedChargeSummary[];
  today?: string;
};

type ReceiptSearchLead = Awaited<ReturnType<typeof recentReceiptGaps>>[number];
type SearchLeadFacts = { createdAt: Date; date: string | null; amount: bigint };
type SearchLead = {
  query: MailboxScopedQuery;
  independent: boolean;
  outcomes: { outcome: WorkOutcome | null; row: SearchLeadFacts }[];
};
const DAY_MS = 86_400_000;

function mailSearchScore(row: SearchLeadFacts, today: string) {
  return priorityScore({
    urgent: false,
    waitingDays: (Date.parse(today) - row.createdAt.getTime()) / DAY_MS,
    ageDays: row.date
      ? (Date.parse(today) - Date.parse(row.date)) / DAY_MS
      : null,
    amount: minorToMoney(row.amount),
    fixableWeight: 1,
    boosted: true,
  });
}

function groupSearchLeads<T>(
  rows: readonly T[],
  keyOf: (row: T) => string | null,
) {
  const groups = groupBy(rows, (row) => keyOf(row) ?? "");
  delete groups[""];
  return new Map(Object.entries(groups));
}

/** Charges share a query by normalized merchant. General vendor scans have
 * independent reasons to run, even when every known receipt lead is snoozed. */
async function mailSearchPriorities(
  db: Database,
  memberId: LedgerPartyId,
  queries: readonly MailboxScopedQuery[],
  charges: readonly ChargeSearchLead[],
  gaps: readonly ReceiptSearchLead[],
  today: string,
): Promise<MailSearchPriority> {
  const chargesByKey = groupSearchLeads(charges, chargeSearchKey);
  const gapsByVendor = groupSearchLeads(gaps, (gap) => gap.vendorId);
  const leads = queries.flatMap<SearchLead>((query) => {
    const charges = chargesByKey.get(query.key);
    if (
      charges &&
      query.query === quotedSearch(query.key.slice(query.key.indexOf(":") + 1))
    ) {
      return [
        {
          query,
          independent: false,
          outcomes: charges.map((charge) => ({
            outcome:
              charge.kind === "purchase" &&
              (charge.status === "posted" || charge.status === "pending") &&
              charge.amount > 0n
                ? {
                    id: charge.shortcode,
                    check: "financial_transaction_allocation",
                  }
                : null,
            row: {
              ...charge,
              date: charge.transactionDate ?? charge.postedDate,
            },
          })),
        },
      ];
    }
    const vendorId = query.key.startsWith("vendor:")
      ? query.key.split(":")[1]
      : undefined;
    const gaps = vendorId ? gapsByVendor.get(vendorId) : undefined;
    return gaps
      ? [
          {
            query,
            independent: true,
            outcomes: gaps.map((gap) => ({
              outcome: { id: gap.shortcode, check: "purchase_itemization" },
              row: gap,
            })),
          },
        ]
      : [];
  });
  const outcomes = new Map<string, WorkOutcome>();
  for (const lead of leads)
    for (const { outcome } of lead.outcomes)
      if (outcome) outcomes.set(workOutcomeKey(outcome), outcome);
  if (!outcomes.size) return new Map();
  const priorities = await readWorkPriorities(db, memberId, [
    ...outcomes.values(),
  ]);
  const result = new Map<string, { score: number } | { snoozed: true }>();
  for (const { query, independent, outcomes } of leads) {
    let allSnoozed = !independent;
    let score = 0;
    for (const { outcome, row } of outcomes) {
      const priority = outcome
        ? priorities.get(workOutcomeKey(outcome))
        : undefined;
      if (priority?.mode !== "snooze") allSnoozed = false;
      if (priority?.mode === "boost")
        score = Math.max(score, mailSearchScore(row, today));
    }
    const key = scopedPositionKey(query.key, query.query);
    if (allSnoozed) result.set(key, { snoozed: true });
    else if (score) result.set(key, { score });
  }
  return result;
}

const quotedSearch = (value: string) => `"${value.replaceAll('"', " ")}"`;

/** Recheck current evidence for existing cursor positions without rebuilding the roster. */
export async function readMailboxSearchPriorities(
  db: Database,
  memberId: LedgerPartyId,
  queries: readonly MailboxScopedQuery[],
  today = householdLocalDate(),
): Promise<MailSearchPriority> {
  const needsCharges = queries.some(
    ({ key }) => key.startsWith("merchant:") || key.startsWith("descriptor:"),
  );
  const needsVendors = queries.some(({ key }) => key.startsWith("vendor:"));
  if (!needsCharges && !needsVendors) return new Map();
  const [member] = await getDb(db)
    .select({ shortcode: ledgerParty.shortcode })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.id, memberId),
        notDeleted(ledgerParty),
        hasMemberWorkPriority(),
      ),
    );
  if (!member) return new Map();
  const charges = needsCharges
    ? await listUnallocatedCharges(db, [memberId])
    : [];
  const gaps = needsVendors ? await recentReceiptGaps(db, today, memberId) : [];
  const owned = await loadPurchasePurchasers(
    db,
    gaps.map(({ id }) => id),
  );
  return mailSearchPriorities(
    db,
    memberId,
    queries,
    charges,
    gaps.filter(({ id }) => owned.get(id) === member.shortcode),
    today,
  );
}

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
  const members = preloaded?.members ?? (await listMemberMailboxes(db, true));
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
  const priorityMemberIds = members
    .filter((row) => row.hasWorkPriority)
    .map((row) => row.ledgerPartyId);
  const chargeLeads =
    !chargeSummaries && !knownCharges
      ? await listUnallocatedCharges(db)
      : priorityMemberIds.length
        ? await listUnallocatedCharges(db, priorityMemberIds)
        : [];
  const charges = chargeSummaries ?? knownCharges ?? chargeLeads;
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
      query: quotedSearch(key.slice(key.indexOf(":") + 1)),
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
  const targets: GmailSyncTarget[] = [];
  for (const row of members) {
    if (!row.userId || !row.mailboxId) continue;
    const ownedGaps = gaps.filter(
      (gap) =>
        gap.member === row.ledgerPartyId &&
        purchasers.get(gap.id) === row.memberShortcode,
    );
    const ownedChargeLeads = chargeLeads.filter(
      (charge) => charge.ledgerPartyId === row.ledgerPartyId,
    );
    const scopedQueries = [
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
              return address && !distinctSenderDomain(address) ? [address] : [];
            }),
        ),
      ]
        .sort()
        .map((address) => ({
          key: `sender:${address}`,
          query: `from:${quotedSearch(address)}`,
        })),
      ...merchantQueries(
        charges.filter((charge) => charge.ledgerPartyId === row.ledgerPartyId),
      ),
    ];
    targets.push({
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
              knownCharges ?? chargeLeads,
              row.ledgerPartyId,
              preloaded?.today,
            )),
        ...new Set(
          ownedGaps.flatMap((gap) =>
            gap.vendorId
              ? (byVendor.get(gap.vendorId)?.map((q) => q.key) ?? [])
              : [],
          ),
        ),
      ],
      scopedQueries,
      searchPriorities: !row.hasWorkPriority
        ? undefined
        : await mailSearchPriorities(
            db,
            row.ledgerPartyId,
            scopedQueries,
            ownedChargeLeads,
            ownedGaps,
            preloaded?.today ?? householdLocalDate(),
          ),
    });
  }
  return targets;
}
