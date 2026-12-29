import {
  parseShortcodeFor,
  type InventoryId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import type { InventoryOwnershipMode } from "@cubby/schemas/inventory-ownership";
import type { InventoryShelfCare } from "@cubby/schemas/inventory-shelf";
import { inventoryTag } from "@cubby/schemas/inventory-tags";
import { and, asc, eq, inArray, notInArray, or, sql } from "drizzle-orm";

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

export const hasInventoryShelfPrivateCare = (
  care: InventoryShelfCare | undefined,
): boolean => !!(care?.notes?.trim() || care?.reminders.length);

export function assertInventoryShelfCareHasExplicitOwner(
  ownershipMode: InventoryOwnershipMode,
  care: InventoryShelfCare | undefined,
): void {
  if (ownershipMode === "inherit" && hasInventoryShelfPrivateCare(care))
    throw careError(
      "Confirm the stock owner before saving notes or linked reminders.",
    );
}

/** Deleted Tasks still have links and can be restored. Lock their liveness before a transfer. */
export async function assertNoArchivedInventoryShelfReminders(
  tx: DrizzleTransaction,
  ids: InventoryId[],
): Promise<void> {
  assertNoArchivedReminderTasks(await lockLinkedReminderTasks(tx, ids));
}

/** Includes links to archived Tasks, which are absent from the display care. */
export async function loadInventoryShelfTaskLinks(
  db: CareDb,
  ids: InventoryId[],
) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({
      inventoryEntryId: inventoryTagTask.inventoryEntryId,
      tag: inventoryTagTask.tag,
      deletedAt: task.deletedAt,
    })
    .from(inventoryTagTask)
    .innerJoin(task, eq(task.id, inventoryTagTask.taskId))
    .where(inArray(inventoryTagTask.inventoryEntryId, ids));
}

function assertNoArchivedReminderTasks(
  links: { deletedAt: Date | null }[],
): void {
  if (links.some(({ deletedAt }) => deletedAt !== null))
    throw careError(archivedInventoryShelfReminderMessage);
}

export const archivedInventoryShelfReminderMessage =
  "Clear the archived reminder’s tag or restore the task before moving its link or changing the stock owner.";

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

async function lockLinkedReminderTasks(
  tx: DrizzleTransaction,
  ids: InventoryId[],
) {
  if (!ids.length) return [];
  return tx
    .select({ deletedAt: task.deletedAt, dueDate: task.dueDate })
    .from(inventoryTagTask)
    .innerJoin(task, eq(task.id, inventoryTagTask.taskId))
    .where(inArray(inventoryTagTask.inventoryEntryId, ids))
    .orderBy(asc(task.id))
    .for("update", { of: task });
}

/** Reconcile archived or undated reminders in Tasks before transferring their links. */
export async function assertNoUndatedInventoryShelfReminders(
  tx: DrizzleTransaction,
  ids: InventoryId[],
): Promise<void> {
  const links = await lockLinkedReminderTasks(tx, ids);
  assertNoArchivedReminderTasks(links);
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
      ownershipMode: inventoryEntry.ownershipMode,
    })
    .from(inventoryEntry)
    .where(eq(inventoryEntry.id, id))
    .for("update");
  if (!stock) throw careError("This stock has changed. Refresh and try again.");
  assertInventoryShelfCareHasExplicitOwner(stock.ownershipMode, care);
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

  const belongsToStock = eq(inventoryTagTask.inventoryEntryId, id);
  const currentTaskIds = tx
    .select({ id: inventoryTagTask.taskId })
    .from(inventoryTagTask)
    .where(belongsToStock);
  const taskRows = await tx
    .select({
      id: task.id,
      shortcode: task.shortcode,
      dueDate: task.dueDate,
      status: task.status,
      deletedAt: task.deletedAt,
      linkedTag: inventoryTagTask.tag,
    })
    .from(task)
    .leftJoin(
      inventoryTagTask,
      and(belongsToStock, eq(inventoryTagTask.taskId, task.id)),
    )
    .where(
      or(
        inArray(task.id, currentTaskIds),
        reminders.size
          ? inArray(
              task.shortcode,
              [...reminders.values()].map(({ id }) => id),
            )
          : undefined,
      ),
    )
    .orderBy(asc(task.id))
    .for("update", { of: task });

  const retainedTags = new Set(reminders.keys());
  for (const { deletedAt, linkedTag } of taskRows) {
    if (!deletedAt || linkedTag === null || !appliedTags.has(linkedTag))
      continue;
    if (retainedTags.has(linkedTag))
      throw careError(
        `Restore the archived task for “${linkedTag}” or clear the tag before adding a new reminder.`,
      );
    if (stock.ownershipMode === "inherit")
      throw careError(
        "Clear the archived reminder’s tag or restore the task before using inherited ownership.",
      );
    retainedTags.add(linkedTag);
  }
  const liveTasks = new Map(
    taskRows
      .filter(({ deletedAt }) => deletedAt === null)
      .map((row) => [row.shortcode, row]),
  );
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

  await tx
    .delete(inventoryTagTask)
    .where(
      retainedTags.size
        ? and(
            belongsToStock,
            notInArray(inventoryTagTask.tag, [...retainedTags]),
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
