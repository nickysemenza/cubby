import type { ActorContext } from "@cubby/schemas/context";
import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import {
  financialTransactionCreateInput,
  type FinancialTransactionSourceRef,
} from "@cubby/schemas/financial-transaction";
import {
  parseShortcodeFor,
  type FinancialAccountId,
  type FinancialTransactionId,
  type LedgerPartyId,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { minorToMoney } from "@cubby/shared";
import { and, eq, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";

import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
} from "~/server/db/schema";
import { financialEvidenceAlias } from "~/server/db/tables/finance";
import { POSTING_WINDOW_DAYS } from "~/server/domains/financial-transaction/policy/settlement-window";
import { financialSourceRefsFor } from "~/server/domains/financial-transaction/repo/financial-source-evidence";
import {
  createFinancialTransactions,
  updateFinancialTransactions,
} from "~/server/domains/financial-transaction/repo/financial-transaction";

/**
 * The explicit transaction reference every receipt-evidenced stored-value
 * movement carries. Its live `(source, value)` pair is unique, so the key is
 * the movement's durable identity across replays and corrected receipts.
 */
const RECEIPT_MOVEMENT_SOURCE = "retailer-capture";

/** One order's gift card debit, whatever receipt revision reports it. */
export const giftCardDebitKey = (input: {
  ledgerPartyId: string;
  orderKey: string;
}) => `gift-card-debit:${input.ledgerPartyId}:${input.orderKey}`;

/** The order's prefix shared by every confirmed gift card refund credit. */
export const giftCardRefundKeyPrefix = (input: {
  ledgerPartyId: string;
  orderKey: string;
}) => `gift-card-refund:${input.ledgerPartyId}:${input.orderKey}:`;

export const giftCardRefundKey = (input: {
  ledgerPartyId: string;
  orderKey: string;
  reference: string;
}) => `${giftCardRefundKeyPrefix(input)}${input.reference}`;

export type SoleStoredValueAccount =
  | {
      kind: "one";
      account: Pick<
        typeof financialAccount.$inferSelect,
        "id" | "shortcode" | "name"
      >;
    }
  | { kind: "none" }
  | { kind: "many"; count: number };

/**
 * The provider's live stored-value account owned by the member, resolved as
 * `evidenceAccountSql` resolves a stored-value payment line. Several balances
 * at one provider are never merged or guessed between.
 */
export async function soleStoredValueAccount(
  db: Database,
  input: { vendorId: VendorId; ledgerPartyId: LedgerPartyId },
): Promise<SoleStoredValueAccount> {
  const rows = await repositoryQueries(db)
    .select({
      id: financialAccount.id,
      shortcode: financialAccount.shortcode,
      name: financialAccount.name,
    })
    .from(financialAccount)
    .where(
      and(
        notDeleted(financialAccount),
        sql`${financialAccount.identity}->>'kind' = ${financialAccountIdentityKind.enum.stored_value}`,
        eq(financialAccount.providerVendorId, input.vendorId),
        eq(financialAccount.ledgerPartyId, input.ledgerPartyId),
      ),
    )
    .limit(3);
  if (rows.length === 1) return { kind: "one", account: rows[0]! };
  return rows.length === 0
    ? { kind: "none" }
    : { kind: "many", count: rows.length };
}

export type StoredValueMovementOutcome =
  | {
      status: "already_settled" | "adopted" | "allocated_existing" | "created";
      transactionId: FinancialTransactionId;
      transactionShortcode: string;
    }
  | {
      status: "held";
      reason:
        | "movement_changed"
        | "movement_allocated_elsewhere"
        | "ambiguous_existing_movement"
        | "write_refused";
      detail: string;
      transactionShortcode?: string;
    };

type MovementRow = typeof financialTransaction.$inferSelect;

async function allocationsByTransaction(
  db: Database,
  ids: readonly FinancialTransactionId[],
) {
  const out = new Map<
    string,
    { purchaseId: PurchaseId; amountMinor: bigint }[]
  >();
  if (!ids.length) return out;
  const rows = await repositoryQueries(db)
    .select({
      transactionId: financialTransactionAllocation.transactionId,
      purchaseId: financialTransactionAllocation.purchaseId,
      amountMinor: financialTransactionAllocation.amountMinor,
    })
    .from(financialTransactionAllocation)
    .where(
      and(
        inArray(financialTransactionAllocation.transactionId, [...ids]),
        notDeleted(financialTransactionAllocation),
      ),
    );
  for (const row of rows) {
    const list = out.get(row.transactionId) ?? [];
    list.push({ purchaseId: row.purchaseId, amountMinor: row.amountMinor });
    out.set(row.transactionId, list);
  }
  return out;
}

/** Live transactions holding a live receipt key under {@link RECEIPT_MOVEMENT_SOURCE}. */
export async function receiptMovementsByKey(
  db: Database,
  keys: { exact?: readonly string[]; prefix?: string },
): Promise<(MovementRow & { key: string })[]> {
  const exact = keys.exact ?? [];
  if (!exact.length && !keys.prefix) return [];
  const rows = await repositoryQueries(db)
    .select({
      movement: financialTransaction,
      key: financialEvidenceAlias.value,
    })
    .from(financialEvidenceAlias)
    .innerJoin(
      financialTransaction,
      eq(
        financialTransaction.id,
        financialEvidenceAlias.historicalTransactionId,
      ),
    )
    .where(
      and(
        eq(financialEvidenceAlias.source, RECEIPT_MOVEMENT_SOURCE),
        eq(financialEvidenceAlias.kind, "transaction_ref"),
        isNull(financialEvidenceAlias.deletedAt),
        notDeleted(financialTransaction),
        or(
          exact.length
            ? inArray(financialEvidenceAlias.value, [...exact])
            : undefined,
          keys.prefix
            ? sql`starts_with(${financialEvidenceAlias.value}, ${keys.prefix})`
            : undefined,
        ),
      ),
    );
  return rows.map(({ movement, key }) => ({ ...movement, key }));
}

/** Untagged movements on the account a statement or member may already hold. */
async function untaggedMovements(
  db: Database,
  input: {
    accountId: FinancialAccountId;
    kind: "purchase" | "refund";
    amountMinor: bigint;
    date: string;
  },
): Promise<MovementRow[]> {
  const minDate = shiftPlainDate(input.date, -POSTING_WINDOW_DAYS);
  const maxDate = shiftPlainDate(input.date, POSTING_WINDOW_DAYS);
  return repositoryQueries(db)
    .select()
    .from(financialTransaction)
    .where(
      and(
        notDeleted(financialTransaction),
        eq(financialTransaction.accountId, input.accountId),
        eq(financialTransaction.kind, input.kind),
        eq(financialTransaction.amount, input.amountMinor),
        ne(financialTransaction.status, "void"),
        isNull(financialTransaction.ledgerTransferId),
        sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate}) IS NOT NULL`,
        gte(
          sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})`,
          minDate,
        ),
        lte(
          sql`coalesce(${financialTransaction.transactionDate}, ${financialTransaction.postedDate})`,
          maxDate,
        ),
        sql`NOT EXISTS (
          SELECT 1 FROM "FinancialEvidenceAlias" tag
          WHERE tag."historicalTransactionId" = ${financialTransaction.id}
            AND tag.source = ${RECEIPT_MOVEMENT_SOURCE}
            AND ${notDeleted("tag")}
        )`,
      ),
    );
}

const refusal = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Ensure one receipt-evidenced movement on a stored-value account, allocated
 * wholly to the Purchase. Writes go through the ordinary transaction writers
 * (audit, settlement conflicts, allocation integrity) inside a savepoint, so a
 * refusal holds the movement without failing the caller. An existing row is
 * reused, never rewritten: a keyed row must still agree in account and amount,
 * and an untagged statement or member row is adopted only when it is the sole
 * candidate in the posting window and holds no other Purchase.
 */
export async function ensureStoredValueMovement(
  db: Database,
  actor: ActorContext,
  input: {
    key: string;
    account: { id: FinancialAccountId; shortcode: string };
    purchase: { id: PurchaseId; shortcode: string };
    kind: "purchase" | "refund";
    /** Signed Cubby amount: positive debit, negative credit. */
    amountMinor: bigint;
    date: string;
    merchant: string;
    description: string;
  },
): Promise<StoredValueMovementOutcome> {
  const ref: FinancialTransactionSourceRef = {
    source: RECEIPT_MOVEMENT_SOURCE,
    externalId: input.key,
  };
  const [keyed] = await receiptMovementsByKey(db, { exact: [input.key] });
  if (keyed) {
    if (
      keyed.accountId !== input.account.id ||
      keyed.amount !== input.amountMinor ||
      keyed.kind !== input.kind
    )
      return {
        status: "held",
        reason: "movement_changed",
        detail:
          "The receipt reports a different stored-value movement than the one already recorded for it; review before changing recorded money.",
        transactionShortcode: keyed.shortcode,
      };
    const allocations = (await allocationsByTransaction(db, [keyed.id])).get(
      keyed.id,
    );
    if (
      allocations?.length === 1 &&
      allocations[0]!.purchaseId === input.purchase.id
    )
      return {
        status: "already_settled",
        transactionId: keyed.id,
        transactionShortcode: keyed.shortcode,
      };
    if (allocations?.length)
      return {
        status: "held",
        reason: "movement_allocated_elsewhere",
        detail:
          "The recorded stored-value movement for this receipt settles another Purchase.",
        transactionShortcode: keyed.shortcode,
      };
    return allocate(db, actor, keyed, input, null, "allocated_existing");
  }

  const untagged = await untaggedMovements(db, {
    accountId: input.account.id,
    kind: input.kind,
    amountMinor: input.amountMinor,
    date: input.date,
  });
  const allocations = await allocationsByTransaction(
    db,
    untagged.map((row) => row.id),
  );
  const onPurchase = untagged.filter((row) => {
    const held = allocations.get(row.id) ?? [];
    return held.length === 1 && held[0]!.purchaseId === input.purchase.id;
  });
  const free = untagged.filter((row) => !allocations.get(row.id)?.length);
  if (onPurchase.length === 1)
    return tag(db, actor, onPurchase[0]!, ref, "adopted");
  if (onPurchase.length > 1 || free.length > 1)
    return {
      status: "held",
      reason: "ambiguous_existing_movement",
      detail:
        "Several recorded stored-value movements could be this receipt's; choose one in review.",
    };
  if (free.length === 1)
    return allocate(db, actor, free[0]!, input, ref, "allocated_existing");

  try {
    const [id] = await withTransaction(db, (tx) =>
      createFinancialTransactions(
        tx,
        [
          financialTransactionCreateInput.parse({
            accountId: input.account.shortcode,
            kind: input.kind,
            status: "posted",
            amount: minorToMoney(input.amountMinor),
            transactionDate: input.date,
            postedDate: input.date,
            merchant: input.merchant,
            rawDescription: input.description,
            sourceRefs: [ref],
            allocations: [
              {
                purchaseId: input.purchase.shortcode,
                amount: minorToMoney(input.amountMinor),
              },
            ],
          }),
        ],
        actor,
      ),
    );
    const [row] = await repositoryQueries(db)
      .select({ shortcode: financialTransaction.shortcode })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, id!));
    return {
      status: "created",
      transactionId: id!,
      transactionShortcode: row!.shortcode,
    };
  } catch (error) {
    return { status: "held", reason: "write_refused", detail: refusal(error) };
  }
}

async function currentRefs(db: Database, row: MovementRow) {
  return (await financialSourceRefsFor(db, [row.id])).get(row.id) ?? [];
}

async function allocate(
  db: Database,
  actor: ActorContext,
  row: MovementRow,
  input: Parameters<typeof ensureStoredValueMovement>[2],
  ref: FinancialTransactionSourceRef | null,
  status: "allocated_existing",
): Promise<StoredValueMovementOutcome> {
  try {
    const sourceRefs = ref ? [...(await currentRefs(db, row)), ref] : undefined;
    await withTransactionDatabase(db, (txDb) =>
      updateFinancialTransactions(
        txDb,
        [
          {
            shortcode: parseShortcodeFor("financialTransaction", row.shortcode),
            data: {
              allocations: [
                {
                  purchaseId: parseShortcodeFor(
                    "purchase",
                    input.purchase.shortcode,
                  ),
                  amount: minorToMoney(row.amount),
                },
              ],
              ...(sourceRefs ? { sourceRefs } : {}),
            },
          },
        ],
        actor,
      ),
    );
    return {
      status,
      transactionId: row.id,
      transactionShortcode: row.shortcode,
    };
  } catch (error) {
    return {
      status: "held",
      reason: "write_refused",
      detail: refusal(error),
      transactionShortcode: row.shortcode,
    };
  }
}

async function tag(
  db: Database,
  actor: ActorContext,
  row: MovementRow,
  ref: FinancialTransactionSourceRef,
  status: "adopted",
): Promise<StoredValueMovementOutcome> {
  try {
    const sourceRefs = [...(await currentRefs(db, row)), ref];
    await withTransactionDatabase(db, (txDb) =>
      updateFinancialTransactions(
        txDb,
        [
          {
            shortcode: parseShortcodeFor("financialTransaction", row.shortcode),
            data: { sourceRefs },
          },
        ],
        actor,
      ),
    );
    return {
      status,
      transactionId: row.id,
      transactionShortcode: row.shortcode,
    };
  } catch (error) {
    return {
      status: "held",
      reason: "write_refused",
      detail: refusal(error),
      transactionShortcode: row.shortcode,
    };
  }
}
