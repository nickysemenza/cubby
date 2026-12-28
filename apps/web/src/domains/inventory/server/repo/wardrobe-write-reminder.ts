import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type InventoryId,
  type LedgerPartyShortcode,
  type TaskId,
  type TaskShortcode,
} from "@cubby/schemas/identifiers";
import type { WardrobeCare } from "@cubby/schemas/wardrobe";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";

import {
  createTask,
  deleteTasks,
  updateTask,
} from "~/domains/task/server/repo/crud";
import type { Database, DrizzleTransaction } from "~/server/db";
import { inventoryWardrobeCare, task } from "~/server/db/schema";
import { restoreEntityIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

import { assertWardrobeDependenciesClear } from "./wardrobe-write-dependencies";
import {
  wardrobeHold,
  wardrobeRevision,
  wardrobeStale,
} from "./wardrobe-write-state";

export const wardrobeReminderInverse = z.object({
  code: z.string(),
  beforeDate: z.string().nullable(),
  revision: z.string(),
});

type ReminderInverse = z.infer<typeof wardrobeReminderInverse>;
type Reminder = WardrobeCare["reminder"];

async function reminderRow(tx: DrizzleTransaction, shortcode: TaskShortcode) {
  const [row] = await tx
    .select({ task, revision: wardrobeRevision(task) })
    .from(task)
    .where(eq(task.shortcode, shortcode))
    .for("update");
  if (!row) throw wardrobeStale();
  return row;
}

const reminderCareEdge = new Set(["InventoryWardrobeCare.reminderTaskId"]);

async function assertReminderUnlinked(
  tx: DrizzleTransaction,
  id: TaskId,
  inventoryId: InventoryId,
) {
  const message =
    "That reminder has linked work. Review the task before removing it.";
  await assertWardrobeDependenciesClear(
    tx,
    "task",
    id,
    message,
    reminderCareEdge,
  );
  const [other] = await tx
    .select({ id: inventoryWardrobeCare.inventoryEntryId })
    .from(inventoryWardrobeCare)
    .where(
      and(
        eq(inventoryWardrobeCare.reminderTaskId, id),
        ne(inventoryWardrobeCare.inventoryEntryId, inventoryId),
      ),
    )
    .limit(1);
  if (other) throw wardrobeHold(message);
}

export async function changeWardrobeReminder(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  member: LedgerPartyShortcode,
  inventoryId: InventoryId,
  title: string,
  previous: Reminder,
  dueDate: string | null,
): Promise<{ reminder: Reminder; inverse: ReminderInverse | null }> {
  if ((previous?.dueDate ?? null) === dueDate)
    return { reminder: previous, inverse: null };

  let code: TaskShortcode;
  if (previous) {
    code = previous.id;
    const row = await reminderRow(tx, code);
    if (
      row.task.deletedAt ||
      row.task.dueDate !== previous.dueDate ||
      row.task.dueEndDate
    )
      throw wardrobeStale();
    if (dueDate === null) {
      await assertReminderUnlinked(tx, row.task.id, inventoryId);
      await deleteTasks(db, [code], actor);
    } else {
      await updateTask(db, code, { due: { start: dueDate, end: null } }, actor);
    }
  } else {
    if (dueDate === null) throw wardrobeHold("Choose a reminder date.");
    const created = await createTask(
      db,
      {
        name: `Tailor ${title}`,
        status: "not_started",
        assigneeId: member,
        projectId: null,
        parentTaskId: null,
        subjectProductId: null,
        sortOrder: 0,
        trade: "crafts",
        due: { start: dueDate, end: null },
      },
      actor,
    );
    code = parseShortcodeFor("task", created.output.id);
  }

  return {
    reminder: dueDate ? { id: code, dueDate } : null,
    inverse: {
      code,
      beforeDate: previous?.dueDate ?? null,
      revision: (await reminderRow(tx, code)).revision,
    },
  };
}

export async function undoWardrobeReminder(
  db: Database,
  tx: DrizzleTransaction,
  actor: ActorContext,
  inventoryId: InventoryId,
  inverse: ReminderInverse,
) {
  const code = parseShortcodeFor("task", inverse.code);
  const row = await reminderRow(tx, code);
  if (row.revision !== inverse.revision) throw wardrobeStale();
  if (inverse.beforeDate === null) {
    await assertReminderUnlinked(tx, row.task.id, inventoryId);
    await deleteTasks(db, [code], actor);
  } else if (row.task.deletedAt) {
    await assertReminderUnlinked(tx, row.task.id, inventoryId);
    await tx
      .update(task)
      .set({ deletedAt: null })
      .where(eq(task.id, row.task.id));
    const restored = await restoreEntityIdentities(tx, [row.task.id]);
    if (restored.length !== 1) throw wardrobeStale();
    await logAuditEntry(tx, actor, {
      entityKind: "task",
      entityId: row.task.id,
      action: "update",
      changes: {
        deletedAt: { from: row.task.deletedAt.toISOString(), to: null },
      },
    });
  } else {
    await updateTask(
      db,
      code,
      { due: { start: inverse.beforeDate, end: null } },
      actor,
    );
  }
}
