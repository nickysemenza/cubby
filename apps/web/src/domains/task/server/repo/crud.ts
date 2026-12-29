import type { ActorContext } from "@cubby/schemas/context";
import { dateRangeFromDates } from "@cubby/schemas/date-range";
import {
  type TaskCreateInput,
  type TaskUpdateInput,
} from "@cubby/schemas/entities/task";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type {
  ProductId,
  ProductShortcode,
  ProjectId,
  ProjectShortcode,
  TaskId,
  TaskShortcode,
} from "@cubby/schemas/identifiers";
import type { TaskBulkReorderInput } from "@cubby/schemas/project";
import { taskFiltersSchema } from "@cubby/schemas/project";
import type { Trade } from "@cubby/schemas/task-fields";
import { rawTaskOut, type RawTaskOut } from "@cubby/schemas/work-raw-read";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import { validateLiveEffectiveTrades } from "~/domains/expense/server/repo/inheritance-validation";
import { syncEntityImages } from "~/domains/image/server/repo/entity-image-sync";
import { resolveMemberAssignee } from "~/domains/ledger-party/server/repo/ledger-party-reference";
import { type ListReadRow } from "~/entity/model/list-read-fields";
import { householdLocalDate } from "~/lib/household-date";
import { holdFieldsValues } from "~/server/ai/fields/repo/field-decisions";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import {
  boundTransaction,
  databaseForTransaction,
  withTransaction,
  withTransactionOn,
} from "~/server/db/helpers/core";
import {
  associateUploadedImages,
  batchUpdateWithCaseWhen,
  galleryBinding,
  updateLiveAndReturn,
} from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { product, task } from "~/server/db/schema";
import { createEntityReader } from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import {
  type AuditEntryInput,
  computeChanges,
  diffUnorderedIdSet,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { replaceDependencyEdges } from "~/server/generic/entity-links/repo/dependency-edges";
import { selectListReadFields } from "~/server/generic/list/repo/list-read-schema";
/**
 * Task CRUD operations.
 *
 * Mirrors project/crud.ts's shape: the read path goes through
 * `createEntityReader`, the write path is hand-rolled so `update` can manage
 * the `blockedByIds` replacement set (delete-then-insert `taskDependency`
 * rows) inside the same transaction as the column update.
 */
import { policyDelete } from "~/server/generic/removal/repo/dispositions";
import {
  resolveAllOrThrow,
  resolveAllPresent,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { taskScaffold } from "./lookup";
import { taskDependencyIds } from "./task-relations";

type TaskUpdateAuditEntry = Exclude<AuditEntryInput, { action: "delete" }>;
type TaskUpdateChanges = NonNullable<TaskUpdateAuditEntry["changes"]>;

type TaskUpdateData = TaskUpdateInput["data"];

/** See MealMutationHooks: CalDAV compares a stale projection while this update
 * owns the canonical Task row lock. */
export type TaskMutationHooks = {
  beforeUpdate?: (tx: DrizzleTransaction, id: TaskId) => Promise<void>;
};

/**
 * One-level subtask validation, shared by create/update:
 *   - the chosen parent must exist and be live (TASK_NOT_FOUND otherwise)
 *   - the chosen parent must not itself be a subtask (TASK_PARENT_IS_SUBTASK)
 * Returns the parent's row (id/projectId/parentTaskId) so createTask can
 * inherit `projectId`.
 */
async function validateParentTask(
  tx: DrizzleTransaction,
  parentId: TaskId,
): Promise<{
  id: TaskId;
  parentTaskId: TaskId | null;
}> {
  const [parent] = await tx
    .select({ id: task.id, parentTaskId: task.parentTaskId })
    .from(task)
    .where(and(eq(task.id, parentId), notDeleted(task)))
    .limit(1);
  if (!parent) {
    throw createAppError("TASK_NOT_FOUND", `Parent task ${parentId} not found`);
  }
  if (parent.parentTaskId) {
    throw createAppError(
      "TASK_PARENT_IS_SUBTASK",
      `Task ${parentId} is itself a subtask — only one level of subtasks is supported.`,
    );
  }
  return parent;
}

/** A task is never persisted without a resolvable effective trade. */
async function assertEffectiveTaskTrade(
  tx: DrizzleTransaction,
  id: TaskId,
): Promise<void> {
  const [row] = await tx
    .select({ trade: effectiveFieldSql<string | null>("task", "trade") })
    .from(task)
    .where(and(eq(task.id, id), notDeleted(task)));
  if (row?.trade == null) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Task needs a trade or an inherited trade source.",
    );
  }
}

const taskEffectiveValues = async (tx: DrizzleTransaction, id: TaskId) => {
  const [row] = await tx
    .select({
      assigneeId: effectiveFieldSql<
        import("@cubby/schemas/identifiers").LedgerPartyId | null
      >("task", "assigneeId"),
      projectId: effectiveFieldSql<ProjectId | null>("task", "projectId"),
      subjectProductId: effectiveFieldSql<ProductId | null>(
        "task",
        "subjectProductId",
      ),
      trade: effectiveFieldSql<Trade | null>("task", "trade"),
    })
    .from(task)
    .where(and(eq(task.id, id), notDeleted(task)));
  return row ?? null;
};

/** A task can only target a live product; stale picker/API ids fail clearly. */
async function assertSubjectProductLive(
  tx: DrizzleTransaction,
  id: ProductId,
): Promise<void> {
  const [subject] = await tx
    .select({ id: product.id })
    .from(product)
    .where(and(eq(product.id, id), notDeleted(product)))
    .limit(1);
  if (!subject) {
    throw createAppError("PRODUCT_NOT_FOUND", `Product ${id} not found`);
  }
}

/** Resolve a public product shortcode to the live uuid stored in the task FK. */
function resolveSubjectProductId(
  tx: DrizzleTransaction,
  shortcode: ProductShortcode,
): Promise<ProductId> {
  return resolveOrThrow(tx, "product", shortcode);
}

/** Reject giving a parent to a task that already has live subtasks of its own. */
async function assertNoLiveSubtasks(
  tx: DrizzleTransaction,
  id: TaskId,
): Promise<void> {
  const subtasks = await tx
    .select({ id: task.id })
    .from(task)
    .where(and(eq(task.parentTaskId, id), notDeleted(task)));
  if (subtasks.length > 0) {
    throw createAppError(
      "TASK_HAS_SUBTASKS",
      `Task ${id} has ${subtasks.length} subtask(s) — a task with subtasks cannot itself become a subtask.`,
    );
  }
}

// Built per read: `./lookup` reaches this module back through project
// attention, so `taskScaffold` may not exist yet while this one loads.
const taskReader = () =>
  createEntityReader({
    entity: "task",
    scaffold: taskScaffold,
    output: rawTaskOut,
  });

const readTaskById = (db: Database, id: TaskId): Promise<RawTaskOut> =>
  taskReader().getByID(db, id);

/** One live Task by public code, or null. */
export const readTask = (db: Database, shortcode: string) =>
  taskReader().getByShortcode(db, shortcode);

/**
 * Batch by-id read for bulk-write results (`reorderTasks`) and
 * `project/create-from-tasks.ts`'s promotion read-back: one scaffold read
 * instead of N record reads.
 */
export const readTasksByIds = async (
  db: Database,
  ids: TaskId[],
): Promise<RawTaskOut[]> =>
  (await taskScaffold.getByIds(db, ids)).data.map((row) =>
    rawTaskOut.parse(row),
  );

/** Auto-stamp today's household date when creating a done task without an explicit date. */
export function resolveCreatedCompletedOn(
  status: TaskCreateInput["status"],
  completedOn: TaskCreateInput["completedOn"],
  today: string = householdLocalDate(),
): string | null | undefined {
  if (completedOn !== undefined) return completedOn;
  if (status === "done") return today;
  return undefined;
}

/**
 * Resolve `completedOn` on update:
 * - An explicit `completedOn` (date or `null`) always wins.
 * - Transitioning into `done` without an explicit date stamps `today`, never
 *   silently retaining a stale earlier date from before a reopen.
 * - Reopening away from `done` preserves any prior `completedOn` unless
 *   explicitly cleared.
 */
export function resolveUpdatedCompletedOn(
  nextStatus: TaskUpdateData["status"],
  explicitCompletedOn: TaskUpdateData["completedOn"],
  before: Pick<TaskStoredRow, "status" | "completedOn">,
  today: string = householdLocalDate(),
): string | null | undefined {
  if (explicitCompletedOn !== undefined) return explicitCompletedOn;
  if (nextStatus === "done" && before.status !== "done") return today;
  return undefined;
}

const createTaskWithOutput = async <TOutput>(
  db: Database,
  data: TaskCreateInput,
  actor: ActorContext,
  readOutput: (db: Database, row: TaskStoredRow) => Promise<TOutput>,
  transaction?: DrizzleTransaction,
): Promise<{ output: TOutput; entityId: TaskId }> => {
  const created = await withTransactionOn(transaction ?? db, async (tx) => {
    let parentTaskId: TaskId | null = null;
    if (data.parentTaskId) {
      parentTaskId = await resolveOrThrow(tx, "task", data.parentTaskId);
    }

    let projectId: ProjectId | null = null;
    if (data.projectId) {
      projectId = await resolveOrThrow(tx, "project", data.projectId);
    }
    const subjectProductId = data.subjectProductId
      ? await resolveSubjectProductId(tx, data.subjectProductId)
      : null;

    if (parentTaskId) await validateParentTask(tx, parentTaskId);
    if (subjectProductId) {
      await assertSubjectProductLive(tx, subjectProductId);
    }

    const fields = holdFieldsValues(
      "task",
      {
        name: data.name,
        assigneeId:
          data.assigneeMode === "inherit"
            ? null
            : ((await resolveMemberAssignee(tx, data.assigneeId)) ?? null),
        assigneeMode:
          data.assigneeMode ??
          (data.assigneeId === undefined ? "inherit" : "explicit"),
        status: data.status,
        completedOn: resolveCreatedCompletedOn(data.status, data.completedOn),
        projectId,
        projectMode:
          data.projectMode ??
          (data.projectId === null ? "inherit" : "explicit"),
        subjectProductId,
        subjectProductMode:
          data.subjectProductMode ??
          (data.subjectProductId === null ? "inherit" : "explicit"),
        parentTaskId,
        dueDate: data.due === undefined ? undefined : (data.due?.start ?? null),
        dueEndDate:
          data.due === undefined ? undefined : (data.due?.end ?? null),
        trade: data.trade,
      },
      "create",
    );
    const created = await insertWithShortcode(tx, "task", fields.values);
    await fields.settle(tx, actor, created);
    await assertEffectiveTaskTrade(tx, created.id);
    if (data.pendingImageIds && data.pendingImageIds.length > 0) {
      const resolvedImageIds = await resolveAllPresent(
        tx,
        "image",
        data.pendingImageIds,
      );
      await associateUploadedImages(
        tx,
        galleryBinding("task"),
        created.id,
        resolvedImageIds,
      );
    }
    await logAuditEntry(tx, actor, {
      entityKind: "task",
      entityId: created.id,
      action: "create",
    });
    return created;
  });
  return { output: await readOutput(db, created), entityId: created.id };
};

export const createTask = (
  db: Database,
  data: TaskCreateInput,
  actor: ActorContext,
) =>
  createTaskWithOutput(db, data, actor, (db, row) => readTaskById(db, row.id));

export const createTaskRead = (
  db: Database,
  data: TaskCreateInput,
  actor: ActorContext,
  fields: readonly string[],
) =>
  createTaskWithOutput(
    db,
    data,
    actor,
    (db, row) => readTaskMutationOutput(db, row, fields),
    boundTransaction(db),
  );

type TaskStoredRow = typeof task.$inferSelect;

/** RETURNING supplies summary scalars; required coverage remains authoritative. */
const readTaskMutationOutput = async (
  db: Database,
  row: TaskStoredRow,
  fields: readonly string[],
): Promise<ListReadRow> => {
  if (
    fields.some(
      (field) => field !== "id" && field !== "name" && field !== "dataQuality",
    )
  )
    return selectListReadFields(await readTaskById(db, row.id), fields);
  const dataQuality = fields.includes("dataQuality")
    ? (await loadDataQualities(db, "task", [row.id])).get(row.id)
    : undefined;
  if (fields.includes("dataQuality") && !dataQuality)
    throw new Error("Task mutation quality coverage was not loaded");
  return selectListReadFields(
    {
      id: row.shortcode,
      name: row.name,
      ...(dataQuality ? { dataQuality } : {}),
    },
    fields,
  );
};

/** An omitted scalar keeps intent; detach alone snapshots an inherited value. */
function assignmentAfterParentChange<T>(
  value: T | null | undefined,
  mode: "inherit" | "explicit" | undefined,
  previousMode: "inherit" | "explicit",
  effectiveBefore: T | null,
  detaching: boolean,
) {
  if (mode === "inherit") return { value: null, mode };
  if (value !== undefined) return { value, mode: "explicit" as const };
  if (mode === "explicit") return { value, mode };
  if (detaching && previousMode === "inherit")
    return { value: effectiveBefore, mode: "explicit" as const };
  return { value: undefined, mode: undefined };
}

async function resolveTaskParentUpdate(
  tx: DrizzleTransaction,
  id: TaskId,
  shortcode: TaskShortcode,
  parentCode: TaskUpdateData["parentTaskId"],
) {
  if (parentCode == null) return parentCode;
  if (parentCode === shortcode)
    throw createAppError("SELF_DEPENDENCY", "A task cannot be its own parent.");
  const parentId = await resolveOrThrow(tx, "task", parentCode);
  await validateParentTask(tx, parentId);
  await assertNoLiveSubtasks(tx, id);
  return parentId;
}

async function resolveTaskUpdateAssignments(
  tx: DrizzleTransaction,
  id: TaskId,
  shortcode: TaskShortcode,
  data: TaskUpdateData,
  before: TaskStoredRow,
) {
  const parentTaskId = await resolveTaskParentUpdate(
    tx,
    id,
    shortcode,
    data.parentTaskId,
  );
  const detaching = parentTaskId === null && before.parentTaskId !== null;
  const previous = detaching ? await taskEffectiveValues(tx, id) : null;
  const projectId =
    data.projectId == null
      ? data.projectId
      : await resolveOrThrow(tx, "project", data.projectId);
  const subjectProductId =
    data.subjectProductId == null
      ? data.subjectProductId
      : await resolveSubjectProductId(tx, data.subjectProductId);
  const assignee = assignmentAfterParentChange(
    data.assigneeMode === "inherit"
      ? null
      : await resolveMemberAssignee(tx, data.assigneeId),
    data.assigneeMode,
    before.assigneeMode,
    previous?.assigneeId ?? null,
    detaching,
  );
  const project = assignmentAfterParentChange(
    projectId,
    data.projectMode,
    before.projectMode,
    previous?.projectId ?? null,
    detaching,
  );
  const subject = assignmentAfterParentChange(
    subjectProductId,
    data.subjectProductMode,
    before.subjectProductMode,
    previous?.subjectProductId ?? null,
    detaching,
  );
  let trade = data.trade;
  if (trade === undefined && detaching && before.trade === null)
    trade = previous?.trade ?? null;
  return {
    parentTaskId,
    assigneeId: assignee.value,
    assigneeMode: assignee.mode,
    projectId: project.value,
    projectMode: project.mode,
    subjectProductId: subject.value,
    subjectProductMode: subject.mode,
    trade,
  };
}

const updateTaskWithOutput = async <TOutput>(
  db: Database,
  shortcode: TaskShortcode,
  data: TaskUpdateData,
  actor: ActorContext,
  hooks: TaskMutationHooks | undefined,
  readOutput: (db: Database, row: TaskStoredRow) => Promise<TOutput>,
  transaction?: DrizzleTransaction,
): Promise<{
  output: TOutput;
  entityId: TaskId;
  savedColumns: { name: string };
  detachedImageKeys: string[];
}> => {
  let detachedImageKeys: string[] = [];
  const updated = await withTransactionOn(transaction ?? db, async (tx) => {
    const id = await resolveOrThrow(tx, "task", shortcode);
    const [before] = await tx
      .select()
      .from(task)
      .where(and(eq(task.id, id), notDeleted(task)))
      .for("no key update");
    if (!before)
      throw createAppError("TASK_NOT_FOUND", `Task ${shortcode} not found`);
    await hooks?.beforeUpdate?.(tx, id);
    const beforeBlockedBy =
      data.blockedByIds !== undefined
        ? ((
            await taskDependencyIds(databaseForTransaction(tx), [id])
          ).blockedBy.get(id) ?? [])
        : undefined;
    const assignments = await resolveTaskUpdateAssignments(
      tx,
      id,
      shortcode,
      data,
      before,
    );

    // Full-replacement set: resolve every requested shortcode to a live uuid
    // up front — `replaceDependencyEdges`'s own not-found check operates on
    // the FK column, so it can't be handed a shortcode.
    let resolvedBlockedByIds: TaskId[] | undefined;
    if (data.blockedByIds !== undefined) {
      resolvedBlockedByIds = await resolveAllOrThrow(
        tx,
        "task",
        data.blockedByIds,
      );
    }

    const fields = holdFieldsValues(
      "task",
      buildPartialUpdateValues({
        name: data.name,
        status: data.status,
        completedOn: resolveUpdatedCompletedOn(
          data.status,
          data.completedOn,
          before,
        ),
        ...assignments,
        dueDate: data.due === undefined ? undefined : (data.due?.start ?? null),
        dueEndDate:
          data.due === undefined ? undefined : (data.due?.end ?? null),
        sortOrder: data.sortOrder,
      }),
    );
    const updated = await updateLiveAndReturn(tx, task, fields.values, id);
    await fields.settle(tx, actor, updated, before);
    if (
      [
        "trade",
        "parentTaskId",
        "projectId",
        "projectMode",
        "subjectProductId",
        "subjectProductMode",
      ].some((key) => key in data)
    ) {
      await assertEffectiveTaskTrade(tx, id);
      await validateLiveEffectiveTrades(tx, { kind: "task", ids: [id] });
    }
    ({ detachedImageKeys } = await syncEntityImages(
      tx,
      "task",
      galleryBinding("task"),
      id,
      data,
    ));

    if (resolvedBlockedByIds !== undefined) {
      await replaceDependencyEdges(
        tx,
        { entityTable: task, entity: "task" },
        id,
        resolvedBlockedByIds,
      );
    }

    const changes: TaskUpdateChanges = {
      ...computeChanges(
        {
          ...before,
          due: dateRangeFromDates(before.dueDate, before.dueEndDate),
        },
        {
          ...updated,
          due: dateRangeFromDates(updated.dueDate, updated.dueEndDate),
        },
        [...entityFieldModels.task.audit],
      ),
    };
    if (data.blockedByIds !== undefined) {
      const blockedByChange = diffUnorderedIdSet(
        beforeBlockedBy ?? [],
        data.blockedByIds,
      );
      if (blockedByChange) {
        changes.blockedByIds = blockedByChange;
      }
    }
    if (Object.keys(changes).length > 0) {
      await logAuditEntry(tx, actor, {
        entityKind: "task",
        entityId: id,
        action: "update",
        changes,
      });
    }
    return updated;
  });

  return {
    output: await readOutput(db, updated),
    savedColumns: { name: updated.name },
    entityId: updated.id,
    detachedImageKeys,
  };
};

const resolveLiveTaskIdsOrThrow = (
  tx: DrizzleTransaction,
  shortcodes: TaskShortcode[],
): Promise<TaskId[]> => resolveAllOrThrow(tx, "task", shortcodes);

const resolveLiveTaskProjectId = (
  tx: DrizzleTransaction,
  shortcode: ProjectShortcode,
): Promise<ProjectId> => resolveOrThrow(tx, "project", shortcode);

export const updateTask = (
  db: Database,
  shortcode: TaskShortcode,
  data: TaskUpdateData,
  actor: ActorContext,
  hooks?: TaskMutationHooks,
) =>
  updateTaskWithOutput(db, shortcode, data, actor, hooks, (db, row) =>
    readTaskById(db, row.id),
  );

export const updateTaskRead = (
  db: Database,
  shortcode: TaskShortcode,
  data: TaskUpdateData,
  actor: ActorContext,
  fields: readonly string[],
  hooks?: TaskMutationHooks,
) =>
  updateTaskWithOutput(
    db,
    shortcode,
    data,
    actor,
    hooks,
    (db, row) => readTaskMutationOutput(db, row, fields),
    boundTransaction(db),
  );

/** Rank writes are deliberately unaudited: materializing manual priority
 * touches many rows. Only the dragged card's axis change is audited, in the
 * same transaction as the rank update. */
export const reorderTasks = async (
  db: Database,
  input: TaskBulkReorderInput,
  actor: ActorContext,
): Promise<RawTaskOut[]> => {
  const { ranks, move, position } = input;
  const placementWhere = position
    ? await taskScaffold.prepareWhere(
        db,
        taskFiltersSchema.parse({
          topLevelOnly: true,
          // A board column is one effective project, not a project subtree.
          ...(position.group.projectId !== undefined && {
            includeSubProjects: false,
          }),
          ...Object.fromEntries(
            Object.entries(position.group).map(([key, value]) =>
              value === null
                ? [`${key}PresenceFilter`, "none"]
                : [key, [value]],
            ),
          ),
        }),
      )
    : undefined;

  const updatedIds = await withTransaction(db, async (tx) => {
    const rankedIds = await resolveLiveTaskIdsOrThrow(
      tx,
      ranks.map((r) => r.id),
    );
    const resolvedRanks = ranks.map((r, i) => ({
      id: rankedIds[i]!,
      sortOrder: r.sortOrder,
    }));

    let moveId: TaskId | undefined;
    let movePatchProjectId: ProjectId | null | undefined;
    if (move != null) {
      moveId = (await resolveLiveTaskIdsOrThrow(tx, [move.id]))[0];
      if (move.patch.projectId != null) {
        movePatchProjectId = await resolveLiveTaskProjectId(
          tx,
          move.patch.projectId,
        );
      } else if (move.patch.projectId === null) {
        movePatchProjectId = null;
      }
    }

    await batchUpdateWithCaseWhen(tx, task, resolvedRanks);

    if (move != null && moveId != null) {
      const hasAxisPatch =
        move.patch.status !== undefined ||
        movePatchProjectId !== undefined ||
        move.patch.trade !== undefined;
      if (hasAxisPatch) {
        const [before] = await tx
          .select()
          .from(task)
          .where(and(eq(task.id, moveId), notDeleted(task)))
          .for("no key update");
        if (!before)
          throw createAppError("TASK_NOT_FOUND", `Task ${move.id} not found`);
        const axisValues = buildPartialUpdateValues({
          status: move.patch.status,
          completedOn: resolveUpdatedCompletedOn(
            move.patch.status,
            undefined,
            before,
          ),
          projectId: movePatchProjectId,
          projectMode:
            movePatchProjectId === undefined
              ? undefined
              : ("explicit" as const),
          trade: move.patch.trade,
        });
        const fields = holdFieldsValues("task", axisValues);
        const updated = await updateLiveAndReturn(
          tx,
          task,
          fields.values,
          moveId,
        );
        await fields.settle(tx, actor, updated, before);
        await assertEffectiveTaskTrade(tx, moveId);
        if (movePatchProjectId !== undefined || move.patch.trade !== undefined)
          await validateLiveEffectiveTrades(tx, {
            kind: "task",
            ids: [moveId],
          });
        const changes = computeChanges(before, updated, [
          "status",
          "completedOn",
          "projectId",
          "projectMode",
          "trade",
        ]);
        if (changes) {
          await logAuditEntry(tx, actor, {
            entityKind: "task",
            entityId: moveId,
            action: "update",
            changes,
          });
        }
      }
    }

    if (position) {
      const placedId = (await resolveLiveTaskIdsOrThrow(tx, [position.id]))[0]!;
      const group = await tx
        .select({
          id: task.id,
          shortcode: task.shortcode,
          sortOrder: task.sortOrder,
        })
        .from(task)
        .where(placementWhere)
        .orderBy(
          sql`${task.sortOrder} ASC NULLS LAST`,
          desc(task.createdAt),
          asc(task.shortcode),
        );
      if (!group.some((row) => row.id === placedId)) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Placed task is outside the destination group",
        );
      }
      const ordered = group.filter((row) => row.id !== placedId);
      const anchor = position.before ?? position.after;
      const anchorIndex = anchor
        ? ordered.findIndex((row) => row.shortcode === anchor)
        : 0;
      if (anchorIndex < 0)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Task placement anchor ${anchor} is outside the destination group`,
        );
      const index = anchorIndex + (!position.before && position.after ? 1 : 0);
      const left = index > 0 ? ordered[index - 1]!.sortOrder : null;
      const right = index < ordered.length ? ordered[index]!.sortOrder : null;
      const candidate =
        left !== null && right !== null
          ? left + (right - left) / 2
          : left !== null
            ? left + 1024
            : right !== null
              ? right - 1024
              : index === 0
                ? 1024
                : null;
      const sparse =
        candidate !== null &&
        Number.isFinite(candidate) &&
        (left === null || candidate > left) &&
        (right === null || candidate < right);
      if (sparse) {
        await batchUpdateWithCaseWhen(
          tx,
          task,
          [{ id: placedId, sortOrder: candidate }],
          { touchUpdatedAt: false },
        );
      } else {
        // Rebalance the complete thin group, retaining every unseen row's relative position
        // and timestamps (Done caps are ordered by updatedAt, not storage maintenance).
        ordered.splice(
          index,
          0,
          group.find((row) => row.id === placedId)!,
        );
        await batchUpdateWithCaseWhen(
          tx,
          task,
          ordered.map((row, index) => ({
            id: row.id,
            sortOrder: (index + 1) * 1024,
          })),
          { touchUpdatedAt: false },
        );
      }
      await updateLiveAndReturn(tx, task, { updatedAt: new Date() }, placedId);
      return [...new Set([...resolvedRanks.map((row) => row.id), placedId])];
    }
    return resolvedRanks.map((r) => r.id);
  });

  return readTasksByIds(db, updatedIds);
};

/** Either a checked-out transaction or a plain client — reads work the same on both. */
type TaskQueryClient = DrizzleClient | DrizzleTransaction;

/**
 * Live subtasks of `ids`, carrying both `id` and `parentTaskId` for
 * `deleteTasks`' one-level cascade expansion.
 */
const liveSubtasks = (dbc: TaskQueryClient, ids: TaskId[]) =>
  dbc
    .select({
      id: task.id,
      shortcode: task.shortcode,
      parentTaskId: task.parentTaskId,
    })
    .from(task)
    .where(and(inArray(task.parentTaskId, ids), notDeleted(task)));

/**
 * Soft-delete tasks. One-level cascade: a deleted task's live subtasks have
 * no independent existence (they're checklist items represented via their
 * parent), so they join the removal set and get every disposition too.
 */
export const deleteTasks = policyDelete("task");

export const expandTaskRemoval = async (
  tx: DrizzleTransaction,
  ids: TaskId[],
): Promise<TaskId[]> => [
  ...new Set([
    ...ids,
    ...(await liveSubtasks(tx, ids)).map((subtask) => subtask.id),
  ]),
];
