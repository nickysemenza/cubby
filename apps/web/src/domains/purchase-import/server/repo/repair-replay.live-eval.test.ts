import type { Queue } from "@cloudflare/workers-types";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, it, expect } from "vite-plus/test";

import { startPurchaseRepairRun } from "~/domains/retailer-capture/server/operations/browser-repair";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { browserRepairProposal, run } from "~/server/db/schema";
import { captureBackgroundQueue } from "~/server/testing/background-queue";

import { memberImportWorld } from "../operations/order-import.fixtures";
import {
  authorizePurchaseAgent,
  startScenarioHarness,
  waitFor,
} from "./purchase-agent-workerd.fixtures";

describe("private repair Worker replay", () => {
  const ctx = withTestDb();
  it("reads the saved account through Pi and persists one findings-only proposal", async () => {
    const queue = captureBackgroundQueue();
    try {
      const { vendor, party } = await memberImportWorld(ctx.db, ctx.actor, {
        vendor: { website: "https://store.example.com" },
      });
      await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
      const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
        vendorId: vendor.id,
        ledgerPartyId: party.id,
      });
      await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: vendor.id,
        vendorAccountId: account.id,
        orderId: "SYN-REPLAY-123",
        date: "2026-09-01",
      });
      const started = await startPurchaseRepairRun(
        ctx.db,
        { userId: ctx.actor.userId, name: party.name, email: null },
        {
          ...party,
          shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
        },
        {
          vendorAccountShortcode: parseShortcodeFor(
            "vendorAccount",
            account.shortcode,
          ),
          mode: "investigate",
          includedOnly: true,
        },
      );
      const id = parseEntityId("run", started.runId);
      const step = queue.runStep(id);
      const scenario = await startScenarioHarness(ctx.databaseUrl, {
        steps: [
          { call: "inspect", tool: "inspect_target_purchase", args: {} },
          { check: "inspect", includes: "SYN-REPLAY-123" },
          {
            call: "propose",
            tool: "propose_purchase_repair",
            args: {
              summary: "Reviewed saved orders",
              findings: [
                {
                  id: "one",
                  title: "Saved order",
                  detail: "Reviewed SYN-REPLAY-123",
                  severity: "info",
                },
              ],
            },
          },
        ],
      });
      try {
        const env = await scenario.harness
          .getWorker<{ BACKGROUND_QUEUE: Queue<typeof step> }>()
          .getEnv();
        await env.BACKGROUND_QUEUE.send(step);
        const db = getDb(ctx.db);
        const terminalStatuses = new Set([
          "completed",
          "cancelled",
          "failed",
          "dispatch_failed",
        ]);
        await waitFor(
          async () => {
            const [r] = await db
              .select({ status: run.status })
              .from(run)
              .where(eq(run.id, id));
            return r !== undefined && terminalStatuses.has(r.status);
          },
          "repair did not settle",
          30000,
        );
        expect(await scenario.violations()).toEqual([]);
        expect(
          await db
            .select({ status: run.status })
            .from(run)
            .where(eq(run.id, id)),
        ).toEqual([{ status: "completed" }]);
        expect(
          await db
            .select({ status: browserRepairProposal.status })
            .from(browserRepairProposal)
            .where(eq(browserRepairProposal.runId, id)),
        ).toEqual([{ status: "findings_only" }]);
      } finally {
        await scenario.close();
      }
    } finally {
      queue.restore();
    }
  }, 60000);
});
