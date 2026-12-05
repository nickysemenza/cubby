import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { buildNutrition } from "@cubby/schemas/nutrition";
import { testShortcode } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { runWithExecutionCtx, setCfEnv } from "~/server/cf-env";
import { withInvocationDb } from "~/server/db";
import {
  getDb,
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import type {
  CalDavCollection,
  CalDavResource,
  CalDavTodoInput,
  CalendarProjection,
} from "~/server/domains/calendar/repo/caldav-types";
import { readMealById } from "~/server/domains/meal/repo/crud";
import { createMealWithEntityId } from "~/server/domains/meal/repo/crud";
import { updateTask } from "~/server/domains/task/repo/crud";

import { scheduleCalendarFeedDirty } from "../repo/client";
import {
  executeCalDavWrite,
  hasCalDavCommitReceipt,
  visitCalDavProjection,
  type CalDavCommitReceipt,
} from "./calendar-caldav";

const loadCalDavProjection = async (
  db: Parameters<typeof visitCalDavProjection>[0],
  today?: string,
) => {
  const projections: CalendarProjection[] = [];
  await visitCalDavProjection(
    db,
    async (page) => {
      projections.push(...page);
    },
    today,
  );
  return { projections };
};

const expectedResource = (
  projection: CalendarProjection,
  collection: CalDavCollection,
) =>
  ({
    collection,
    filename: `${projection.id}.ics`,
    uid: `${projection.id}@cubby.nickysemenza.com`,
    body: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
    etag: '"existing"',
    start: "2026-09-07T00:00:00.000Z",
    end: "2026-09-08T00:00:00.000Z",
    projection,
  }) satisfies CalDavResource;

const reminder = (fields: Partial<CalDavTodoInput> = {}): CalDavTodoInput => ({
  kind: "vtodo",
  uid: "faucet@example.test",
  summary: "Fix the leaky faucet",
  dueStart: null,
  dueEnd: null,
  completed: false,
  completedOn: null,
  ...fields,
});

describe("CalDAV canonical mutation seam", () => {
  const ctx = withTestDb();
  const storedTask = async (shortcode: string) =>
    getDb(ctx.db).query.task.findFirst({
      where: {
        RAW: (row, { eq }) => relationalSql(row, eq(row.shortcode, shortcode)),
      },
    });
  const createReminder = (
    input: CalDavTodoInput,
    classifyTrade: () => Promise<"plumbing" | null> = async () => "plumbing",
    collection: CalDavCollection = "reminders",
  ) =>
    executeCalDavWrite(
      ctx.db,
      {
        actorId: ctx.actor.userId,
        collection,
        filename: `${input.uid}.ics`,
        expected: null,
        input,
      },
      { classifyTrade },
    );

  it("classifies a new reminder's trade from its title and saves it as other when classification is unavailable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      // SILENT: assertion target only, not the code under test.
    });
    const classified = await createReminder(reminder());
    expect(classified.projection).toMatchObject({
      name: "Fix the leaky faucet",
      dueDate: null,
      dueEndDate: null,
      status: "not_started",
      topLevel: true,
    });
    expect((await storedTask(classified.shortcode))?.trade).toBe("plumbing");

    for (const [uid, classifyTrade] of [
      [
        "outage@example.test",
        async () => {
          throw new Error("synthetic AI outage");
        },
      ],
      ["unsure@example.test", async () => null],
    ] as const) {
      const created = await createReminder(reminder({ uid }), classifyTrade);
      expect((await storedTask(created.shortcode))?.trade).toBe("other");
    }
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();

    const classify = vi.fn(async () => "plumbing" as const);
    const explicit = await createReminder(
      reminder({ uid: "explicit@example.test", trade: "finishes" }),
      classify,
    );
    expect(classify).not.toHaveBeenCalled();
    expect((await storedTask(explicit.shortcode))?.trade).toBe("finishes");
  });

  it("assigns My Cubby Reminders creates to the signed-in member and refuses an unlinked login", async () => {
    await expect(
      createReminder(reminder(), undefined, "my-reminders"),
    ).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining("household member"),
    });
    expect(await getDb(ctx.db).query.task.findMany()).toHaveLength(0);
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic reminders member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const created = await createReminder(
      reminder({ dueStart: "2026-09-07" }),
      undefined,
      "my-reminders",
    );
    expect(created.projection).toMatchObject({
      dueDate: "2026-09-07",
      dueEndDate: null,
      assigneeUserId: ctx.actor.userId,
    });
    expect((await loadCalDavProjection(ctx.db)).projections).toContainEqual(
      created.projection,
    );
  });

  it("checks off and reopens a reminder without churning its dates or in-progress status", async () => {
    const event = await executeCalDavWrite(ctx.db, {
      actorId: ctx.actor.userId,
      collection: "tasks",
      filename: "gutters.ics",
      expected: null,
      input: {
        kind: "vevent",
        uid: "gutters@example.test",
        summary: "Clean the gutters",
        trade: "landscaping",
        startDate: "2026-09-07",
        endDateExclusive: "2026-09-08",
        mealType: null,
      },
    });
    const put = async (
      projection: CalendarProjection,
      fields: Partial<CalDavTodoInput>,
    ) => {
      const written = await executeCalDavWrite(ctx.db, {
        actorId: ctx.actor.userId,
        collection: "reminders",
        filename: `${projection.id}.ics`,
        expected: expectedResource(projection, "reminders"),
        input: reminder({
          uid: `${projection.id}-todo@cubby.nickysemenza.com`,
          summary: "Clean the gutters",
          dueStart: "2026-09-07",
          ...fields,
        }),
      });
      if (written.projection.entity !== "task")
        throw new Error("Expected a task projection");
      return written.projection;
    };
    const audits = async () =>
      (
        await getDb(ctx.db).query.auditLog.findMany({
          where: {
            RAW: (row, { eq }) => relationalSql(row, eq(row.channel, "caldav")),
          },
        })
      ).length;

    const done = await put(event.projection, {
      completed: true,
      completedOn: "2026-09-08",
    });
    expect(done).toMatchObject({
      status: "done",
      completedOn: "2026-09-08",
      dueDate: "2026-09-07",
      dueEndDate: "2026-09-07",
    });
    // Reminders echoes the check-off; nothing it renders changed.
    const before = await audits();
    const { updatedAt: _touched, ...rendered } = done;
    expect(
      await put(done, { completed: true, completedOn: "2026-09-09" }),
    ).toMatchObject(rendered);
    expect(await audits()).toBe(before);

    const reopened = await put(done, { completed: false });
    expect(reopened).toMatchObject({
      status: "not_started",
      completedOn: null,
    });
    await updateTask(ctx.db, reopened.id, { status: "in_progress" }, ctx.actor);
    const started = { ...reopened, status: "in_progress" as const };
    expect(
      await put(started, { summary: "Clean the gutters and downspouts" }),
    ).toMatchObject({
      name: "Clean the gutters and downspouts",
      status: "in_progress",
    });

    await updateTask(
      ctx.db,
      reopened.id,
      { status: "done", completedOn: "2026-09-10" },
      ctx.actor,
    );
    await expect(
      put(
        {
          ...started,
          name: "Clean the gutters and downspouts",
          status: "done",
        },
        { completed: true },
      ),
    ).rejects.toMatchObject({ status: 412 });
  });

  it("hydrates task and meal metadata for CalDAV notes and filters old completed reminders", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const proj = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic Kitchen",
      defaultTrade: "electrical",
    });
    const prod = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic Range Hood",
    });
    const parent = await insertFieldsFixture(ctx.db, "task", {
      name: "Install hood",
      status: "in_progress",
      projectId: proj.id,
      projectMode: "explicit",
      assigneeId: member.id,
      assigneeMode: "explicit",
      subjectProductId: prod.id,
      subjectProductMode: "explicit",
      trade: null,
    });
    await insertFieldsFixture(ctx.db, "task", {
      name: "Mount bracket",
      status: "done",
      parentTaskId: parent.id,
      trade: "building",
    });
    await insertFieldsFixture(ctx.db, "task", {
      name: "Wire switch",
      status: "not_started",
      parentTaskId: parent.id,
      trade: "electrical",
    });
    const recentDone = await insertFieldsFixture(ctx.db, "task", {
      name: "Recent done undated",
      status: "done",
      completedOn: "2026-08-20",
      trade: "other",
    });
    const oldDone = await insertFieldsFixture(ctx.db, "task", {
      name: "Old done undated",
      status: "done",
      completedOn: "2026-08-01",
      trade: "other",
    });
    const macroValues: Record<string, number> = {
      kcal: 1240,
      protein: 68,
      carbs: 110,
      fat: 42,
    };
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic Carnitas",
      totalsComputedAt: new Date("2026-09-01T00:00:00Z"),
      totals: {
        cost: {
          status: "complete",
          lower: 18.5,
          upper: null,
          coverage: { covered: 1, total: 1 },
        },
        nutrition: buildNutrition((key) =>
          key in macroValues
            ? {
                status: "complete",
                lower: macroValues[key]!,
                upper: null,
                coverage: { covered: 1, total: 1 },
              }
            : { status: "unavailable", reason: "no_data" },
        ),
      },
    });
    const { output: plannedMeal } = await createMealWithEntityId(
      ctx.db,
      {
        date: "2026-09-15",
        name: "Taco Night",
        mealType: "dinner",
        mealKind: "cooked",
        recipes: [{ recipeId: recipe.shortcode, scale: 1 }],
      },
      ctx.actor,
    );

    const { projections } = await loadCalDavProjection(ctx.db, "2026-09-15");
    expect(projections).toContainEqual(
      expect.objectContaining({
        entity: "task",
        id: parent.shortcode,
        projectName: "Synthetic Kitchen",
        trade: "electrical",
        assigneeUserId: ctx.actor.userId,
        assigneeName: "Synthetic Member",
        subjectProductName: "Synthetic Range Hood",
        subtaskCount: 2,
        doneSubtaskCount: 1,
      }),
    );
    expect(projections).toContainEqual(
      expect.objectContaining({
        entity: "task",
        id: recentDone.shortcode,
      }),
    );
    expect(projections).not.toContainEqual(
      expect.objectContaining({
        entity: "task",
        id: oldDone.shortcode,
      }),
    );
    expect(projections).toContainEqual(
      expect.objectContaining({
        entity: "meal",
        id: plannedMeal.id,
        mealKind: "cooked",
        recipeNames: ["Synthetic Carnitas"],
        kcalLabel: expect.stringContaining("1,240"),
        costLabel: expect.stringContaining("$18.50"),
        macrosLabel: "P 68g · C 110g · F 42g",
      }),
    );
  });

  it("creates a Task through the canonical kernel and preserves CalDAV attribution", async () => {
    let receipt: CalDavCommitReceipt | undefined;
    const result = await executeCalDavWrite(
      ctx.db,
      {
        actorId: ctx.actor.userId,
        collection: "tasks",
        filename: "client-event.ics",
        expected: null,
        input: {
          kind: "vevent",
          uid: "client-event@example.test",
          summary: "CalDAV task",
          trade: "planning",
          startDate: "2026-09-07",
          endDateExclusive: "2026-09-08",
          mealType: null,
        },
      },
      {
        prepareReceipt: async (prepared) => {
          receipt = prepared;
        },
      },
    );
    expect(receipt).toBeDefined();
    if (!receipt) return;
    expect(
      await hasCalDavCommitReceipt(ctx.db, { ...receipt, entity: "task" }),
    ).toBe(true);
    expect(
      await hasCalDavCommitReceipt(ctx.db, {
        ...receipt,
        shortcode: testShortcode("task", "unrelated"),
        entity: "task",
      }),
    ).toBe(false);

    expect((await loadCalDavProjection(ctx.db)).projections).toContainEqual(
      expect.objectContaining({
        entity: "task",
        id: result.shortcode,
        name: "CalDAV task",
        dueDate: "2026-09-07",
        dueEndDate: "2026-09-07",
      }),
    );
    const audit = await getDb(ctx.db).query.auditLog.findMany({
      where: {
        RAW: (row, { eq }) => relationalSql(row, eq(row.channel, "caldav")),
      },
    });
    expect(audit).toHaveLength(1);

    const unchanged = await executeCalDavWrite(ctx.db, {
      actorId: ctx.actor.userId,
      collection: "tasks",
      filename: "client-event.ics",
      expected: expectedResource(result.projection, "tasks"),
      input: {
        kind: "vevent",
        uid: "client-event@example.test",
        summary: "CalDAV task",
        startDate: "2026-09-07",
        endDateExclusive: "2026-09-08",
        mealType: null,
      },
    });
    expect(unchanged.shortcode).toBe(result.shortcode);
    expect(unchanged.projection).toMatchObject({
      name: "CalDAV task",
      dueDate: "2026-09-07",
    });
    expect(
      await getDb(ctx.db).query.auditLog.findMany({
        where: {
          RAW: (row, { isNull }) => relationalSql(row, isNull(row.provenance)),
        },
      }),
    ).toHaveLength(1);

    let committed: CalDavCommitReceipt | undefined;
    await expect(
      withTransactionDatabase(ctx.db, async (db) => {
        await runAfterCommit(db, async () => {
          throw new Error("synthetic effect failure after commit");
        });
        return executeCalDavWrite(
          db,
          {
            actorId: ctx.actor.userId,
            collection: "tasks",
            filename: "client-event.ics",
            expected: expectedResource(result.projection, "tasks"),
            input: {
              kind: "vevent",
              uid: "client-event@example.test",
              summary: "Saved despite effect failure",
              startDate: "2026-09-08",
              endDateExclusive: "2026-09-09",
              mealType: null,
            },
          },
          {
            prepareReceipt: async (prepared) => {
              committed = prepared;
            },
          },
        );
      }),
    ).rejects.toThrow(
      "Transaction committed, but an after-commit effect failed",
    );
    expect(committed).toBeDefined();
    if (!committed) return;
    expect(
      await hasCalDavCommitReceipt(ctx.db, { ...committed, entity: "task" }),
    ).toBe(true);
    expect((await loadCalDavProjection(ctx.db)).projections).toContainEqual(
      expect.objectContaining({
        id: result.shortcode,
        name: "Saved despite effect failure",
      }),
    );
  });

  it("refuses an unclassified new task before writing", async () => {
    await expect(
      executeCalDavWrite(ctx.db, {
        actorId: ctx.actor.userId,
        collection: "tasks",
        filename: "unclassified.ics",
        expected: null,
        input: {
          kind: "vevent",
          uid: "unclassified@example.test",
          summary: "Needs a trade",
          startDate: "2026-09-07",
          endDateExclusive: "2026-09-08",
          mealType: null,
        },
      }),
    ).rejects.toMatchObject({ status: 422 });
    let abandoned: CalDavCommitReceipt | undefined;
    await expect(
      executeCalDavWrite(
        ctx.db,
        {
          actorId: ctx.actor.userId,
          collection: "tasks",
          filename: "abandoned.ics",
          expected: null,
          input: {
            kind: "vevent",
            uid: "abandoned@example.test",
            summary: "Rolled back task",
            trade: "planning",
            startDate: "2026-09-07",
            endDateExclusive: "2026-09-08",
            mealType: null,
          },
        },
        {
          prepareReceipt: async (receipt) => {
            abandoned = receipt;
            throw new Error("synthetic interruption before commit");
          },
        },
      ),
    ).rejects.toThrow("synthetic interruption before commit");
    expect(abandoned).toBeDefined();
    if (!abandoned) return;
    expect(
      await hasCalDavCommitReceipt(ctx.db, { ...abandoned, entity: "task" }),
    ).toBe(false);
    expect(await getDb(ctx.db).query.task.findMany()).toHaveLength(0);
  });

  it("keeps an unnamed meal unnamed when its generated title is echoed, then updates it canonically", async () => {
    const { output: meal } = await createMealWithEntityId(
      ctx.db,
      { date: "2026-09-07", name: null, mealType: "breakfast" },
      ctx.actor,
    );
    const before = (await loadCalDavProjection(ctx.db)).projections.find(
      (value) => value.entity === "meal" && value.id === meal.id,
    );
    if (!before || before.entity !== "meal")
      throw new Error("meal projection missing");
    await executeCalDavWrite(ctx.db, {
      actorId: ctx.actor.userId,
      collection: "meals",
      filename: `${meal.id}.ics`,
      expected: expectedResource(before, "meals"),
      input: {
        kind: "vevent",
        uid: `${meal.id}@cubby.nickysemenza.com`,
        summary: "Breakfast",
        startDate: "2026-09-07",
        endDateExclusive: "2026-09-08",
        mealType: "breakfast",
      },
    });
    const mealRow = await getDb(ctx.db).query.meal.findFirst({
      where: {
        RAW: (row, { eq }) => relationalSql(row, eq(row.shortcode, meal.id)),
      },
    });
    if (!mealRow) throw new Error("meal row missing");
    expect((await readMealById(ctx.db, mealRow.id))?.name).toBeNull();

    const echoed = (await loadCalDavProjection(ctx.db)).projections.find(
      (value) => value.entity === "meal" && value.id === meal.id,
    );
    if (!echoed || echoed.entity !== "meal")
      throw new Error("meal projection missing");
    await executeCalDavWrite(ctx.db, {
      actorId: ctx.actor.userId,
      collection: "meals",
      filename: `${meal.id}.ics`,
      expected: expectedResource(echoed, "meals"),
      input: {
        kind: "vevent",
        uid: `${meal.id}@cubby.nickysemenza.com`,
        summary: "Brunch out",
        startDate: "2026-09-08",
        endDateExclusive: "2026-09-09",
        mealType: "brunch",
      },
    });
    expect((await loadCalDavProjection(ctx.db)).projections).toContainEqual(
      expect.objectContaining({
        entity: "meal",
        id: meal.id,
        name: "Brunch out",
        date: "2026-09-08",
        mealType: "brunch",
      }),
    );
  });

  it("creates completed tasks and refuses a stale compare-and-set after a canonical update", async () => {
    const create = {
      actorId: ctx.actor.userId,
      collection: "completed-tasks" as const,
      filename: "completed.ics",
      expected: null,
      input: {
        kind: "vevent" as const,
        uid: "completed@example.test",
        summary: "Done task",
        trade: "planning" as const,
        startDate: "2026-09-07",
        endDateExclusive: "2026-09-08",
        mealType: null,
      },
    };
    const result = await executeCalDavWrite(ctx.db, create);
    const projection = (await loadCalDavProjection(ctx.db)).projections.find(
      (value) => value.entity === "task" && value.id === result.shortcode,
    );
    if (!projection || projection.entity !== "task")
      throw new Error("task projection missing");
    expect(projection.status).toBe("done");
    await updateTask(
      ctx.db,
      projection.id,
      { status: "not_started" },
      ctx.actor,
    );
    await expect(
      executeCalDavWrite(ctx.db, {
        ...create,
        expected: expectedResource(projection, "completed-tasks"),
        input: { ...create.input, summary: "Stale overwrite" },
      }),
    ).rejects.toMatchObject({ status: 412 });
  });
});

describe("durable calendar dirty-mark fallback", () => {
  const ctx = withTestDb();
  afterEach(() => {
    setCfEnv(undefined);
  });
  it("hands one failed mark to a durable Job that survives a failed queue wake", async () =>
    withInvocationDb(ctx.databaseUrl, async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {
        // SILENT: assertion target only, not the code under test.
      });
      const markDirty = vi
        .fn()
        .mockRejectedValue(new Error("stub RPC failure"));
      const sendBatch = vi.fn().mockRejectedValue(new Error("queue down"));
      setCfEnv(
        fromPartial<Env>({
          CALENDAR_FEED: { getByName: () => ({ markDirty }) },
          BACKGROUND_QUEUE: { sendBatch },
        }),
      );

      const tasks: Promise<unknown>[] = [];
      await runWithExecutionCtx(
        { waitUntil: (task) => tasks.push(task) },
        async () => {
          scheduleCalendarFeedDirty("test.write");
        },
        "https://cubby.example",
      );
      await expect(tasks[0]).resolves.toBeUndefined();
      expect(markDirty).toHaveBeenCalledTimes(1);
      // The fallback's wake is its own retained task, with its own bounded retries.
      await Promise.all(tasks);
      expect(consoleError).toHaveBeenCalledWith(
        expect.objectContaining({
          source: "kernel.dirty",
          error: expect.objectContaining({ message: "queue down" }),
        }),
      );
      expect(
        (
          await getDb(ctx.db).execute(
            sql`SELECT name FROM "Pass" WHERE name = 'calendar.invalidate'`,
            "objects",
          )
        ).length > 0,
      ).toBe(true);
      consoleError.mockRestore();
    }));
});

// Existing pending writes must remain unresolved when exact commit evidence is unavailable.
it("preserves populated Calendar SQLite state while adding commit evidence", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    for (const name of [
      "20260907210455_bright_tyger_tiger",
      "20260908023453_watery_tomas",
    ])
      sqlite.exec(
        readFileSync(
          new URL(`../repo/migrations/${name}/migration.sql`, import.meta.url),
          "utf8",
        ),
      );
    sqlite.exec(`
      INSERT INTO calendar_meta (id, generation, dirty_reason, dirty_sequence) VALUES (1, 7, 'pending', 12);
      INSERT INTO calendar_credentials VALUES ('synthetic-owner', 'synthetic-login', 'synthetic-hash', '2026-09-07T00:00:00Z');
      INSERT INTO calendar_identities VALUES ('synthetic-record', 'meal', 'client.ics', 'client@example.test');
      INSERT INTO calendar_uncertain_writes VALUES ('meal', 'meals', 'client.ics', 'client@example.test', NULL, '2026-09-07T00:00:00Z');
      INSERT INTO calendar_documents VALUES ('meals', 'synthetic-document', 'synthetic-etag', '2026-09-07T00:00:00Z', 7, 1);
    `);
    const tables = [
      "calendar_meta",
      "calendar_credentials",
      "calendar_identities",
      "calendar_documents",
    ];
    const before = tables.map((table) =>
      sqlite.prepare(`SELECT * FROM ${table}`).all(),
    );
    sqlite.exec(
      readFileSync(
        new URL(
          "../repo/migrations/20261107171347_flashy_lester/migration.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    expect(
      tables.map((table) => sqlite.prepare(`SELECT * FROM ${table}`).all()),
    ).toEqual(before);
    expect(
      sqlite.prepare("SELECT * FROM calendar_uncertain_writes").get(),
    ).toMatchObject({
      filename: "client.ics",
      uid: "client@example.test",
      shortcode: null,
      audit_id: null,
    });
  } finally {
    sqlite.close();
  }
});
