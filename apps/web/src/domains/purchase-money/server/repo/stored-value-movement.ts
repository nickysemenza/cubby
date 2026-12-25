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
import { minorToMoney } from "@cubby/schemas/values/money";
import { and, eq, gte, inArray, isNull, lte, ne, sql } from "drizzle-orm";

import { POSTING_WINDOW_DAYS } from "~/domains/financial-transaction/server/policy/settlement-window";
import { financialSourceRefsFor } from "~/domains/financial-transaction/server/repo/financial-source-evidence";
import {
  createFinancialTransactions,
  updateFinancialTransactions,
} from "~/domains/financial-transaction/server/repo/financial-transaction";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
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

import { matchingOrderIdSql } from "./order-identity-sql";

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

export const giftCardRefundKey = (input: {
  ledgerPartyId: string;
  orderKey: string;
  reference: string;
}) =>
  `gift-card-refund:${input.ledgerPartyId}:${input.orderKey}:${input.reference}`;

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
      status: "already_settled" | "adopted" | "created";
      transactionId: FinancialTransactionId;
      transactionShortcode: string;
    }
  | {
      status: "held";
      reason:
        | "over_allocated"
        | "refund_exceeds_order"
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

/** One of these keys, or the debit of an order that one names: any spelling of
 * its number names the same Purchase. */
const namesMovement = (keys: readonly string[]) => {
  const { value } = financialEvidenceAlias;
  return sql`EXISTS (SELECT 1 FROM unnest(${textArrayParam(keys)}) AS wanted(key)
    WHERE ${value} = wanted.key OR (wanted.key LIKE 'gift-card-debit:%'
      AND split_part(${value}, '/order/', 1) = split_part(wanted.key, '/order/', 1)
      AND ${matchingOrderIdSql(sql`split_part(${value}, '/order/', 2)`, sql`split_part(wanted.key, '/order/', 2)`)}))`;
};

/** Live transactions holding a live receipt key under {@link RECEIPT_MOVEMENT_SOURCE}. */
export async function receiptMovementsByKey(
  db: Database,
  keys: readonly string[],
): Promise<(MovementRow & { key: string })[]> {
  if (!keys.length) return [];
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
        namesMovement(keys),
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
 * candidate already allocated in full to this Purchase. Date and amount alone
 * never authorize a new link or restore a removed allocation.
 */
export async function ensureStoredValueMovement(
  db: Database,
  actor: ActorContext,
  input: {
    allowNewAllocation: boolean;
    key: string;
    /** Equivalent sibling-retailer keys that identify the same movement. */
    alternateKeys?: readonly string[];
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
  const capacityHold = {
    status: "held",
    reason: input.kind === "refund" ? "refund_exceeds_order" : "over_allocated",
    detail: "Adding another allocation would exceed the receipt total.",
  } as const;
  const ref: FinancialTransactionSourceRef = {
    source: RECEIPT_MOVEMENT_SOURCE,
    externalId: input.key,
  };
  const lookupKeys = [...new Set([input.key, ...(input.alternateKeys ?? [])])];
  const keyedMatches = await receiptMovementsByKey(db, lookupKeys);
  const distinctKeyed = new Map(keyedMatches.map((row) => [row.id, row]));
  if (distinctKeyed.size > 1)
    return {
      status: "held",
      reason: "movement_changed",
      detail:
        "Multiple stored-value movements already exist across sibling keys for this receipt; review before changing recorded money.",
    };
  const [keyed] = distinctKeyed.values();
  if (keyed) {
    if (
      keyed.status !== "posted" ||
      keyed.ledgerTransferId !== null ||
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
      allocations[0]!.amountMinor === input.amountMinor &&
      allocations[0]!.purchaseId === input.purchase.id
    )
      return {
        status: "already_settled",
        transactionId: keyed.id,
        transactionShortcode: keyed.shortcode,
      };
    return {
      status: "held",
      reason: "movement_allocated_elsewhere",
      detail: "The original allocation was changed or removed.",
      transactionShortcode: keyed.shortcode,
    };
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
  if (
    untagged.some(
      (row) =>
        row.status !== "posted" ||
        allocations
          .get(row.id)
          ?.some(
            (a) =>
              a.purchaseId === input.purchase.id &&
              a.amountMinor !== input.amountMinor,
          ),
    )
  )
    return {
      status: "held",
      reason: "movement_changed",
      detail: "A candidate is pending or only partially allocated.",
    };
  if (onPurchase.length === 1)
    return tag(db, actor, onPurchase[0]!, ref, "adopted");
  if (onPurchase.length > 1 || free.length > 0)
    return {
      status: "held",
      reason: "ambiguous_existing_movement",
      detail: "Existing movements need review before linking this receipt.",
    };
  if (!input.allowNewAllocation) return capacityHold;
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
