import { describe, expect, it } from "vite-plus/test";

import { stripChunkHash } from "~/lib/sentry-frames";
import { createAppError } from "~/server/errors/app-error";
import {
  WorkDeferredError,
  WorkRetryableError,
  WorkSupersededError,
} from "~/server/errors/work-errors";
import { ExternalFetchError } from "~/server/external-fetch";
import { withLogContext } from "~/server/observability/log";

import { prepareWorkerSentryEvent } from "./sentry-event";

const drizzleError = (cause: object) =>
  Object.assign(
    new Error('Failed query: select "id" from "Product"', { cause }),
    { name: "DrizzleQueryError" },
  );

interface MockSentryEvent {
  tags: Record<string, unknown>;
  fingerprint?: string[];
  exception: {
    values: Array<{
      type: string;
      value: string;
      stacktrace: {
        frames: Array<{
          module: string;
          filename?: string;
          abs_path?: string;
          function?: string;
          in_app?: boolean;
        }>;
      };
    }>;
  };
}

const event = (tags: Record<string, unknown> = {}): MockSentryEvent => ({
  tags,
  exception: {
    values: [
      {
        type: "DrizzleQueryError",
        value: 'Failed query: select "id" from "Product"',
        stacktrace: {
          frames: [
            { module: "gate-DzNbceyu", filename: "/assets/gate-DzNbceyu.js" },
            { module: "mail-attempts" },
          ],
        },
      },
    ],
  },
});

const send = (error: unknown, tags?: Record<string, unknown>) =>
  prepareWorkerSentryEvent(event(tags), { originalException: error });

describe("prepareWorkerSentryEvent", () => {
  it.each([
    [
      "write gate",
      Object.assign(new Error("busy"), { name: "HouseholdWriteBusyError" }),
    ],
    ["retryable work", new WorkRetryableError("provider 503")],
    [
      "deferred work",
      new WorkDeferredError(
        "Another request holds this ask",
        new Date(),
        "provider_capacity",
      ),
    ],
    ["lapsed claim", new WorkSupersededError()],
    [
      "upstream refusal",
      new ExternalFetchError("Recipe source returned 402", "upstream-refused", {
        status: 402,
      }),
    ],
    [
      "expected refusal",
      createAppError(
        "RUN_CONTROL_REFUSED",
        "Import run is fenced in status completed",
      ),
    ],
    [
      "gate refusal behind a 503",
      createAppError(
        "DATABASE_WRITE_BUSY",
        "Cubby is applying other changes.",
        Object.assign(new Error("busy"), {
          name: "QueuedHouseholdGateBusyError",
        }),
      ),
    ],
  ])("drops %s", (_, error) => {
    expect(send(error)).toBeNull();
  });

  it("reports retryable work once its retries are exhausted", () => {
    expect(
      send(new WorkRetryableError("provider 503"), { retry_exhausted: "true" }),
    ).not.toBeNull();
    expect(
      send(new WorkSupersededError(), { retry_exhausted: "true" }),
    ).toBeNull();
  });

  it.each([
    [
      { code: "55P03", message: "canceling statement due to lock timeout" },
      "lock_timeout",
    ],
    [
      {
        code: "57014",
        message: "canceling statement due to statement timeout",
      },
      "statement_timeout",
    ],
    [
      {
        code: "58000",
        message: "Timed out while waiting for an open slot in the pool",
      },
      "pool_exhausted",
    ],
    [{ code: "53200", message: "out of memory" }, "pg_oom"],
    [{ code: "08006", message: "connection failure" }, "connection_lost"],
    [{ message: "Connection terminated unexpectedly" }, "connection_lost"],
    [{ code: "23505", message: "duplicate key" }, "pg_23505"],
  ])("groups %o as %s by operation", (cause, failure) => {
    const sent = send(drizzleError(cause), { operation: "product.update" });
    expect(sent?.fingerprint).toEqual(["db", failure, "product.update"]);
    expect(sent?.tags["db.failure"]).toBe(failure);
  });

  it("groups unscoped database failures deterministically instead of per-SQL default grouping", () => {
    const sent = send(drizzleError({ code: "55P03", message: "lock timeout" }));
    expect(sent?.fingerprint).toEqual(["db", "lock_timeout", "unscoped"]);
  });

  it("enriches tags from ambient log context and uses ambient operation/jobKind for db grouping", () => {
    const sentFromOp = withLogContext(
      {
        worker: "cubby-background",
        requestId: "ray-synthetic-1",
        operation: "product.list",
        route: "/products",
        workload: "app",
      },
      () => send(drizzleError({ code: "55P03", message: "lock timeout" })),
    );
    expect(sentFromOp?.tags).toMatchObject({
      worker: "cubby-background",
      request_id: "ray-synthetic-1",
      operation: "product.list",
      route: "/products",
      workload: "app",
      "db.failure": "lock_timeout",
    });
    expect(sentFromOp?.fingerprint).toEqual([
      "db",
      "lock_timeout",
      "product.list",
    ]);

    const sentFromJob = withLogContext(
      { workload: "queue.placed", jobKind: "derived_drain" },
      () =>
        send(drizzleError({ code: "08006", message: "connection failure" })),
    );
    expect(sentFromJob?.tags).toMatchObject({
      job_kind: "derived_drain",
      workload: "queue.placed",
      "db.failure": "connection_lost",
    });
    expect(sentFromJob?.fingerprint).toEqual([
      "db",
      "connection_lost",
      "job:derived_drain",
    ]);
  });

  it("marks tracing wrapper frames non-app for bundled production chunks and named wrappers", () => {
    const mock = event();
    mock.exception.values[0]?.stacktrace.frames.push(
      {
        module: "span",
        filename: "assets/apps/web/src/server/observability/span.js",
        function: "runInTraceSpan",
        in_app: true,
      },
      {
        module: "index",
        filename: "/index.js",
        function: "runInTraceSpan",
        in_app: true,
      },
    );
    const sent = prepareWorkerSentryEvent(mock, {
      originalException: new Error("boom"),
    });
    expect(sent?.exception.values[0]?.stacktrace.frames).toEqual([
      { module: "gate", filename: "/assets/gate-DzNbceyu.js" },
      { module: "mail-attempts" },
      {
        module: "span",
        filename: "assets/apps/web/src/server/observability/span.js",
        function: "runInTraceSpan",
        in_app: false,
      },
      {
        module: "index",
        filename: "/index.js",
        function: "runInTraceSpan",
        in_app: false,
      },
    ]);
  });

  it("leaves other failures on default grouping and strips chunk hashes", () => {
    const sent = send(new Error("boom"));
    expect(sent?.fingerprint).toBeUndefined();
    expect(sent?.exception.values[0]?.stacktrace.frames).toEqual([
      { module: "gate", filename: "/assets/gate-DzNbceyu.js" },
      { module: "mail-attempts" },
    ]);
  });
});

describe("stripChunkHash", () => {
  it.each([
    ["gate-DzNbceyu", "gate"],
    ["dashboard.server-DftVauhb", "dashboard.server"],
    ["core-BxWBqUQG.js", "core.js"],
    ["chunk-a_b-c1d2", "chunk"],
    ["mail-attempts", "mail-attempts"],
    ["list-projection", "list-projection"],
    ["index", "index"],
  ])("%s → %s", (name, stripped) => {
    expect(stripChunkHash(name)).toBe(stripped);
  });
});
