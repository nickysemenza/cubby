import type { Queue } from "@cloudflare/workers-types";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import {
  authorizePurchaseAgent,
  startScenarioHarness,
  waitFor,
} from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { startPurchaseRepairRun } from "~/domains/retailer-capture/server/operations/browser-repair";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { captureBackgroundQueue } from "~/server/testing/background-queue";

describe("first repair request through the Worker", () => {
  const ctx = withTestDb();
  it.each([false, true])(
    "keeps private evidence scoped with publicResearch=%s",
    async (publicResearch) => {
      const marker = "PRIVATE_FIXTURE_" + crypto.randomUUID();
      const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
        name: "Synthetic member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      const product = await insertFieldsFixture(ctx.db, "product", {
        name: "Synthetic mug",
        notes: marker,
      });
      await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
      const queue = captureBackgroundQueue();
      try {
        const started = await startPurchaseRepairRun(
          ctx.db,
          { userId: ctx.actor.userId, name: party.name, email: null },
          {
            ...party,
            shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
          },
          {
            mode: "investigate",
            productShortcode: parseShortcodeFor("product", product.shortcode),
            ...(publicResearch && { publicResearch: true as const }),
          },
        );
        const step = queue.runStep(started.runId);
        const scenario = await startScenarioHarness(
          ctx.databaseUrl,
          { steps: [{ await: [marker] }] },
          "purchase-agent",
          { readCode: true },
        );
        try {
          const env = await scenario.harness
            .getWorker<{ BACKGROUND_QUEUE: Queue<typeof step> }>()
            .getEnv();
          await env.BACKGROUND_QUEUE.send(step);
          await waitFor(
            async () => (await scenario.emitted()).length > 0,
            "No first model request",
            30000,
          );
          expect((await scenario.emitted())[0]).toBe(
            publicResearch ? "await:" + marker : "script-complete",
          );
          expect(await scenario.violations()).toEqual([]);
        } finally {
          await scenario.close();
        }
      } finally {
        queue.restore();
      }
    },
    120000,
  );
});
