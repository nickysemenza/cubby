import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  editInventoryShelfOut,
  type EditInventoryShelfInput,
  type EditInventoryShelfOut,
} from "@cubby/schemas/inventory-shelf";
import { and, eq } from "drizzle-orm";

import { discardFromInventoryEntries } from "~/domains/product/server/repo/discard";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { touchUpdatedAt } from "~/server/db/helpers/crud";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { expense, inventoryEntry, product } from "~/server/db/schema";
import { inventoryTagTask } from "~/server/db/tables/inventory-shelf-care";
import { inventoryShelfWriteReceipt } from "~/server/db/tables/inventory-shelf-write";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  emptyInventoryShelfCare,
  loadInventoryShelfCare,
  nextInventoryShelfCare,
  saveInventoryShelfCare,
} from "./inventory-shelf-care";
import { applyInventoryShelfCorrection } from "./inventory-shelf-correction";
import { inventoryShelfUndoPlan } from "./inventory-shelf-undo-plan";
import {
  assertInventoryShelfDependenciesClear,
  inventoryShelfCareStockEdge,
} from "./inventory-shelf-write-dependencies";
import { beginInventoryShelfRequest } from "./inventory-shelf-write-receipt";
import {
  captureDetachedInventoryShelfReminders,
  changeInventoryShelfReminder,
} from "./inventory-shelf-write-reminder";
import {
  assertInventoryShelfStock,
  inventoryShelfEditRestriction,
  loadInventoryShelfReminderLinks,
  loadInventoryShelfVersions,
  lockInventoryShelfProducts,
  lockInventoryShelfReminders,
  lockInventoryShelfStock,
  requireInventoryShelfMember,
  inventoryShelfHold,
  inventoryShelfRevision,
  inventoryShelfStale,
} from "./inventory-shelf-write-state";

export async function editInventoryShelf(
  db: Database,
  actor: ActorContext,
  input: EditInventoryShelfInput,
): Promise<EditInventoryShelfOut> {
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
    if (receipt) return editInventoryShelfOut.parse(receipt.result);

    const id = await resolveLiveShortcode(tx, input.inventoryId, "inventory");
    if (!id) throw inventoryShelfStale();
    const [pointer] = await tx
      .select({ productId: inventoryEntry.productId })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, id));
    if (!pointer) throw inventoryShelfStale();
    const [variant] = await lockInventoryShelfProducts(tx, [pointer.productId]);
    const siblings = await lockInventoryShelfStock(
      tx,
      [pointer.productId],
      [id],
    );
    const entry = siblings.find((row) => row.id === id);
    if (
      !variant ||
      variant.deletedAt ||
      !entry ||
      entry.deletedAt ||
      entry.amountValue <= 0
    )
      throw inventoryShelfStale();
    const { isApparel } = await assertInventoryShelfStock(tx, id, variant.id);
    const { change } = input;

    const restriction = await inventoryShelfEditRestriction(
      tx,
      entry,
      member,
      change.kind,
    );
    if (restriction) throw inventoryShelfHold(restriction);
    await lockInventoryShelfReminders(tx, [id]);
    const versions = await loadInventoryShelfVersions(transactionDb, [id]);
    if (versions.get(id) !== input.version) throw inventoryShelfStale();

    const previousCare = (
      await loadInventoryShelfCare(transactionDb, [id])
    ).get(id);
    const beforeLinks =
      change.kind === "correction"
        ? []
        : await loadInventoryShelfReminderLinks(transactionDb, [id]);
    let care = previousCare ?? emptyInventoryShelfCare;
    let written = { id, shortcode: entry.shortcode };
    let correction = null;
    let exit = null;
    let reminder = null;
    let noOpReminder = false;
    if (change.kind === "correction") {
      const corrected = await applyInventoryShelfCorrection(
        transactionDb,
        tx,
        actor,
        member,
        entry,
        variant,
        siblings,
        previousCare,
        isApparel,
        change,
      );
      correction = corrected.inverse;
      if (corrected.entryId !== id) {
        const [separate] = await tx
          .select({
            id: inventoryEntry.id,
            shortcode: inventoryEntry.shortcode,
          })
          .from(inventoryEntry)
          .where(eq(inventoryEntry.id, corrected.entryId));
        if (!separate) throw inventoryShelfStale();
        written = separate;
      }
    } else if (change.kind === "discard") {
      if (
        !change.confirmed ||
        entry.amountUnit !== "each" ||
        !Number.isSafeInteger(entry.amountValue) ||
        !Number.isSafeInteger(change.quantity) ||
        change.quantity <= 0 ||
        change.quantity > entry.amountValue
      )
        throw inventoryShelfHold(
          "Choose the number of pieces that left this stock.",
        );
      if (change.quantity === entry.amountValue)
        await assertInventoryShelfDependenciesClear(
          tx,
          "inventory",
          id,
          "This stock has linked records. Review them before discarding the last piece.",
          inventoryShelfCareStockEdge,
        );
      const discarded = await discardFromInventoryEntries(
        transactionDb,
        {
          items: [{ inventoryEntryId: id, quantity: change.quantity }],
          date: householdLocalDate(),
          reason: null,
        },
        actor,
      );
      const [line] = discarded.items;
      if (!line) throw inventoryShelfStale();
      const [saved] = await tx
        .select({ revision: inventoryShelfRevision(expense) })
        .from(expense)
        .where(eq(expense.id, line.expenseId));
      if (!saved) throw inventoryShelfStale();
      exit = {
        code: line.expenseShortcode,
        revision: saved.revision,
        amount: entry.amountValue,
      };
    } else {
      if (change.kind === "reminder") {
        const { tag, dueDate } = change;
        const archived = beforeLinks.find(
          (link) => link.tag === tag && link.deletedAt !== null,
        );
        const previous = care.reminders.find(
          (reminder) => reminder.tag === tag,
        );
        const others = care.reminders.filter(
          (reminder) => reminder.tag !== tag,
        );
        if (dueDate === null) {
          if (archived) {
            await tx
              .delete(inventoryTagTask)
              .where(
                and(
                  eq(inventoryTagTask.inventoryEntryId, id),
                  eq(inventoryTagTask.tag, tag),
                ),
              );
          }
          care = { ...care, reminders: others };
        } else {
          if (archived)
            throw inventoryShelfHold(
              "Unlink the archived reminder or restore its task before adding another reminder for this tag.",
            );
          if (!care.groups.some((group) => group.tags.includes(tag)))
            throw inventoryShelfHold(
              "Apply this tag before adding its reminder.",
            );
          const changed = await changeInventoryShelfReminder(
            transactionDb,
            tx,
            actor,
            member,
            id,
            variant.name,
            tag,
            previous,
            dueDate,
          );
          reminder = changed.inverse;
          noOpReminder = reminder === null;
          if (!noOpReminder)
            care = { ...care, reminders: [...others, changed.reminder] };
        }
      } else {
        care = nextInventoryShelfCare(
          previousCare,
          change,
          entry.amountValue,
          entry.amountUnit,
        );
      }
      if (!noOpReminder) {
        await saveInventoryShelfCare(transactionDb, id, care);
        await touchUpdatedAt(tx, inventoryEntry, [id]);
        await logAuditEntry(tx, actor, {
          entityKind: "inventory",
          entityId: id,
          action: "update",
          changes: { inventoryShelfCare: { from: null, to: change.kind } },
        });
      }
    }

    const detached = beforeLinks.length
      ? captureDetachedInventoryShelfReminders(
          beforeLinks,
          await loadInventoryShelfReminderLinks(transactionDb, [id]),
        )
      : [];
    const after = await loadInventoryShelfVersions(transactionDb, [
      ...new Set([id, written.id]),
    ]);
    const version = after.get(written.id);
    if (!version || !after.has(id)) throw inventoryShelfStale();
    const [original] = await tx
      .select({ revision: inventoryShelfRevision(product) })
      .from(product)
      .where(eq(product.id, variant.id));
    if (!original) throw inventoryShelfStale();
    const result: EditInventoryShelfOut = {
      inventoryId: parseShortcodeFor("inventory", written.shortcode),
      version,
      undoToken: input.requestId,
    };
    const inverse = inventoryShelfUndoPlan.parse({
      memberId: member.id,
      stockId: id,
      productId: variant.id,
      productRevision: original.revision,
      versions: [...after],
      changeKind: change.kind,
      ...(noOpReminder ? { noOp: true } : {}),
      care: previousCare ?? null,
      reminders: reminder ? [reminder, ...detached] : detached,
      correction,
      exit,
      originalOwner: {
        mode: entry.ownershipMode,
        id: entry.ownerLedgerPartyId,
      },
    });
    await tx.insert(inventoryShelfWriteReceipt).values({
      userId: actor.userId,
      requestId: input.requestId,
      fingerprint,
      result,
      inverse,
    });
    if (!noOpReminder)
      await recordChange(tx, {
        kind: "source",
        categories: [
          "inventory",
          ...(correction || exit ? ["product" as const] : []),
          ...(exit ? ["expense" as const] : []),
          ...(reminder ? ["task" as const] : []),
        ],
      });
    return result;
  });
}

export { undoInventoryShelf } from "./inventory-shelf-undo";
