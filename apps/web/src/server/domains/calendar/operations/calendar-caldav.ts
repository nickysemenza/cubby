/** PostgreSQL half of CalDAV: canonical projections and entity-kernel writes. */
import { buildActorContext } from "@cubby/schemas/context";
import {
  type LedgerPartyId,
  type UserId,
  mealShortcode,
  parseShortcodeFor,
  taskShortcode,
} from "@cubby/schemas/identifiers";
import { MEAL_TYPE_LABELS } from "@cubby/schemas/meal-classification";
import { tradeSchema, type Trade } from "@cubby/schemas/task-fields";
import { createLogger } from "@cubby/worker-tracing";
import { and, asc, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import {
  getDb,
  runBeforeCommitDatabase,
  unwrapDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { auditLog, ledgerParty, meal, task } from "~/server/db/schema";
import {
  CALDAV_COLLECTION_SPEC,
  CALDAV_UID_SUFFIX,
  CalDavError,
  REMINDER_STATUSES,
  taskDueDays,
  type CalDavEventInput,
  type CalDavTodoInput,
  type CalDavWrite,
  type CalendarEntity,
  type CalendarProjection,
  type TaskProjection,
} from "~/server/domains/calendar/repo/caldav-types";
import { UID_DOMAIN } from "~/server/domains/calendar/repo/contracts";
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";
import { buildCrudServices } from "~/server/http/request-context";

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
  return withTransactionDatabase(db, async (transactionDb) => {
    const { result, auditIds } = await withAuditReceipts(() =>
      mutateCalDavWrite(transactionDb, write, trade),
    );
    const entity = CALDAV_COLLECTION_SPEC[write.collection].entity;
    const table = entity === "meal" ? meal : task;
    const [receipt] = await getDb(transactionDb)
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
      const [row] = await getDb(transactionDb)
        .select({
          name: meal.name,
          date: meal.date,
          mealType: meal.mealType,
          updatedAt: meal.updatedAt,
        })
        .from(meal)
        .where(and(eq(meal.shortcode, result.shortcode), notDeleted(meal)));
      if (!row) throw new Error("Written meal is unavailable");
      projection = {
        ...row,
        entity,
        id: parseShortcodeFor("meal", result.shortcode),
        updatedAt: timestamp(row.updatedAt),
      };
    } else {
      const rows = await selectTaskProjections(transactionDb).where(
        and(eq(task.shortcode, result.shortcode), notDeleted(task)),
      );
      const [written] = await taskProjections(transactionDb, rows);
      if (!written) throw new Error("Written task is unavailable");
      projection = written;
    }
    // Capture after validation/fences, but before COMMIT, including caller-owned boundaries.
    if (receipt)
      await runBeforeCommitDatabase(
        transactionDb,
        async () => {
          await ports.prepareReceipt?.(receipt);
        },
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
  const { inferFieldSuggestions } =
    await import("~/server/ai/operations/ai.server");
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

const timestamp = (value: Date) => value.toISOString();

/** The task fields every CalDAV placement renders or routes on. */
const selectTaskProjections = (db: Database | DrizzleTransaction) =>
  unwrapDb(db)
    .select({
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
      updatedAt: task.updatedAt,
    })
    .from(task);
type TaskProjectionRow = Awaited<
  ReturnType<typeof selectTaskProjections>
>[number];

/** Resolves a page's effective assignees to logins in one batch. */
async function taskProjections(
  db: Database | DrizzleTransaction,
  rows: TaskProjectionRow[],
): Promise<TaskProjection[]> {
  const assignees = [
    ...new Set(rows.flatMap((row) => (row.assigneeId ? [row.assigneeId] : []))),
  ];
  const members = assignees.length
    ? await unwrapDb(db)
        .select({ id: ledgerParty.id, userId: ledgerParty.userId })
        .from(ledgerParty)
        .where(and(inArray(ledgerParty.id, assignees), notDeleted(ledgerParty)))
    : [];
  const loginFor = new Map(members.map((row) => [row.id, row.userId]));
  return rows.map((row) => ({
    entity: "task",
    id: parseShortcodeFor("task", row.shortcode),
    name: row.name,
    dueDate: row.dueDate,
    dueEndDate: row.dueEndDate,
    status: row.status,
    completedOn: row.completedOn,
    topLevel: row.parentTaskId === null,
    assigneeUserId: row.assigneeId
      ? (loginFor.get(row.assigneeId) ?? null)
      : null,
    updatedAt: timestamp(row.updatedAt),
  }));
}

/**
 * Read the full collection in one repeatable snapshot, retaining only one page.
 * The transaction intentionally spans the awaited render/staging callback so
 * concurrent writes cannot make offset pages omit or duplicate records.
 */
export async function visitCalDavProjection(
  db: Database,
  visit: (projections: CalendarProjection[]) => Promise<void>,
): Promise<void> {
  await withTransaction(
    db,
    async (tx) => {
      for (let offset = 0; ; offset += PAGE_SIZE) {
        const page = await tx.query.meal.findMany({
          where: {
            RAW: (table: PgTable) => relationalSql(table, notDeleted(meal)),
          },
          columns: {
            shortcode: true,
            name: true,
            date: true,
            mealType: true,
            updatedAt: true,
          },
          orderBy: (row, { asc }) => [asc(row.createdAt), asc(row.id)],
          limit: PAGE_SIZE,
          offset,
        });
        await visit(
          page.map((row) => ({
            entity: "meal",
            id: parseShortcodeFor("meal", row.shortcode),
            name: row.name,
            date: row.date,
            mealType: row.mealType,
            updatedAt: timestamp(row.updatedAt),
          })),
        );
        if (page.length < PAGE_SIZE) break;
      }
      for (let offset = 0; ; offset += PAGE_SIZE) {
        // Dated tasks are events; open and done top-level tasks are reminders.
        const page = await selectTaskProjections(tx)
          .where(
            and(
              notDeleted(task),
              or(
                isNotNull(task.dueDate),
                isNotNull(task.dueEndDate),
                and(
                  isNull(task.parentTaskId),
                  inArray(task.status, [...REMINDER_STATUSES]),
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

const expectedProjection = (write: CalDavWrite) => {
  if (!write.expected)
    throw new CalDavError(
      412,
      "CalDAV resource no longer exists",
      "etag-mismatch",
    );
  return write.expected.projection;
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
    const assignment = CALDAV_COLLECTION_SPEC[write.collection].perUser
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

  const projection = expectedProjection(write);
  const component = input.kind;
  if (projection.entity === "meal") {
    const event = eventInput(write);
    const generatedName = projection.mealType
      ? MEAL_TYPE_LABELS[projection.mealType]
      : "Meal";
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
