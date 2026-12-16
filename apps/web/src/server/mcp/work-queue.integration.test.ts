import { buildActorContext } from "@cubby/schemas/context";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { workQueueContract } from "~/domains/work-queue/work-queue.contract";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { loadOperationHandler } from "~/server/operation-runtime/operation-handlers.server";
import { createTestRequestContext } from "~/server/testing/request-context";

describe("Standing rule authority", () => {
  const ctx = withTestDb("mcp");

  it("refuses a delegated Run before removing the member's standing answer", async () => {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic standing-rule member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const target = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic standing-rule Vendor",
      aliases: ["Synthetic statement alias"],
    });
    const request = {
      headers: new Headers(),
      signal: new AbortController().signal,
      principal: {
        ...systemPrincipal(
          requireActor(
            createTestRequestContext(ctx.db, {
              auth: { userId: ctx.actor.userId },
            }),
          ),
        ),
        channel: "browser" as const,
        credential: "cookie" as const,
      },
    };
    const list = await loadOperationHandler("workQueue.standingRules");
    const visible = await list({ data: {}, request });
    if (!visible.ok) throw new Error("Standing rules unavailable to member");
    const { rules } = workQueueContract.ops.standingRules.output.parse(
      visible.data,
    );
    const rule = rules.find((row) => row.target === target.shortcode);
    if (!rule) throw new Error("Standing Vendor alias missing");
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
    });
    const remove = await loadOperationHandler("workQueue.removeStandingRule");
    const ref = { entity: rule.entity, target: rule.target, key: rule.key };
    const blocked = await remove({
      data: ref,
      request: {
        ...request,
        principal: {
          ...request.principal,
          context: {
            ...request.principal.context,
            actorContext: buildActorContext(ctx.actor.userId, "mcp", { runId }),
          },
        },
      },
    });
    expect(blocked).toMatchObject({
      ok: false,
      error: { reason: "HOUSEHOLD_MEMBER_REQUIRED" },
    });
    const removed = await remove({ data: ref, request });
    expect(removed).toMatchObject({ ok: true, data: { removed: true } });
    const repeated = await remove({ data: ref, request });
    expect(repeated).toMatchObject({ ok: true, data: { removed: false } });
  });
});
