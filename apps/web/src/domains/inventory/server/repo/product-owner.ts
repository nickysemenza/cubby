/**
 * Who a Product belongs to, recorded once. The owner goes on the purchase line
 * when one line plainly bought all of it, so spending and stock agree;
 * otherwise it goes on the stock entries. Nothing here overwrites a recorded
 * beneficiary, merges entries or splits them, so every write has an exact undo.
 */
import type { ActorContext } from "@cubby/schemas/context";
import {
  type InventoryId,
  type ProductId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type {
  ProductOwnerPlan,
  ProductOwnerUndo,
  SetProductOwnerInput,
} from "@cubby/schemas/inventory-ownership";
import { nullableMinorToMoney } from "@cubby/schemas/values/money";
import { and, asc, eq, isNull, lt, or } from "drizzle-orm";

import { updateExpenses } from "~/domains/expense/server/repo/crud";
import type { Database, DrizzleTransaction } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import {
  databaseForTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { parseInventoryAmount } from "~/server/db/helpers/transform";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  expense,
  expenseAttribution,
  inventoryEntry,
  ledgerParty,
  location,
  product,
  purchase,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

import {
  assertIndividualOwner,
  loadInheritedProductOwners,
  loadProductAcquisitions,
} from "./ownership";
import { applyInventoryOwnershipInTransaction } from "./ownership-mutations";
import type { InventoryRawOwnership } from "./slot";

const HOUSEHOLD = "Household";

const loadEntries = (db: Database | DrizzleTransaction, productId: ProductId) =>
  unwrapDb(db)
    .select({
      entry: inventoryEntry,
      locationShortcode: location.shortcode,
      locationName: location.name,
      ownerShortcode: ledgerParty.shortcode,
      ownerName: ledgerParty.name,
    })
    .from(inventoryEntry)
    .innerJoin(location, eq(location.id, inventoryEntry.locationId))
    .leftJoin(
      ledgerParty,
      eq(ledgerParty.id, inventoryEntry.ownerLedgerPartyId),
    )
    .where(
      and(eq(inventoryEntry.productId, productId), notDeleted(inventoryEntry)),
    )
    .orderBy(asc(inventoryEntry.id));

/** The one line this Product was bought on, or why no single line can speak for it. */
async function readPurchaseLine(
  db: Database | DrizzleTransaction,
  productId: ProductId,
) {
  const refuse = (reason: string) => ({ line: null, reason, attributions: [] });
  const { acquisitionsByProduct } = await loadProductAcquisitions(db, [
    productId,
  ]);
  const acquisitions = [
    ...(acquisitionsByProduct.get(productId)?.values() ?? []),
  ];
  const [acquisition] = acquisitions;
  if (!acquisition) return refuse("No purchase is recorded for this.");
  if (acquisitions.length > 1) return refuse("This was bought more than once.");
  const [lineId] = acquisition.expenseInternalIds;
  if (!lineId || acquisition.expenseInternalIds.length > 1)
    return refuse("The purchase has no single line for this.");
  const client = unwrapDb(db);
  const [line] = await client
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      name: expense.name,
      cost: expense.cost,
      productId: expense.productId,
      lifecycle: purchase.lifecycleDisposition,
    })
    .from(expense)
    .leftJoin(purchase, eq(purchase.id, expense.purchaseId))
    .where(and(eq(expense.id, lineId), notDeleted(expense)));
  if (!line || line.productId !== productId)
    return refuse("The purchase has no line of its own for this.");
  if (line.lifecycle !== null && line.lifecycle !== "active")
    return refuse("The purchase was cancelled or refunded.");
  const [reversal] = await client
    .select({ id: expense.id })
    .from(expense)
    .where(
      and(
        notDeleted(expense),
        actualExpense(),
        or(
          eq(expense.offsetsExpenseId, lineId),
          and(
            eq(expense.productId, productId),
            or(lt(expense.cost, 0n), lt(expense.productQuantity, 0)),
          ),
        ),
      ),
    )
    .limit(1);
  if (reversal)
    return refuse("A refund, credit or sale is recorded against this.");
  const attributions = await client
    .select({
      id: expenseAttribution.id,
      partyId: expenseAttribution.ledgerPartyId,
      weight: expenseAttribution.weight,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
    })
    .from(expenseAttribution)
    .leftJoin(ledgerParty, eq(ledgerParty.id, expenseAttribution.ledgerPartyId))
    .where(
      and(
        eq(expenseAttribution.expenseId, lineId),
        eq(expenseAttribution.role, "beneficiary"),
        notDeleted(expenseAttribution),
      ),
    )
    .orderBy(asc(expenseAttribution.id));
  return { line, reason: null, attributions };
}

async function readState(
  db: Database | DrizzleTransaction,
  productId: ProductId,
) {
  const entries = await loadEntries(db, productId);
  const { line, reason, attributions } = await readPurchaseLine(db, productId);
  // An unattributed share names nobody, so it leaves the line open to an owner.
  const named = attributions.filter(({ partyId }) => partyId !== null);
  const [sole] = named;
  const beneficiary =
    attributions.length === 1 && sole?.shortcode && sole.name
      ? {
          id: parseShortcodeFor("ledgerParty", sole.shortcode),
          name: sole.name,
        }
      : null;
  const lineReason =
    reason ??
    (entries.some(({ entry }) => entry.ownershipMode === "explicit")
      ? "Some of this already has its own owner."
      : attributions.length > 1 || (sole && !beneficiary)
        ? "The purchase line is already split."
        : null);
  const fingerprint = await sha256CanonicalJson({
    line: line?.id ?? null,
    cost: line?.cost?.toString() ?? null,
    lineReason,
    attributions: attributions.map(({ id, partyId, weight }) => ({
      id,
      partyId,
      weight,
    })),
    entries: entries.map(({ entry }) => ({
      id: entry.id,
      locationId: entry.locationId,
      placement: entry.placement,
      amount: parseInventoryAmount(entry),
      mode: entry.ownershipMode,
      owner: entry.ownerLedgerPartyId,
      updatedAt: entry.updatedAt.toISOString(),
    })),
  });
  return {
    entries,
    line,
    lineReason,
    beneficiary,
    fingerprint,
    beneficiaries: attributions.map(({ shortcode, weight }) => ({
      partyId: shortcode ? parseShortcodeFor("ledgerParty", shortcode) : null,
      weight,
    })),
  };
}

export async function readProductOwnerPlan(
  db: Database,
  productId: ProductId,
): Promise<ProductOwnerPlan> {
  const state = await readState(db, productId);
  return {
    purchaseLine:
      state.line && state.lineReason === null
        ? {
            expenseId: parseShortcodeFor("expense", state.line.shortcode),
            name: state.line.name,
            cost: nullableMinorToMoney(state.line.cost),
            beneficiary: state.beneficiary,
          }
        : null,
    purchaseLineReason: state.lineReason,
    entries: state.entries.map((row) => ({
      id: parseShortcodeFor("inventory", row.entry.shortcode),
      locationId: parseShortcodeFor("location", row.locationShortcode),
      locationName: row.locationName,
      amount: parseInventoryAmount(row.entry),
      mode: row.entry.ownershipMode,
      owner:
        row.ownerShortcode && row.ownerName
          ? {
              id: parseShortcodeFor("ledgerParty", row.ownerShortcode),
              name: row.ownerName,
            }
          : null,
    })),
    fingerprint: state.fingerprint,
  };
}

/**
 * Money lock, then the Product, then its entries in id order. Locking the
 * Product row holds back a new entry's foreign key, so the reviewed set is the
 * written set.
 */
const withLockedProduct = <Result>(
  db: Database,
  productId: ProductId,
  fingerprint: string,
  write: (
    tx: DrizzleTransaction,
    state: Awaited<ReturnType<typeof readState>>,
  ) => Promise<Result>,
): Promise<Result> =>
  withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    await tx
      .select({ id: product.id })
      .from(product)
      .where(eq(product.id, productId))
      .for("update");
    await tx
      .select({ id: inventoryEntry.id })
      .from(inventoryEntry)
      .where(
        and(
          eq(inventoryEntry.productId, productId),
          notDeleted(inventoryEntry),
        ),
      )
      .orderBy(asc(inventoryEntry.id))
      .for("update");
    const state = await readState(tx, productId);
    if (state.fingerprint !== fingerprint)
      throw createAppError(
        "INVENTORY_STALE",
        "The stock or its purchase changed since you looked. Refresh and try again.",
      );
    return write(tx, state);
  });

/** Mark one entry in place; an entry that would have to merge is refused instead. */
async function markEntry(
  tx: DrizzleTransaction,
  id: InventoryId,
  ownership: InventoryRawOwnership,
  actor: ActorContext,
) {
  const [source] = await tx
    .select()
    .from(inventoryEntry)
    .where(and(eq(inventoryEntry.id, id), notDeleted(inventoryEntry)));
  if (!source)
    throw createAppError("INVENTORY_NOT_FOUND", "Inventory entry not found");
  const [occupied] = await tx
    .select({ id: inventoryEntry.id })
    .from(inventoryEntry)
    .where(
      and(
        eq(inventoryEntry.productId, source.productId),
        eq(inventoryEntry.locationId, source.locationId),
        eq(inventoryEntry.placement, source.placement),
        eq(inventoryEntry.ownershipMode, ownership.ownershipMode),
        ownership.ownerLedgerPartyId
          ? eq(inventoryEntry.ownerLedgerPartyId, ownership.ownerLedgerPartyId)
          : isNull(inventoryEntry.ownerLedgerPartyId),
        notDeleted(inventoryEntry),
      ),
    );
  if (occupied && occupied.id !== id)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "That owner already has some of this in the same place. Combine the two stock entries first.",
    );
  await applyInventoryOwnershipInTransaction(
    tx,
    id,
    ownership,
    undefined,
    actor,
  );
}

const writeBeneficiaries = (
  tx: DrizzleTransaction,
  shortcode: string,
  beneficiaries: Parameters<
    typeof updateExpenses
  >[1][number]["data"]["beneficiaries"],
  actor: ActorContext,
) =>
  updateExpenses(
    databaseForTransaction(tx),
    [
      {
        id: parseShortcodeFor("expense", shortcode),
        data: { beneficiaries },
      },
    ],
    actor,
  );

export async function setProductOwner(
  db: Database,
  productId: ProductId,
  input: SetProductOwnerInput,
  actor: ActorContext,
): Promise<{ message: string; undo: ProductOwnerUndo | null }> {
  return withLockedProduct(
    db,
    productId,
    input.fingerprint,
    async (tx, state) => {
      const ownerId = input.ownerId
        ? await resolveOrThrow(tx, "ledgerParty", input.ownerId)
        : null;
      if (ownerId) await assertIndividualOwner(tx, ownerId);
      const [owner] = ownerId
        ? await tx
            .select({ name: ledgerParty.name })
            .from(ledgerParty)
            .where(eq(ledgerParty.id, ownerId))
        : [{ name: HOUSEHOLD }];
      const name = owner?.name ?? HOUSEHOLD;
      const finish = async (undo: Omit<ProductOwnerUndo, "fingerprint">) => ({
        undo: {
          ...undo,
          fingerprint: (await readState(tx, productId)).fingerprint,
        },
      });

      if (input.writeTo === "purchaseLine") {
        if (!input.ownerId)
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "A purchase line counts toward a person. Mark the stock as Household instead.",
          );
        if (!state.line || state.lineReason !== null)
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            `${state.lineReason ?? "No purchase line can take an owner."} Set the owner on the stock instead.`,
          );
        if (state.beneficiary?.id === input.ownerId)
          return { message: `Already ${name}'s`, undo: null };
        if (state.beneficiary)
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            `The purchase line already counts toward ${state.beneficiary.name}. Change it on that line.`,
          );
        await writeBeneficiaries(
          tx,
          state.line.shortcode,
          [{ partyId: input.ownerId, weight: 1 }],
          actor,
        );
        const resolved = (
          await loadInheritedProductOwners(tx, [productId])
        ).get(productId);
        if (resolved?.id !== ownerId)
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            "The purchase line did not settle the owner. Nothing was changed.",
          );
        await recordChange(tx, {
          kind: "source",
          categories: ["expense", "inventory", "product"],
        });
        return {
          message: `Marked as ${name}'s. The purchase line counts toward ${name} too.`,
          ...(await finish({
            productId: input.productId,
            purchaseLine: {
              expenseId: parseShortcodeFor("expense", state.line.shortcode),
              beneficiaries: state.beneficiaries,
            },
            entries: [],
          })),
        };
      }

      const chosen = input.entryIds
        ? new Set<string>(input.entryIds)
        : new Set(state.entries.map(({ entry }) => entry.shortcode));
      const selected = state.entries.filter(({ entry }) =>
        chosen.has(entry.shortcode),
      );
      if (selected.length !== chosen.size)
        throw createAppError(
          "INVENTORY_STALE",
          "Some of that stock belongs to another product. Refresh and try again.",
        );
      if (selected.length === 0)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "There is no stock to mark. Add it to a place first.",
        );
      const changed = selected.filter(
        ({ entry }) =>
          entry.ownershipMode !== "explicit" ||
          entry.ownerLedgerPartyId !== ownerId,
      );
      if (changed.length === 0)
        return {
          message: ownerId ? `Already ${name}'s` : "Already Household",
          undo: null,
        };
      for (const { entry } of changed)
        await markEntry(
          tx,
          entry.id,
          { ownershipMode: "explicit", ownerLedgerPartyId: ownerId },
          actor,
        );
      await recordChange(tx, {
        kind: "source",
        categories: ["inventory", "product"],
      });
      return {
        message: ownerId
          ? `Marked as ${name}'s. Past spending is unchanged.`
          : "Marked as Household. Past spending is unchanged.",
        ...(await finish({
          productId: input.productId,
          purchaseLine: null,
          entries: changed.map(({ entry, ownerShortcode }) => ({
            id: parseShortcodeFor("inventory", entry.shortcode),
            mode: entry.ownershipMode,
            ownerId: ownerShortcode
              ? parseShortcodeFor("ledgerParty", ownerShortcode)
              : null,
          })),
        })),
      };
    },
  );
}

export async function undoProductOwner(
  db: Database,
  productId: ProductId,
  undo: ProductOwnerUndo,
  actor: ActorContext,
): Promise<{ message: string }> {
  return withLockedProduct(
    db,
    productId,
    undo.fingerprint,
    async (tx, state) => {
      if (undo.purchaseLine) {
        const { expenseId, beneficiaries } = undo.purchaseLine;
        if (state.line?.shortcode !== expenseId)
          throw createAppError(
            "INVENTORY_STALE",
            "The purchase line changed since. Edit it directly.",
          );
        await writeBeneficiaries(tx, expenseId, beneficiaries, actor);
      }
      const byCode = new Map<string, InventoryId>(
        state.entries.map(({ entry }) => [entry.shortcode, entry.id]),
      );
      for (const prior of undo.entries) {
        const id = byCode.get(prior.id);
        if (!id)
          throw createAppError(
            "INVENTORY_STALE",
            "The stock changed since. Edit it directly.",
          );
        const ownerLedgerPartyId = prior.ownerId
          ? await resolveOrThrow(tx, "ledgerParty", prior.ownerId)
          : null;
        if (ownerLedgerPartyId)
          await assertIndividualOwner(tx, ownerLedgerPartyId);
        await markEntry(
          tx,
          id,
          { ownershipMode: prior.mode, ownerLedgerPartyId },
          actor,
        );
      }
      await recordChange(tx, {
        kind: "source",
        categories: ["expense", "inventory", "product"],
      });
      return { message: "Owner restored" };
    },
  );
}
