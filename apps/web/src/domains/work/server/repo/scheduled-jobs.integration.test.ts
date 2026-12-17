import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { memberImportWorld } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";

import { readScheduledJobs } from "./scheduled-jobs";

const ctx = withTestDb();

it("uses recorded settled runs as the failure denominator and preserves missing durations", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const start = Date.parse("2026-03-04T12:00:00Z");
  for (const [index, status] of (
    ["completed", "dispatch_failed", "cancelled", "running"] as const
  ).entries()) {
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
      status,
      createdAt: new Date(start + index * 60_000),
      startedAt: new Date(start + index * 60_000),
      endedAt:
        status === "completed" || status === "cancelled"
          ? new Date(start + index * 60_000 + 500)
          : null,
    });
  }

  const result = await readScheduledJobs(ctx.db);
  expect(
    result.jobs.find((job) => job.key === "mailbox-discovery")?.history,
  ).toEqual({
    basis: "run",
    failed: 1,
    settled: 2,
    samples: [
      { outcome: "done", durationMs: 500 },
      { outcome: "failed", durationMs: null },
    ],
  });
});
