import type { ActorContext } from "@cubby/schemas/context";
import {
  type TaskBulkReorderInput,
  taskFiltersSchema,
} from "@cubby/schemas/project";
import type { RawTaskOut } from "@cubby/schemas/work-raw-read";
import { asc, desc, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { batchUpdateWithCaseWhen } from "~/server/db/helpers/crud";
import { task } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import { moveTask, readTasksByIds } from "./crud";
import { taskScaffold } from "./lookup";

/** The space left between two neighbors, so a later drop fits between them. */
const GAP = 1024;

type Position = NonNullable<TaskBulkReorderInput["position"]>;

/** The rows of one board column: a project column holds that project alone. */
const columnWhere = (db: Database, group: Position["group"]) =>
  taskScaffold.prepareWhere(
    db,
    taskFiltersSchema.parse({
      topLevelOnly: true,
      ...(group.projectId !== undefined && { includeSubProjects: false }),
      ...Object.fromEntries(
        Object.entries(group).map(([key, value]) =>
          value === null ? [`${key}PresenceFilter`, "none"] : [key, [value]],
        ),
      ),
    }),
  );

/** A rank between two neighbors, or null when they leave no room. */
function rankBetween(left: number | null, right: number | null) {
  const rank =
    left === null
      ? (right ?? 2 * GAP) - GAP
      : right === null
        ? left + GAP
        : left + (right - left) / 2;
  return (left === null || rank > left) && (right === null || rank < right)
    ? rank
    : null;
}

/** Ranks are not audited: placing one card can renumber its whole column. */
export const reorderTasks = async (
  db: Database,
  { ranks, move, position }: TaskBulkReorderInput,
  actor: ActorContext,
): Promise<RawTaskOut[]> => {
  const where = position && (await columnWhere(db, position.group));
  const touched = await withTransaction(db, async (tx) => {
    const rankedIds = await resolveAllOrThrow(
      tx,
      "task",
      ranks.map(({ id }) => id),
    );
    await batchUpdateWithCaseWhen(
      tx,
      task,
      rankedIds.map((id, index) => ({
        id,
        sortOrder: ranks[index]!.sortOrder,
      })),
    );
    const { status, projectId, trade } = move?.patch ?? {};
    let movedId: (typeof rankedIds)[number] | null = null;
    if (
      move &&
      [status, projectId, trade].some((value) => value !== undefined)
    ) {
      await moveTask(tx, move.id, { status, projectId, trade }, actor);
      movedId = await resolveOrThrow(tx, "task", move.id);
    }
    if (!position)
      return movedId ? [...new Set([...rankedIds, movedId])] : rankedIds;

    const placed = await resolveOrThrow(tx, "task", position.id);
    const column = await tx
      .select({
        id: task.id,
        shortcode: task.shortcode,
        sortOrder: task.sortOrder,
      })
      .from(task)
      .where(where)
      .orderBy(
        sql`${task.sortOrder} ASC NULLS LAST`,
        desc(task.createdAt),
        asc(task.shortcode),
      );
    const others = column.filter(({ id }) => id !== placed);
    const anchor = position.before ?? position.after;
    const anchorAt = anchor
      ? others.findIndex(({ shortcode }) => shortcode === anchor)
      : 0;
    if (others.length === column.length || anchorAt < 0)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "That place is outside the destination group.",
      );
    const at = anchorAt + (!position.before && position.after ? 1 : 0);
    const left = others[at - 1];
    // An unranked neighbor above leaves nothing to rank against.
    const rank =
      left && left.sortOrder === null
        ? null
        : rankBetween(left?.sortOrder ?? null, others[at]?.sortOrder ?? null);
    await batchUpdateWithCaseWhen(
      tx,
      task,
      rank === null
        ? others
            .toSpliced(at, 0, { id: placed, shortcode: "", sortOrder: null })
            .map(({ id }, index) => ({ id, sortOrder: (index + 1) * GAP }))
        : [{ id: placed, sortOrder: rank }],
      { touchUpdatedAt: false },
    );
    // Only the moved card counts as changed; the done column sorts by that date.
    await tx
      .update(task)
      .set({ updatedAt: new Date() })
      .where(sql`${task.id} = ${placed}`);
    return [...new Set([...rankedIds, ...(movedId ? [movedId] : []), placed])];
  });
  return readTasksByIds(db, touched);
};
