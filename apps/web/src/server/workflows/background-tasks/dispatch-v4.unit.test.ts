import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";
import { mockWhereDatabase } from "~/server/testing/mock-db";
import { backgroundJobMessageSchema } from "~/server/worker/background-jobs";

import { executeBackgroundJobV4 } from "./dispatch-v4";

const { pollDueTrackingLinks } = vi.hoisted(() => ({
  pollDueTrackingLinks: vi.fn(async () => {}),
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- dispatch-v4 imports each job directly; the spy proves the poll's bounds.
vi.mock("~/domains/shipment/server/service/tracking-links", () => ({
  pollDueTrackingLinks,
}));

it("dispatches tracking-link polling with its own cron outcome and keeps the poll bounded", async () => {
  const message = backgroundJobMessageSchema.parse({
    version: 4,
    kind: "scheduled_job",
    jobKey: "tracking-link-poll",
  });
  const db = mockWhereDatabase();
  const recordJobOutcome = vi.fn(async () => {});
  const env = fromPartial<Env>({
    CRON_GATE: {
      idFromName: () => fromPartial({}),
      get: () => fromPartial({ recordJobOutcome }),
    },
  });

  await withCfEnv(env, () => executeBackgroundJobV4(db, message));

  expect(pollDueTrackingLinks).toHaveBeenCalledExactlyOnceWith(db, {
    limit: 6,
    budgetMs: 90_000,
  });
  expect(recordJobOutcome).toHaveBeenCalledExactlyOnceWith(
    "tracking-link-poll",
    expect.objectContaining({ status: "ok" }),
    undefined,
  );
});

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- dispatch-v4 imports the rebuild directly; the stub returns an unfinished page to drive continuation.
vi.mock("~/server/generic/derived/service/rebuild", () => ({
  rebuildSnapshotPage: async () => ({ cursor: { pages: 1 }, done: false }),
}));

it.each(["manual", "write"])(
  "preserves quiet-hours policy on %s rebuild continuations",
  async (reason) => {
    const send = vi.fn(async () => {});
    const env = fromPartial<Env>({ BACKGROUND_QUEUE: { send } });
    await withCfEnv(env, () =>
      executeBackgroundJobV4(mockWhereDatabase(), {
        version: 4,
        kind: "derived_snapshot",
        reason,
      }),
    );
    expect(send).toHaveBeenCalledWith(
      {
        version: 4,
        kind: "derived_snapshot",
        cursor: { pages: 1 },
        ...(reason === "manual" ? { reason } : {}),
      },
      undefined,
    );
  },
);

it("defers a fresh quality sweep when the active sweep may have passed a changed rule", async () => {
  const send = vi.fn(async () => {});
  const activeSlotCount = vi.fn(async () => 1);
  const env = fromPartial<Env>({
    CRON_GATE: {
      idFromName: () => fromPartial({}),
      get: () => fromPartial({ activeSlotCount }),
    },
    BACKGROUND_QUEUE: fromPartial({ send }),
  });
  await withCfEnv(env, () =>
    executeBackgroundJobV4(mockWhereDatabase(), {
      kind: "derived_quality",
      version: 4,
    }),
  );
  expect(activeSlotCount).toHaveBeenCalledWith("derived_quality");
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "derived_quality", version: 4 }),
    expect.objectContaining({ delaySeconds: 60 }),
  );
});
