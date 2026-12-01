/**
 * `entity_read.list_actionable` — the computed "what can I actually do" read.
 *
 * A live (non-deleted), non-`done` task is blocked when ANY of:
 *   (a) its own status is `blocked` (manual flag)                — kind "manual"
 *   (b) it has an open `taskDependency` edge to a live, non-done
 *       blocker task                                             — kind "task"
 *   (c) its `projectId`, or ANY live ancestor of that project
 *       (walking `parentProjectId` up, arbitrary depth), has an
 *       open `projectDependency` edge to a live, non-done blocker
 *       project                                                  — kind "project"
 *
 * (c) only considers an ancestor's OWN blocked-by edges while that ancestor
 * is itself live and non-done — a `done` intermediate ancestor doesn't
 * propagate its edges (a finished phase can't still be "blocking" its own
 * sub-projects), but the walk continues past it to check further-up
 * ancestors. Reuses `projectsById` (live, non-done) as the membership test
 * for "does this candidate project's own edges count", and the parent map
 * for walking the hierarchy.
 *
 * Actionable = live, status in {not_started, in_progress, later}, zero
 * blocked reasons — partitioned into `next` (not_started/in_progress) and
 * `later` (later) rather than one array with an `isLater` flag, since
 * Next/Later render as distinct UI sections. Every blocked reason
 * (task/project kind) carries a transitive "why" chain: starting at the
 * nearest blocker, follow the FIRST open edge at each hop (one
 * representative path, not all paths), switching from task nodes to project
 * nodes when a task's own blockage comes from its project's (or an ancestor
 * project's) edge — the chain itself never includes the ancestor hops, only
 * the blocker side. Depth-capped and cycle-guarded (cross-pair cycles are
 * possible even though a single entity can't be blocked by itself — see
 * `replaceDependencyEdges`'s SELF_DEPENDENCY guard).
 *
 * Ordering: `next` sorts overdue-first (effective due date `dueEndDate ??
 * dueDate` before today), then effective due date ascending (nulls last),
 * then `in_progress` before `not_started`, then name ascending. `later`
 * sorts by due date ascending (nulls last, using the plain `dueDate` — a
 * someday item's range is less meaningful than a committed task's), then
 * `updatedAt` descending. `blocked` sorts by effective due date ascending
 * (nulls last), then name ascending.
 *
 * The graph reads follow outgoing live blocker edges from the matching
 * tasks and their effective projects. The full Task read hydrates only
 * matches for presentation.
 *
 * Subtask rows (`parentTaskId` set) are excluded from both `actionable` and
 * `blocked` — a checklist item is represented via its parent, not
 * independently. A why-chain can walk through one if an edge points at it.
 */
import {
  type ProjectId,
  parseEntityId,
  type TaskId,
} from "@cubby/schemas/identifiers";
import {
  type BlockedReason,
  projectStatusSchema,
  type ProjectStatus,
  type TaskFilters,
  taskStatusSchema,
  type TaskStatus,
} from "@cubby/schemas/project";
import {
  type RawActionableTaskOut,
  type RawActionableTasksOut,
  type RawBlockedTaskOut,
  rawTaskOut,
} from "@cubby/schemas/work-raw-read";
import { inArray, sql } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import { effectiveTaskDueDate } from "~/lib/task-dates";
import type { Database } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityLink, project, task } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import { listAll } from "~/server/generic/list/repo/list-all";

import { taskScaffold } from "./lookup";

/** The subset of a live, non-done task's fields the chain walk needs. */
type OpenTaskNode = {
  id: TaskId;
  shortcode: string;
  name: string;
  status: TaskStatus;
  projectId: ProjectId | null;
  parentTaskId: TaskId | null;
  blockers: TaskId[];
};

/** The subset of a live, non-done project's fields the chain walk needs. */
type OpenProjectNode = {
  id: ProjectId;
  shortcode: string;
  name: string;
  status: ProjectStatus;
  parentProjectId: ProjectId | null;
  blockers: ProjectId[];
};

type ChainNode = BlockedReason["chain"][number];

const doneTask = sqlEnumConstant(taskStatusSchema, taskStatusSchema.enum.done);
const doneProject = sqlEnumConstant(
  projectStatusSchema,
  projectStatusSchema.enum.done,
);
const MAX_CHAIN_DEPTH = 10;
/** Defensive cap on the ancestor walk — mirrors project/subtree.ts's
 * `MAX_PROJECT_TREE_DEPTH`. A well-formed tree (cycles rejected at
 * create/update time — see repo/project/crud.ts) never gets close to it. */
const MAX_ANCESTOR_DEPTH = 100;

/**
 * `startId`'s live ancestor project ids, walking `parentProjectId` up
 * (nearest first), depth-capped and cycle-guarded via a visited set. Does
 * NOT filter by done/non-done — the caller checks that against `projectsById`
 * per candidate (see the module doc comment on why a done ancestor doesn't
 * propagate its edges but the walk still continues past it).
 */
function ancestorProjectIds(
  startId: ProjectId,
  parentProjectById: Map<ProjectId, ProjectId | null>,
): ProjectId[] {
  const out: ProjectId[] = [];
  const visited = new Set<ProjectId>([startId]);
  let currentId = parentProjectById.get(startId) ?? null;
  let hops = 0;
  while (currentId && hops < MAX_ANCESTOR_DEPTH) {
    if (visited.has(currentId)) break;
    visited.add(currentId);
    out.push(currentId);
    currentId = parentProjectById.get(currentId) ?? null;
    hops++;
  }
  return out;
}

/**
 * Walk one representative path from `startId` (the nearest blocker),
 * following the first open edge at each hop: task → task via
 * task dependencies, falling back to task → project via the task's effective
 * project once no further task edge is open, and project → project via
 * project dependencies. Cycle-guarded with a
 * `type:id` visited set seeded with the entity the reason belongs to (so the
 * chain never loops back to the task/project it's explaining), depth-capped
 * at {@link MAX_CHAIN_DEPTH}.
 */
function buildChain(
  startId: string,
  startType: "task" | "project",
  seedVisitedKey: string,
  tasksById: Map<TaskId, OpenTaskNode>,
  projectsById: Map<ProjectId, OpenProjectNode>,
): ChainNode[] {
  const chain: ChainNode[] = [];
  const visited = new Set<string>([seedVisitedKey]);
  let currentId = startId;
  let currentType: "task" | "project" = startType;

  for (let hop = 0; hop < MAX_CHAIN_DEPTH; hop++) {
    const key = `${currentType}:${currentId}`;
    if (visited.has(key)) break;
    visited.add(key);

    if (currentType === "task") {
      const t = tasksById.get(parseEntityId("task", currentId));
      if (!t) break;
      chain.push({
        id: t.shortcode,
        name: t.name,
        status: t.status,
        type: "task",
      });

      const nextTask = t.blockers[0];
      if (nextTask) {
        currentId = nextTask;
        currentType = "task";
        continue;
      }

      const ownProject = t.projectId
        ? projectsById.get(t.projectId)
        : undefined;
      const nextProject = ownProject?.blockers[0];
      if (nextProject) {
        currentId = nextProject;
        currentType = "project";
        continue;
      }
      break;
    }

    const p = projectsById.get(parseEntityId("project", currentId));
    if (!p) break;
    chain.push({
      id: p.shortcode,
      name: p.name,
      status: p.status,
      type: "project",
    });

    const nextProject = p.blockers[0];
    if (!nextProject) break;
    currentId = nextProject;
    currentType = "project";
  }

  return chain;
}

/**
 * `next` order: overdue (effective due date before `today`) first, then
 * effective due date ascending (nulls last), then `in_progress` before
 * `not_started`, then name ascending.
 */
function compareNext(
  a: RawActionableTaskOut,
  b: RawActionableTaskOut,
  today: string,
): number {
  const aDue = effectiveTaskDueDate(a);
  const bDue = effectiveTaskDueDate(b);
  const aOverdue = aDue != null && aDue < today;
  const bOverdue = bDue != null && bDue < today;
  if (aOverdue !== bOverdue) return aOverdue ? -1 : 1;
  if (aDue !== bDue) {
    if (aDue == null) return 1;
    if (bDue == null) return -1;
    return aDue.localeCompare(bDue);
  }
  if (a.status !== b.status) {
    return a.status === "in_progress" ? -1 : 1;
  }
  return a.name.localeCompare(b.name);
}

/**
 * `later` order: plain due date ascending (nulls last — someday items'
 * ranges are less meaningful than a committed task's, so this uses `dueDate`
 * rather than the effective/range date), then `updatedAt` descending.
 */
function compareLater(
  a: RawActionableTaskOut,
  b: RawActionableTaskOut,
): number {
  const aStart = a.due?.start ?? null;
  const bStart = b.due?.start ?? null;
  if (aStart !== bStart) {
    if (aStart === null) return 1;
    if (bStart === null) return -1;
    return aStart.localeCompare(bStart);
  }
  return b.updatedAt.getTime() - a.updatedAt.getTime();
}

/** `blocked` order: effective due date ascending (nulls last), then name ascending. */
function compareBlocked(a: RawBlockedTaskOut, b: RawBlockedTaskOut): number {
  const aDue = effectiveTaskDueDate(a.task);
  const bDue = effectiveTaskDueDate(b.task);
  if (aDue !== bDue) {
    if (aDue == null) return 1;
    if (bDue == null) return -1;
    return aDue.localeCompare(bDue);
  }
  return a.task.name.localeCompare(b.task.name);
}

// UNION deduplicates the reachable IDs, so even malformed cyclic links terminate.
async function loadTaskNodes(db: Database, shortcodes?: string[]) {
  const liveOpenTasks = sql`${notDeleted(task)} AND ${task.status} <> ${doneTask}`;
  const openEdges = sql`
    SELECT ${entityLink.fromEntityId} AS owner, ${entityLink.toEntityId} AS blocker,
           ${entityLink.createdAt} AS created, ${entityLink.id} AS id
    FROM ${entityLink}
    JOIN ${task} ON ${task.id} = ${entityLink.toEntityId} AND ${liveOpenTasks}
    WHERE ${liveLinks("taskDependency")}
  `;
  const { rows } = await getDb(db).execute<OpenTaskNode>(sql`
    WITH RECURSIVE edges AS NOT MATERIALIZED (${openEdges}), reachable(id) AS (
      SELECT ${task.id} FROM ${task}
      WHERE ${liveOpenTasks}
      ${
        shortcodes
          ? sql`
        AND ${inArray(task.shortcode, shortcodes)}
        UNION
        SELECT edges.blocker FROM reachable JOIN edges ON edges.owner = reachable.id
      `
          : sql``
      }
    )
    SELECT ${task.id} AS id, ${task.shortcode} AS shortcode, ${task.name} AS name,
           ${task.status} AS status, ${task.parentTaskId} AS "parentTaskId",
           ${effectiveFieldSql<ProjectId | null>("task", "projectId")} AS "projectId",
           ARRAY(SELECT blocker FROM edges WHERE owner = ${task.id} ORDER BY created, id) AS blockers
    FROM reachable JOIN ${task} ON ${task.id} = reachable.id
  `);
  return rows;
}

async function loadProjectNodes(db: Database, roots: ProjectId[]) {
  if (roots.length === 0) return [];
  const openEdges = sql`
    SELECT ${entityLink.fromEntityId} AS owner, ${entityLink.toEntityId} AS blocker,
           ${entityLink.createdAt} AS created, ${entityLink.id} AS id
    FROM ${entityLink}
    JOIN ${project} ON ${project.id} = ${entityLink.toEntityId}
      AND ${notDeleted(project)} AND ${project.status} <> ${doneProject}
    WHERE ${liveLinks("projectDependency")}
  `;
  const { rows } = await getDb(db).execute<OpenProjectNode>(sql`
    WITH RECURSIVE edges AS NOT MATERIALIZED (${openEdges}), reachable(id) AS (
      SELECT ${project.id} FROM ${project}
      WHERE ${notDeleted(project)} AND ${inArray(project.id, roots)}
      UNION
      SELECT adjacent.id FROM reachable
      JOIN ${project} ON ${project.id} = reachable.id
      CROSS JOIN LATERAL (
        SELECT parent.id FROM "Project" parent
        WHERE parent.id = ${project.parentProjectId} AND ${notDeleted("parent")}
        UNION ALL
        SELECT blocker FROM edges WHERE owner = ${project.id} AND ${project.status} <> ${doneProject}
      ) adjacent
    )
    SELECT ${project.id} AS id, ${project.shortcode} AS shortcode, ${project.name} AS name,
           ${project.status} AS status, ${project.parentProjectId} AS "parentProjectId",
           ARRAY(
             SELECT blocker FROM edges
             WHERE owner = ${project.id} AND ${project.status} <> ${doneProject} ORDER BY created, id
           ) AS blockers
    FROM reachable JOIN ${project} ON ${project.id} = reachable.id
  `);
  return rows;
}

async function loadTaskDependencyGraph(db: Database, shortcodes?: string[]) {
  const tasks = await loadTaskNodes(db, shortcodes);
  const roots = [
    ...new Set(tasks.flatMap((row) => (row.projectId ? [row.projectId] : []))),
  ];
  const projects = await loadProjectNodes(db, roots);
  return { tasks, blockedReasonsFor: taskBlockerResolver(tasks, projects) };
}

function taskBlockerResolver(
  tasks: readonly OpenTaskNode[],
  projects: readonly OpenProjectNode[],
) {
  const tasksById = new Map(tasks.map((row) => [row.id, row]));
  const projectsById = new Map(
    projects.filter((row) => row.status !== "done").map((row) => [row.id, row]),
  );
  const parentProjectById = new Map(
    projects.map((row) => [row.id, row.parentProjectId]),
  );

  const blockedReasonsFor = (row: OpenTaskNode) => {
    const reasons: BlockedReason[] = [];
    if (row.status === "blocked") reasons.push({ kind: "manual", chain: [] });
    for (const blockerId of row.blockers) {
      reasons.push({
        kind: "task",
        chain: buildChain(
          blockerId,
          "task",
          `task:${row.id}`,
          tasksById,
          projectsById,
        ),
      });
    }
    if (!row.projectId) return reasons;
    // A task inherits blockers from every live ancestor. Done ancestors are
    // skipped as blockers, but traversal continues through them.
    const candidateProjectIds = [
      row.projectId,
      ...ancestorProjectIds(row.projectId, parentProjectById),
    ];
    for (const candidateProjectId of candidateProjectIds) {
      for (const blockerProjectId of projectsById.get(candidateProjectId)
        ?.blockers ?? []) {
        reasons.push({
          kind: "project",
          chain: buildChain(
            blockerProjectId,
            "project",
            `project:${candidateProjectId}`,
            tasksById,
            projectsById,
          ),
        });
      }
    }
    return reasons;
  };

  return blockedReasonsFor;
}

/** Dependency state without Task presentation, quality, media, or public-ID hydration. */
export async function readTaskActionability(db: Database) {
  const { tasks, blockedReasonsFor } = await loadTaskDependencyGraph(db);
  return tasks
    .filter((row) => !row.parentTaskId)
    .map((row) => ({
      id: row.id,
      shortcode: row.shortcode,
      projectId: row.projectId,
      state:
        blockedReasonsFor(row).length > 0
          ? ("blocked" as const)
          : row.status === "later"
            ? ("later" as const)
            : ("next" as const),
    }));
}

export async function listActionableTasks(
  db: Database,
  filters: TaskFilters = {},
): Promise<RawActionableTasksOut> {
  // Membership is delegated to the ordinary list predicate. The actionable
  // renderer loads only matching rows and the reachable blocker graph.
  const matching = await listAll((pagination) =>
    taskScaffold.read(db, {
      filters: { ...filters, completion: "open", topLevelOnly: true },
      sorts: [],
      pagination,
      includeCount: false,
      projection: ["id"],
    }),
  );
  const matchingShortcodes = new Set<string>(
    matching.data.map((row) => row.id),
  );
  if (matchingShortcodes.size === 0) {
    return { next: [], later: [], blocked: [] };
  }

  const shortcodes = [...matchingShortcodes];
  const [{ tasks, blockedReasonsFor }, details] = await Promise.all([
    loadTaskDependencyGraph(db, shortcodes),
    taskScaffold.get(db, shortcodes),
  ]);
  const recordByCode = new Map(
    details.data.map((row) => {
      const record = rawTaskOut.parse(row);
      return [String(record.id), record] as const;
    }),
  );

  const next: RawActionableTaskOut[] = [];
  const later: RawActionableTaskOut[] = [];
  const blocked: RawBlockedTaskOut[] = [];
  const today = householdLocalDate();

  for (const row of tasks) {
    // Checklist items are represented via their parent, not surfaced as
    // independent actionable/blocked rows (they can still appear inside a
    // why-chain through the shared blocker resolver).
    if (row.parentTaskId) continue;
    const taskOutRow = recordByCode.get(row.shortcode);
    if (!taskOutRow) continue;

    const reasons = blockedReasonsFor(row);

    if (reasons.length === 0) {
      if (row.status === "later") {
        later.push(taskOutRow);
      } else {
        next.push(taskOutRow);
      }
    } else {
      blocked.push({ task: taskOutRow, reasons });
    }
  }

  next.sort((a, b) => compareNext(a, b, today));
  later.sort(compareLater);
  blocked.sort(compareBlocked);

  return { next, later, blocked };
}
