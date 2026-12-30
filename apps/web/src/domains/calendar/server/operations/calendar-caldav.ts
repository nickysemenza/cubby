/** PostgreSQL half of CalDAV: canonical projections and entity-kernel writes. */
import { REMINDER_COMPLETED_WINDOW_DAYS } from "@cubby/schemas/calendar";
import { buildActorContext } from "@cubby/schemas/context";
import {
  type LedgerPartyId,
  type ProductId,
  type ProjectId,
  type TaskId,
  type UserId,
  mealShortcode,
  parseShortcodeFor,
  taskShortcode,
} from "@cubby/schemas/identifiers";
import { hasKnownEstimate } from "@cubby/schemas/nutrition";
import { tradeSchema, type Trade } from "@cubby/schemas/task-fields";
import { and, asc, eq, gte, inArray, isNotNull, isNull, or } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import {
  CALDAV_COLLECTION_SPEC,
  CALDAV_UID_SUFFIX,
  CalDavError,
  taskDueDays,
  type CalDavEventInput,
  type CalDavTodoInput,
  type CalDavWrite,
  type CalendarEntity,
  type CalendarProjection,
  type MealProjection,
  calDavMealTitle,
  type TaskProjection,
} from "~/domains/calendar/server/repo/caldav-types";
import { UID_DOMAIN } from "~/domains/calendar/server/repo/contracts";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import {
  mealRecipeFields,
  rollupMealTotals,
} from "~/domains/meal/server/repo/helpers";
import { taskSubtaskCounts } from "~/domains/task/server/repo/task-relations";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import { compactEstimateText, formatEstimate } from "~/lib/nutrition-format";
import { inferFieldSuggestions } from "~/server/ai/operations/ai.server";
import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import {
  databaseForTransaction,
  getDb,
  isTransaction,
  runBeforeCommitDatabase,
  unwrapDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { relations } from "~/server/db/helpers/relations";
import { getRelationalDb } from "~/server/db/relational";
import {
  auditLog,
  ledgerParty,
  meal,
  product,
  project,
  task,
} from "~/server/db/schema";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { preloadEntityRuntime } from "~/server/entity-kernel/plugins";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";
import { buildCrudServices } from "~/server/http/request-context";
import { createLogger } from "~/server/observability/log";

const PAGE_SIZE = 500;
const log = createLogger("caldav");

export interface CalDavCommitReceipt {
  auditId: string;
  shortcode: string;
}

/** The audit and canonical mutation share a transaction; absence is never replay permission. */
export async function hasCalDavCommitReceipt(
  db: Database,
  receipt: CalDavCommitReceipt & { entity: CalendarEntity },
): Promise<boolean> {
  const table = receipt.entity === "meal" ? meal : task;
  // includes-deleted: a committed write still owns its DAV identity after later deletion.
  const [row] = await getDb(db)
    .select({ id: auditLog.id })
    .from(auditLog)
    .innerJoin(table, eq(auditLog.entityId, table.id))
    .where(
      and(
        eq(auditLog.id, receipt.auditId),
        eq(auditLog.channel, "caldav"),
        eq(auditLog.entityKind, receipt.entity),
        eq(table.shortcode, receipt.shortcode),
      ),
    );
  return Boolean(row);
}

/** Suggests a new reminder's trade from its title; null when the model has no answer. */
type TradeClassifier = (summary: string) => Promise<Trade | null>;

export interface CalDavWritePorts {
  prepareReceipt?: (receipt: CalDavCommitReceipt) => Promise<void>;
  classifyTrade?: TradeClassifier;
}

export async function executeCalDavWrite(
  db: Database,
  write: CalDavWrite,
  ports: CalDavWritePorts = {},
): Promise<{ shortcode: string; projection: CalendarProjection }> {
  if (!write.expected)
    rejectReservedCalDavIdentity(write.filename, write.input.uid);
  // Classification runs outside the write transaction and never fails the PUT.
  const trade =
    !write.expected && write.input.kind === "vtodo" && !write.input.trade
      ? await classifiedTrade(
          write.input.summary,
          ports.classifyTrade ??
            ((summary) => suggestTaskTrade(db, write.actorId, summary)),
        )
      : write.input.trade;
  const collectionEntity = CALDAV_COLLECTION_SPEC[write.collection].entity;
  await preloadEntityRuntime(
    write.expected
      ? [collectionEntity, write.expected.projection.entity]
      : collectionEntity,
  );
  return withTransactionDatabase(db, async (transactionDb) => {
    const { result, auditIds } = await withAuditReceipts(() =>
      mutateCalDavWrite(transactionDb, write, trade),
    );
    const entity = CALDAV_COLLECTION_SPEC[write.collection].entity;
    const table = entity === "meal" ? meal : task;
    const [receipt] =
      auditIds.length === 0
        ? []
        : await getDb(transactionDb)
            .select({ auditId: auditLog.id, shortcode: table.shortcode })
            .from(auditLog)
            .innerJoin(table, eq(auditLog.entityId, table.id))
            .where(
              and(
                inArray(auditLog.id, auditIds),
                eq(auditLog.entityKind, entity),
                eq(auditLog.channel, "caldav"),
                eq(table.shortcode, result.shortcode),
              ),
            );
    // Task writers omit audit rows when no rendered fields changed. An unchanged
    // PUT needs no commit proof; creating or changing a record still requires one.
    if (!receipt && (!write.expected || auditIds.length > 0))
      throw new Error("Calendar mutation did not produce its audit receipt");
    let projection: CalendarProjection;
    if (entity === "meal") {
      const row = await getRelationalDb(transactionDb).query.meal.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(
              table,
              and(eq(meal.shortcode, result.shortcode), notDeleted(meal)),
            ),
        },
        columns: mealProjectionColumns,
        with: { recipes: relations.meal.full.with.recipes },
      });
      if (!row) throw new Error("Written meal is unavailable");
      projection = mealProjection(row);
    } else {
      const rows = await selectTaskProjections(transactionDb).where(
        and(eq(task.shortcode, result.shortcode), notDeleted(task)),
      );
      const [written] = await taskProjections(transactionDb, rows);
      if (!written) throw new Error("Written task is unavailable");
      projection = written;
    }
    // Capture after validation/fences, but before COMMIT, including caller-owned boundaries.
    const prepareReceipt = ports.prepareReceipt;
    if (receipt && prepareReceipt)
      await runBeforeCommitDatabase(
        transactionDb,
        () => prepareReceipt(receipt),
        "publication",
      );
    return { ...result, projection };
  });
}

async function suggestTaskTrade(
  db: Database,
  actorId: UserId,
  summary: string,
): Promise<Trade | null> {
  const output = await inferFieldSuggestions(
    { db, actorContext: buildActorContext(actorId, "caldav") },
    {
      entity: "task",
      targets: ["trade"],
      basis: { name: summary },
      basisMode: "provided",
    },
  );
  const trade = tradeSchema.safeParse(output.suggestions.trade?.value);
  return trade.success ? trade.data : null;
}

/** A reminder created without a trade still saves; "other" stays correctable in Cubby. */
async function classifiedTrade(
  summary: string,
  classify: TradeClassifier,
): Promise<Trade> {
  try {
    const trade = await classify(summary);
    if (trade) return trade;
    log.warn("reminder trade unclassified; using other");
  } catch (error) {
    log.warn("reminder trade classification failed; using other", { error });
  }
  return "other";
}

const shiftDate = (value: string, days: number) => {
  try {
    return shiftPlainDate(value, days);
  } catch (error) {
    if (error instanceof RangeError)
      throw new CalDavError(400, "Invalid calendar date");
    throw error;
  }
};

const readDatabase = (db: Database | DrizzleTransaction): Database =>
  isTransaction(db) ? databaseForTransaction(db) : db;

const mealProjectionColumns = {
  shortcode: true,
  name: true,
  date: true,
  mealType: true,
  mealKind: true,
  updatedAt: true,
} as const;

type MealProjectionRow = Parameters<typeof mealRecipeFields>[0] & {
  name: string | null;
  date: string;
  mealType: MealProjection["mealType"];
  mealKind: MealProjection["mealKind"];
  updatedAt: Date;
};

function mealProjection(row: MealProjectionRow): MealProjection {
  const { recipeNames } = mealRecipeFields(row);
  const totals = rollupMealTotals(row.recipes);
  const kcal = totals.nutrition.kcal;
  const kcalLabel = hasKnownEstimate(kcal)
    ? formatEstimate(kcal, "kcal", "kcal")
    : kcal.status === "pending"
      ? "nutrition pending"
      : null;
  const costLabel = hasKnownEstimate(totals.cost)
    ? formatEstimate(totals.cost, "cost")
    : null;
  const macroParts = (
    [
      ["P", totals.nutrition.protein],
      ["C", totals.nutrition.carbs],
      ["F", totals.nutrition.fat],
    ] as const
  )
    .filter(([, estimate]) => hasKnownEstimate(estimate))
    .map(
      ([tag, estimate]) => `${tag} ${compactEstimateText(estimate, "macro")}g`,
    );
  return {
    entity: "meal",
    id: parseShortcodeFor("meal", row.shortcode),
    name: row.name,
    date: row.date,
    mealType: row.mealType,
    mealKind: row.mealKind,
    recipeNames,
    kcalLabel,
    costLabel,
    macrosLabel: macroParts.length > 0 ? macroParts.join(" · ") : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The task fields every CalDAV placement renders or routes on. */
const selectTaskProjections = (db: Database | DrizzleTransaction) =>
  unwrapDb(db)
    .select({
      id: task.id,
      shortcode: task.shortcode,
      name: task.name,
      dueDate: task.dueDate,
      dueEndDate: task.dueEndDate,
      status: task.status,
      completedOn: task.completedOn,
      parentTaskId: task.parentTaskId,
      assigneeId: effectiveFieldSql<LedgerPartyId | null>(
        "task",
        "assigneeId",
        "Task",
      ),
      projectId: effectiveFieldSql<ProjectId | null>(
        "task",
        "projectId",
        "Task",
      ),
      subjectProductId: effectiveFieldSql<ProductId | null>(
        "task",
        "subjectProductId",
        "Task",
      ),
      trade: effectiveFieldSql<Trade | null>("task", "trade", "Task"),
      updatedAt: task.updatedAt,
    })
    .from(task);
type TaskProjectionRow = Awaited<
  ReturnType<typeof selectTaskProjections>
>[number];

/** Resolves a page's assignees, projects, products, parents, and subtask counts in batch. */
async function taskProjections(
  db: Database | DrizzleTransaction,
  rows: TaskProjectionRow[],
): Promise<TaskProjection[]> {
  const assignees = [
    ...new Set(rows.flatMap((row) => (row.assigneeId ? [row.assigneeId] : []))),
  ];
  const projectIds = [
    ...new Set(rows.flatMap((row) => (row.projectId ? [row.projectId] : []))),
  ];
  const productIds = [
    ...new Set(
      rows.flatMap((row) =>
        row.subjectProductId ? [row.subjectProductId] : [],
      ),
    ),
  ];
  const parentIds = [
    ...new Set(
      rows.flatMap((row) => (row.parentTaskId ? [row.parentTaskId] : [])),
    ),
  ];
  const topLevelIds: TaskId[] = rows
    .filter((row) => row.parentTaskId === null)
    .map((row) => row.id);
  const rawDb = unwrapDb(db);
  const [members, projects, products, parents, subtasks] = await Promise.all([
    assignees.length
      ? rawDb
          .select({
            id: ledgerParty.id,
            userId: ledgerParty.userId,
            name: ledgerParty.name,
          })
          .from(ledgerParty)
          .where(
            and(inArray(ledgerParty.id, assignees), notDeleted(ledgerParty)),
          )
      : [],
    projectIds.length
      ? rawDb
          .select({ id: project.id, name: project.name })
          .from(project)
          .where(and(inArray(project.id, projectIds), notDeleted(project)))
      : [],
    productIds.length
      ? rawDb
          .select({ id: product.id, name: product.name })
          .from(product)
          .where(and(inArray(product.id, productIds), notDeleted(product)))
      : [],
    parentIds.length
      ? rawDb
          .select({ id: task.id, name: task.name })
          .from(task)
          .where(and(inArray(task.id, parentIds), notDeleted(task)))
      : [],
    taskSubtaskCounts(readDatabase(db), topLevelIds),
  ]);
  const memberFor = new Map(members.map((row) => [row.id, row]));
  const projectFor = new Map(projects.map((row) => [row.id, row.name]));
  const productFor = new Map(products.map((row) => [row.id, row.name]));
  const parentFor = new Map(parents.map((row) => [row.id, row.name]));
  return rows.map((row) => {
    const member = row.assigneeId ? memberFor.get(row.assigneeId) : undefined;
    const counts = subtasks.get(row.id);
    return {
      entity: "task",
      id: parseShortcodeFor("task", row.shortcode),
      name: row.name,
      dueDate: row.dueDate,
      dueEndDate: row.dueEndDate,
      status: row.status,
      completedOn: row.completedOn,
      topLevel: row.parentTaskId === null,
      assigneeUserId: member?.userId ?? null,
      assigneeName: member?.name ?? null,
      projectName: row.projectId
        ? (projectFor.get(row.projectId) ?? null)
        : null,
      trade: row.trade,
      subjectProductName: row.subjectProductId
        ? (productFor.get(row.subjectProductId) ?? null)
        : null,
      parentTaskName: row.parentTaskId
        ? (parentFor.get(row.parentTaskId) ?? null)
        : null,
      subtaskCount: counts?.count ?? 0,
      doneSubtaskCount: counts?.doneCount ?? 0,
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

/**
 * Read the full collection in one repeatable snapshot, retaining only one page.
 * The transaction intentionally spans the awaited render/staging callback so
 * concurrent writes cannot make offset pages omit or duplicate records.
 */
export async function visitCalDavProjection(
  db: Database,
  visit: (projections: CalendarProjection[]) => Promise<void>,
  today = householdLocalDate(new Date()),
): Promise<void> {
  const completedCutoff = shiftPlainDate(
    today,
    -REMINDER_COMPLETED_WINDOW_DAYS,
  );
  const completedCutoffAt = householdDateTime(completedCutoff);
  await withTransaction(
    db,
    async (tx) => {
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const page = await getRelationalDb(tx).query.meal.findMany({
          where: {
            RAW: (table: PgTable) => relationalSql(table, notDeleted(meal)),
          },
          columns: mealProjectionColumns,
          with: { recipes: relations.meal.full.with.recipes },
          orderBy: (row, { asc }) => [asc(row.createdAt), asc(row.id)],
          limit: PAGE_SIZE,
          offset,
        });
        await visit(page.map(mealProjection));
        if (page.length < PAGE_SIZE) break;
      }
      for (let offset = 0; ; offset += PAGE_SIZE) {
        // Dated tasks are events; open and recently done top-level tasks are reminders.
        const page = await selectTaskProjections(tx)
          .where(
            and(
              notDeleted(task),
              or(
                isNotNull(task.dueDate),
                isNotNull(task.dueEndDate),
                and(
                  isNull(task.parentTaskId),
                  or(
                    inArray(task.status, ["not_started", "in_progress"]),
                    and(
                      eq(task.status, "done"),
                      or(
                        gte(task.completedOn, completedCutoff),
                        and(
                          isNull(task.completedOn),
                          gte(task.updatedAt, completedCutoffAt),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          )
          .orderBy(asc(task.createdAt), asc(task.id))
          .limit(PAGE_SIZE)
          .offset(offset);
        await visit(await taskProjections(tx, page));
        if (page.length < PAGE_SIZE) break;
      }
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

const caldavContext = (
  db: Database,
  actorId: CalDavWrite["actorId"],
  hooks?: EntityKernelContext["caldavHooks"],
) => {
  const context: EntityKernelContext = {
    ...buildCrudServices(db),
    actorContext: buildActorContext(actorId, "caldav"),
  };
  if (hooks) context.caldavHooks = hooks;
  return context;
};

/**
 * Lock and compare canonical liveness and the fields the written component
 * renders, not a stale DO ETag. Only a reminder renders its completion date.
 */
async function assertExpected(
  tx: DrizzleTransaction,
  projection: CalendarProjection,
  component: "vevent" | "vtodo",
) {
  if (projection.entity === "meal") {
    const [row] = await tx
      .select()
      .from(meal)
      .where(and(eq(meal.shortcode, projection.id), notDeleted(meal)))
      .for("update");
    if (
      !row ||
      row.name !== projection.name ||
      row.date !== projection.date ||
      row.mealType !== projection.mealType
    )
      throw new CalDavError(412, "Meal changed in Cubby", "etag-mismatch");
    return;
  }
  const [row] = await tx
    .select()
    .from(task)
    .where(and(eq(task.shortcode, projection.id), notDeleted(task)))
    .for("update");
  if (
    !row ||
    row.name !== projection.name ||
    row.dueDate !== projection.dueDate ||
    row.dueEndDate !== projection.dueEndDate ||
    row.status !== projection.status ||
    (component === "vtodo" && row.completedOn !== projection.completedOn)
  )
    throw new CalDavError(412, "Task changed in Cubby", "etag-mismatch");
}

/** Client-created resources cannot claim Cubby's canonical shortcode namespace. */
function rejectReservedCalDavIdentity(filename: string, uid: string) {
  const isShortcode = (value: string) =>
    mealShortcode.safeParse(value).success ||
    taskShortcode.safeParse(value).success;
  const filenameStem = filename.endsWith(".ics")
    ? filename.slice(0, -".ics".length)
    : filename;
  const domain = `@${UID_DOMAIN}`;
  const uidStem = uid.endsWith(domain) ? uid.slice(0, -domain.length) : null;
  const reservedUid =
    uidStem !== null &&
    Object.values(CALDAV_UID_SUFFIX).some(
      (suffix) =>
        uidStem.endsWith(suffix) &&
        isShortcode(uidStem.slice(0, uidStem.length - suffix.length)),
    );
  if (isShortcode(filenameStem) || reservedUid)
    throw new CalDavError(
      409,
      "Cubby calendar resource identity is reserved",
      "no-uid-conflict",
    );
}

const todoDue = (input: CalDavTodoInput) =>
  input.dueStart ? { start: input.dueStart, end: input.dueEnd } : null;

/** Crossing the open/done boundary sets status; staying on one side keeps it. */
function todoCompletion(input: CalDavTodoInput, before: TaskProjection) {
  if (input.completed && before.status !== "done")
    return {
      status: "done" as const,
      completedOn: input.completedOn ?? householdLocalDate(new Date()),
    };
  if (!input.completed && before.status === "done")
    return { status: "not_started" as const, completedOn: null };
  return {};
}

/** A reminder that renders the task's current days leaves its stored range alone. */
function todoDueChange(input: CalDavTodoInput, before: TaskProjection) {
  const { begin, last } = taskDueDays(before);
  return begin === input.dueStart && last === (input.dueEnd ?? input.dueStart)
    ? {}
    : { due: todoDue(input) };
}

function eventInput(write: CalDavWrite): CalDavEventInput {
  if (write.input.kind !== "vevent")
    throw new Error(`${write.collection} stores events`);
  return write.input;
}

/**
 * Creates and updates use the canonical kernel. Errors after a repository
 * transaction can be uncertain, so only explicit pre-commit CalDavErrors are
 * classified as definite DAV refusals.
 */
async function mutateCalDavWrite(
  db: Database,
  write: CalDavWrite,
  trade: Trade | undefined,
): Promise<{ shortcode: string }> {
  const input = write.input;
  if (!write.expected) {
    if (write.collection === "meals") {
      const event = eventInput(write);
      const created = await executeEntity(caldavContext(db, write.actorId), {
        action: "create",
        entity: "meal",
        data: {
          date: event.startDate,
          name: event.summary,
          mealType: event.mealType,
        },
      });
      return { shortcode: created.item.id };
    }
    if (!trade) {
      throw new CalDavError(
        422,
        "Task creation requires a valid X-CUBBY-TRADE classification. Create the task in Cubby first if your calendar cannot provide it.",
      );
    }
    const assignment =
      CALDAV_COLLECTION_SPEC[write.collection].visibility === "mine"
        ? await memberAssignment(db, write.actorId)
        : {};
    const schedule =
      input.kind === "vtodo"
        ? {
            due: todoDue(input),
            status: input.completed
              ? ("done" as const)
              : ("not_started" as const),
            completedOn: input.completed
              ? (input.completedOn ?? householdLocalDate(new Date()))
              : null,
          }
        : {
            due: {
              start: input.startDate,
              end: shiftDate(input.endDateExclusive, -1),
            },
            status:
              write.collection === "completed-tasks"
                ? ("done" as const)
                : ("not_started" as const),
          };
    const created = await executeEntity(caldavContext(db, write.actorId), {
      action: "create",
      entity: "task",
      data: {
        name: input.summary,
        ...schedule,
        ...assignment,
        trade,
        projectMode: "inherit",
        subjectProductMode: "inherit",
        projectId: null,
        subjectProductId: null,
        parentTaskId: null,
        sortOrder: null,
      },
    });
    return { shortcode: created.item.id };
  }

  const projection = write.expected.projection;
  const component = input.kind;
  if (projection.entity === "meal") {
    const event = eventInput(write);
    const generatedName = calDavMealTitle(projection.mealType);
    const name =
      projection.name === null && event.summary === generatedName
        ? null
        : event.summary;
    await executeEntity(
      caldavContext(db, write.actorId, {
        meal: {
          beforeUpdate: async (tx) => assertExpected(tx, projection, component),
        },
      }),
      {
        action: "update",
        entity: "meal",
        id: projection.id,
        data: { date: event.startDate, name, mealType: event.mealType },
      },
    );
    return { shortcode: projection.id };
  }
  await executeEntity(
    caldavContext(db, write.actorId, {
      task: {
        beforeUpdate: async (tx) => assertExpected(tx, projection, component),
      },
    }),
    {
      action: "update",
      entity: "task",
      id: projection.id,
      data:
        input.kind === "vtodo"
          ? {
              name: input.summary,
              ...todoDueChange(input, projection),
              ...todoCompletion(input, projection),
            }
          : {
              name: input.summary,
              due: {
                start: input.startDate,
                end: shiftDate(input.endDateExclusive, -1),
              },
            },
    },
  );
  return { shortcode: projection.id };
}

/** My Cubby Reminders assigns new work to the creator's household member. */
async function memberAssignment(db: Database, actorId: UserId) {
  const member = await currentMemberLedgerParty(db, { userId: actorId });
  if (!member)
    throw new CalDavError(
      422,
      "Link your Cubby login to a household member before creating in My Cubby Reminders.",
    );
  return { assigneeId: member.shortcode, assigneeMode: "explicit" as const };
}
