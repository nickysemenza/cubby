import { cubbyPiProviders, piTokenUsage } from "@cubby/shared/ai/pi-providers";
import { createModels } from "@earendil-works/pi-ai";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { snapshotAiUsagePrice } from "~/server/ai/pricing";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { run, aiUsage } from "~/server/db/schema";

import { startAgentRunFixture } from "../service/import-run.fixtures";
import { runServicesFor } from "./agent-services";

// Integration files share a worker's module graph, and the pricing client
// caches its first catalog (or a failed fetch, as null) per instance. Load a
// fresh instance and price against a pinned catalog, never the network; later
// files in the worker must not inherit that pinned catalog either.
vi.hoisted(() => vi.resetModules());
afterAll(() => vi.resetModules());
beforeEach(() => {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("models.dev")
      ? Response.json({
          openai: {
            models: { "gpt-6.1-sol": { cost: { input: 2, output: 10 } } },
          },
        })
      : realFetch(input, init),
  );
});

// A Run without an agent must not acquire agent MCP/legacy mutation authority
// through the host adapter, even if a caller bypasses the tool registry.
describe("non-agent host service authority", () => {
  const ctx = withTestDb();
  afterEach(() => {
    setCfEnv(undefined);
    vi.unstubAllGlobals();
  });
  async function services() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic import member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const owned = await insertWithShortcode(ctx.db, "run", {
      // An agent identity on a non-agent purpose must still be refused.
      agentSessionId: "synthetic-legacy-agent",
      purpose: "file_import",
      trigger: "manual",
      status: "running",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: party.name,
      actorEmail: "member@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
    });
    const env = fromPartial<Env>({
      HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
    });
    return {
      party,
      env,
      owned,
      host: runServicesFor(env, { waitUntil: () => {} }, owned.id),
    };
  }
  it("rejects broad MCP on a non-agent Run before delegation or endpoint dispatch", async () => {
    const { host } = await services();
    await expect(
      host.mcpFetch(
        new Request("https://cubby.internal/api/mcp", {
          method: "POST",
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        "synthetic-model",
      ),
    ).rejects.toThrow(/only to coordinator Runs/i);
  }, 60_000);
  it("rejects legacy photo review on a non-agent Run without stopping its work", async () => {
    const { owned, host } = await services();
    await expect(
      host.stopForReview({
        operationId: "synthetic-review",
        reason: "other",
        detail: "A legacy caller cannot stop a member import.",
      }),
    ).rejects.toThrow(/only to coordinator Runs/i);
    const [current] = await getDb(ctx.db)
      .select({ status: run.status, endedAt: run.endedAt })
      .from(run)
      .where(eq(run.id, owned.id));
    expect(current).toEqual({ status: "running", endedAt: null });
  }, 60_000);
  // The RPC input parser must retain the SDK comparison snapshot before plan normalization.
  it("keeps a plan turn's SDK comparison price and snapshot through host ingestion", async () => {
    const { party, env } = await services();
    const owned = await startAgentRunFixture(ctx.db, {
      ledgerPartyId: party.id,
    });
    const models = createModels();
    for (const provider of cubbyPiProviders(
      (_provider, markUnbilled) => async () => {
        markUnbilled?.();
        return new Response(
          `data: ${JSON.stringify({ type: "response.completed", response: { id: "synthetic-response", status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    ))
      models.setProvider(provider);
    const model = models.getModel("openai", "gpt-6.1-sol");
    if (!model) throw new Error("The fixture model must be declared");
    const message = await models.complete(model, { messages: [] });
    const accounting = piTokenUsage(message);
    expect(accounting.standardCost).toBeGreaterThan(0);
    expect(accounting.chargedCost).toBe(0);
    const canonical = await snapshotAiUsagePrice(
      "openai",
      model.id,
      accounting,
    );
    expect(canonical.amount).toBeGreaterThan(0);
    await runServicesFor(
      env,
      { waitUntil: () => {} },
      owned.id,
    ).recordAgentUsage({
      ...accounting,
      eventId: "synthetic-response",
      provider: "openai",
      model: model.id,
      feature: "purchase_import_agent",
      operation: "agent.generation",
      attempt: 1,
      durationMs: 1,
      status: "succeeded",
      transport: "chatgpt",
    });
    const [recorded] = await getDb(ctx.db)
      .select()
      .from(aiUsage)
      .where(eq(aiUsage.runId, owned.id));
    expect(recorded).toMatchObject({
      standardCost: canonical.amount,
      chargedCost: 0,
      costEvidence: {
        standard: {
          source: "estimate",
          pricingSource: "models.dev",
          pricingSnapshot: {
            provider: canonical.evidence?.pricingSnapshot.provider,
            model: canonical.evidence?.pricingSnapshot.model,
            rates: canonical.evidence?.pricingSnapshot.rates,
          },
        },
        charged: accounting.costEvidence?.charged,
        billingReason: "plan",
      },
    });
  }, 60_000);

  it("records coordinator progress for a Mail import agent Run", async () => {
    const { party, env } = await services();
    const owned = await startAgentRunFixture(ctx.db, {
      ledgerPartyId: party.id,
    });
    const host = runServicesFor(env, { waitUntil: () => {} }, owned.id);
    const eventId = crypto.randomUUID();
    expect(
      await host.updateAgentProgress({
        eventId,
        generation: owned.dispatchEventId!,
        sequence: 1,
        phase: "preparing",
        detail: "Coordinator started Mail import.",
      }),
    ).toEqual({ recorded: true });
    const [row] = await getDb(ctx.db)
      .select({ history: run.progressHistory })
      .from(run)
      .where(eq(run.id, owned.id));
    expect(row?.history).toMatchObject([
      {
        eventId,
        generation: owned.dispatchEventId!,
        sequence: 1,
        phase: "preparing",
        detail: "Coordinator started Mail import.",
      },
    ]);
  }, 60_000);
});
