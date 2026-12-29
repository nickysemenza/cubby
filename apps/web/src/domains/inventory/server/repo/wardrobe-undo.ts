import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  undoWardrobeOut,
  type UndoWardrobeInput,
  type UndoWardrobeOut,
} from "@cubby/schemas/wardrobe";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";

import { deleteExpenses } from "~/domains/expense/server/repo/crud";
import { deleteProducts } from "~/domains/product/server/repo/crud";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { touchUpdatedAt } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { expense, inventoryEntry, product, purchase } from "~/server/db/schema";
import { wardrobeWriteReceipt } from "~/server/db/tables/wardrobe-write";
import { restoreEntityIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";

import { deleteInventoryEntries, updateInventoryEntry } from "./crud";
import { assertLiveTargets } from "./helpers";
import { loadEffectiveInventoryOwnership } from "./ownership";
import { inventoryOwnershipSlotCondition } from "./slot";
import { emptyWardrobeCare, saveWardrobeCare } from "./wardrobe-care";
import { restoreWardrobeCorrection } from "./wardrobe-correction";
import { wardrobeUndoPlan } from "./wardrobe-undo-plan";
import {
  assertWardrobeDependenciesClear,
  wardrobeCareStockEdge,
} from "./wardrobe-write-dependencies";
import {
  beginWardrobeRequest,
  wardrobeReceiptKey,
} from "./wardrobe-write-receipt";
import { undoWardrobeReminder } from "./wardrobe-write-reminder";
import {
  assertWardrobeStock,
  loadWardrobeVersions,
  lockWardrobeProducts,
  lockWardrobeReminders,
  lockWardrobeStock,
  requireWardrobeMember,
  wardrobeRevision,
  wardrobeStale,
} from "./wardrobe-write-state";

type UndoPlan = z.infer<typeof wardrobeUndoPlan>;
type Stock = typeof inventoryEntry.$inferSelect;

const splitUndoAllowed = new Set([
  "InventoryEntry.productId",
  "ProductConversionCoverage.productId",
  "ProductCatalogEntry.productId",
]);

async function restoreWardrobeSplit(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  entry: Stock,
  plan: UndoPlan,
  siblings: Stock[],
  split: Extract<NonNullable<UndoPlan["correction"]>, { kind: "split" }>,
) {
  const separateProductId = parseEntityId("product", split.separateProductId);
  const separate = siblings.find(
    (row) =>
      row.id === split.separateEntryId && row.productId === separateProductId,
  );
  if (
    !separate ||
    separate.deletedAt ||
    siblings.some(
      (row) =>
        row.productId === separateProductId &&
        row.id !== separate.id &&
        !row.deletedAt,
    )
  )
    throw wardrobeStale();
  await assertWardrobeDependenciesClear(
    tx,
    "product",
    separateProductId,
    "The separated product has linked records. Review them before reverting this split.",
    splitUndoAllowed,
  );
  await assertWardrobeDependenciesClear(
    tx,
    "inventory",
    separate.id,
    "The separated stock has linked records. Review them before reverting this split.",
    wardrobeCareStockEdge,
  );

  if (separate.id === entry.id) {
    await updateInventoryEntry(
      db,
      entry.id,
      {
        productId: parseEntityId("product", plan.productId),
        ownershipMode: plan.originalOwner.mode,
        ownerLedgerPartyId: plan.originalOwner.id
          ? parseEntityId("ledgerParty", plan.originalOwner.id)
          : null,
      },
      actor,
    );
  } else {
    await deleteInventoryEntries(db, [separate.id], actor);
    await updateInventoryEntry(
      db,
      entry.id,
      {
        amount: { value: split.amount, unit: "each" },
      },
      actor,
    );
  }
  await deleteProducts(db, [separateProductId], actor);
}

async function restoreWardrobeExit(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  entry: Stock,
  exit: NonNullable<UndoPlan["exit"]>,
) {
  const [line] = await tx
    .select({ expense, revision: wardrobeRevision(expense) })
    .from(expense)
    .where(eq(expense.shortcode, exit.code))
    .for("update");
  if (!line || line.expense.deletedAt || line.revision !== exit.revision)
    throw wardrobeStale();
  await assertWardrobeDependenciesClear(
    tx,
    "expense",
    line.expense.id,
    "The disposal has linked records. Review them before reverting it.",
  );

  if (entry.deletedAt) {
    await assertLiveTargets(db, entry);
    if (entry.sourcePurchaseId) {
      const [source] = await tx
        .select({ id: purchase.id })
        .from(purchase)
        .where(
          and(eq(purchase.id, entry.sourcePurchaseId), notDeleted(purchase)),
        );
      if (!source) throw wardrobeStale();
    }
    if (entry.sourceExpenseId) {
      const [source] = await tx
        .select({ id: expense.id })
        .from(expense)
        .where(and(eq(expense.id, entry.sourceExpenseId), notDeleted(expense)));
      if (!source) throw wardrobeStale();
    }
    const [occupied] = await tx
      .select({ id: inventoryEntry.id })
      .from(inventoryEntry)
      .where(
        and(
          ne(inventoryEntry.id, entry.id),
          eq(inventoryEntry.productId, entry.productId),
          eq(inventoryEntry.locationId, entry.locationId),
          eq(inventoryEntry.placement, entry.placement),
          inventoryOwnershipSlotCondition({
            ownershipMode: entry.ownershipMode,
            ownerLedgerPartyId: entry.ownerLedgerPartyId,
          }),
          notDeleted(inventoryEntry),
        ),
      )
      .limit(1);
    if (occupied) throw wardrobeStale();
    await tx
      .update(inventoryEntry)
      .set({ deletedAt: null })
      .where(eq(inventoryEntry.id, entry.id));
    const restored = await restoreEntityIdentities(tx, [entry.id]);
    if (restored.length !== 1) throw wardrobeStale();
    await logAuditEntry(tx, actor, {
      entityKind: "inventory",
      entityId: entry.id,
      action: "update",
      changes: { deletedAt: { from: entry.deletedAt.toISOString(), to: null } },
    });
  } else {
    await updateInventoryEntry(
      db,
      entry.id,
      {
        amount: { value: exit.amount, unit: "each" },
      },
      actor,
    );
  }
  await deleteExpenses(db, [parseShortcodeFor("expense", exit.code)], actor);
}

export async function undoWardrobe(
  db: Database,
  actor: ActorContext,
  input: UndoWardrobeInput,
): Promise<UndoWardrobeOut> {
  return withTransaction(db, async (tx) => {
    const transactionDb = databaseForTransaction(tx);
    // The money gate serializes request receipts with their stock and ledger writes.
    await acquireMoneyLock(tx);
    const member = await requireWardrobeMember(tx, actor);
    const { fingerprint, receipt } = await beginWardrobeRequest(
      tx,
      actor,
      input,
    );
    if (receipt) return undoWardrobeOut.parse(receipt.result);
    const token = z.uuid().safeParse(input.undoToken);
    if (!token.success) throw wardrobeStale();

    const editKey = wardrobeReceiptKey(actor, token.data);
    const [edit] = await tx
      .select()
      .from(wardrobeWriteReceipt)
      .where(editKey)
      .for("update");
    if (!edit?.inverse) throw wardrobeStale();
    const plan = wardrobeUndoPlan.parse(edit.inverse);
    if (plan.memberId !== member.id) throw wardrobeStale();

    const id = parseEntityId("inventory", plan.stockId);
    const productId = parseEntityId("product", plan.productId);
    const split = plan.correction?.kind === "split" ? plan.correction : null;
    const products = split
      ? [productId, parseEntityId("product", split.separateProductId)]
      : [productId];
    const stocks = plan.versions.map(([id]) => parseEntityId("inventory", id));
    const variants = await lockWardrobeProducts(tx, products);
    const variant = variants.find((row) => row.id === productId);
    const siblings = await lockWardrobeStock(tx, products, stocks);
    const entry = siblings.find((row) => row.id === id);
    if (!variant || variant.deletedAt || !entry) throw wardrobeStale();
    const owners = await loadEffectiveInventoryOwnership(tx, [entry]);
    if (owners.get(id)?.effectiveOwner?.id !== member.shortcode)
      throw wardrobeStale();
    const [original] = await tx
      .select({ revision: wardrobeRevision(product) })
      .from(product)
      .where(eq(product.id, productId));
    await lockWardrobeReminders(tx, stocks);
    const current = await loadWardrobeVersions(transactionDb, stocks);
    if (
      original?.revision !== plan.productRevision ||
      plan.versions.some(
        ([stock, version]) =>
          current.get(parseEntityId("inventory", stock)) !== version,
      )
    )
      throw wardrobeStale();

    if (split)
      await restoreWardrobeSplit(
        transactionDb,
        tx,
        actor,
        entry,
        plan,
        siblings,
        split,
      );
    else if (plan.correction?.kind === "product")
      await restoreWardrobeCorrection(
        transactionDb,
        tx,
        actor,
        variant,
        plan.correction,
      );
    if (plan.exit)
      await restoreWardrobeExit(transactionDb, tx, actor, entry, plan.exit);
    const reminderRevision = plan.reminder
      ? await undoWardrobeReminder(
          transactionDb,
          tx,
          actor,
          member.id,
          id,
          plan.reminder,
        )
      : null;
    if (!plan.correction) {
      await saveWardrobeCare(transactionDb, id, plan.care ?? emptyWardrobeCare);
      await touchUpdatedAt(tx, inventoryEntry, [id]);
      await logAuditEntry(tx, actor, {
        entityKind: "inventory",
        entityId: id,
        action: "update",
        changes: { wardrobeCare: { from: null, to: "undo" } },
      });
    }

    await assertWardrobeStock(tx, id, productId);
    const version = (await loadWardrobeVersions(transactionDb, [id])).get(id);
    if (!version) throw wardrobeStale();
    const result = {
      inventoryId: parseShortcodeFor("inventory", entry.shortcode),
      version,
    };
    await tx.update(wardrobeWriteReceipt).set({ inverse: null }).where(editKey);
    await tx.insert(wardrobeWriteReceipt).values({
      userId: actor.userId,
      requestId: input.requestId,
      fingerprint,
      result: reminderRevision ? { ...result, reminderRevision } : result,
    });
    await recordChange(tx, {
      kind: "source",
      categories: [
        "inventory",
        ...(plan.correction || plan.exit ? ["product" as const] : []),
        ...(plan.exit ? ["expense" as const] : []),
        ...(plan.reminder ? ["task" as const] : []),
      ],
    });
    return result;
  });
}
