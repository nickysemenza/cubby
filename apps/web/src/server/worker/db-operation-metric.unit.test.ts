import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vite-plus/test";

import type { FieldFillOutcome } from "~/server/ai/fields/fill-job";
import { db } from "~/server/db";
import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";
import {
  beginDatabaseAcquire,
  beginDatabaseClientQueue,
  beginDatabaseQuery,
  hasActiveJobTelemetry,
  recordDatabaseJobOutcomes,
  withDatabaseOperationMetrics,
} from "~/server/db/db-observability";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { publishQualitySnapshots } from "~/server/generic/data-quality/repo/stored";
import type { AnalyticsEngineWriter } from "~/server/observability/analytics-engine";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";

import {
  observeDatabasePhase,
  withInvocationDbOperationMetric,
} from "./db-operation-metric";

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- exercise dispatch without a field answer provider or database.
vi.mock("~/server/ai/fields/fill-job", () => ({
  runFieldFillJob: async (): Promise<FieldFillOutcome[]> =>
    (["review", "written", "kept", "written", "skipped"] as const).map(
      (result) => ({
        result,
        field: "private-field",
        inputHash: "private-answer",
        reason: "private-reason",
      }),
    ),
}));

const labels = { route: "synthetic", workload: "queue" };
const id = "11111111-1111-4111-8111-111111111111";
const telemetry = () => {
  const writeDataPoint = vi.fn<AnalyticsEngineWriter["writeDataPoint"]>();
  const env = fromPartial<Env>({
    CUBBY_SOURCE_COMMIT: "abc1234",
    TELEMETRY: { writeDataPoint },
  });
  return {
    env,
    writeDataPoint,
    points: () => writeDataPoint.mock.calls.map(([point]) => point),
  };
};

it("flushes repeated phases once per job and counts each query once per summary", async () => {
  const { env, points } = telemetry();
  const page = (offset: number) =>
    observeDatabasePhase("purchase_discovery", "receipts", async (report) => {
      beginDatabaseAcquire(0)(offset);
      beginDatabaseQuery(0, 0, "SELECT 'private'")(250 + offset);
      beginDatabaseClientQueue(0)(2);
      report({
        outcome: offset === 10 ? "waiting" : "ok",
        counts: {
          candidates: 2,
          changed: 1,
          retries: offset === 10 ? 1 : Number.NaN,
        },
      });
    });

  await withInvocationDbOperationMetric(
    env,
    { ...labels, routine: true },
    async () => {
      await withInvocationDbOperationMetric(
        env,
        labels,
        async () => {
          await page(5);
          await page(10);
          await observeDatabasePhase(
            "purchase_discovery",
            "shop_orders",
            async (report) => {
              report({ outcome: "skipped" });
            },
          );
        },
        "db_job",
      );
      await withInvocationDbOperationMetric(
        env,
        labels,
        () => page(2),
        "db_job",
      );
    },
  );

  expect(
    points().map((point) => [
      point?.indexes?.[0],
      point?.blobs?.[1],
      point?.doubles?.[1],
    ]),
  ).toEqual([
    ["db_job", "queue", 2],
    ["db_phase", "receipts", 2],
    ["db_phase", "shop_orders", 0],
    ["db_job", "queue", 1],
    ["db_phase", "receipts", 1],
    ["db_op", "queue", 3],
  ]);
  expect(points()[1]).toMatchObject({
    blobs: [
      "purchase_discovery",
      "receipts",
      "waiting",
      expect.stringMatching(/^SELECT#[a-f0-9]{8}$/),
      "abc1234",
    ],
    doubles: [
      expect.any(Number),
      2,
      515,
      260,
      2,
      15,
      10,
      4,
      1,
      4,
      2,
      0,
      0,
      0,
      1,
    ],
  });
  expect(points().at(-1)?.blobs?.slice(5)).toEqual([
    "routine",
    points()[1]?.blobs?.[3],
    "receipts",
    "cubby",
  ]);
});

it("skips collection without a binding and isolates analytics writer errors", async () => {
  const env = fromPartial<Env>({});
  await withDatabaseOperationMetrics(async (outer) => {
    const result = await withInvocationDbOperationMetric(
      env,
      labels,
      () =>
        observeDatabasePhase(
          "purchase_discovery",
          "receipts",
          async (report) => {
            expect(hasActiveJobTelemetry()).toBe(false);
            report({ counts: { candidates: 1 } });
            beginDatabaseQuery(0)(10);
            return 7;
          },
        ),
      "db_job",
    );
    expect(result).toBe(7);
    expect(outer.queryCount).toBe(1);
    expect(outer.phaseAggregates).toBeUndefined();
  });

  const { env: brokenEnv, writeDataPoint } = telemetry();
  const error = new Error("private query error");
  writeDataPoint.mockImplementation(() => {
    throw new Error("private writer error");
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      withInvocationDbOperationMetric(
        brokenEnv,
        labels,
        () =>
          observeDatabasePhase("purchase_discovery", "receipts", async () => {
            throw error;
          }),
        "db_job",
      ),
    ).rejects.toBe(error);
    expect(
      writeDataPoint.mock.calls.map(([point]) => point?.blobs?.[2]),
    ).toEqual(["error", "error"]);
    expect(
      JSON.stringify([writeDataPoint.mock.calls, log.mock.calls]),
    ).not.toContain("private");
  } finally {
    log.mockRestore();
  }
});

it("flushes publication counters only after successful transaction boundaries", async () => {
  const { env, points } = telemetry();
  type TestTransaction = Parameters<
    Parameters<DatabaseClient["transaction"]>[0]
  >[0];
  const transaction = <T>(run: (tx: TestTransaction) => Promise<T>) =>
    run(
      fromPartial<TestTransaction>({
        transaction,
        rollback: vi.fn(),
        select: () => ({ from: () => ({ where: async () => [] }) }),
        execute: async (_query: unknown, mode?: string) =>
          mode === "objects"
            ? [{ entityId: id, outcome: "changed", snapshot: null }]
            : { rows: [] },
      }),
    );
  const client = fromPartial<DatabaseClient>({ transaction });
  const db = createDatabase(() => ({
    client,
    withConnection: (run) => run(client),
  }));
  const publish = (tx: TestTransaction) =>
    publishQualitySnapshots(tx, { kind: "vendor", ids: [id, id], rows: [] });
  const rollback = new Error("rollback");

  await withInvocationDbOperationMetric(
    env,
    labels,
    async () => {
      recordDatabaseJobOutcomes({
        fieldFillWritten: 2,
        fieldFillReview: 1,
        fieldFillKept: 3,
        fieldFillSkipped: 4,
      });
      await withTransaction(db, async (outer) => {
        await publish(outer);
        await expect(
          withTransaction(databaseForTransaction(outer), async (savepoint) => {
            await publish(savepoint);
            throw rollback;
          }),
        ).rejects.toBe(rollback);
      });
      await expect(
        withTransaction(db, async (outer) => {
          await withTransaction(databaseForTransaction(outer), publish);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    },
    "db_job",
  );

  expect(points().map((point) => point?.doubles?.slice(10))).toEqual([
    [2, 1, 3, 4, 1, 1],
  ]);
});

it("reports only outcome counts from the field fill dispatcher", async () => {
  const { env, points } = telemetry();
  await withInvocationDbOperationMetric(
    env,
    { route: "field_fill", workload: "queue" },
    () =>
      executeBackgroundJobV4(db, {
        version: 4,
        kind: "field_fill",
        entity: "product",
        recordId: id,
        fields: ["private-field"],
      }),
    "db_job",
  );

  expect(points()).toHaveLength(1);
  expect(points()[0]?.blobs).toEqual([
    "field_fill",
    "queue",
    "ok",
    "",
    "abc1234",
    "",
    "",
    "",
    "cubby",
  ]);
  expect(points()[0]?.doubles?.slice(10)).toEqual([2, 1, 1, 1, 0, 0]);
});
