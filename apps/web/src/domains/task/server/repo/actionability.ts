import {
  type ProjectId,
  parseEntityId,
  type TaskId,
} from "@cubby/schemas/identifiers";
import {
  type BlockedReason,
  MAX_PROJECT_TREE_DEPTH,
  projectStatusSchema,
  type ProjectStatus,
  taskStatusSchema,
  type TaskStatus,
} from "@cubby/schemas/project";
import { inArray, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityLink, project, task } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";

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

/** The subset of a live project's fields the chain walk needs. */
type OpenProjectNode = {
  id: ProjectId;
  shortcode: string;
  name: string;
  status: ProjectStatus;
  parentProjectId: ProjectId | null;
  blockers: ProjectId[];
};

type ChainNode = BlockedReason["chain"][number];
type ProjectBlocker = { candidate: ProjectId; blocker: ProjectId };

const doneTask = sqlEnumConstant(taskStatusSchema, taskStatusSchema.enum.done);
const doneProject = sqlEnumConstant(
  projectStatusSchema,
  projectStatusSchema.enum.done,
);
const MAX_CHAIN_DEPTH = 10;

/**
 * `startId`'s live ancestor project ids, walking `parentProjectId` up
 * (nearest first), depth-capped at {@link MAX_PROJECT_TREE_DEPTH} and
 * cycle-guarded via a visited set. Does NOT filter by done/non-done — the
 * caller checks that against `projectsById` per candidate (a done ancestor
 * doesn't propagate its edges, but the walk still continues past it).
 */
function ancestorProjectIds(
  startId: ProjectId,
  parentProjectById: Map<ProjectId, ProjectId | null>,
): ProjectId[] {
  const out: ProjectId[] = [];
  const visited = new Set<ProjectId>([startId]);
  let currentId = parentProjectById.get(startId) ?? null;
  let hops = 0;
  while (currentId && hops < MAX_PROJECT_TREE_DEPTH) {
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
  projectBlockers: (projectId: ProjectId) => Generator<ProjectBlocker, void>,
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
        continue;
      }

      const nextProject = t.projectId
        ? projectBlockers(t.projectId).next().value?.blocker
        : undefined;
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
  }

  return chain;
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
  function* projectBlockers(projectId: ProjectId) {
    for (const candidate of [
      projectId,
      ...ancestorProjectIds(projectId, parentProjectById),
    ]) {
      for (const blocker of projectsById.get(candidate)?.blockers ?? []) {
        yield { candidate, blocker };
      }
    }
  }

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
          projectBlockers,
        ),
      });
    }
    if (!row.projectId) return reasons;
    const seenProjectReasons = new Set<string>();
    for (const { candidate, blocker } of projectBlockers(row.projectId)) {
      const chain = buildChain(
        blocker,
        "project",
        `project:${candidate}`,
        tasksById,
        projectsById,
        projectBlockers,
      );
      const key = chain.map(({ id }) => id).join(":");
      if (seenProjectReasons.has(key)) continue;
      seenProjectReasons.add(key);
      reasons.push({ kind: "project", chain });
    }
    return reasons;
  };

  return blockedReasonsFor;
}

export async function loadTaskDependencyGraph(
  db: Database,
  shortcodes?: string[],
) {
  const tasks = await loadTaskNodes(db, shortcodes);
  const roots = [
    ...new Set(tasks.flatMap((row) => (row.projectId ? [row.projectId] : []))),
  ];
  const projects = await loadProjectNodes(db, roots);
  return { tasks, blockedReasonsFor: taskBlockerResolver(tasks, projects) };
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
