import type { DurableObjectState } from "@cloudflare/workers-types";
import { userId } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import {
  evictDurableObject,
  runInDurableObject,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { createDAVClient } from "tsdav";
import { describe, expect, it, vi } from "vite-plus/test";

import { renderCalDavResources } from "../service/caldav-ics";
import {
  defaultCalDavIdentity,
  type CalDavResource,
  type TaskProjection,
} from "./caldav-types";
import migration from "./migrations/20260907210455_bright_tyger_tiger/migration.sql?raw";
import resetMigration from "./migrations/20260908023453_watery_tomas/migration.sql?raw";
import receiptMigration from "./migrations/20261107171347_flashy_lester/migration.sql?raw";
import { CalendarSqlStore } from "./sql-store";

const ORIGIN = "https://calendar-test.example";
const OWNER = userId.parse("calendar-test-user");
const HOUSEMATE = userId.parse("calendar-housemate");
const subscriptionToken = "subscription-token";
const CALENDAR_PASSWORD = "calendar-test-password";
const CALENDAR_PASSWORD_DIGEST =
  "42f9b364f5962df6102e516eb8553a68ea7d73882794a60b19b32b30ce8ace6d";

const resource = {
  collection: "tasks",
  filename: "task.ics",
  uid: "task-uid@calendar-test.example",
  body: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:task-uid@calendar-test.example\r\nDTSTART;VALUE=DATE:20260907\r\nDTEND;VALUE=DATE:20260908\r\nSUMMARY:Check the filter\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
  etag: '"calendar-resource-etag"',
  start: "2026-09-07T00:00:00.000Z",
  end: "2026-09-08T00:00:00.000Z",
  projection: {
    entity: "task",
    id: testShortcode("task", "calendar-worker-task"),
    name: "Check the filter",
    dueDate: "2026-09-07",
    dueEndDate: "2026-09-08",
    status: "not_started",
    completedOn: null,
    topLevel: true,
    assigneeUserId: null,
    assigneeName: null,
    projectName: null,
    trade: null,
    subjectProductName: null,
    parentTaskName: null,
    subtaskCount: 0,
    doneSubtaskCount: 0,
    updatedAt: "2026-09-07T00:00:00.000Z",
  },
} satisfies CalDavResource;

function task(seed: string, fields: Partial<TaskProjection>): TaskProjection {
  return {
    ...resource.projection,
    id: testShortcode("task", seed),
    name: seed,
    ...fields,
  };
}

/** Every placement the refresh would publish for these synthetic tasks. */
async function rendered(...projections: TaskProjection[]) {
  const resources = [];
  for (const projection of projections)
    resources.push(
      ...(await renderCalDavResources(
        projection,
        (scope) => defaultCalDavIdentity(scope, projection),
        ORIGIN,
        "2026-09-07",
      )),
    );
  return resources;
}

const reminderQuery = (tests = "") =>
  `<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:prop><D:getetag/></D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VTODO">${tests}</C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`;

function publish(store: CalendarSqlStore, resources: CalDavResource[]) {
  const generation = store.beginPublication();
  store.stageResources(generation, resources);
  return store.publish(generation, documents(), ORIGIN);
}

function documents() {
  const base = {
    body: "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
    generatedAt: "2026-09-07T00:00:00.000Z",
    revision: 1,
  };
  const feed = (tag: string, itemCount: number) => ({
    ...base,
    etag: `"${tag}"`,
    itemCount,
  });
  return {
    all: feed("all", 1),
    meals: feed("meals", 0),
    tasks: feed("tasks", 1),
    garden: feed("garden", 0),
    outings: feed("outings", 0),
  } as const;
}

async function davClientFor(stub: Awaited<ReturnType<typeof seededStub>>) {
  const credential = await seedCredential(stub);
  return createDAVClient({
    serverUrl: `${ORIGIN}/api/caldav/`,
    credentials: {
      username: credential.username,
      password: credential.password,
    },
    authMethod: "Basic",
    defaultAccountType: "caldav",
    fetch: async (input, init) => await stub.fetch(new Request(input, init)),
  });
}

function basic(username: string, password: string) {
  return `Basic ${btoa(`${username}:${password}`)}`;
}

function request(
  pathname: string,
  init: RequestInit = {},
  authorization?: string,
) {
  const headers = new Headers(init.headers);
  if (authorization) headers.set("authorization", authorization);
  return new Request(`${ORIGIN}${pathname}`, { ...init, headers });
}

async function expectStatus(response: Promise<Response>, status: number) {
  const value = await response;
  await value.arrayBuffer();
  expect(value.status).toBe(status);
}

async function seededStub(resources: CalDavResource[] = [resource]) {
  const hostname = `calendar-${crypto.randomUUID()}.example`;
  const stub = env.CALENDAR_FEED.getByName(hostname);
  await runInDurableObject(stub, async (_instance, state) => {
    const store = new CalendarSqlStore(state.storage);
    await store.migrate();
    publish(store, resources);
  });
  return stub;
}

async function seedCredential(
  stub: ReturnType<typeof env.CALENDAR_FEED.getByName>,
) {
  const username = "calendar-test-user";
  await runInDurableObject(stub, async (_instance, state) => {
    const store = new CalendarSqlStore(state.storage);
    store.setCredential({
      owner: OWNER,
      username,
      hash: CALENDAR_PASSWORD_DIGEST,
      createdAt: "2026-09-07T00:00:00.000Z",
    });
  });
  return { username, password: CALENDAR_PASSWORD };
}

describe("CalendarFeedDurableObject in workerd", () => {
  it("serves every CalDAV read from seeded DO SQLite without a PostgreSQL refresh", async () => {
    const stub = await seededStub();
    const credential = await seedCredential(stub);
    const authorization = basic(credential.username, credential.password);

    const options = await stub.fetch(
      request("/api/caldav/", { method: "OPTIONS" }),
    );
    expect(options.status).toBe(204);
    expect(options.headers.get("dav")).toContain("calendar-access");

    const discovery = await stub.fetch(
      request(
        "/api/caldav/",
        { method: "PROPFIND", headers: { depth: "0" } },
        authorization,
      ),
    );
    expect(discovery.status).toBe(207);
    expect(await discovery.text()).toContain("current-user-principal");

    const home = await stub.fetch(
      request(
        "/api/caldav/calendars/me/",
        { method: "PROPFIND", headers: { depth: "1" } },
        authorization,
      ),
    );
    expect(home.status).toBe(207);
    expect(await home.text()).toContain("Cubby Completed Tasks");

    const query = await stub.fetch(
      request(
        "/api/caldav/calendars/me/tasks/",
        {
          method: "REPORT",
          headers: { "content-type": "application/xml" },
          body: `<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav"><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"><C:time-range start="20260907T000000Z" end="20260908T000000Z"/></C:comp-filter></C:comp-filter></C:filter></C:calendar-query>`,
        },
        authorization,
      ),
    );
    expect(query.status).toBe(207);
    expect(await query.text()).toContain(resource.filename);

    const multiGet = await stub.fetch(
      request(
        "/api/caldav/calendars/me/tasks/",
        {
          method: "REPORT",
          headers: { "content-type": "application/xml" },
          body: `<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:href>/api/caldav/calendars/me/tasks/${resource.filename}</D:href></C:calendar-multiget>`,
        },
        authorization,
      ),
    );
    expect(multiGet.status).toBe(207);
    expect(await multiGet.text()).toContain(resource.etag);

    const get = await stub.fetch(
      request(
        `/api/caldav/calendars/me/tasks/${resource.filename}`,
        {},
        authorization,
      ),
    );
    expect(get.status).toBe(200);
    expect(get.headers.get("etag")).toBe(resource.etag);
    expect(await get.text()).toContain("Check the filter");

    const head = await stub.fetch(
      request(
        `/api/caldav/calendars/me/tasks/${resource.filename}`,
        { method: "HEAD", headers: { "if-none-match": resource.etag } },
        authorization,
      ),
    );
    expect(head.status).toBe(304);
    expect(await head.text()).toBe("");

    // Reopen populated storage with the v0 ledger: v1 must name receipts without replaying DDL.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "ALTER TABLE __drizzle_migrations DROP COLUMN name",
      );
      state.storage.sql.exec(
        "ALTER TABLE __drizzle_migrations DROP COLUMN applied_at",
      );
      state.storage.sql.exec(
        "UPDATE __drizzle_migrations SET created_at = created_at + 123",
      );
    });
    await evictDurableObject(stub);
    const afterRestart = await stub.fetch(
      request(
        `/api/caldav/calendars/me/tasks/${resource.filename}`,
        {},
        authorization,
      ),
    );
    expect(afterRestart.status).toBe(200);
    expect(afterRestart.headers.get("etag")).toBe(resource.etag);
  });

  it("reports a malformed multiget href as a per-resource 404, not a 503", async () => {
    const stub = await seededStub();
    const credential = await seedCredential(stub);
    const authorization = basic(credential.username, credential.password);

    // RFC 4791 §7.9: an unresolvable href is a per-resource client error, not
    // a whole-request failure — "http://[" is unparseable as a URL.
    const multiGet = await stub.fetch(
      request(
        "/api/caldav/calendars/me/tasks/",
        {
          method: "REPORT",
          headers: { "content-type": "application/xml" },
          body: `<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:href>http://[</D:href></C:calendar-multiget>`,
        },
        authorization,
      ),
    );
    expect(multiGet.status).toBe(207);
    const body = await multiGet.text();
    expect(body).toContain("http://[");
    expect(body).toContain("404 Not Found");
  });

  it("is discoverable and queryable by an independent tsdav client", async () => {
    const stub = await seededStub();
    const client = await davClientFor(stub);

    const calendars = await client.fetchCalendars();
    expect(calendars.map((calendar) => calendar.displayName)).toEqual(
      expect.arrayContaining([
        "Cubby Tasks",
        "Cubby Completed Tasks",
        "Cubby Meals",
      ]),
    );
    const tasks = calendars.find(
      (calendar) => calendar.displayName === "Cubby Tasks",
    );
    expect(tasks).toBeDefined();
    const objects = await client.fetchCalendarObjects({ calendar: tasks! });
    expect(objects).toHaveLength(1);
    expect(objects[0]?.data).toContain("Check the filter");
  });

  it("serves disjoint Reminders lists per member beside events", async () => {
    const mine = task("Call the plumber", {
      dueDate: "2026-09-07",
      dueEndDate: null,
      assigneeUserId: OWNER,
      assigneeName: "Nicky",
      projectName: "Kitchen",
      trade: "plumbing",
    });
    const unassigned = task("Buy furnace filters", {
      dueDate: "2026-09-07",
      dueEndDate: null,
      assigneeUserId: null,
    });
    const done = task("Clean the gutters", {
      dueDate: null,
      dueEndDate: null,
      status: "done",
      completedOn: "2026-09-06",
      assigneeUserId: HOUSEMATE,
      assigneeName: "Alex",
    });
    const stub = await seededStub([
      resource,
      ...(await rendered(mine, unassigned, done)),
    ]);
    const credential = await seedCredential(stub);
    const authorization = basic(credential.username, credential.password);
    const send = async (path: string, init: RequestInit = {}) => {
      const response = await stub.fetch(request(path, init, authorization));
      return { status: response.status, body: await response.text() };
    };
    const query = (collection: string, body: string) =>
      send(`/api/caldav/calendars/me/${collection}/`, {
        method: "REPORT",
        headers: { depth: "1", "content-type": "application/xml" },
        body,
      });
    const href = (collection: string, projection: TaskProjection) =>
      `/api/caldav/calendars/me/${collection}/${projection.id}.ics`;
    const listed = async (collection: string, body: string) => {
      const response = await query(collection, body);
      expect(response.status).toBe(207);
      return [mine, unassigned, done].filter((projection) =>
        response.body.includes(href(collection, projection)),
      );
    };

    const home = await send("/api/caldav/calendars/me/", {
      method: "PROPFIND",
      headers: { depth: "1" },
    });
    expect(home.body).toContain("My Cubby Reminders");
    expect(home.body).toMatch(/name="VTODO"/);
    expect(home.body).toMatch(/getctag[^>]*>1-1</);
    expect(home.body).toContain("#FF9F0AFF");
    expect(home.body).toContain("#0A84FFFF");

    // OWNER's own task appears only in my-reminders; reminders holds unassigned and housemate work.
    expect(await listed("reminders", reminderQuery())).toEqual([
      unassigned,
      done,
    ]);
    expect(
      await listed(
        "reminders",
        reminderQuery(
          '<C:prop-filter name="COMPLETED"><C:is-not-defined/></C:prop-filter>',
        ),
      ),
    ).toEqual([unassigned]);
    expect(
      await listed(
        "reminders",
        reminderQuery(
          '<C:prop-filter name="STATUS"><C:text-match negate-condition="yes">completed</C:text-match></C:prop-filter>',
        ),
      ),
    ).toEqual([unassigned]);
    expect(
      await listed(
        "reminders",
        reminderQuery(
          '<C:prop-filter name="COMPLETED"><C:time-range start="20260901T000000Z"/></C:prop-filter>',
        ),
      ),
    ).toEqual([done]);
    expect(
      await listed(
        "reminders",
        reminderQuery(
          '<C:time-range start="20260907T000000Z" end="20260908T000000Z"/>',
        ),
      ),
    ).toEqual([unassigned]);
    // RFC 4791: a filter for the other component matches nothing, not an error.
    const events = await query(
      "reminders",
      `<C:calendar-query xmlns:C="urn:ietf:params:xml:ns:caldav"><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/></C:comp-filter></C:filter></C:calendar-query>`,
    );
    expect(events.status).toBe(207);
    expect(events.body).not.toContain(".ics");
    const tasksReminders = await query("tasks", reminderQuery());
    expect(tasksReminders.status).toBe(207);
    expect(tasksReminders.body).not.toContain(".ics");

    const personal = await send("/api/caldav/calendars/me/my-reminders/", {
      method: "PROPFIND",
      headers: { depth: "1" },
    });
    expect(personal.body).toContain(href("my-reminders", mine));
    expect(personal.body).not.toContain(href("my-reminders", unassigned));
    expect(personal.body).not.toContain(href("my-reminders", done));
    const reminder = await send(href("my-reminders", mine));
    expect(reminder.status).toBe(200);
    expect(reminder.body).toContain("BEGIN:VTODO");
    expect(reminder.body).toContain("SUMMARY:Call the plumber");
    expect(reminder.body).toContain("DESCRIPTION:Kitchen · Plumbing");
    expect((await send(href("reminders", mine))).status).toBe(404);
    expect((await send(href("my-reminders", done))).status).toBe(404);
    const multiGet = await query(
      "my-reminders",
      `<C:calendar-multiget xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:D="DAV:"><D:href>${href("my-reminders", done)}</D:href></C:calendar-multiget>`,
    );
    expect(multiGet.body).toContain("404 Not Found");
    expect((await stub.inspect(ORIGIN)).caldav?.counts).toEqual({
      tasks: 3,
      completedTasks: 0,
      meals: 0,
      reminders: 3,
      myReminders: 2,
    });
  });

  it("exposes Reminders as a VTODO calendar to an independent tsdav client", async () => {
    const open = task("Call the plumber", { dueDate: null, dueEndDate: null });
    const stub = await seededStub([resource, ...(await rendered(open))]);
    const client = await davClientFor(stub);
    const reminders = (await client.fetchCalendars()).find(
      (calendar) => calendar.displayName === "Cubby Reminders",
    );
    if (!reminders) throw new Error("Expected the Cubby Reminders calendar");
    expect(reminders).toMatchObject({ components: ["VTODO"], ctag: "1-1" });
    // tsdav's default query asks for events, which a reminders list never holds.
    expect(await client.fetchCalendarObjects({ calendar: reminders })).toEqual(
      [],
    );
    const todos = await client.fetchCalendarObjects({
      calendar: reminders,
      filters: [
        {
          "comp-filter": {
            _attributes: { name: "VCALENDAR" },
            "comp-filter": { _attributes: { name: "VTODO" } },
          },
        },
      ],
    });
    expect(todos.map((object) => object.data)).toEqual([
      expect.stringContaining("SUMMARY:Call the plumber"),
    ]);
  });

  it("migrates populated pre-Reminders storage without losing credentials, identities, or uncertain writes", async () => {
    const stub = env.CALENDAR_FEED.getByName(
      `calendar-${crypto.randomUUID()}.example`,
    );
    const legacyProjection = {
      entity: "task",
      id: resource.projection.id,
      name: resource.projection.name,
      dueDate: resource.projection.dueDate,
      dueEndDate: resource.projection.dueEndDate,
      status: resource.projection.status,
      updatedAt: resource.projection.updatedAt,
    };
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      // Rebuild the last pre-Reminders schema from its own migrations.
      for (const table of [
        "__drizzle_migrations",
        "calendar_meta",
        "calendar_resources",
        "calendar_documents",
        "calendar_credentials",
        "calendar_identities",
        "calendar_uncertain_writes",
      ])
        sql.exec(`DROP TABLE ${table}`);
      migrate(drizzle(state.storage), {
        migrations: {
          "20260907210455_bright_tyger_tiger": migration,
          "20260908023453_watery_tomas": resetMigration,
          "20261107171347_flashy_lester": receiptMigration,
        },
      });
      sql.exec(
        "INSERT INTO calendar_meta (id, generation, origin, dirty_sequence) VALUES (1, 1, ?, 4)",
        ORIGIN,
      );
      sql.exec(
        "INSERT INTO calendar_credentials VALUES (?, 'calendar-test-user', ?, '2026-09-07T00:00:00.000Z')",
        OWNER,
        CALENDAR_PASSWORD_DIGEST,
      );
      sql.exec(
        "INSERT INTO calendar_resources VALUES (1, 'tasks', ?, ?, ?, ?, ?, ?, ?, ?)",
        resource.filename,
        resource.uid,
        resource.projection.id,
        resource.body,
        resource.etag,
        resource.start,
        resource.end,
        JSON.stringify(legacyProjection),
      );
      sql.exec(
        "INSERT INTO calendar_identities VALUES (?, 'task', ?, ?)",
        resource.projection.id,
        resource.filename,
        resource.uid,
      );
      sql.exec(
        "INSERT INTO calendar_uncertain_writes VALUES ('task', 'tasks', 'client.ics', 'client@example.test', NULL, '2026-09-07T00:00:00.000Z', NULL)",
      );
    });
    await evictDurableObject(stub);

    const authorization = basic("calendar-test-user", CALENDAR_PASSWORD);
    const get = await stub.fetch(
      request(
        `/api/caldav/calendars/me/tasks/${resource.filename}`,
        {},
        authorization,
      ),
    );
    expect(get.status).toBe(200);
    expect(get.headers.get("etag")).toBe(resource.etag);
    await get.arrayBuffer();
    const inspected = await stub.inspect(ORIGIN);
    expect(inspected.caldav?.uncertainWrites).toEqual([
      {
        collection: "tasks",
        filename: "client.ics",
        shortcode: null,
        startedAt: "2026-09-07T00:00:00.000Z",
      },
    ]);
    // The next alarm republishes the snapshot with the Reminders collections and metadata.
    expect(inspected.dirty).toEqual({
      reason: "caldav-metadata",
      sequence: 6,
    });
    await runInDurableObject(stub, async (_instance, state) => {
      const store = new CalendarSqlStore(state.storage);
      expect(store.identityFor("vevent", resource.projection.id)).toEqual({
        scope: "vevent",
        entity: "task",
        shortcode: resource.projection.id,
        filename: resource.filename,
        uid: resource.uid,
      });
      expect(store.list("tasks", OWNER)[0]?.projection).toEqual({
        ...legacyProjection,
        completedOn: null,
        topLevel: true,
        assigneeUserId: null,
        assigneeName: null,
        projectName: null,
        trade: null,
        subjectProductName: null,
        parentTaskName: null,
        subtaskCount: 0,
        doneSubtaskCount: 0,
      });
      expect(store.ctag()).toBe("1-0");
      await state.storage.deleteAlarm();
    });
  });

  it("answers Calendar.app's account-root principal and home discovery request", async () => {
    const stub = await seededStub();
    const credential = await seedCredential(stub);
    const response = await stub.fetch(
      request(
        "/api/caldav/",
        {
          method: "PROPFIND",
          headers: { depth: "0", "content-type": "application/xml" },
          // Calendar.app sends a property-selection body with independently
          // prefixed DAV and CalDAV namespaces at the account root.
          body: `<A:propfind xmlns:A="DAV:" xmlns:B="urn:ietf:params:xml:ns:caldav" xmlns:O="urn:calendar:optional"><A:prop><A:current-user-principal/><B:calendar-home-set/><A:principal-URL/><O:color/></A:prop></A:propfind>`,
        },
        basic(credential.username, credential.password),
      ),
    );
    const body = await response.text();
    expect(response.status).toBe(207);
    expect(body).toContain("/api/caldav/principals/me/");
    expect(body).toContain("/api/caldav/calendars/me/");
    expect(body).toContain("HTTP/1.1 404 Not Found");
    expect(body).toContain("urn:calendar:optional");
  });

  it("keeps a credential revocable and returns initializing reads without touching PostgreSQL", async () => {
    const stub = env.CALENDAR_FEED.getByName(
      `calendar-${crypto.randomUUID()}.example`,
    );
    const credential = await seedCredential(stub);
    const authorization = basic(credential.username, credential.password);

    const initializing = await stub.fetch(
      request("/api/caldav/calendars/me/tasks/anything.ics", {}, authorization),
    );
    expect(initializing.status).toBe(503);

    await stub.revokeCalendarCredential(OWNER);
    const revoked = await stub.fetch(
      request("/api/caldav/calendars/me/tasks/anything.ics", {}, authorization),
    );
    expect(revoked.status).toBe(401);
  });

  it("serves subscription documents from SQLite and never initializes them through PostgreSQL", async () => {
    const stub = await seededStub();
    await runInDurableObject(stub, async (_instance, state) => {
      const store = new CalendarSqlStore(state.storage);
      store.setToken(subscriptionToken);
    });

    await expect(stub.read("unknown-token", "tasks", null)).resolves.toEqual({
      result: "not_found",
    });
    await expect(
      stub.read(subscriptionToken, "tasks", null),
    ).resolves.toMatchObject({
      result: "served",
      etag: documents().tasks.etag,
      body: documents().tasks.body,
    });
    await expect(
      stub.read(subscriptionToken, "tasks", documents().tasks.etag),
    ).resolves.toEqual({
      result: "not_modified",
      etag: documents().tasks.etag,
      generatedAt: documents().tasks.generatedAt,
      revision: documents().tasks.revision,
      itemCount: documents().tasks.itemCount,
    });

    const noDocumentStub = env.CALENDAR_FEED.getByName(
      `calendar-${crypto.randomUUID()}.example`,
    );
    await runInDurableObject(noDocumentStub, async (_instance, state) => {
      const store = new CalendarSqlStore(state.storage);
      await store.migrate();
      store.setToken(subscriptionToken);
    });
    await expect(
      noDocumentStub.read(subscriptionToken, "tasks", null),
    ).resolves.toEqual({ result: "unavailable" });
  });

  it("blocks uncertain writes without changing published resources", async () => {
    const stub = await seededStub();
    const credential = await seedCredential(stub);
    const authorization = basic(credential.username, credential.password);
    const target = `/api/caldav/calendars/me/tasks/${resource.filename}`;
    const put = async (headers: HeadersInit, body = resource.body) =>
      await stub.fetch(
        request(target, { method: "PUT", headers, body }, authorization),
      );

    await expectStatus(put({ "if-match": '"stale"' }), 412);
    await expectStatus(put({ "if-none-match": "*" }), 412);
    await expectStatus(put({ "if-match": resource.etag }), 503);
    // A missing backend cannot have committed and must not strand the event.
    expect((await stub.inspect(ORIGIN)).caldav?.uncertainWrites).toEqual([]);
    await runInDurableObject(stub, async (_instance, state) => {
      const store = new CalendarSqlStore(state.storage);
      store.startWrite({
        scope: "vevent",
        entity: "task",
        collection: "tasks",
        filename: resource.filename,
        uid: resource.uid,
        shortcode: resource.projection.id,
        startedAt: new Date().toISOString(),
      });
      store.dirty("test.uncertain", ORIGIN);
      await state.storage.deleteAlarm();
    });
    expect((await stub.inspect(ORIGIN)).caldav?.uncertainWrites).toMatchObject([
      {
        collection: "tasks",
        filename: resource.filename,
        shortcode: resource.projection.id,
      },
    ]);

    const blocked = await put({ "if-match": resource.etag });
    expect(blocked.status).toBe(503);
    expect(await blocked.text()).toContain("uncertain write");
    await expectStatus(stub.fetch(request(target, {}, authorization)), 200);

    await evictDurableObject(stub);
    expect((await stub.inspect(ORIGIN)).caldav?.uncertainWrites).toHaveLength(
      1,
    );
    await runInDurableObject(stub, async (_instance, state) => {
      const store = new CalendarSqlStore(state.storage);
      publish(store, [resource]);
      expect(store.uncertainWrites()).toHaveLength(1);
      expect(store.identityFor("vevent", resource.projection.id)).toEqual({
        scope: "vevent",
        entity: "task",
        shortcode: resource.projection.id,
        filename: resource.filename,
        uid: resource.uid,
      });
    });

    const marker = (await stub.inspect(ORIGIN)).caldav?.uncertainWrites[0];
    if (!marker?.shortcode)
      throw new Error("Expected the retained synthetic write");
    expect(
      await stub.verifyUncertainWrite(
        "tasks",
        resource.filename,
        marker.shortcode,
        marker.startedAt,
        ORIGIN,
      ),
    ).toBe(false);
    expect((await stub.inspect(ORIGIN)).caldav?.uncertainWrites).toHaveLength(
      1,
    );
    await stub.clearUncertainWrite("tasks", resource.filename);
    expect((await stub.inspect(ORIGIN)).caldav?.uncertainWrites).toEqual([]);
    await expectStatus(stub.fetch(request(target, {}, authorization)), 200);
    await expectStatus(put({ "if-match": resource.etag }), 503);
  });

  it("accepts If-Match: * on an existing resource (RFC 7232 §3.1)", async () => {
    const stub = await seededStub();
    const credential = await seedCredential(stub);
    const authorization = basic(credential.username, credential.password);
    const target = `/api/caldav/calendars/me/tasks/${resource.filename}`;
    const put = async (headers: HeadersInit, body = resource.body) =>
      await stub.fetch(
        request(target, { method: "PUT", headers, body }, authorization),
      );

    // "*" matches any current representation and must not 412 the way a
    // stale/wrong etag does — the precondition check then lets the write
    // through to the same uncertain-write path a valid etag hits in this
    // Postgres-less test environment (see "blocks uncertain writes" above).
    const response = await put({ "if-match": "*" });
    await response.arrayBuffer();
    expect(response.status).toBe(503);
  });

  // A reset between page writes must retain dirty work and the last complete feed.
  it("discards interrupted staging after eviction and publishes a complete retry", async () => {
    const stub = await seededStub();
    const replacement: CalDavResource = {
      ...resource,
      filename: "replacement.ics",
      uid: "replacement@calendar-test.example",
      projection: {
        ...resource.projection,
        id: testShortcode("task", "replacement"),
      },
    };
    await runInDurableObject(stub, async (instance, state) => {
      const store = new CalendarSqlStore(state.storage);
      store.dirty("test.write", ORIGIN);
      await state.storage.setAlarm(Date.now() - 60_000);
      await instance.markDirty("test.write", ORIGIN);
      expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now());
      await state.storage.deleteAlarm();
      const generation = store.beginPublication();
      store.stageResources(generation, [replacement]);
      expect(store.get("tasks", replacement.filename, OWNER)).toBeNull();
      expect(store.get("tasks", resource.filename, OWNER)?.etag).toBe(
        resource.etag,
      );
      expect(store.document("all")?.revision).toBe(1);
      expect(
        store.identityFor("vevent", replacement.projection.id),
      ).toBeUndefined();
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (_instance, state) => {
      const store = new CalendarSqlStore(state.storage);
      const dirty = store.meta().dirtySequence;
      expect(store.meta().dirtyReason).toBe("test.write");
      expect(await state.storage.getAlarm()).not.toBeNull();
      const generation = store.beginPublication();
      // This would violate the staging primary key if abandoned rows survived.
      store.stageResources(generation, [replacement]);
      // A newer dirty notification arriving during publication must survive.
      store.dirty("test.newer-write", ORIGIN);
      store.publish(generation, documents(), ORIGIN);
      store.clearDirty(dirty);
      expect(store.meta().dirtyReason).toBe("test.newer-write");
      expect(store.list("tasks", OWNER)).toHaveLength(1);
      expect(store.list("tasks", OWNER)[0]).toMatchObject(replacement);
      expect(store.ctag()).toBe("1-2");
      expect(store.document("all")?.revision).toBe(1);
      expect(store.identityFor("vevent", resource.projection.id)?.uid).toBe(
        resource.uid,
      );
      expect(store.identityFor("vevent", replacement.projection.id)?.uid).toBe(
        replacement.uid,
      );
      store.clearDirty(store.meta().dirtySequence);
    });
    // The constructor's re-armed alarm must not refresh a now-clean generation.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.inspect(ORIGIN)).snapshot).toMatchObject({
      revision: 1,
      changeSeq: 2,
    });
  });

  it("keeps publication atomic and identities durable across the cutover reset", async () => {
    const stub = await seededStub();

    await runInDurableObject(
      stub,
      async (_instance, state: DurableObjectState) => {
        const store = new CalendarSqlStore(state.storage);
        const duplicate = { ...resource, filename: "duplicate.ics" };
        expect(() => publish(store, [resource, duplicate])).toThrow(
          expect.objectContaining({
            cause: expect.objectContaining({
              message: expect.stringMatching(/UNIQUE constraint failed/i),
            }),
          }),
        );
        expect(store.meta().generation).toBe(1);
        expect(store.list("tasks", OWNER)).toHaveLength(1);
        await store.migrate();
        expect(store.list("tasks", OWNER)).toHaveLength(1);
        publish(store, []);
        const identity = {
          scope: "vevent" as const,
          entity: "task" as const,
          shortcode: resource.projection.id,
          filename: resource.filename,
          uid: resource.uid,
        };
        expect(store.identityFor("vevent", resource.projection.id)).toEqual(
          identity,
        );
        // Checking off the reminder moves the event too: every placement is replaced.
        const done: TaskProjection = {
          ...resource.projection,
          status: "done",
          completedOn: "2026-09-08",
        };
        const completed: CalDavResource = {
          ...resource,
          collection: "completed-tasks" as const,
          projection: done,
        };
        const [, reminder] = await rendered(done);
        if (!reminder) throw new Error("Expected the done task's reminder");
        const ctag = store.ctag();
        store.startWrite({
          scope: "vevent",
          entity: "task",
          collection: "tasks",
          filename: resource.filename,
          uid: resource.uid,
          shortcode: resource.projection.id,
          startedAt: new Date().toISOString(),
        });
        store.prepareWriteReceipt("tasks", resource.filename, {
          auditId: "synthetic-audit",
          shortcode: resource.projection.id,
        });
        store.publishWrite({ collection: "tasks", identity }, [
          completed,
          reminder,
        ]);
        expect(store.meta().generation).toBe(1);
        expect(store.document("all")?.revision).toBe(1);
        expect(store.ctag()).not.toBe(ctag);
        expect(store.uncertainWrites()).toEqual([]);
        expect(store.list("tasks", OWNER)).toEqual([]);
        expect(store.list("completed-tasks", OWNER)).toHaveLength(1);
        expect(store.list("reminders", OWNER)).toMatchObject([
          { uid: reminder.uid, projection: { status: "done" } },
        ]);
        expect(store.identityFor("vevent", resource.projection.id)?.uid).toBe(
          resource.uid,
        );
        const indexes = state.storage.sql
          .exec<{ name: string }>("PRAGMA index_list('calendar_resources')")
          .toArray()
          .map((row) => String(row.name));
        expect(indexes).toContain("calendar_resource_dates");
        expect(indexes).toContain("calendar_resource_propfind");
      },
    );
  });

  it("skips writes and ctag bumps on unchanged refreshes and diffs only changed rows and documents", async () => {
    const taskA = task("Task A", { dueDate: "2026-09-07", dueEndDate: null });
    const taskB = task("Task B", { dueDate: "2026-09-08", dueEndDate: null });
    const taskC = task("Task C", { dueDate: "2026-09-09", dueEndDate: null });
    const initialResources = await rendered(taskA, taskB);
    const stub = await seededStub(initialResources);

    await runInDurableObject(stub, async (_instance, state) => {
      const store = new CalendarSqlStore(state.storage);
      const initialCtag = store.ctag();
      expect(initialCtag).toBe("1-1");

      // Unchanged resources + ICS documents differing only in DTSTAMP: 0 row writes, same ctag.
      const baseDocs = documents();
      const dtstampOnlyDocs = {
        ...baseDocs,
        all: {
          ...baseDocs.all,
          body: "BEGIN:VCALENDAR\r\nDTSTAMP:20260908T120000Z\r\nEND:VCALENDAR\r\n",
          etag: '"all-dtstamp-only"',
        },
      };
      const firstCount = state.storage.sql
        .exec<{ total: number }>(
          "SELECT COUNT(*) AS total FROM calendar_resources",
        )
        .one().total;
      expect(firstCount).toBe(initialResources.length);

      // Measure actual Cloudflare DO SQLite rowsWritten directly from sql.exec cursors.
      const originalExec = state.storage.sql.exec.bind(state.storage.sql);
      const executed: Array<{
        query: string;
        cursor: ReturnType<typeof originalExec>;
      }> = [];
      const execSpy = vi.spyOn(state.storage.sql, "exec").mockImplementation(((
        query: string,
        ...bindings: unknown[]
      ) => {
        const cursor = originalExec(query, ...bindings);
        executed.push({ query, cursor });
        return cursor;
      }) as typeof state.storage.sql.exec);
      const resetWrites = () => {
        executed.length = 0;
      };
      const writeQueries = () =>
        executed
          .filter((entry) => entry.cursor.rowsWritten > 0)
          .map((entry) => entry.query);
      const totalRowsWritten = () =>
        executed.reduce((sum, entry) => sum + entry.cursor.rowsWritten, 0);

      try {
        const noopGen = store.beginPublication();
        store.stageResources(noopGen, initialResources);
        store.publish(noopGen, dtstampOnlyDocs, ORIGIN);
        expect(totalRowsWritten()).toBe(0);
        expect(store.ctag()).toBe(initialCtag);
        expect(store.document("all")?.etag).toBe('"all"');

        // Update taskA (mark done -> moves tasks -> completed-tasks), drop taskB, add taskC,
        // and change only the tasks ICS document.
        resetWrites();
        const taskADone: TaskProjection = {
          ...taskA,
          status: "done",
          completedOn: "2026-09-08",
        };
        const nextResources = await rendered(taskADone, taskC);
        const changedDocs = {
          ...baseDocs,
          tasks: {
            ...baseDocs.tasks,
            body: "BEGIN:VCALENDAR\r\nSUMMARY:Updated\r\nEND:VCALENDAR\r\n",
            etag: '"tasks-v2"',
            itemCount: 2,
          },
        };
        const diffGen = store.beginPublication();
        store.stageResources(diffGen, nextResources);
        store.publish(diffGen, changedDocs, ORIGIN);

        // Only tasks ICS document updated; meals/all/garden/outings untouched.
        expect(
          writeQueries().filter((q) => q.includes('"calendar_documents"')),
        ).toHaveLength(1);
        expect(totalRowsWritten()).toBeGreaterThan(0);
        expect(store.document("tasks")?.etag).toBe('"tasks-v2"');
        expect(store.document("tasks")?.revision).toBe(2);
        expect(store.document("meals")?.revision).toBe(1);
        expect(store.ctag()).toBe("1-2");
        expect(store.list("completed-tasks", OWNER)).toHaveLength(1);
        expect(
          store.list("tasks", OWNER).map((item) => item.projection.id),
        ).toEqual([taskC.id]);

        // Updating just taskC's summary updates ONLY taskC's rows (taskADone untouched).
        resetWrites();
        const taskCRenamed: TaskProjection = {
          ...taskC,
          name: "Task C renamed",
        };
        const renamedResources = await rendered(taskADone, taskCRenamed);
        const renameGen = store.beginPublication();
        store.stageResources(renameGen, renamedResources);
        store.publish(renameGen, changedDocs, ORIGIN);
        expect(
          writeQueries().filter((q) =>
            q.startsWith('update "calendar_resources"'),
          ),
        ).toHaveLength(2); // vevent + reminders for taskC only
        expect(
          writeQueries().filter((q) => q.includes('"calendar_documents"')),
        ).toHaveLength(0);
        expect(store.ctag()).toBe("1-3");

        // Another unchanged publish after the diff again performs 0 writes.
        resetWrites();
        const secondNoopGen = store.beginPublication();
        store.stageResources(secondNoopGen, renamedResources);
        store.publish(secondNoopGen, changedDocs, ORIGIN);
        expect(totalRowsWritten()).toBe(0);
        expect(store.ctag()).toBe("1-3");
      } finally {
        execSpy.mockRestore();
      }
    });
  });

  it("serves PROPFIND Depth: 1 from covering metadata index with exact UTF-8 byte lengths and zero projection parsing", async () => {
    const emojiTask: CalDavResource = {
      ...resource,
      filename: "emoji.ics",
      uid: "emoji-uid@calendar-test.example",
      body: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:emoji-uid@calendar-test.example\r\nSUMMARY:🌱 Garden & Filter <check>\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
      etag: '"emoji-etag"',
    };
    const stub = await seededStub([emojiTask]);
    const credential = await seedCredential(stub);
    const authorization = basic(credential.username, credential.password);

    const captured: { query: string; bindings: unknown[] }[] = [];
    const response = await runInDurableObject(stub, async (instance, state) => {
      // Corrupt projection JSON directly in SQLite to prove PROPFIND never parses it.
      state.storage.sql.exec(
        "UPDATE calendar_resources SET projection = 'NOT_VALID_JSON' WHERE filename = ?",
        emojiTask.filename,
      );
      const originalExec = state.storage.sql.exec.bind(state.storage.sql);
      const execSpy = vi.spyOn(state.storage.sql, "exec").mockImplementation(((
        query: string,
        ...bindings: unknown[]
      ) => {
        captured.push({ query, bindings });
        return originalExec(query, ...bindings);
      }) as typeof state.storage.sql.exec);
      try {
        const res = await instance.fetch(
          request(
            "/api/caldav/calendars/me/tasks/",
            { method: "PROPFIND", headers: { depth: "1" } },
            authorization,
          ),
        );
        const metadataQuery = captured.find(
          (entry) =>
            entry.query.includes("calendar_resources") &&
            entry.query.includes("byte_length"),
        );
        expect(metadataQuery).toBeDefined();
        expect(metadataQuery!.query).not.toMatch(/\b(body|projection)\b/iu);
        const plan = originalExec<{ detail: string }>(
          `EXPLAIN QUERY PLAN ${metadataQuery!.query}`,
          ...metadataQuery!.bindings,
        )
          .toArray()
          .map((row: { detail: string }) => row.detail)
          .join(" ");
        expect(plan).toContain("COVERING INDEX calendar_resource_propfind");
        return res;
      } finally {
        execSpy.mockRestore();
      }
    });
    expect(response.status).toBe(207);
    const xml = await response.text();
    const expectedBytes = new TextEncoder().encode(emojiTask.body).byteLength;
    expect(xml).toContain(
      `/api/caldav/calendars/me/tasks/${emojiTask.filename}`,
    );
    expect(xml).toContain(`<D:getetag>${emojiTask.etag}</D:getetag>`);
    expect(xml).toContain(
      `<D:getcontentlength>${expectedBytes}</D:getcontentlength>`,
    );
  });

  it("coalesces background mutations at 30s while keeping direct caldav-write fast at 2s", async () => {
    const stub = await seededStub();
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      const beforeBg = Date.now();
      await instance.markDirty("task.update", ORIGIN);
      const bgAlarm = await state.storage.getAlarm();
      expect(bgAlarm).not.toBeNull();
      expect(bgAlarm! - beforeBg).toBeGreaterThanOrEqual(25_000);
      expect(bgAlarm! - beforeBg).toBeLessThanOrEqual(35_000);

      // Quiet-hours deferral in the far future must not be pulled forward by a background markDirty.
      const quietTarget = Date.now() + 3_600_000;
      await state.storage.setAlarm(quietTarget);
      await instance.markDirty("meal.update", ORIGIN);
      expect(await state.storage.getAlarm()).toBe(quietTarget);

      // Direct caldav-write pulls a slower alarm forward to ~2s.
      const beforeWrite = Date.now();
      await instance.markDirty("caldav-write", ORIGIN);
      const writeAlarm = await state.storage.getAlarm();
      expect(writeAlarm).not.toBeNull();
      expect(writeAlarm! - beforeWrite).toBeGreaterThanOrEqual(1_000);
      expect(writeAlarm! - beforeWrite).toBeLessThanOrEqual(5_000);
      await state.storage.deleteAlarm();
    });
  });

  it("refuses operator SQL queries and writes while allowing schema inspection", async () => {
    const stub = await seededStub();
    expect(await stub.operatorSql({ kind: "schema" })).toMatchObject({
      ok: true,
    });
    expect(
      await stub.operatorSql({
        kind: "query",
        sql: "SELECT token FROM calendar_meta",
      }),
    ).toEqual({
      ok: false,
      error: "Operator SQL queries are disabled on CalendarFeedDurableObject",
    });
    expect(
      await stub.operatorSql({
        kind: "execute",
        sql: "DELETE FROM calendar_meta",
      }),
    ).toEqual({
      ok: false,
      error: "Operator SQL queries are disabled on CalendarFeedDurableObject",
    });
  });

  it("verifies subscription feed tokens in constant time and rejects empty or mismatched tokens", async () => {
    const stub = await seededStub();
    // Before a token is configured, even an empty string is refused.
    expect(await stub.read("", "all", null)).toEqual({ result: "not_found" });
    await runInDurableObject(stub, (_instance, state) => {
      new CalendarSqlStore(state.storage).setToken(subscriptionToken);
    });
    expect(await stub.read("", "all", null)).toEqual({ result: "not_found" });
    expect(await stub.read("wrong-token", "all", null)).toEqual({
      result: "not_found",
    });
    expect(await stub.read(subscriptionToken, "all", null)).toMatchObject({
      result: "served",
      etag: '"all"',
    });
  });
});
