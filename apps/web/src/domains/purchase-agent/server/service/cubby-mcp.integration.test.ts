import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { runPurpose } from "@cubby/schemas/purchase-import";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { requireActor } from "~/server/http/request-context";
import { purchaseAgentToolCatalog } from "~/server/mcp/agent-tool-catalog";
import { handleMcpRequest } from "~/server/mcp/server";
import { mcpTestPrincipal } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { cubbyMcpExtension, runMcpClient } from "./cubby-mcp";
import type { RunServices } from "./environment";

type Execute = ToolRegistration["execute"];

// The purchase agent's real MCP client, through the production HTTP handler
// (modern protocol only) with the run-scoped caller context the private
// binding attaches after verifying the agent's delegation bearer.
describe("purchase agent Cubby MCP client", () => {
  const ctx = withTestDb();

  it("negotiates the modern protocol and carries the run delegation to the tool gate", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic agent member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const run = await insertWithShortcode(ctx.db, "run", {
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic agent actor",
      actorEmail: "agent-actor@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      trigger: "manual",
      agentSessionId: "synthetic-agent-mcp-run",
      purpose: runPurpose.parse("photo_inventory"),
      coordinatorModel: coordinatorModelFor("photo_inventory"),
      status: "running",
    });
    const requests: Request[] = [];
    const services = fromPartial<RunServices>({
      mcpFetch: (request: Request) => {
        requests.push(request.clone());
        return handleMcpRequest(request, undefined, {
          token: "",
          clientId: "purchase-agent",
          scopes: [],
          extra: {
            principal: mcpTestPrincipal(
              requireActor(
                createTestRequestContext(ctx.db, {
                  auth: { userId: ctx.actor.userId },
                }),
              ),
              { purchaseAgent: { runId: run.id, grantId: "synthetic-grant" } },
            ),
          },
        });
      },
    });
    const extension = cubbyMcpExtension(
      purchaseAgentToolCatalog(),
      runMcpClient(
        () => services,
        () => "synthetic-model",
      ),
    );
    const call = (name: string, args: Parameters<Execute>[0]) => {
      const tool = extension.tools?.find(
        (candidate) => candidate.name === `mcp__cubby__${name}`,
      );
      if (!tool) throw new Error(`missing agent tool ${name}`);
      return tool.execute(
        args,
        fromPartial({ getTask: async () => undefined }),
        fromPartial({ abortSignal: new AbortController().signal }),
      );
    };

    const read = await call("entity_read", {
      action: "resolve",
      input: {
        entity: "product",
        names: ["Synthetic nonexistent material"],
      },
    });
    expect(read.isError).toBe(false);

    // A member control is refused by the delegation gate,
    // which only sees the run when the caller context survives the transport.
    const refused = await call("ai_funding", {
      action: "reset_funding_refusal",
      input: {},
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.output)).toContain("member");

    // Every exchange is modern-era: no `initialize` handshake, and each
    // request names the negotiated revision.
    const bodies = await Promise.all(requests.map((request) => request.text()));
    expect(bodies.map((body) => JSON.parse(body))).toEqual([
      expect.objectContaining({ method: "server/discover" }),
      expect.objectContaining({
        method: "tools/call",
        params: expect.objectContaining({ name: "entity_read" }),
      }),
      expect.objectContaining({
        method: "tools/call",
        params: expect.objectContaining({ name: "ai_funding" }),
      }),
    ]);
    expect(
      requests.map((request) => request.headers.get("mcp-protocol-version")),
    ).toEqual(requests.map(() => "2026-07-28"));
  });
});
