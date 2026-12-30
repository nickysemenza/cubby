import { parseEntityId, type ProjectId } from "@cubby/schemas/identifiers";
import { rawProjectOut } from "@cubby/schemas/work-raw-read";
import { and, eq, inArray } from "drizzle-orm";

import { effectiveExpenseProjectSql } from "~/domains/expense/server/repo/expense-inheritance";
import { validateLiveEffectiveTrades } from "~/domains/expense/server/repo/inheritance-validation";
import {
  projectExternalUrlColumns,
  setProjectExternalUrls,
} from "~/domains/project/server/repo/external-links";
import type { DrizzleClient, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { notDeleted } from "~/server/db/helpers/predicates";
import { assertNoDependents } from "~/server/db/helpers/query";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { expense, project, task } from "~/server/db/schema";
import {
  createEntityCrud,
  writerResult,
  type WriteRules,
} from "~/server/entity-kernel/repo/repository";
import { ENTITY_STORED_WRITES } from "~/server/generated/entity-write-bindings.gen";
import { dependencyRelations } from "~/server/generic/entity-links/repo/dependency-edges";

import { upperEstimateToStore } from "./helpers";
import { projectScaffold } from "./lookup";

const projectRules: WriteRules<typeof project.$inferSelect> = {
  stamp: (values, before) => ({
    costEstimateUpper: upperEstimateToStore(before, values),
  }),
  // A new project has nothing under it that could need a trade.
  check: async (tx, id, values, before) => {
    if (
      before &&
      (values.defaultTrade !== undefined ||
        values.parentProjectId !== undefined)
    )
      await validateLiveEffectiveTrades(tx, {
        kind: "project",
        ids: [parseEntityId("project", id)],
      });
  },
};

const { create, update } = ENTITY_STORED_WRITES.project;
type ProjectWrite = Awaited<ReturnType<typeof update>>["data"];
const blockedBy = dependencyRelations("project", project);

/** The Drive folder is an external id row, audited as the field it reads as. */
const projectRelations = {
  read: async (tx: DrizzleTransaction, id: ProjectId, data: ProjectWrite) => ({
    ...(await blockedBy.read(tx, id, data)),
    ...(data.googleDriveFolderUrl === undefined
      ? {}
      : await projectUrls(tx, id)),
  }),
  write: async (tx: DrizzleTransaction, id: ProjectId, data: ProjectWrite) => {
    await blockedBy.write(tx, id, data);
    await setProjectExternalUrls(tx, id, {
      googleDriveFolderUrl: data.googleDriveFolderUrl,
    });
  },
};

const projects = createEntityCrud({
  entity: "project",
  table: project,
  scaffold: projectScaffold,
  output: rawProjectOut,
  tree: { cycle: "PROJECT_CYCLE", keepInheritedOnDetach: true },
  rules: projectRules,
  toUpdate: ({
    blockedByIds: _links,
    googleDriveFolderUrl: _url,
    ...columns
  }: ProjectWrite) => buildPartialUpdateValues(columns),
  relations: projectRelations,
});

/** One live Project by internal id; throws when absent. */
export const readProjectById = projects.getByID;
export const createProject = projects.createWriter(create, writerResult);
export const updateProject = projects.updateWriter(update, writerResult);

/** Either a checked-out transaction or a plain client — reads work the same on both. */
type ProjectQueryClient = DrizzleClient | DrizzleTransaction;

/** A project's Drive URL, through the columns list reads declare. */
const projectUrls = async (dbc: ProjectQueryClient, id: ProjectId) => {
  const [urls] = await dbc
    .select(projectExternalUrlColumns)
    .from(project)
    .where(eq(project.id, id));
  return urls ?? { googleDriveFolderUrl: null };
};

/** Live tasks under `ids`. Used by the delete's PROJECT_HAS_TASKS guard. */
const fetchLiveProjectTasks = (dbc: ProjectQueryClient, ids: ProjectId[]) =>
  dbc
    .select({
      projectId: effectiveFieldSql<ProjectId | null>("task", "projectId"),
    })
    .from(task)
    .where(
      and(
        inArray(effectiveFieldSql<ProjectId | null>("task", "projectId"), ids),
        notDeleted(task),
      ),
    );

const fetchLiveProjectExpenses = (dbc: ProjectQueryClient, ids: ProjectId[]) =>
  dbc
    .select({ projectId: effectiveExpenseProjectSql() })
    .from(expense)
    .where(
      and(inArray(effectiveExpenseProjectSql(), ids), notDeleted(expense)),
    );

/**
 * Tasks and expenses block by their EFFECTIVE project — one inherited through
 * a purchase or parent still belongs to it — so those two block edges are
 * guarded here rather than by the FK column alone.
 */
const refuseEffectiveMembers =
  (
    fetch: (
      tx: DrizzleTransaction,
      ids: ProjectId[],
    ) => PromiseLike<{ projectId: ProjectId | null }[]>,
    reason: "PROJECT_HAS_TASKS" | "PROJECT_HAS_EXPENSES",
    noun: string,
  ) =>
  async (tx: DrizzleTransaction, ids: ProjectId[]) =>
    assertNoDependents({
      offendingParentIds: (await fetch(tx, ids)).map((row) => row.projectId),
      fetchNames: (failedIds) =>
        tx
          .select({ name: project.name })
          .from(project)
          .where(inArray(project.id, failedIds)),
      reason,
      message: (count, names) =>
        `Cannot delete ${count} project(s): ${names} still have ${noun}. Delete or reassign them first.`,
    });

export const refuseProjectTaskMembership = refuseEffectiveMembers(
  fetchLiveProjectTasks,
  "PROJECT_HAS_TASKS",
  "tasks",
);
export const refuseProjectExpenseMembership = refuseEffectiveMembers(
  fetchLiveProjectExpenses,
  "PROJECT_HAS_EXPENSES",
  "expenses",
);
