import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";
import {
  beginDatabaseAcquire,
  beginDatabaseClientQueue,
  beginDatabaseQuery,
  statementShapeId,
} from "~/server/db/db-observability";
import type { AnalyticsEngineWriter } from "~/server/observability/analytics-engine";

import {
  observeDatabasePhase,
  recordWorkerDbOperationMetric,
  withInvocationDbOperationMetric,
} from "./db-operation-metric";

describe("worker DB operation and phase telemetry", () => {
  it("rolls nested db_phase into db_job and db_op while keeping isolated indexes and release-compatible blob slots", async () => {
    const writeDataPoint = vi.fn();
    const env = fromPartial<Env>({
      CUBBY_SOURCE_COMMIT: "abc1234",
      TELEMETRY: { writeDataPoint },
    });

    await withCfEnv(env, () =>
      withInvocationDbOperationMetric(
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
              route: "scheduled_job:purchase_discovery",
              workload: "queue.placed",
            },
            async () => {
              await observeDatabasePhase(
                "purchase_discovery",
                "photo_duplicates",
                async (report) => {
                  beginDatabaseAcquire(0)(18);
                  beginDatabaseClientQueue(18)(30);
                  beginDatabaseQuery(
                    30,
                    2,
                    'SELECT "id" FROM "Purchase" WHERE "id" IN ($1, $2)',
                  )(350); // 320ms slowest overall
                  report({
                    counts: {
                      candidates: 12,
                      changed: 3,
                      unchanged: 8,
                      skipped: 1,
                      pages: 1,
                    },
                  });
                },
              );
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
              // Fast job (< 250ms): preserves legacy 5-blob layout.
              beginDatabaseQuery(
                500,
                1,
                'DELETE FROM "DerivedDirtyTarget" WHERE "id" = $1',
              )(560);
            },
            "db_job",
          );
        },
        "db_op",
      ),
    );

    const points = writeDataPoint.mock.calls.map(([point]) => point);
    const expectedShape = statementShapeId(
      'SELECT "id" FROM "Purchase" WHERE "id" IN ($1)',
    );
    expect(points.map((p) => p.indexes[0])).toEqual([
      "db_phase",
      "db_phase",
      "db_job",
      "db_job",
      "db_op",
    ]);
    expect(points[0]).toEqual({
      indexes: ["db_phase"],
      blobs: [
        "purchase_discovery",
        "photo_duplicates",
        "ok",
        expectedShape,
        "abc1234",
      ],
      doubles: [
        expect.any(Number),
        1,
        320,
        320,
        1,
        18,
        18,
        12,
        1,
        12,
        3,
        8,
        1,
        1,
        0,
      ],
    });
    expect(points[1]).toMatchObject({
      indexes: ["db_phase"],
      blobs: ["purchase_discovery", "refunds", "skipped", "", "abc1234"],
      doubles: [expect.any(Number), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0],
    });
    expect(points[2]).toMatchObject({
      indexes: ["db_job"],
      blobs: [
        "scheduled_job:purchase_discovery",
        "queue.placed",
        "ok",
        "",
        "abc1234",
        "",
        expectedShape,
        "photo_duplicates",
      ],
      doubles: [expect.any(Number), 1, 320, 320, 1, 18, 18, 12, 1, 0],
    });
    expect(points[3]).toMatchObject({
      indexes: ["db_job"],
      blobs: ["derived_drain", "queue.placed", "ok", "", "abc1234"],
      doubles: [expect.any(Number), 1, 60, 60, 0, 0, 0, 0, 1, 0],
    });
    expect(points[4]).toMatchObject({
      indexes: ["db_op"],
      blobs: [
        "queue:cubby-background",
        "queue.placed",
        "ok",
        "",
        "abc1234",
        "routine",
        expectedShape,
        "photo_duplicates",
      ],
      doubles: [expect.any(Number), 2, 380, 320, 1, 18, 18, 12, 1, 0],
    });
  });

  it("isolates concurrent phases, strips error content on failure, and survives AE writer errors", async () => {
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

    const [ok, failed] = await withCfEnv(env, () =>
      Promise.allSettled([
        observeDatabasePhase(
          "purchase_discovery",
          "shipments",
          async (report) => {
            beginDatabaseQuery(0, 1, 'SELECT "id" FROM "Shipment"')(20);
            await Promise.resolve();
            report({ counts: { changed: 1 } });
            return "ok";
          },
        ),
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
      ]),
    );

    expect(ok).toEqual({ status: "fulfilled", value: "ok" });
    expect(failed.status).toBe("rejected");

    const points = writeDataPoint.mock.calls.map(([point]) => point);
    const failedPoint = points.find((p) => p.blobs[1] === "finance_duplicates");
    expect(failedPoint).toMatchObject({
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
      expect(brokenWriter.writeDataPoint.mock.calls[0]?.[0]?.blobs).toEqual([
        "queue:cubby-background",
        "queue",
        "ok",
        "",
        "abc9999",
        "routine",
      ]);
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(
        "secret writer failure body",
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});
