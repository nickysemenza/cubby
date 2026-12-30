import type { TelemetryMessageV1 } from "@cubby/schemas/telemetry";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { getDb } from "~/server/db/helpers/core";
import { aiUsage } from "~/server/db/schema";

import { persistTelemetryMessages } from "./telemetry-repo";

describe("AiUsage run attribution", () => {
  const ctx = withTestDb();

  const usage = (runId?: string): TelemetryMessageV1 => ({
    version: 1,
    queueType: "telemetry",
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    release: "synthetic-release",
    type: "ai_usage",
    feature: "suggest",
    provider: "openai",
    model: "synthetic-model",
    operation: "suggestCategory",
    inputTokens: 120,
    outputTokens: 30,
    durationMs: 200,
    cacheStatus: "none",
    transport: "gateway",
    entityKind: null,
    entityId: null,
    standardCost: 0.001,
    chargedCost: 0.001,
    costEvidence: null,
    ...(runId ? { runId } : {}),
  });

  it("files AI usage under its Run, holds an unseen Run for redelivery and drops a Run deleted before ingest", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, { purpose: "ai_suggest" });
    const linked = usage(runId);
    const vanished = usage(crypto.randomUUID());
    const unattributed = usage();
    const pending = usage(crypto.randomUUID());

    // A consumer holding an unseen Run's event skips it for redelivery.
    await persistTelemetryMessages(
      ctx.db,
      [linked, vanished, unattributed, pending],
      (event) => event.eventId === pending.eventId,
    );

    const rows = await getDb(ctx.db)
      .select({
        id: aiUsage.id,
        runId: aiUsage.runId,
      })
      .from(aiUsage);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(linked.eventId)).toEqual({
      id: linked.eventId,
      runId,
    });
    expect(byId.get(vanished.eventId)?.runId).toBeNull();
    expect(byId.has(pending.eventId)).toBe(false);
    expect(byId.get(unattributed.eventId)).toEqual({
      id: unattributed.eventId,
      runId: null,
    });
  });
});
