import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  undoInventoryShelfOut,
  type UndoInventoryShelfInput,
  type UndoInventoryShelfOut,
} from "@cubby/schemas/inventory-shelf";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";

import { deleteExpensesWithPurchaseEffects } from "~/domains/expense/server/repo/crud";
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
import { inventoryTagTask } from "~/server/db/tables/inventory-shelf-care";
import { inventoryShelfWriteReceipt } from "~/server/db/tables/inventory-shelf-write";
import { restoreEntityIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";

import { deleteInventoryEntries, updateInventoryEntry } from "./crud";
import { assertLiveTargets } from "./helpers";
import {
  emptyInventoryShelfCare,
  saveInventoryShelfCare,
} from "./inventory-shelf-care";
import { restoreInventoryShelfCorrection } from "./inventory-shelf-correction";
import { inventoryShelfUndoPlan } from "./inventory-shelf-undo-plan";
import {
  assertInventoryShelfDependenciesClear,
  inventoryShelfCareStockEdge,
} from "./inventory-shelf-write-dependencies";
import {
  beginInventoryShelfRequest,
  inventoryShelfReceiptKey,
} from "./inventory-shelf-write-receipt";
import { undoInventoryShelfReminder } from "./inventory-shelf-write-reminder";
import {
  assertInventoryShelfStock,
  inventoryShelfEditRestriction,
  loadInventoryShelfVersions,
  lockInventoryShelfProducts,
  lockInventoryShelfReminders,
  lockInventoryShelfStock,
  requireInventoryShelfMember,
  inventoryShelfRevision,
  inventoryShelfStale,
} from "./inventory-shelf-write-state";
import { inventoryOwnershipSlotCondition } from "./slot";

type UndoPlan = z.infer<typeof inventoryShelfUndoPlan>;
type Stock = typeof inventoryEntry.$inferSelect;

const splitUndoAllowed = new Set([
  "InventoryEntry.productId",
  "ProductConversionCoverage.productId",
  "ProductCatalogEntry.productId",
]);

async function restoreInventoryShelfSplit(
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
    throw inventoryShelfStale();
  await assertInventoryShelfDependenciesClear(
    tx,
    "product",
    separateProductId,
    "The separated product has linked records. Review them before reverting this split.",
    splitUndoAllowed,
  );
  await assertInventoryShelfDependenciesClear(
    tx,
    "inventory",
    separate.id,
    "The separated stock has linked records. Review them before reverting this split.",
    inventoryShelfCareStockEdge,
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

async function restoreInventoryShelfExit(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  entry: Stock,
  exit: NonNullable<UndoPlan["exit"]>,
) {
  const [line] = await tx
    .select({ expense, revision: inventoryShelfRevision(expense) })
    .from(expense)
    .where(eq(expense.shortcode, exit.code))
    .for("update");
  if (!line || line.expense.deletedAt || line.revision !== exit.revision)
    throw inventoryShelfStale();
  await assertInventoryShelfDependenciesClear(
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
      if (!source) throw inventoryShelfStale();
    }
    if (entry.sourceExpenseId) {
      const [source] = await tx
        .select({ id: expense.id })
        .from(expense)
        .where(and(eq(expense.id, entry.sourceExpenseId), notDeleted(expense)));
      if (!source) throw inventoryShelfStale();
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
    if (occupied) throw inventoryShelfStale();
    await tx
      .update(inventoryEntry)
      .set({ deletedAt: null })
      .where(eq(inventoryEntry.id, entry.id));
    const restored = await restoreEntityIdentities(tx, [entry.id]);
    if (restored.length !== 1) throw inventoryShelfStale();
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
  await deleteExpensesWithPurchaseEffects(
    db,
    [parseShortcodeFor("expense", exit.code)],
    actor,
  );
}

export async function undoInventoryShelf(
  db: Database,
  actor: ActorContext,
  input: UndoInventoryShelfInput,
): Promise<UndoInventoryShelfOut> {
  return withTransaction(db, async (tx) => {
    const transactionDb = databaseForTransaction(tx);
    // The money gate serializes request receipts with their stock and ledger writes.
    await acquireMoneyLock(tx);
    const member = await requireInventoryShelfMember(tx, actor);
    const { fingerprint, receipt } = await beginInventoryShelfRequest(
      tx,
      actor,
      input,
    );
    if (receipt) return undoInventoryShelfOut.parse(receipt.result);
    const token = z.uuid().safeParse(input.undoToken);
    if (!token.success) throw inventoryShelfStale();

    const editKey = inventoryShelfReceiptKey(actor, token.data);
    const [edit] = await tx
      .select()
      .from(inventoryShelfWriteReceipt)
      .where(editKey)
      .for("update");
    if (!edit?.inverse) throw inventoryShelfStale();
    const parsed = inventoryShelfUndoPlan.safeParse(edit.inverse);
    if (!parsed.success) throw inventoryShelfStale();
    const plan = parsed.data;
    if (plan.memberId !== member.id) throw inventoryShelfStale();

    const id = parseEntityId("inventory", plan.stockId);
    const productId = parseEntityId("product", plan.productId);
    const split = plan.correction?.kind === "split" ? plan.correction : null;
    const products = split
      ? [productId, parseEntityId("product", split.separateProductId)]
      : [productId];
    const stocks = plan.versions.map(([id]) => parseEntityId("inventory", id));
    const variants = await lockInventoryShelfProducts(tx, products);
    const variant = variants.find((row) => row.id === productId);
    const siblings = await lockInventoryShelfStock(tx, products, stocks);
    const entry = siblings.find((row) => row.id === id);
    if (!variant || variant.deletedAt || !entry) throw inventoryShelfStale();
    if (await inventoryShelfEditRestriction(tx, entry, member, plan.changeKind))
      throw inventoryShelfStale();
    const [original] = await tx
      .select({ revision: inventoryShelfRevision(product) })
      .from(product)
      .where(eq(product.id, productId));
    await lockInventoryShelfReminders(
      tx,
      stocks,
      plan.reminders.map(({ code }) => code),
    );
    const current = await loadInventoryShelfVersions(transactionDb, stocks);
    if (
      original?.revision !== plan.productRevision ||
      plan.versions.some(
        ([stock, version]) =>
          current.get(parseEntityId("inventory", stock)) !== version,
      )
    )
      throw inventoryShelfStale();

    if (split)
      await restoreInventoryShelfSplit(
        transactionDb,
        tx,
        actor,
        entry,
        plan,
        siblings,
        split,
      );
    else if (plan.correction?.kind === "product")
      await restoreInventoryShelfCorrection(
        transactionDb,
        tx,
        actor,
        variant,
        plan.correction,
      );
    if (plan.exit)
      await restoreInventoryShelfExit(
        transactionDb,
        tx,
        actor,
        entry,
        plan.exit,
      );
    let reminderRevision = null;
    const archivedLinks: (typeof inventoryTagTask.$inferInsert)[] = [];
    for (const inverse of plan.reminders) {
      const restored = await undoInventoryShelfReminder(
        transactionDb,
        tx,
        actor,
        member.id,
        id,
        inverse,
      );
      if (restored?.reminderRevision)
        reminderRevision = restored.reminderRevision;
      if (restored?.archivedLink) archivedLinks.push(restored.archivedLink);
    }
    if (!plan.correction && !plan.noOp) {
      await saveInventoryShelfCare(
        transactionDb,
        id,
        plan.care ?? emptyInventoryShelfCare,
      );
      if (archivedLinks.length) {
        const restoredTags = new Set(
          plan.care?.groups.flatMap(({ tags }) => tags),
        );
        if (
          entry.ownershipMode !== "explicit" ||
          archivedLinks.some(({ tag }) => !restoredTags.has(tag))
        )
          throw inventoryShelfStale();
        await tx.insert(inventoryTagTask).values(archivedLinks);
      }
      await touchUpdatedAt(tx, inventoryEntry, [id]);
      await logAuditEntry(tx, actor, {
        entityKind: "inventory",
        entityId: id,
        action: "update",
        changes: { inventoryShelfCare: { from: null, to: "undo" } },
      });
    }

    await assertInventoryShelfStock(tx, id, productId);
    const version = (await loadInventoryShelfVersions(transactionDb, [id])).get(
      id,
    );
    if (!version) throw inventoryShelfStale();
    const result = {
      inventoryId: parseShortcodeFor("inventory", entry.shortcode),
      version,
    };
    await tx
      .update(inventoryShelfWriteReceipt)
      .set({ inverse: null })
      .where(editKey);
    await tx.insert(inventoryShelfWriteReceipt).values({
      userId: actor.userId,
      requestId: input.requestId,
      fingerprint,
      result: reminderRevision ? { ...result, reminderRevision } : result,
    });
    if (!plan.noOp)
      await recordChange(tx, {
        kind: "source",
        categories: [
          "inventory",
          ...(plan.correction || plan.exit ? ["product" as const] : []),
          ...(plan.exit ? ["expense" as const] : []),
          ...(plan.reminders.some(({ kind }) => kind !== "detached")
            ? ["task" as const]
            : []),
        ],
      });
    return result;
  });
}
