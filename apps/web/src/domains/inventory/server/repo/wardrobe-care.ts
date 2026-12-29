import type { Amount } from "@cubby/schemas/codec";
import {
  parseShortcodeFor,
  type InventoryId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import type { EditWardrobeInput, WardrobeCare } from "@cubby/schemas/wardrobe";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  inventoryEntry,
  inventoryWardrobeCare,
  task,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";

export const emptyWardrobeCare: WardrobeCare = {
  tailoringCount: 0,
  discardCount: 0,
  bothCount: 0,
  fitNotes: null,
  reminder: null,
};

type CareDb = Database | DrizzleTransaction;
type CareChange = Extract<
  EditWardrobeInput["change"],
  { kind: "actions" | "fitNotes" }
>;

const careError = (message: string) =>
  createAppError("CONSTRAINT_VIOLATION", message);

const undatedReminderError = () =>
  careError(
    "Review the undated tailoring reminder in Tasks before making this change.",
  );

export async function loadWardrobeCare(
  db: CareDb,
  ids: InventoryId[],
): Promise<Map<InventoryId, WardrobeCare>> {
  if (ids.length === 0) return new Map();
  const rows = await unwrapDb(db)
    .select({
      id: inventoryWardrobeCare.inventoryEntryId,
      tailoringOnly: inventoryWardrobeCare.tailoringOnlyCount,
      discardOnly: inventoryWardrobeCare.discardOnlyCount,
      both: inventoryWardrobeCare.bothCount,
      fitNotes: inventoryWardrobeCare.fitNotes,
      reminderShortcode: task.shortcode,
      dueDate: task.dueDate,
    })
    .from(inventoryWardrobeCare)
    .leftJoin(
      task,
      and(eq(task.id, inventoryWardrobeCare.reminderTaskId), notDeleted(task)),
    )
    .where(inArray(inventoryWardrobeCare.inventoryEntryId, ids));
  return new Map(
    rows.map((row) => [
      row.id,
      {
        tailoringCount: row.tailoringOnly + row.both,
        discardCount: row.discardOnly + row.both,
        bothCount: row.both,
        fitNotes: row.fitNotes,
        reminder:
          row.reminderShortcode !== null
            ? {
                id: parseShortcodeFor("task", row.reminderShortcode),
                dueDate: row.dueDate,
              }
            : null,
      },
    ]),
  );
}

async function lockLiveWardrobeReminderLinks(db: CareDb, ids: InventoryId[]) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({ shortcode: task.shortcode, dueDate: task.dueDate })
    .from(inventoryWardrobeCare)
    .innerJoin(task, eq(task.id, inventoryWardrobeCare.reminderTaskId))
    .where(
      and(
        inArray(inventoryWardrobeCare.inventoryEntryId, ids),
        notDeleted(task),
      ),
    )
    .orderBy(asc(task.id))
    .for("update", { of: task });
}

/** Reconcile undated reminders in Tasks before moving their care links. */
export async function assertNoUndatedWardrobeReminders(
  tx: DrizzleTransaction,
  ids: InventoryId[],
): Promise<void> {
  const links = await lockLiveWardrobeReminderLinks(tx, ids);
  if (links.some(({ dueDate }) => dueDate === null))
    throw undatedReminderError();
}

export async function assertNoWardrobeRemindersForDeletion(
  tx: DrizzleTransaction,
  selection:
    | { kind: "inventory"; ids: InventoryId[] }
    | { kind: "product"; ids: ProductId[] },
  action = "deleting this record",
): Promise<void> {
  if (selection.ids.length === 0) return;
  const matches =
    selection.kind === "inventory"
      ? inArray(inventoryWardrobeCare.inventoryEntryId, selection.ids)
      : inArray(inventoryEntry.productId, selection.ids);
  // Archive rows can still refer to a live Task. Keep that link discoverable
  // until the member clears the reminder.
  const [reminder] = await tx
    .select({ name: task.name, dueDate: task.dueDate })
    .from(inventoryWardrobeCare)
    .innerJoin(
      inventoryEntry,
      eq(inventoryEntry.id, inventoryWardrobeCare.inventoryEntryId),
    )
    .innerJoin(task, eq(task.id, inventoryWardrobeCare.reminderTaskId))
    .where(and(matches, notDeleted(task)))
    .orderBy(asc(task.name), asc(task.id))
    .limit(1);
  if (reminder) {
    throw careError(
      reminder.dueDate === null
        ? `Review the undated tailoring reminder “${reminder.name}” in Tasks before ${action}.`
        : `Clear the tailoring reminder in Wardrobe or delete “${reminder.name}” in Tasks before ${action}.`,
    );
  }
}

async function clearWardrobeCare(db: CareDb, id: InventoryId): Promise<void> {
  await unwrapDb(db)
    .delete(inventoryWardrobeCare)
    .where(eq(inventoryWardrobeCare.inventoryEntryId, id));
}

/** The caller must hold the parent inventory row lock. The task owns its date. */
export async function saveWardrobeCare(
  db: CareDb,
  id: InventoryId,
  care: WardrobeCare,
): Promise<void> {
  const [linked] = await lockLiveWardrobeReminderLinks(db, [id]);
  const undated = linked?.dueDate === null ? linked : undefined;
  if (
    undated &&
    (care.reminder?.id !== undated.shortcode || care.tailoringCount === 0)
  ) {
    throw undatedReminderError();
  }

  if (
    !care.tailoringCount &&
    !care.discardCount &&
    !care.bothCount &&
    care.fitNotes === null &&
    care.reminder === null
  ) {
    await clearWardrobeCare(db, id);
    return;
  }

  const client = unwrapDb(db);
  let reminderTaskId: typeof task.$inferSelect.id | null = null;
  if (care.reminder) {
    const [reminderTask] = await client
      .select({ id: task.id })
      .from(task)
      .where(
        and(
          eq(task.shortcode, care.reminder.id),
          care.reminder.dueDate === null
            ? isNull(task.dueDate)
            : eq(task.dueDate, care.reminder.dueDate),
          notDeleted(task),
        ),
      );
    if (!reminderTask) {
      throw careError("The tailoring reminder changed. Refresh and try again.");
    }
    reminderTaskId = reminderTask.id;
  }

  const values = {
    tailoringOnlyCount: care.tailoringCount - care.bothCount,
    discardOnlyCount: care.discardCount - care.bothCount,
    bothCount: care.bothCount,
    fitNotes: care.fitNotes,
    reminderTaskId,
  };
  await client
    .insert(inventoryWardrobeCare)
    .values({ inventoryEntryId: id, ...values })
    .onConflictDoUpdate({
      target: inventoryWardrobeCare.inventoryEntryId,
      set: values,
    });
}

function assertWholeEach(quantity: number, unit: string) {
  if (unit !== "each" || !Number.isSafeInteger(quantity) || quantity < 0) {
    throw careError("Wardrobe care requires a whole number of pieces.");
  }
}

function careGroups(care: WardrobeCare, quantity: number) {
  const tailoringOnly = care.tailoringCount - care.bothCount;
  const discardOnly = care.discardCount - care.bothCount;
  const unmarked = quantity - tailoringOnly - discardOnly - care.bothCount;
  const groups = [
    unmarked,
    tailoringOnly,
    discardOnly,
    care.bothCount,
  ] as const;
  if (groups.some((count) => !Number.isSafeInteger(count) || count < 0)) {
    throw careError(
      "The care counts and their overlap must fit the stock quantity.",
    );
  }
  return groups;
}

export function nextWardrobeCare(
  current: WardrobeCare | undefined,
  edit: CareChange,
  quantity: number,
  unit: string,
): WardrobeCare {
  assertWholeEach(quantity, unit);
  const currentCare = current ?? emptyWardrobeCare;
  if (edit.kind === "fitNotes") {
    return { ...currentCare, fitNotes: edit.notes?.trim() || null };
  }
  const { tailoringCount, discardCount, bothCount } = edit;
  const next = {
    ...currentCare,
    tailoringCount,
    discardCount,
    bothCount,
    reminder: tailoringCount > 0 ? currentCare.reminder : null,
  };
  careGroups(next, quantity);
  return next;
}

type CareGroups = ReturnType<typeof careGroups>;

/** Identical members of one group can be split without guessing which pieces. */
function selectCareGroups(groups: CareGroups, quantity: number): CareGroups {
  if (groups.reduce((total, count) => total + count, 0) === quantity) {
    return groups;
  }
  if (quantity === 0) return [0, 0, 0, 0];
  if (groups.filter((count) => count > 0).length !== 1) {
    throw careError(
      "This quantity spans pieces with different care markers. Review the markers first.",
    );
  }
  const [unmarked, tailoring, discard, both] = groups;
  return [
    unmarked > 0 ? quantity : 0,
    tailoring > 0 ? quantity : 0,
    discard > 0 ? quantity : 0,
    both > 0 ? quantity : 0,
  ];
}

function careWithSelectedGroups(
  care: WardrobeCare,
  groups: CareGroups,
): WardrobeCare {
  const [, tailoring, discard, both] = groups;
  return {
    ...care,
    tailoringCount: tailoring + both,
    discardCount: discard + both,
    bothCount: both,
    reminder: tailoring + both > 0 ? care.reminder : null,
  };
}

function remainingCareGroups(
  groups: CareGroups,
  selected: CareGroups,
): CareGroups {
  return [
    groups[0] - selected[0],
    groups[1] - selected[1],
    groups[2] - selected[2],
    groups[3] - selected[3],
  ];
}

export function wardrobeCareAfterDiscard(
  current: WardrobeCare | undefined,
  quantity: number,
  discarded: number,
  unit: string,
): WardrobeCare | undefined {
  assertWholeEach(quantity, unit);
  if (
    !Number.isSafeInteger(discarded) ||
    discarded <= 0 ||
    discarded > quantity
  ) {
    throw careError("Discard a whole number of pieces that are in stock.");
  }
  if (!current) return undefined;
  if (discarded === quantity) return { ...emptyWardrobeCare };

  const groups = careGroups(current, quantity);
  const [unmarked, tailoring, discard, both] = groups;
  const markedQuantity = Math.min(discarded, current.discardCount);
  const marked = selectCareGroups([0, 0, discard, both], markedQuantity);
  const others = selectCareGroups(
    [unmarked, tailoring, 0, 0],
    discarded - markedQuantity,
  );
  return careWithSelectedGroups(
    current,
    remainingCareGroups(remainingCareGroups(groups, marked), others),
  );
}

export function splitWardrobeCare(
  care: WardrobeCare | undefined,
  amount: Amount,
  movedQuantity: number,
): { remaining: WardrobeCare | undefined; moved: WardrobeCare | undefined } {
  if (!care) return { remaining: undefined, moved: undefined };
  assertWholeEach(amount.value, amount.unit);
  assertWholeEach(movedQuantity, amount.unit);
  if (movedQuantity === amount.value) {
    return { remaining: undefined, moved: care };
  }
  if (movedQuantity > amount.value)
    throw careError("Only stocked pieces can be moved.");
  const groups = careGroups(care, amount.value);
  const selected = selectCareGroups(groups, movedQuantity);
  const moved = careWithSelectedGroups(care, selected);
  const remaining = careWithSelectedGroups(
    care,
    remainingCareGroups(groups, selected),
  );
  if (moved.reminder && remaining.reminder) {
    throw careError(
      "Clear the tailoring reminder before splitting these pieces.",
    );
  }
  return { remaining, moved };
}

export function mergeWardrobeCare(
  target: WardrobeCare | undefined,
  targetAmount: Amount,
  incoming: WardrobeCare | undefined,
  incomingAmount: Amount,
): WardrobeCare | undefined {
  if (
    target?.reminder?.dueDate === null ||
    incoming?.reminder?.dueDate === null
  )
    throw undatedReminderError();
  if (!target && !incoming) return undefined;
  assertWholeEach(targetAmount.value, targetAmount.unit);
  assertWholeEach(incomingAmount.value, incomingAmount.unit);
  const left = target ?? emptyWardrobeCare;
  const right = incoming ?? emptyWardrobeCare;
  careGroups(left, targetAmount.value);
  careGroups(right, incomingAmount.value);
  if (left.fitNotes && right.fitNotes && left.fitNotes !== right.fitNotes) {
    throw careError(
      "These entries have different fit notes. Reconcile the notes before merging.",
    );
  }
  if (
    left.reminder &&
    right.reminder &&
    left.reminder.id !== right.reminder.id
  ) {
    throw careError(
      "These entries have different tailoring reminders. Review the reminders before merging.",
    );
  }
  const merged = {
    tailoringCount: left.tailoringCount + right.tailoringCount,
    discardCount: left.discardCount + right.discardCount,
    bothCount: left.bothCount + right.bothCount,
    fitNotes: left.fitNotes ?? right.fitNotes,
    reminder: left.reminder ?? right.reminder,
  };
  const total = targetAmount.value + incomingAmount.value;
  assertWholeEach(total, targetAmount.unit);
  careGroups(merged, total);
  return merged;
}

/** An increase adds unmarked pieces. A decrease must identify one cohort. */
export function wardrobeCareAfterRecount(
  care: WardrobeCare | undefined,
  before: Amount,
  after: Amount,
): WardrobeCare | undefined {
  if (!care) return undefined;
  assertWholeEach(before.value, before.unit);
  assertWholeEach(after.value, after.unit);
  const groups = careGroups(care, before.value);
  if (after.value >= before.value) return care;
  const removed = selectCareGroups(groups, before.value - after.value);
  const remaining = careWithSelectedGroups(
    care,
    remainingCareGroups(groups, removed),
  );
  assertWardrobeReminderRetained(care, remaining);
  return remaining;
}

export function assertWardrobeReminderRetained(
  before: WardrobeCare | undefined,
  after?: WardrobeCare,
): void {
  if (before?.reminder && !after?.reminder) {
    if (before.reminder.dueDate === null) throw undatedReminderError();
    throw careError(
      "Clear the tailoring reminder in Wardrobe before removing these pieces.",
    );
  }
}
