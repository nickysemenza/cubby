/**
 * Inbox → project promotion: create a new project and move the given tasks
 * onto it in one transaction — see `createProjectFromTasksInput` and
 * `project.createFromTasks`. The operation serializes these private repository results.
 * Neither side persists if the other fails (plain `withTransaction` rollback).
 *
 * Deliberately does NOT call `createProject` (which starts its own top-level
 * `withTransaction`) — the create + move happen inline against the same `tx`.
 */
import type { ActorContext } from "@cubby/schemas/context";
import { projectCreateInput } from "@cubby/schemas/entities/project";
import type { ProjectId, TaskId } from "@cubby/schemas/identifiers";
import type { CreateProjectFromTasksInput } from "@cubby/schemas/project";
import type { RawProjectOut, RawTaskOut } from "@cubby/schemas/work-raw-read";
import { and, inArray } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { holdFieldsValues } from "~/server/ai/fields/repo/field-decisions";
import type { Database } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { task } from "~/server/db/schema";
import { setProjectExternalUrls } from "~/server/domains/project/repo/external-links";
import { readTasksByIds } from "~/server/domains/task/repo/crud";
import { normalizeRecordEmoji } from "~/server/entity-kernel/repo/entity-emoji";
import {
  type AuditEntryInput,
  computeChanges,
  logAuditEntries,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { readProjectById } from "./crud";

export async function createProjectFromTasks(
  db: Database,
  input: CreateProjectFromTasksInput,
  actor: ActorContext,
): Promise<{
  output: { project: RawProjectOut; tasks: RawTaskOut[] };
  projectEntityId: ProjectId;
  taskEntityIds: TaskId[];
}> {
  // Resolved live-only up front — the same "resolving IS the liveness check"
  // pattern as `createProject`.
  const taskIdsUuid = await resolveAllOrThrow(db, "task", input.taskIds);
  const projectInput = projectCreateInput.parse(
    normalizeRecordEmoji("project", input.project),
  );

  const { projectId, taskIds } = await withTransaction(db, async (tx) => {
    let parentProjectId: ProjectId | null = null;
    if (projectInput.parentProjectId) {
      parentProjectId = await resolveOrThrow(
        tx,
        "project",
        projectInput.parentProjectId,
      );
    }

    const fields = holdFieldsValues(
      "project",
      {
        name: projectInput.name,
        status: projectInput.status,
        kind: projectInput.kind,
        locations: projectInput.locations,
        locationsMode:
          projectInput.locationsMode ??
          (projectInput.locations.length ? "explicit" : "inherit"),
        defaultTrade: projectInput.defaultTrade,
        costEstimate: projectInput.costEstimate,
        parentProjectId,
        startDate: projectInput.dates?.start ?? null,
        endDate: projectInput.dates?.end ?? null,
        emoji: projectInput.emoji ?? null,
        notes: projectInput.notes,
        portfolioUrl: projectInput.portfolioUrl,
      },
      "create",
    );
    const created = await insertWithShortcode(tx, "project", fields.values);
    await fields.settle(tx, actor, created);
    await setProjectExternalUrls(tx, created.id, {
      googleDriveFolderUrl: projectInput.googleDriveFolderUrl,
    });
    await logAuditEntry(tx, actor, {
      entityKind: "project",
      entityId: created.id,
      action: "create",
    });

    const before = await getRelationalDb(tx).query.task.findMany({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(inArray(task.id, taskIdsUuid), notDeleted(task)),
          ),
      },
      columns: { id: true, projectId: true },
    });

    if (before.length > 0) {
      await tx
        .update(task)
        .set({ projectId: created.id, projectMode: "explicit" })
        .where(and(inArray(task.id, taskIdsUuid), notDeleted(task)));

      const auditEntries: AuditEntryInput[] = [];
      for (const row of before) {
        const changes = computeChanges(
          row,
          { id: row.id, projectId: created.id },
          ["projectId"],
        );
        if (changes) {
          auditEntries.push({
            entityKind: "task",
            entityId: row.id,
            action: "update",
            changes,
          });
        }
      }
      await logAuditEntries(tx, actor, auditEntries);
    }

    return { projectId: created.id, taskIds: before.map((row) => row.id) };
  });

  const [projectOut, tasks] = await Promise.all([
    readProjectById(db, projectId),
    readTasksByIds(db, taskIds),
  ]);

  return {
    output: { project: projectOut, tasks },
    projectEntityId: projectId,
    taskEntityIds: taskIds,
  };
}
