import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type InventoryId,
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type TaskId,
  type TaskShortcode,
} from "@cubby/schemas/identifiers";
import type { WardrobeCare } from "@cubby/schemas/wardrobe";
import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";

import {
  createTask,
  deleteTasks,
  updateTask,
} from "~/domains/task/server/repo/crud";
import type { Database, DrizzleTransaction } from "~/server/db";
import { inventoryWardrobeCare, task } from "~/server/db/schema";
import { wardrobeWriteReceipt } from "~/server/db/tables/wardrobe-write";
import { restoreEntityIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";

import { assertNoUndatedWardrobeReminders } from "./wardrobe-care";
import { assertWardrobeDependenciesClear } from "./wardrobe-write-dependencies";
import {
  wardrobeHold,
  wardrobeRevision,
  wardrobeStale,
} from "./wardrobe-write-state";

const reminderRevision = z.object({
  code: z.string(),
  revision: z.string(),
});
export const wardrobeReminderInverse = reminderRevision.extend({
  beforeDate: z.string().nullable(),
});

type ReminderInverse = z.infer<typeof wardrobeReminderInverse>;
type Reminder = WardrobeCare["reminder"];
type Member = { id: LedgerPartyId; shortcode: LedgerPartyShortcode };

const reminderChanged = () =>
  wardrobeHold(
    "The tailoring reminder changed in Tasks. Review it there before changing Wardrobe care.",
  );

function assertSimpleWardrobeReminder(
  row: typeof task.$inferSelect,
  memberId: LedgerPartyId,
) {
  // Wardrobe creates standalone, unfinished tasks assigned to the stock owner.
  // Refuse outgoing references, including on old tombstones made before this guard.
  if (
    row.status !== "not_started" ||
    row.completedOn !== null ||
    row.assigneeId !== memberId ||
    row.assigneeMode !== "explicit" ||
    row.projectId !== null ||
    row.projectMode !== "inherit" ||
    row.parentTaskId !== null ||
    row.subjectProductId !== null ||
    row.subjectProductMode !== "inherit" ||
    row.trade !== "crafts" ||
    row.dueDate === null ||
    row.dueEndDate !== null
  )
    throw reminderChanged();
}

async function assertWardrobeWroteReminder(
  tx: DrizzleTransaction,
  actor: ActorContext,
  code: TaskShortcode,
  revision: string,
) {
  // Refreshing the garment version does not authorize Wardrobe to alter a
  // task someone has since edited. Match the last row write to a Wardrobe receipt.
  const marker = JSON.stringify({ code, revision });
  const [receipt] = await tx
    .select({ requestId: wardrobeWriteReceipt.requestId })
    .from(wardrobeWriteReceipt)
    .where(
      and(
        eq(wardrobeWriteReceipt.userId, actor.userId),
        sql`(
          (${wardrobeWriteReceipt.inverse}->'reminder') @> ${marker}::jsonb
          OR (${wardrobeWriteReceipt.result}->'reminderRevision') @> ${marker}::jsonb
        )`,
      ),
    )
    .limit(1);
  if (!receipt) throw reminderChanged();
}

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
  member: Member,
  inventoryId: InventoryId,
  title: string,
  previous: Reminder,
  dueDate: string | null,
): Promise<{ reminder: Reminder; inverse: ReminderInverse | null }> {
  if (previous?.dueDate === null)
    await assertNoUndatedWardrobeReminders(tx, [inventoryId]);
  if ((previous?.dueDate ?? null) === dueDate)
    return { reminder: previous, inverse: null };

  let code: TaskShortcode;
  if (previous) {
    code = previous.id;
    const row = await reminderRow(tx, code);
    if (row.task.deletedAt || row.task.dueDate !== previous.dueDate)
      throw wardrobeStale();
    assertSimpleWardrobeReminder(row.task, member.id);
    await assertWardrobeWroteReminder(tx, actor, code, row.revision);
    await assertReminderUnlinked(tx, row.task.id, inventoryId);
    if (dueDate === null) {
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
        assigneeId: member.shortcode,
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
  memberId: LedgerPartyId,
  inventoryId: InventoryId,
  inverse: ReminderInverse,
) {
  const code = parseShortcodeFor("task", inverse.code);
  const row = await reminderRow(tx, code);
  if (row.revision !== inverse.revision) throw wardrobeStale();
  assertSimpleWardrobeReminder(row.task, memberId);
  await assertReminderUnlinked(tx, row.task.id, inventoryId);
  if (inverse.beforeDate === null) {
    await deleteTasks(db, [code], actor);
    return null;
  }
  if (row.task.deletedAt) {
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
  return { code, revision: (await reminderRow(tx, code)).revision };
}
