import type { ActorContext } from "@cubby/schemas/context";
import type { ProjectId, ProjectShortcode } from "@cubby/schemas/identifiers";
import { expenseFiltersSchema } from "@cubby/schemas/project";
import {
  projectReportEstimate,
  projectReportOutline,
  type ProjectReportCell,
  type ProjectReportDraftKind,
  type ProjectReportOut,
  type ProjectReportOutline,
  type SaveProjectReportDraftInput,
} from "@cubby/schemas/project-report";
import { and, desc, eq, max } from "drizzle-orm";
import type { z } from "zod";

import { expenseShareLines } from "~/domains/expense/server/repo/analytics";
import { getImagesByProjectIds } from "~/domains/image/server/repo/image";
import { foldProjectReport } from "~/domains/project/server/repo/report-fold";
import {
  collectDescendantIds,
  loadProjectTree,
} from "~/domains/project/server/repo/subtree";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { project, projectReportDraft } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const draftsOf = (projectId: ProjectId, kind: ProjectReportDraftKind) =>
  and(
    eq(projectReportDraft.projectId, projectId),
    eq(projectReportDraft.kind, kind),
  );

async function currentDraft<Content extends z.ZodTypeAny>(
  db: Database | DrizzleTransaction,
  projectId: ProjectId,
  kind: ProjectReportDraftKind,
  schema: Content,
): Promise<{
  revision: number;
  savedAt: string;
  /** Null when an older Cubby wrote content this schema no longer accepts. */
  content: z.output<Content> | null;
} | null> {
  const [row] = await unwrapDb(db)
    .select()
    .from(projectReportDraft)
    .where(and(draftsOf(projectId, kind), notDeleted(projectReportDraft)))
    .orderBy(desc(projectReportDraft.revision))
    .limit(1);
  if (!row) return null;
  return {
    revision: row.revision,
    savedAt: row.createdAt.toISOString(),
    content: schema.safeParse(row.content).data ?? null,
  };
}

const readable = <Content>(
  draft: { revision: number; savedAt: string; content: Content | null } | null,
) => (draft?.content != null ? { ...draft, content: draft.content } : null);

/** The expense shares a project's report folds from, sub-projects included. */
export const projectReportCells = (
  db: Database,
  projectId: ProjectShortcode,
): Promise<ProjectReportCell[]> =>
  expenseShareLines(
    db,
    expenseFiltersSchema.parse({ projectId, includeSubProjects: true }),
  );

export async function readProjectReport(
  db: Database,
  projectCode: ProjectShortcode,
  loadedCells?: readonly ProjectReportCell[],
): Promise<ProjectReportOut> {
  const id = await resolveOrThrow(db, "project", projectCode);
  const [cells, outline, estimate] = await Promise.all([
    loadedCells ?? projectReportCells(db, projectCode),
    currentDraft(db, id, "outline", projectReportOutline),
    currentDraft(db, id, "estimate", projectReportEstimate),
  ]);
  return {
    projectId: projectCode,
    ...foldProjectReport(
      cells,
      outline?.content ?? null,
      estimate?.content ?? null,
    ),
    outline: readable(outline),
    estimate: readable(estimate),
    unreadable: [
      ...(outline && !outline.content
        ? [{ kind: "outline" as const, revision: outline.revision }]
        : []),
      ...(estimate && !estimate.content
        ? [{ kind: "estimate" as const, revision: estimate.revision }]
        : []),
    ],
  };
}

const outlineImageIds = ({ phases, photos }: ProjectReportOutline) => [
  ...phases.flatMap((phase) => phase.imageIds),
  ...Object.values(photos).flatMap((id) => (id ? [id] : [])),
];

/** Every image attached to a project or its sub-projects. */
export async function projectReportImages(db: Database, projectId: ProjectId) {
  const tree = await loadProjectTree(db);
  const images = await getImagesByProjectIds(db, [
    projectId,
    ...collectDescendantIds(tree.childrenByParent, projectId),
  ]);
  return Object.values(images).flat();
}

/** An outline shows only photos attached to the project or its sub-projects. */
async function assertProjectImages(
  db: Database,
  projectId: ProjectId,
  outline: ProjectReportOutline,
) {
  const wanted = outlineImageIds(outline);
  if (wanted.length === 0) return;
  const attached = new Set<string>(
    (await projectReportImages(db, projectId)).map((image) => image.id),
  );
  const missing = [...new Set(wanted.filter((id) => !attached.has(id)))];
  if (missing.length > 0)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Attach these images to the project first: ${missing.join(", ")}.`,
    );
}

/** An estimate line names a phase only when the current outline has it. */
async function assertKnownPhases(
  db: Database,
  projectId: ProjectId,
  phaseKeys: readonly (string | null)[],
) {
  const named = new Set(phaseKeys.flatMap((key) => (key ? [key] : [])));
  if (named.size === 0) return;
  const outline = await currentDraft(
    db,
    projectId,
    "outline",
    projectReportOutline,
  );
  for (const phase of outline?.content?.phases ?? []) named.delete(phase.key);
  if (named.size > 0)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `The saved outline has no phase named ${[...named].join(", ")}.`,
    );
}

/** Lock the project row, so two writers cannot take the same next revision. */
async function lockCurrentRevision(
  tx: DrizzleTransaction,
  projectId: ProjectId,
  kind: ProjectReportDraftKind,
  expected: number | null,
) {
  const [live] = await tx
    .select({ id: project.id })
    .from(project)
    .where(and(eq(project.id, projectId), notDeleted(project)))
    .for("update");
  if (!live)
    throw createAppError("PROJECT_NOT_FOUND", "This project was deleted.");
  const [row] = await tx
    .select({ revision: max(projectReportDraft.revision) })
    .from(projectReportDraft)
    .where(and(draftsOf(projectId, kind), notDeleted(projectReportDraft)));
  const current = row?.revision ?? null;
  if (current !== expected)
    throw createAppError(
      "PROJECT_REPORT_DRAFT_STALE",
      current === null
        ? `No ${kind} is saved. Read the report again.`
        : `The saved ${kind} is now revision ${current}. Read the report again.`,
    );
}

const auditRevision = (
  tx: DrizzleTransaction,
  actor: ActorContext,
  projectId: ProjectId,
  kind: ProjectReportDraftKind,
  from: number | null,
  to: number | null,
) =>
  logAuditEntry(tx, actor, {
    entityKind: "project",
    entityId: projectId,
    action: "update",
    changes: {
      [kind === "outline" ? "reportOutline" : "reportEstimate"]: { from, to },
    },
  });

export async function saveProjectReportDraft(
  db: Database,
  input: SaveProjectReportDraftInput,
  actor: ActorContext,
) {
  const projectId = await resolveOrThrow(db, "project", input.projectId);
  return withTransaction(db, async (tx) => {
    const transactionDb = databaseForTransaction(tx);
    await lockCurrentRevision(
      tx,
      projectId,
      input.kind,
      input.replacesRevision,
    );
    // Checked under the lock, so another writer cannot remove what it names.
    if (input.kind === "outline")
      await assertProjectImages(transactionDb, projectId, input.content);
    else
      await assertKnownPhases(
        transactionDb,
        projectId,
        input.content.lines.map((line) => line.phaseKey),
      );
    // Undone revisions keep their numbers, so the next one counts past them.
    const [last] = await tx
      .select({ revision: max(projectReportDraft.revision) })
      .from(projectReportDraft)
      .where(draftsOf(projectId, input.kind));
    const revision = (last?.revision ?? 0) + 1;
    await tx.insert(projectReportDraft).values({
      projectId,
      kind: input.kind,
      revision,
      content: input.content,
    });
    await auditRevision(
      tx,
      actor,
      projectId,
      input.kind,
      input.replacesRevision,
      revision,
    );
    return { projectId: input.projectId, kind: input.kind, revision };
  });
}

export async function undoProjectReportDraft(
  db: Database,
  input: {
    projectId: ProjectShortcode;
    kind: ProjectReportDraftKind;
    revision: number;
  },
  actor: ActorContext,
) {
  const projectId = await resolveOrThrow(db, "project", input.projectId);
  return withTransaction(db, async (tx) => {
    await lockCurrentRevision(tx, projectId, input.kind, input.revision);
    await tx
      .update(projectReportDraft)
      .set({ deletedAt: new Date() })
      .where(
        and(
          draftsOf(projectId, input.kind),
          eq(projectReportDraft.revision, input.revision),
        ),
      );
    const [previous] = await tx
      .select({ revision: max(projectReportDraft.revision) })
      .from(projectReportDraft)
      .where(
        and(draftsOf(projectId, input.kind), notDeleted(projectReportDraft)),
      );
    const revision = previous?.revision ?? null;
    await auditRevision(
      tx,
      actor,
      projectId,
      input.kind,
      input.revision,
      revision,
    );
    return { projectId: input.projectId, kind: input.kind, revision };
  });
}
