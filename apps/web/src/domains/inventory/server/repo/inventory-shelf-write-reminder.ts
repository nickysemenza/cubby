import { plainDate } from "@cubby/schemas/base-entity";
import type { ActorContext } from "@cubby/schemas/context";
import {
  taskShortcode,
  type InventoryId,
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type TaskId,
  type TaskShortcode,
} from "@cubby/schemas/identifiers";
import type { InventoryShelfReminder } from "@cubby/schemas/inventory-shelf";
import { inventoryTag } from "@cubby/schemas/inventory-tags";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  createTask,
  deleteTasks,
  updateTask,
} from "~/domains/task/server/repo/crud";
import type { Database, DrizzleTransaction } from "~/server/db";
import { task } from "~/server/db/schema";
import { inventoryTagTask } from "~/server/db/tables/inventory-shelf-care";
import { inventoryShelfWriteReceipt } from "~/server/db/tables/inventory-shelf-write";

import { assertInventoryShelfDependenciesClear } from "./inventory-shelf-write-dependencies";
import {
  inventoryShelfHold,
  inventoryShelfRevision,
  inventoryShelfStale,
} from "./inventory-shelf-write-state";

const reminderRevision = z.object({
  code: taskShortcode,
  revision: z.string(),
});
export const inventoryShelfReminderInverse = z.discriminatedUnion("kind", [
  reminderRevision.extend({ kind: z.literal("created"), tag: inventoryTag }),
  reminderRevision.extend({
    kind: z.literal("rescheduled"),
    tag: inventoryTag,
    beforeDate: plainDate,
  }),
  reminderRevision.extend({ kind: z.literal("detached") }),
]);

type ReminderInverse = z.infer<typeof inventoryShelfReminderInverse>;
type Member = { id: LedgerPartyId; shortcode: LedgerPartyShortcode };
const reminderTrade = "other";

const reminderChanged = () =>
  inventoryShelfHold(
    "The reminder changed in Tasks. Review it there before changing its date here.",
  );

function assertSimpleInventoryShelfReminder(
  row: typeof task.$inferSelect,
  memberId: LedgerPartyId,
) {
  if (
    row.deletedAt ||
    row.status !== "not_started" ||
    row.completedOn !== null ||
    row.assigneeId !== memberId ||
    row.assigneeMode !== "explicit" ||
    row.projectId !== null ||
    row.projectMode !== "inherit" ||
    row.parentTaskId !== null ||
    row.subjectProductId !== null ||
    row.subjectProductMode !== "inherit" ||
    row.trade !== reminderTrade ||
    row.dueDate === null ||
    row.dueEndDate !== null
  )
    throw reminderChanged();
}

async function assertInventoryShelfWroteReminder(
  tx: DrizzleTransaction,
  actor: ActorContext,
  code: TaskShortcode,
  revision: string,
) {
  // Refreshing stock doesn't authorize editing a Task changed independently.
  const creation = JSON.stringify([{ code, revision, kind: "created" }]);
  const reschedule = JSON.stringify([{ code, revision, kind: "rescheduled" }]);
  const marker = JSON.stringify({ code, revision });
  const [receipt] = await tx
    .select({ requestId: inventoryShelfWriteReceipt.requestId })
    .from(inventoryShelfWriteReceipt)
    .where(
      and(
        eq(inventoryShelfWriteReceipt.userId, actor.userId),
        sql`(
          (${inventoryShelfWriteReceipt.inverse}->'reminders') @> ${creation}::jsonb
          OR (${inventoryShelfWriteReceipt.inverse}->'reminders') @> ${reschedule}::jsonb
          OR (${inventoryShelfWriteReceipt.result}->'reminderRevision') @> ${marker}::jsonb
        )`,
      ),
    )
    .limit(1);
  if (!receipt) throw reminderChanged();
}

async function reminderRow(tx: DrizzleTransaction, shortcode: TaskShortcode) {
  const [row] = await tx
    .select({ task, revision: inventoryShelfRevision(task) })
    .from(task)
    .where(eq(task.shortcode, shortcode))
    .for("update");
  if (!row) throw inventoryShelfStale();
  return row;
}

const taskLinkEdge = new Set(["InventoryTagTask.taskId"]);

async function assertReminderLinks(
  tx: DrizzleTransaction,
  id: TaskId,
  allowed?: { inventoryId: InventoryId; tag: string },
) {
  const [other] = await tx
    .select({ id: inventoryTagTask.inventoryEntryId })
    .from(inventoryTagTask)
    .where(
      and(
        eq(inventoryTagTask.taskId, id),
        allowed &&
          or(
            ne(inventoryTagTask.inventoryEntryId, allowed.inventoryId),
            ne(inventoryTagTask.tag, allowed.tag),
          ),
      ),
    )
    .limit(1);
  if (other) throw inventoryShelfStale();
}

export async function changeInventoryShelfReminder(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  member: Member,
  inventoryId: InventoryId,
  title: string,
  tag: string,
  previous: InventoryShelfReminder | undefined,
  dueDate: NonNullable<InventoryShelfReminder["dueDate"]>,
): Promise<{
  reminder: InventoryShelfReminder;
  inverse: ReminderInverse | null;
}> {
  if (previous?.dueDate === dueDate)
    return { reminder: previous, inverse: null };

  if (previous) {
    const { id: code, dueDate: beforeDate } = previous;
    const row = await reminderRow(tx, code);
    if (row.task.dueDate !== beforeDate) throw inventoryShelfStale();
    if (beforeDate === null) throw reminderChanged();
    assertSimpleInventoryShelfReminder(row.task, member.id);
    await assertInventoryShelfWroteReminder(tx, actor, code, row.revision);
    await assertInventoryShelfDependenciesClear(
      tx,
      "task",
      row.task.id,
      "That reminder has linked work. Review the task before changing it.",
      taskLinkEdge,
    );
    await assertReminderLinks(tx, row.task.id, { inventoryId, tag });
    await updateTask(db, code, { due: { start: dueDate, end: null } }, actor);
    return {
      reminder: { ...previous, dueDate },
      inverse: {
        kind: "rescheduled",
        code,
        tag,
        beforeDate,
        revision: (await reminderRow(tx, code)).revision,
      },
    };
  }

  const created = await createTask(
    db,
    {
      name: `${tag}: ${title}`,
      status: "not_started",
      assigneeId: member.shortcode,
      projectId: null,
      parentTaskId: null,
      subjectProductId: null,
      sortOrder: 0,
      trade: reminderTrade,
      due: { start: dueDate, end: null },
    },
    actor,
  );
  const code = taskShortcode.parse(created.output.id);
  return {
    reminder: { tag, id: code, dueDate, done: false },
    inverse: {
      kind: "created",
      code,
      tag,
      revision: (await reminderRow(tx, code)).revision,
    },
  };
}

export async function captureDetachedInventoryShelfReminders(
  tx: DrizzleTransaction,
  before: InventoryShelfReminder[],
  after: InventoryShelfReminder[],
): Promise<ReminderInverse[]> {
  const retained = new Set(after.map(({ id }) => id));
  const detached = before
    .filter(({ id }) => !retained.has(id))
    .map(({ id }) => id);
  if (!detached.length) return [];
  // The stock writer already locked these live task rows before making the edit.
  const rows = await tx
    .select({ code: task.shortcode, revision: inventoryShelfRevision(task) })
    .from(task)
    .where(inArray(task.shortcode, detached));
  if (rows.length !== detached.length) throw inventoryShelfStale();
  return rows.map((row) => ({
    kind: "detached",
    code: taskShortcode.parse(row.code),
    revision: row.revision,
  }));
}

export async function undoInventoryShelfReminder(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  memberId: LedgerPartyId,
  inventoryId: InventoryId,
  inverse: ReminderInverse,
) {
  const { code } = inverse;
  const row = await reminderRow(tx, code);
  if (row.task.deletedAt || row.revision !== inverse.revision)
    throw inventoryShelfStale();
  if (inverse.kind === "detached") {
    await assertReminderLinks(tx, row.task.id);
    return null;
  }

  assertSimpleInventoryShelfReminder(row.task, memberId);
  await assertInventoryShelfDependenciesClear(
    tx,
    "task",
    row.task.id,
    "That reminder has linked work. Review the task before undoing this change.",
    taskLinkEdge,
  );
  await assertReminderLinks(tx, row.task.id, { inventoryId, tag: inverse.tag });
  if (inverse.kind === "created") {
    await deleteTasks(db, [code], actor);
    return null;
  }
  await updateTask(
    db,
    code,
    { due: { start: inverse.beforeDate, end: null } },
    actor,
  );
  return { code, revision: (await reminderRow(tx, code)).revision };
}
