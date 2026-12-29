import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";
import {
  beginDatabaseAcquire,
  beginDatabaseClientQueue,
  beginDatabaseQuery,
  recordDatabaseJobOutcomes,
  statementShapeId,
} from "~/server/db/db-observability";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { publishQualitySnapshots } from "~/server/generic/data-quality/repo/stored";
import type { AnalyticsEngineWriter } from "~/server/observability/analytics-engine";

import {
  observeDatabasePhase,
  recordWorkerDbOperationMetric,
  withInvocationDbOperationMetric,
} from "./db-operation-metric";

const makeFakeTransactionDb = (changedIds: readonly string[]) => {
  const execute = vi.fn(async (_query: unknown, mode?: string) => {
    const rows = changedIds.map((entityId) => ({
      entityId,
      outcome: "changed" as const,
      snapshot: null,
    }));
    return mode === "objects" ? rows : { rows: [] };
  });
  const select = vi.fn(() => ({
    from: () => ({ where: async () => [] }),
  }));
  const update = vi.fn(() => ({
    set: () => ({ where: async () => [] }),
  }));
  type FakeTx = Parameters<Parameters<DatabaseClient["transaction"]>[0]>[0];
  const makeTx = (): FakeTx =>
    fromPartial<FakeTx>({
      execute,
      select,
      update,
      rollback: vi.fn(),
      transaction: async <T>(fn: (tx: FakeTx) => Promise<T>) => fn(makeTx()),
    });
  const client = fromPartial<DatabaseClient>({
    execute,
    select,
    update,
    transaction: async <T>(fn: (tx: FakeTx) => Promise<T>) => fn(makeTx()),
  });
  return createDatabase(() => ({
    client,
    withConnection: (fn) => fn(client),
  }));
};

describe("worker DB operation and phase telemetry", () => {
  it("aggregates multi-page phases to one db_phase point per distinct phase, preserves job/op totals, and skips work without a dataset", async () => {
    const writeDataPoint = vi.fn();
    const env = fromPartial<Env>({
      CUBBY_SOURCE_COMMIT: "abc1234",
      TELEMETRY: { writeDataPoint },
    });

    await withInvocationDbOperationMetric(
      env,
      {
        route: "queue:cubby-background",
        workload: "queue.placed",
        routine: true,
      },
      async () => {
        await withInvocationDbOperationMetric(
          env,
          {
            route: "scheduled_job:purchase-discovery",
            workload: "queue.placed",
          },
          async () => {
            await observeDatabasePhase(
              "purchase_discovery",
              "fx_snap",
              async (report) => {
                beginDatabaseQuery(0, 1, 'SELECT "id" FROM "Purchase"')(20);
                report({ counts: { pages: 1, changed: 2 } });
              },
            );
            // 50 pages of one phase must emit a single aggregated db_phase point.
            for (let page = 0; page < 50; page += 1) {
              await observeDatabasePhase(
                "purchase_discovery",
                "shipments",
                async (report) => {
                  const base = 100 + page * 10;
                  if (page === 12) {
                    beginDatabaseAcquire(base)(base + 18);
                    beginDatabaseClientQueue(base + 18)(base + 30);
                    beginDatabaseQuery(
                      base + 30,
                      2,
                      'SELECT "id" FROM "Shipment" WHERE "id" IN ($1, $2)',
                    )(base + 350); // 320ms slowest overall
                  } else {
                    beginDatabaseQuery(
                      base,
                      1,
                      'SELECT "id" FROM "Shipment"',
                    )(base + 10);
                  }
                  report({
                    outcome: page === 49 ? "deferred" : "ok",
                    counts: { pages: 1, candidates: 5, changed: 1 },
                  });
                },
              );
            }
            await observeDatabasePhase(
              "purchase_discovery",
              "refunds",
              async (report) => {
                report({ outcome: "skipped", counts: { skipped: 1 } });
              },
            );
          },
          "db_job",
        );

        await withInvocationDbOperationMetric(
          env,
          { route: "derived_drain", workload: "queue.placed" },
          async () => {
            beginDatabaseQuery(
              0,
              1,
              'DELETE FROM "DerivedDirtyTarget" WHERE "id" = $1',
            )(60);
          },
          "db_job",
        );
      },
      "db_op",
    );

    const points = writeDataPoint.mock.calls.map(([point]) => point);
    const expectedShape = statementShapeId(
      'SELECT "id" FROM "Shipment" WHERE "id" IN ($1)',
    );
    // 1 db_job (discovery) + 3 distinct db_phase points + 1 db_job (drain) + 1 db_op
    expect(points.map((p) => p.indexes[0])).toEqual([
      "db_job",
      "db_phase",
      "db_phase",
      "db_phase",
      "db_job",
      "db_op",
    ]);
    expect(points[0]).toMatchObject({
      indexes: ["db_job"],
      blobs: [
        "scheduled_job:purchase-discovery",
        "queue.placed",
        "ok",
        "",
        "abc1234",
        "",
        expectedShape,
        "shipments",
      ],
      doubles: [expect.any(Number), 51, 830, 320, 1, 18, 18, 12, 1, 0],
    });
    expect(points[2]).toEqual({
      indexes: ["db_phase"],
      blobs: [
        "purchase_discovery",
        "shipments",
        "deferred",
        expectedShape,
        "abc1234",
      ],
      doubles: [
        expect.any(Number),
        50,
        810,
        320,
        1,
        18,
        18,
        12,
        1,
        250,
        50,
        0,
        0,
        50,
        0,
      ],
    });
    expect(points[3]).toMatchObject({
      indexes: ["db_phase"],
      blobs: ["purchase_discovery", "refunds", "skipped", "", "abc1234"],
      doubles: [expect.any(Number), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0],
    });
    expect(points[4]).toMatchObject({
      indexes: ["db_job"],
      blobs: ["derived_drain", "queue.placed", "ok", "", "abc1234"],
    });
    expect(points[5]).toMatchObject({
      indexes: ["db_op"],
      blobs: [
        "queue:cubby-background",
        "queue.placed",
        "ok",
        "",
        "abc1234",
        "routine",
        expectedShape,
        "shipments",
      ],
      doubles: [expect.any(Number), 52, 890, 320, 1, 18, 18, 12, 1, 0],
    });

    // Without TELEMETRY dataset, observeDatabasePhase and recordDatabaseJobOutcomes do no extra work.
    const noTelemetryEnv = fromPartial<Env>({ CUBBY_SOURCE_COMMIT: "abc1234" });
    const value = await withInvocationDbOperationMetric(
      noTelemetryEnv,
      { route: "scheduled_job:purchase-discovery", workload: "queue" },
      () =>
        observeDatabasePhase(
          "purchase_discovery",
          "daily_questions",
          async (report) => {
            report({ counts: { changed: 1 } });
            recordDatabaseJobOutcomes({ fieldFillWritten: 1 });
            return "ran";
          },
        ),
      "db_job",
    );
    expect(value).toBe("ran");
  });

  it("reports field_fill counts and committed-only publishQualitySnapshots outcomes on db_job, excluding rolled-back writes", async () => {
    const writeDataPoint = vi.fn();
    const env = fromPartial<Env>({
      CUBBY_SOURCE_COMMIT: "def5678",
      TELEMETRY: { writeDataPoint },
    });
    const fakeDb = makeFakeTransactionDb([
      "11111111-1111-4111-8111-111111111111",
    ]);
    const id1 = "11111111-1111-4111-8111-111111111111";
    const id2 = "22222222-2222-4222-8222-222222222222";
    const id3 = "33333333-3333-4333-8333-333333333333";
    const publishArgs = {
      kind: "vendor" as const,
      ids: [id1, id2, id3],
      rows: [],
    };

    await withInvocationDbOperationMetric(
      env,
      { route: "queue:cubby-background", workload: "queue.placed" },
      async () => {
        await withInvocationDbOperationMetric(
          env,
          { route: "field_fill", workload: "queue.placed" },
          async () => {
            recordDatabaseJobOutcomes({
              fieldFillWritten: 2,
              fieldFillReview: 1,
              fieldFillKept: 3,
              fieldFillSkipped: 4,
            });
          },
          "db_job",
        );

        await withInvocationDbOperationMetric(
          env,
          { route: "derived_snapshot", workload: "queue.placed" },
          async () => {
            // Committed outer transaction with a rolled-back inner savepoint:
            // only the committed outer publication (3 attempted, 1 changed) counts.
            await withTransaction(fakeDb, async (outerTx) => {
              await publishQualitySnapshots(outerTx, publishArgs);
              await expect(
                withTransaction(
                  databaseForTransaction(outerTx),
                  async (spTx) => {
                    await publishQualitySnapshots(spTx, publishArgs);
                    throw new Error("savepoint rollback");
                  },
                ),
              ).rejects.toThrow("savepoint rollback");
            });

            // Rolled-back top-level transaction must report zero counts.
            await expect(
              withTransaction(fakeDb, async (tx) => {
                await publishQualitySnapshots(tx, publishArgs);
                throw new Error("tx rollback");
              }),
            ).rejects.toThrow("tx rollback");
          },
          "db_job",
        );
      },
      "db_op",
    );

    const points = writeDataPoint.mock.calls.map(([point]) => point);
    expect(points.map((p) => p.indexes[0])).toEqual(["db_job", "db_job"]);
    expect(points[0]?.doubles).toEqual([
      expect.any(Number),
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      2,
      1,
      3,
      4,
      0,
      0,
    ]);
    expect(points[1]?.doubles).toEqual([
      expect.any(Number),
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      3,
      1,
    ]);
  });

  it("isolates concurrent phase errors without leaking SQL/error text and survives AE writer failures", async () => {
    const writeDataPoint = vi.fn();
    const env = fromPartial<Env>({
      CUBBY_SOURCE_COMMIT: "abc9999",
      TELEMETRY: { writeDataPoint },
    });
    const secrets = [
      "bob.private@example.com",
      "550e8400-e29b-41d4-a716-446655440000",
      "private_secret_table_42",
      "Sensitive Postgres error detail for Bob",
    ];

    const [ok, failed] = await Promise.allSettled([
      withInvocationDbOperationMetric(
        env,
        { route: "scheduled_job:purchase-discovery", workload: "queue.placed" },
        () =>
          observeDatabasePhase(
            "purchase_discovery",
            "receipts",
            async (report) => {
              beginDatabaseQuery(0, 1, 'SELECT "id" FROM "Shipment"')(20);
              await Promise.resolve();
              report({ counts: { changed: 1 } });
              return "ok";
            },
          ),
        "db_job",
      ),
      withInvocationDbOperationMetric(
        env,
        { route: "scheduled_job:purchase-discovery", workload: "queue.placed" },
        () =>
          observeDatabasePhase(
            "purchase_discovery",
            "finance_duplicates",
            async (report) => {
              report({ counts: { candidates: 4, retries: 1 } });
              beginDatabaseQuery(
                0,
                2,
                `UPDATE "private_secret_table_42" SET "owner" = 'bob.private@example.com' WHERE "id" = '550e8400-e29b-41d4-a716-446655440000'`,
              )(310);
              await Promise.resolve();
              throw new Error(
                "Sensitive Postgres error detail for Bob: 550e8400-e29b-41d4-a716-446655440000",
              );
            },
          ),
        "db_job",
      ),
    ]);

    expect(ok).toEqual({ status: "fulfilled", value: "ok" });
    expect(failed.status).toBe("rejected");

    const points = writeDataPoint.mock.calls.map(([point]) => point);
    const failedPhase = points.find(
      (p) => p.indexes[0] === "db_phase" && p.blobs[1] === "finance_duplicates",
    );
    expect(failedPhase).toMatchObject({
      indexes: ["db_phase"],
      blobs: [
        "purchase_discovery",
        "finance_duplicates",
        "error",
        expect.stringMatching(/^UPDATE#[0-9a-f]{8}$/),
        "abc9999",
      ],
      doubles: [
        expect.any(Number),
        1,
        310,
        310,
        0,
        0,
        0,
        0,
        1,
        4,
        0,
        0,
        0,
        0,
        1,
      ],
    });
    const serialized = JSON.stringify(points);
    for (const secret of secrets) expect(serialized).not.toContain(secret);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const brokenWriter = {
        writeDataPoint: vi.fn<AnalyticsEngineWriter["writeDataPoint"]>(() => {
          throw new Error("secret writer failure body");
        }),
      };
      expect(() =>
        recordWorkerDbOperationMetric(
          {
            route: "queue:cubby-background",
            workload: "queue",
            status: "ok",
            routine: true,
            release: "abc9999",
            durationMs: 10,
            metrics: {
              queryCount: 1,
              queryActiveWallMs: 5,
              queryMaxDurationMs: 5,
              acquireCount: 0,
              acquireActiveWallMs: 0,
              acquireMaxDurationMs: 0,
              clientQueueActiveWallMs: 0,
              queryMaxConcurrency: 1,
            },
          },
          brokenWriter,
          "db_op",
        ),
      ).not.toThrow();
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(
        "secret writer failure body",
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});
