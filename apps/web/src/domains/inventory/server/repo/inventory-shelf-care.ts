import {
  parseShortcodeFor,
  type InventoryId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import type { InventoryShelfCare } from "@cubby/schemas/inventory-shelf";
import { inventoryTag } from "@cubby/schemas/inventory-tags";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  boundTransaction,
  isTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  inventoryEntry,
  inventoryStockCare,
  inventoryTagTask,
  task,
} from "~/server/db/schema";

import {
  careError,
  compareInventoryTags,
  undatedReminderError,
  validatedInventoryTagGroups,
} from "./inventory-shelf-care-plan";

export {
  assertInventoryShelfReminderRetained,
  emptyInventoryShelfCare,
  inventoryShelfCareAfterDiscard,
  inventoryShelfCareAfterRecount,
  mergeInventoryShelfCare,
  nextInventoryShelfCare,
  splitInventoryShelfCare,
} from "./inventory-shelf-care-plan";

type CareDb = Database | DrizzleTransaction;

export async function loadInventoryShelfCare(
  db: CareDb,
  ids: InventoryId[],
): Promise<Map<InventoryId, InventoryShelfCare>> {
  if (ids.length === 0) return new Map();
  const rows = await unwrapDb(db)
    .select({
      id: inventoryStockCare.inventoryEntryId,
      groups: inventoryStockCare.groups,
      notes: inventoryStockCare.notes,
      tag: inventoryTagTask.tag,
      reminderShortcode: task.shortcode,
      dueDate: task.dueDate,
      status: task.status,
    })
    .from(inventoryStockCare)
    .leftJoin(
      inventoryTagTask,
      eq(
        inventoryTagTask.inventoryEntryId,
        inventoryStockCare.inventoryEntryId,
      ),
    )
    .leftJoin(task, and(eq(task.id, inventoryTagTask.taskId), notDeleted(task)))
    .where(inArray(inventoryStockCare.inventoryEntryId, ids));

  const care = new Map<InventoryId, InventoryShelfCare>();
  for (const {
    id,
    groups,
    notes,
    tag,
    reminderShortcode,
    dueDate,
    status,
  } of rows) {
    const current: InventoryShelfCare = care.get(id) ?? {
      groups,
      notes,
      reminders: [],
    };
    if (tag !== null && reminderShortcode !== null) {
      current.reminders.push({
        tag,
        id: parseShortcodeFor("task", reminderShortcode),
        dueDate,
        done: status === "done",
      });
    }
    care.set(id, current);
  }
  for (const { reminders } of care.values()) {
    reminders.sort((a, b) => compareInventoryTags(a.tag, b.tag));
  }
  return care;
}

/** Reconcile undated reminders in Tasks before moving their care links. */
export async function assertNoUndatedInventoryShelfReminders(
  tx: DrizzleTransaction,
  ids: InventoryId[],
): Promise<void> {
  if (!ids.length) return;
  const links = await tx
    .select({ dueDate: task.dueDate })
    .from(inventoryTagTask)
    .innerJoin(task, eq(task.id, inventoryTagTask.taskId))
    .where(
      and(inArray(inventoryTagTask.inventoryEntryId, ids), notDeleted(task)),
    )
    .orderBy(asc(task.id))
    .for("update", { of: task });
  if (links.some(({ dueDate }) => dueDate === null))
    throw undatedReminderError();
}

export async function assertNoInventoryShelfRemindersForDeletion(
  tx: DrizzleTransaction,
  selection:
    | { kind: "inventory"; ids: InventoryId[] }
    | { kind: "product"; ids: ProductId[] },
  action = "deleting this record",
): Promise<void> {
  if (selection.ids.length === 0) return;
  const matches =
    selection.kind === "inventory"
      ? inArray(inventoryTagTask.inventoryEntryId, selection.ids)
      : inArray(inventoryEntry.productId, selection.ids);
  // Archived stock can still have a live Task link that the member needs to resolve.
  const [reminder] = await tx
    .select({ name: task.name, tag: inventoryTagTask.tag })
    .from(inventoryTagTask)
    .innerJoin(
      inventoryEntry,
      eq(inventoryEntry.id, inventoryTagTask.inventoryEntryId),
    )
    .innerJoin(task, eq(task.id, inventoryTagTask.taskId))
    .where(and(matches, notDeleted(task)))
    .orderBy(asc(task.name), asc(task.id))
    .limit(1);
  if (reminder) {
    throw careError(
      `Clear the stock reminder for “${reminder.tag}” or delete “${reminder.name}” in Tasks before ${action}.`,
    );
  }
}

/** Serialize with stock writers and change only the link when a reminder is cleared. */
export async function saveInventoryShelfCare(
  db: CareDb,
  id: InventoryId,
  care: InventoryShelfCare,
): Promise<void> {
  if (!isTransaction(db)) {
    const bound = boundTransaction(db);
    return bound
      ? saveInventoryShelfCare(bound, id, care)
      : withTransaction(db, (tx) => saveInventoryShelfCare(tx, id, care));
  }
  const tx = db;

  const [stock] = await tx
    .select({
      quantity: inventoryEntry.amountValue,
      unit: inventoryEntry.amountUnit,
    })
    .from(inventoryEntry)
    .where(eq(inventoryEntry.id, id))
    .for("update");
  if (!stock) throw careError("This stock has changed. Refresh and try again.");
  const groups = validatedInventoryTagGroups(
    care.groups,
    stock.quantity,
    stock.unit,
  );
  const appliedTags = new Set(groups.flatMap(({ tags }) => tags));
  const notes = care.notes?.trim() || null;
  const reminders = new Map<string, InventoryShelfCare["reminders"][number]>();
  for (const reminder of care.reminders) {
    const tag = inventoryTag.parse(reminder.tag);
    if (!appliedTags.has(tag) || reminders.has(tag))
      throw careError("Each stock reminder needs its own applied tag.");
    reminders.set(tag, reminder);
  }

  const taskRows = reminders.size
    ? await tx
        .select({
          id: task.id,
          shortcode: task.shortcode,
          dueDate: task.dueDate,
          status: task.status,
        })
        .from(task)
        .where(
          and(
            inArray(
              task.shortcode,
              [...reminders.values()].map(({ id }) => id),
            ),
            notDeleted(task),
          ),
        )
        .orderBy(asc(task.id))
        .for("update")
    : [];
  const liveTasks = new Map(taskRows.map((row) => [row.shortcode, row]));
  const links = [...reminders].map(([tag, reminder]) => {
    const current = liveTasks.get(reminder.id);
    if (
      !current ||
      current.dueDate !== reminder.dueDate ||
      (current.status === "done") !== reminder.done
    ) {
      throw careError(
        `The stock reminder for “${tag}” changed. Refresh and try again.`,
      );
    }
    return { inventoryEntryId: id, tag, taskId: current.id };
  });

  const belongsToStock = eq(inventoryTagTask.inventoryEntryId, id);
  await tx
    .delete(inventoryTagTask)
    .where(
      links.length
        ? and(
            belongsToStock,
            notInArray(inventoryTagTask.tag, [...reminders.keys()]),
          )
        : belongsToStock,
    );

  if (!groups.length && notes === null) {
    await tx
      .delete(inventoryStockCare)
      .where(eq(inventoryStockCare.inventoryEntryId, id));
    return;
  }
  await tx
    .insert(inventoryStockCare)
    .values({ inventoryEntryId: id, groups, notes })
    .onConflictDoUpdate({
      target: inventoryStockCare.inventoryEntryId,
      set: { groups, notes },
    });

  if (links.length) {
    const nextTaskId = sql`excluded.${sql.identifier(inventoryTagTask.taskId.name)}`;
    await tx
      .insert(inventoryTagTask)
      .values(links)
      .onConflictDoUpdate({
        target: [inventoryTagTask.inventoryEntryId, inventoryTagTask.tag],
        set: { taskId: nextTaskId },
        setWhere: sql`${inventoryTagTask.taskId} IS DISTINCT FROM ${nextTaskId}`,
      });
  }
}
