import { parseBankDescriptor } from "@cubby/schemas/financial-transaction-fields";
import type { SenderAttribution } from "@cubby/schemas/mail-coverage";
import type { MailboxScopedQuery } from "@cubby/schemas/mailbox-research";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";

import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { senderAddress, distinctSenderDomain } from "~/lib/vendor/domains";
import { account } from "~/server/db/auth.schema";
import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries as getDb } from "~/server/db/repository-access.boundary";
import {
  ledgerParty,
  email,
  vendor,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/retained-tables";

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

/** Each member mailbox with the targeted searches discovery runs in it. */
export async function listGmailSyncTargets(
  db: Database,
  knownAttributions?: readonly SenderAttribution[],
  knownCharges?: readonly UnallocatedCharge[],
): Promise<GmailSyncTarget[]> {
  const members = await listMemberMailboxes(db);
  const vendors = await getDb(db)
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      website: vendor.website,
      orderEmailSenders: vendor.orderEmailSenders,
    })
    .from(vendor)
    .where(and(notDeleted(vendor), isNull(vendor.systemKey)));
  const charges = knownCharges ?? (await listUnallocatedCharges(db));
  const receiptSenders = await getDb(db)
    .selectDistinct({
      sender: email.sender,
      mailboxId: email.mailboxId,
      ledgerPartyId: email.ledgerPartyId,
    })
    .from(email)
    .where(and(notDeleted(email), eq(email.classification, "related")));
  const attributions =
    knownAttributions ??
    (await readSenderAttributions(db, [
      ...new Set(vendors.flatMap((row) => row.orderEmailSenders)),
    ]));
  const trustedSenders = new Map(
    attributions.map((row) => [row.sender, row.vendorId]),
  );
  const quote = (value: string) => `"${value.replaceAll('"', " ")}"`;
  const merchantQueries = (rows: readonly UnallocatedCharge[]) =>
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
  const vendorQueries = vendors.flatMap((row) =>
    vendorMailQueries(
      row.id,
      vendorSearchTerms({
        ...row,
        orderEmailSenders: row.orderEmailSenders.filter(
          (address) =>
            trustedSenders.get(address.trim().toLowerCase()) === row.shortcode,
        ),
      }),
    ),
  );
  return members.flatMap((row) =>
    row.userId && row.mailboxId
      ? [
          {
            ledgerPartyId: row.ledgerPartyId,
            userId: row.userId,
            mailboxId: row.mailboxId,
            recentChargeKeys: recentChargeSearchKeys(
              charges,
              row.ledgerPartyId,
            ),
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
                charges.filter(
                  (charge) => charge.ledgerPartyId === row.ledgerPartyId,
                ),
              ),
            ],
          },
        ]
      : [],
  );
}
