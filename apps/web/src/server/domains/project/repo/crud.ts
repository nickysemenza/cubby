import type { ActorContext } from "@cubby/schemas/context";
import { dateRangeFromDates } from "@cubby/schemas/date-range";
import {
  type ProjectCreateInput,
  type ProjectUpdateInput,
} from "@cubby/schemas/entities/project";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { ProjectId, ProjectShortcode } from "@cubby/schemas/identifiers";
import { MAX_PROJECT_TREE_DEPTH } from "@cubby/schemas/project";
import {
  rawProjectOut,
  type RawProjectOut,
} from "@cubby/schemas/work-raw-read";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { holdFieldsValues } from "~/server/ai/fields/repo/field-decisions";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { DECLARED_EDGE_DELETE_POLICIES } from "~/server/db/generated/declared-edges.gen";
import { DECLARED_EDGE_DELETE_HOOKS } from "~/server/db/generated/declared-edges.gen";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { updateLiveAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { assertNoDependents } from "~/server/db/helpers/query";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { getRelationalDb } from "~/server/db/relational";
import { expense, project, task } from "~/server/db/schema";
import { effectiveExpenseProjectSql } from "~/server/domains/expense/repo/expense-inheritance";
import { validateLiveEffectiveTrades } from "~/server/domains/expense/repo/inheritance-validation";
import { resolveMemberAssignee } from "~/server/domains/ledger-party/repo/ledger-party-reference";
import {
  projectExternalUrlColumns,
  setProjectExternalUrls,
} from "~/server/domains/project/repo/external-links";
import {
  type MutationReceipt,
  savedAuthoredColumns,
  defineMutationWriter,
} from "~/server/entity-kernel/repo/repository";
import { createEntityReader } from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import {
  type AuditChangeMap,
  computeChanges,
  diffUnorderedIdSet,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { replaceDependencyEdges } from "~/server/generic/entity-links/repo/dependency-edges";
/**
 * Project CRUD operations.
 *
 * The read path goes through `createEntityReader`, but the write path is
 * hand-rolled (like meal/location): `update` manages the `blockedByIds`
 * replacement set (delete-then-insert `projectDependency` rows) inside the
 * same transaction as the column update, and `delete` guards against
 * orphaning live tasks/expenses before hard-deleting the dependency edges.
 */
import { policyDelete } from "~/server/generic/removal/repo/dispositions";
import {
  resolveAllOrThrow,
  resolveOrThrow,
  resolveRowOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { withHouseholdWrite } from "~/server/kernel/household-write";

import { projectDependencyIds } from "./analytics";
import { projectScaffold } from "./lookup";

/** `projectUpdateData` has no standalone type export — derive it from the input. */
type ProjectUpdateData = ProjectUpdateInput["data"];

const projectReader = createEntityReader({
  entity: "project",
  scaffold: projectScaffold,
  output: rawProjectOut,
});

/** One live Project by internal id; throws when absent. */
export const readProjectById = projectReader.getByID;

/**
 * Walk `newParentId`'s ancestor chain (up to `MAX_PROJECT_TREE_DEPTH` hops,
 * defensively) looking for `projectId` — true if setting the parent would
 * make `projectId` its own ancestor. Mirrors
 * repo/location/tree.ts's `wouldCreateParentCycle`.
 */
async function wouldCreateProjectCycle(
  tx: DrizzleTransaction,
  projectId: ProjectId,
  newParentId: ProjectId,
): Promise<boolean> {
  if (projectId === newParentId) return true;

  let currentId: ProjectId | null = newParentId;
  let hops = 0;
  while (currentId && hops < MAX_PROJECT_TREE_DEPTH) {
    if (currentId === projectId) return true;
    const ancestorId: ProjectId = currentId;
    const row: { parentProjectId: ProjectId | null } | undefined =
      await getRelationalDb(tx).query.project.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(project.id, ancestorId)),
        },
        columns: { parentProjectId: true },
      });
    currentId = row?.parentProjectId ?? null;
    hops++;
  }
  return false;
}

export const createProject = defineMutationWriter({
  entity: "project",
  read: async (
    receipt: MutationReceipt<"project">,
    db: Database,
    _data: ProjectCreateInput,
    _actor: ActorContext,
  ) => ({
    output: await readProjectById(db, receipt.entityId),
    entityId: receipt.entityId,
  }),
  write: async (
    readOutput,
    db: Database,
    data: ProjectCreateInput,
    actor: ActorContext,
  ) => {
    const receipt = await withTransaction(db, async (tx) => {
      // Resolving THROUGH a LIVE-only lookup is the "exists and is live" check
      // itself — an FK proves the parent row exists, not that it's live.
      let parentProjectId: ProjectId | null = null;
      if (data.parentProjectId) {
        parentProjectId = await resolveOrThrow(
          tx,
          "project",
          data.parentProjectId,
        );
      }

      const fields = holdFieldsValues(
        "project",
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
          kind: data.kind,
          locations: data.locations,
          locationsMode:
            data.locationsMode ??
            (data.locations.length ? "explicit" : "inherit"),
          defaultTrade: data.defaultTrade,
          costEstimate: data.costEstimate,
          parentProjectId,
          startDate:
            data.dates === undefined ? undefined : (data.dates?.start ?? null),
          endDate:
            data.dates === undefined ? undefined : (data.dates?.end ?? null),
          emoji: data.emoji,
          notes: data.notes,
          portfolioUrl: data.portfolioUrl,
        },
        "create",
      );
      const created = await insertWithShortcode(tx, "project", fields.values);
      await fields.settle(tx, actor, created);
      await setProjectExternalUrls(tx, created.id, {
        googleDriveFolderUrl: data.googleDriveFolderUrl,
      });
      await logAuditEntry(tx, actor, {
        entityKind: "project",
        entityId: created.id,
        action: "create",
      });
      return {
        entityId: created.id,
        shortcode: created.shortcode,
        savedColumns: savedAuthoredColumns(created, fields.values),
      };
    });
    return readOutput(receipt);
  },
});

async function projectSettingsAfterParentChange(
  tx: DrizzleTransaction,
  id: ProjectId,
  before: typeof project.$inferSelect,
  data: ProjectUpdateData,
  parentProjectId: ProjectId | null | undefined,
) {
  const detached = parentProjectId === null && before.parentProjectId !== null;
  const inherited = detached
    ? (
        await tx.execute<{
          assigneeId: import("@cubby/schemas/identifiers").LedgerPartyId | null;
          locations: string[];
          trade: RawProjectOut["defaultTrade"];
        }>(sql`
    SELECT ${effectiveFieldSql("project", "assigneeId", { id: sql`${id}::uuid` })} AS "assigneeId",
      ${effectiveFieldSql("project", "locations", { id: sql`${id}::uuid` })} AS locations,
      ${effectiveFieldSql("project", "defaultTrade", { id: sql`${id}::uuid` })} AS trade
  `)
      ).rows[0]
    : undefined;
  const preserveLocations =
    detached &&
    before.locationsMode === "inherit" &&
    data.locations === undefined &&
    data.locationsMode === undefined;
  const preserveAssignee =
    detached &&
    before.assigneeMode === "inherit" &&
    data.assigneeId === undefined &&
    data.assigneeMode === undefined;
  return {
    assigneeId:
      data.assigneeMode === "inherit"
        ? null
        : preserveAssignee
          ? (inherited?.assigneeId ?? null)
          : await resolveMemberAssignee(tx, data.assigneeId),
    assigneeMode: preserveAssignee
      ? ("explicit" as const)
      : (data.assigneeMode ??
        (data.assigneeId === undefined ? undefined : ("explicit" as const))),
    locations:
      data.locationsMode === "inherit"
        ? []
        : preserveLocations
          ? (inherited?.locations ?? [])
          : data.locations,
    locationsMode: preserveLocations
      ? ("explicit" as const)
      : (data.locationsMode ??
        (data.locations === undefined ? undefined : ("explicit" as const))),
    defaultTrade:
      detached &&
      before.defaultTrade === null &&
      data.defaultTrade === undefined
        ? (inherited?.trade ?? null)
        : data.defaultTrade,
  };
}

export const updateProject = defineMutationWriter({
  entity: "project",
  read: async (
    receipt: MutationReceipt<"project">,
    db: Database,
    _shortcode: ProjectShortcode,
    _data: ProjectUpdateData,
    _actor: ActorContext,
  ) => ({
    output: await readProjectById(db, receipt.entityId),
    entityId: receipt.entityId,
  }),
  write: async (
    readOutput,
    db: Database,
    shortcode: ProjectShortcode,
    data: ProjectUpdateData,
    actor: ActorContext,
  ) => {
    const receipt = await withHouseholdWrite(db, async (tx) => {
      const before = await resolveRowOrThrow(tx, "project", shortcode);
      const id = before.id;
      const beforeBlockedBy =
        data.blockedByIds !== undefined
          ? ((
              await projectDependencyIds(databaseForTransaction(tx), [id])
            ).blockedBy.get(id) ?? [])
          : undefined;
      let parentProjectId: ProjectId | null | undefined;
      if (data.parentProjectId !== undefined && data.parentProjectId !== null) {
        parentProjectId = await resolveOrThrow(
          tx,
          "project",
          data.parentProjectId,
        );
        if (parentProjectId === id) {
          throw createAppError(
            "SELF_DEPENDENCY",
            "A project cannot be its own parent.",
          );
        }
        if (await wouldCreateProjectCycle(tx, id, parentProjectId)) {
          throw createAppError(
            "PROJECT_CYCLE",
            "Cannot set parent: would create a circular reference.",
          );
        }
      } else if (data.parentProjectId === null) {
        parentProjectId = null;
      }

      // Full-replacement set: resolve every requested shortcode to a live uuid
      // up front — `replaceDependencyEdges`'s own not-found check operates on
      // the FK column, so it can't be handed a shortcode.
      let resolvedBlockedByIds: ProjectId[] | undefined;
      if (data.blockedByIds !== undefined) {
        resolvedBlockedByIds = await resolveAllOrThrow(
          tx,
          "project",
          data.blockedByIds,
        );
      }

      const settings = await projectSettingsAfterParentChange(
        tx,
        id,
        before,
        data,
        parentProjectId,
      );
      const fields = holdFieldsValues("project", {
        name: data.name,
        status: data.status,
        kind: data.kind,
        ...settings,
        costEstimate: data.costEstimate,
        parentProjectId,
        startDate:
          data.dates === undefined ? undefined : (data.dates?.start ?? null),
        endDate:
          data.dates === undefined ? undefined : (data.dates?.end ?? null),
        emoji: data.emoji,
        notes: data.notes,
        portfolioUrl: data.portfolioUrl,
      });
      const beforeWithUrls = { ...before, ...(await projectUrls(tx, id)) };
      await fields.lock(tx, id);
      const updatedRow = await updateLiveAndReturn(
        tx,
        project,
        buildPartialUpdateValues(fields.values),
        id,
      );
      await fields.settle(tx, actor, updatedRow, before);
      await setProjectExternalUrls(tx, id, {
        googleDriveFolderUrl: data.googleDriveFolderUrl,
      });
      const updated = { ...updatedRow, ...(await projectUrls(tx, id)) };
      if (["defaultTrade", "parentProjectId"].some((key) => key in data))
        await validateLiveEffectiveTrades(tx, { kind: "project", ids: [id] });

      // Full-replacement set: clear this project's blocked-by edges and insert
      // the new ones, all inside the same transaction as the column update.
      if (resolvedBlockedByIds !== undefined) {
        await replaceDependencyEdges(
          tx,
          { entityTable: project, entity: "project" },
          id,
          resolvedBlockedByIds,
        );
      }

      const changes: AuditChangeMap = {
        ...computeChanges(
          {
            ...beforeWithUrls,
            dates: dateRangeFromDates(
              beforeWithUrls.startDate,
              beforeWithUrls.endDate,
            ),
          },
          {
            ...updated,
            dates: dateRangeFromDates(updated.startDate, updated.endDate),
          },
          [...entityFieldModels.project.audit],
        ),
      };
      if (resolvedBlockedByIds !== undefined) {
        const blockedByChange = diffUnorderedIdSet(
          beforeBlockedBy ?? [],
          resolvedBlockedByIds,
        );
        if (blockedByChange) {
          changes.blockedByIds = blockedByChange;
        }
      }
      if (Object.keys(changes).length > 0) {
        await logAuditEntry(tx, actor, {
          entityKind: "project",
          entityId: id,
          action: "update",
          changes,
        });
      }
      return {
        entityId: id,
        shortcode: updatedRow.shortcode,
        savedColumns: savedAuthoredColumns(updatedRow, fields.values),
      };
    });

    return readOutput(receipt);
  },
});

/** Either a checked-out transaction or a plain client — reads work the same on both. */
type ProjectQueryClient = DrizzleClient | DrizzleTransaction;

/**
 * Live tasks under `ids`. Used by the delete's PROJECT_HAS_TASKS guard.
 */
/** A project's Drive URL, through the columns list reads declare. */
const projectUrls = async (dbc: ProjectQueryClient, id: ProjectId) => {
  const [urls] = await dbc
    .select(projectExternalUrlColumns)
    .from(project)
    .where(eq(project.id, id));
  return urls ?? { googleDriveFolderUrl: null };
};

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

/**
 * Live expenses under `ids`. Used by `deleteProjects`' PROJECT_HAS_EXPENSES
 * guard.
 */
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
        getRelationalDb(tx).query.project.findMany({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(table, inArray(project.id, failedIds)),
          },
          columns: { name: true },
        }),
      reason,
      message: (count, names) =>
        `Cannot delete ${count} project(s): ${names} still have ${noun}. Delete or reassign them first.`,
    });

/**
 * Returns the R2 keys of images the cascade reaped, for the caller to drop
 * after this commit — an object delete has no rollback.
 */
export const deleteProjects = policyDelete(
  "project",
  DECLARED_EDGE_DELETE_POLICIES.project,
  {
    overrides: DECLARED_EDGE_DELETE_HOOKS.project.overrides,
  },
);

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
