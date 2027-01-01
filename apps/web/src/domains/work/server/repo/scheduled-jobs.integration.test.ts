import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { memberImportWorld } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";

import { readScheduledJobs } from "./scheduled-jobs";

const ctx = withTestDb();

it("uses recorded settled runs as the failure denominator and preserves missing durations", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const start = Date.parse("2026-03-04T12:00:00Z");
  const runs = [
    { status: "completed", ended: true },
    { status: "dispatch_failed", ended: false },
    { status: "needs_review", ended: true, failureCode: "step_failures" },
    { status: "needs_review", ended: false, failureCode: "step_failures" },
    { status: "needs_review", ended: true, failureCode: "execution_limit" },
    { status: "cancelled", ended: true },
    { status: "running", ended: false },
  ] as const;
  for (const [index, run] of runs.entries()) {
    await insertFieldsFixture(ctx.db, "run", {
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic actor",
      actorEmail: "synthetic@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      trigger: "discovery",
      purpose: "mail_discovery",
      status: run.status,
      failureCode: "failureCode" in run ? run.failureCode : null,
      createdAt: new Date(start + index * 60_000),
      startedAt: new Date(start + index * 60_000),
      endedAt: run.ended ? new Date(start + index * 60_000 + 500) : null,
    });
  }

  const result = await readScheduledJobs(ctx.db);
  expect(
    result.jobs.find((job) => job.key === "mailbox-discovery")?.history,
  ).toEqual({
    basis: "run",
    failed: 2,
    settled: 3,
    samples: [
      { outcome: "done", durationMs: 500, at: "2026-03-04T12:00:00.500Z" },
      { outcome: "failed", durationMs: null, at: "2026-03-04T12:01:00.000Z" },
      { outcome: "failed", durationMs: 500, at: "2026-03-04T12:02:00.500Z" },
    ],
  });
  const orphan = result.jobs.find((job) => job.key === "orphan-run-reconcile");
  expect(orphan).toMatchObject({
    cadence: "every_fifteen_minutes",
    schedule: "Every 15 min, 7 AM–10:45 PM PT",
  });
  expect(orphan?.nextRunAt).not.toBeNull();
  const nextRunMs = Date.parse(orphan!.nextRunAt!);
  expect(nextRunMs % (15 * 60 * 1000)).toBe(0);
});
