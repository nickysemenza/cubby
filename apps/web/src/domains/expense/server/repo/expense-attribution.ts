import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type { ExpenseId } from "@cubby/schemas/identifiers";
import type { LedgerAttributionInput } from "@cubby/schemas/ledger-party";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";

import { rejectPurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { loadInheritedProductOwners } from "~/domains/inventory/server/repo/ownership";
import { assertInventoryShelfCareOwnerChangeAllowed } from "~/domains/inventory/server/repo/slot";
import { lockLedgerPartiesForReference } from "~/domains/ledger-party/server/repo/ledger-party-reference";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  entityLink,
  expense,
  expenseAttribution,
  inventoryEntry,
  inventoryStockCare,
  inventoryTagTask,
  ledgerParty,
  task,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";

/** The review freezes live party semantics; the writer acquires reference locks at commit. */
export async function readExpenseAttributionParties(
  db: Database,
  values: readonly LedgerAttributionInput[] | undefined,
) {
  const codes =
    values?.flatMap((share) => (share.partyId ? [share.partyId] : [])) ?? [];
  const rows = codes.length
    ? await unwrapDb(db)
        .select({
          shortcode: ledgerParty.shortcode,
          name: ledgerParty.name,
          kind: ledgerParty.kind,
        })
        .from(ledgerParty)
        .where(
          and(inArray(ledgerParty.shortcode, codes), notDeleted(ledgerParty)),
        )
        .orderBy(ledgerParty.id)
    : [];
  if (rows.length !== codes.length)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A reviewed beneficiary is no longer live.",
    );
  return rows;
}

type AttributionReplacement = {
  expenseId: ExpenseId;
  role: "beneficiary" | "funder";
  values: readonly LedgerAttributionInput[];
};

// Creating a line writes its initial shares after inserting the line itself.
// Only an existing line has a meaningful before/after attribution change here.
type AttributionOptions = {
  scopes?: readonly string[];
  newExpense?: true;
};

async function loadProductsWithPrivateInheritedStock(
  tx: DrizzleTransaction,
  expenseIds: ExpenseId[],
) {
  if (!expenseIds.length) return [];
  return tx
    .selectDistinct({
      productId: inventoryEntry.productId,
    })
    .from(expense)
    .innerJoin(
      inventoryEntry,
      or(
        eq(inventoryEntry.productId, expense.productId),
        and(
          isNull(expense.productId),
          exists(
            tx
              .select({ id: entityLink.id })
              .from(entityLink)
              .where(
                and(
                  eq(entityLink.fromEntityId, expense.purchaseId),
                  eq(entityLink.toEntityId, inventoryEntry.productId),
                  liveLinks("purchaseProduct"),
                ),
              ),
          ),
        ),
      ),
    )
    .leftJoin(
      inventoryStockCare,
      eq(inventoryStockCare.inventoryEntryId, inventoryEntry.id),
    )
    .leftJoin(
      inventoryTagTask,
      eq(inventoryTagTask.inventoryEntryId, inventoryEntry.id),
    )
    .leftJoin(task, and(eq(task.id, inventoryTagTask.taskId), notDeleted(task)))
    .where(
      and(
        inArray(expense.id, expenseIds),
        notDeleted(expense),
        notDeleted(inventoryEntry),
        eq(inventoryEntry.ownershipMode, "inherit"),
        or(isNotNull(inventoryStockCare.notes), isNotNull(task.id)),
      ),
    );
}

export async function replaceExpenseAttributionRole(
  tx: DrizzleTransaction,
  expenseId: ExpenseId,
  role: AttributionReplacement["role"],
  values: readonly LedgerAttributionInput[],
  actor: ActorContext = systemActor(),
  options: AttributionOptions = {},
) {
  await replaceExpenseAttributionRoles(
    tx,
    [{ expenseId, role, values }],
    actor,
    options,
  );
}

export async function replaceExpenseAttributionRoles(
  tx: DrizzleTransaction,
  replacements: readonly AttributionReplacement[],
  actor: ActorContext,
  options: AttributionOptions = {},
) {
  if (!replacements.length) return;
  // The shelf writer takes the exclusive money lock when adding notes or task links.
  const protectedStock = await loadProductsWithPrivateInheritedStock(
    tx,
    options.newExpense
      ? []
      : replacements.flatMap(({ expenseId, role }) =>
          role === "beneficiary" ? [expenseId] : [],
        ),
  );
  const productIds = protectedStock.map(({ productId }) => productId);
  const ownersBefore = await loadInheritedProductOwners(tx, productIds);
  const parties = await lockLedgerPartiesForReference(
    tx,
    replacements.flatMap(({ values }) =>
      values.flatMap(({ partyId }) => (partyId === null ? [] : [partyId])),
    ),
  );
  let partyIndex = 0;
  const rows = replacements.flatMap(({ expenseId, role, values }) =>
    values.map(({ partyId, weight }) => ({
      expenseId,
      role,
      ledgerPartyId: partyId ? parties[partyIndex++]!.id : null,
      weight,
    })),
  );
  await rejectPurchaseEventWhere(
    tx,
    "ExpenseAttribution",
    and(
      or(
        ...(["beneficiary", "funder"] as const).flatMap((role) => {
          const ids = replacements
            .filter((set) => set.role === role)
            .map((set) => set.expenseId);
          return ids.length
            ? [
                and(
                  eq(expenseAttribution.role, role),
                  sql`${expenseAttribution.expenseId} = ANY(${uuidArrayParam(ids)})`,
                ),
              ]
            : [];
        }),
      ),
      notDeleted(expenseAttribution),
    ),
    actor,
    options,
  );
  if (rows.length)
    await insertPurchaseEventRows(
      tx,
      "ExpenseAttribution",
      rows,
      actor,
      options,
    );
  if (productIds.length) {
    const ownersAfter = await loadInheritedProductOwners(tx, productIds);
    assertInventoryShelfCareOwnerChangeAllowed(
      productIds.some(
        (id) => ownersBefore.get(id)?.id !== ownersAfter.get(id)?.id,
      ),
    );
  }
}
