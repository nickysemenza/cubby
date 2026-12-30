import { agentConversationSchema } from "@cubby/schemas/agent-conversation";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { proxyPurchaseAgentRequest } from "~/domains/purchase-import/server/service/agent-proxy";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { run as runTable } from "~/server/db/schema";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

// Failure modes: foreign evidence dispatch, accidental execution, lost tool
// results across pages, credential/binary exposure, and a missing service
// reported as an empty transcript. The DO is the only external seam.
describe("member Run transcript through MCP", () => {
  const ctx = withTestDb("mcp");
  afterEach(() => setCfEnv());

  it("pages retained terminal evidence without execution, reads a delegated photo Run and refuses foreign ownership before dispatch", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic transcript owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const owned = await insertWithShortcode(ctx.db, "run", {
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic actor",
      actorEmail: "actor@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      trigger: "manual",
      agentSessionId: "synthetic-transcript",
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      status: "completed",
      endedAt: new Date(),
    });
    const foreignParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    });
    const foreign = await insertWithShortcode(ctx.db, "run", {
      ledgerPartyId: foreignParty.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic actor",
      actorEmail: "actor@example.test",
      actorLedgerPartyShortcode: foreignParty.shortcode,
      actorLedgerPartyName: foreignParty.name,
      actorLedgerPartyKind: foreignParty.kind,
      trigger: "manual",
      agentSessionId: "synthetic-other-transcript",
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      status: "completed",
      endedAt: new Date(),
    });
    // A photo Run records belongings for either member, so the actor reads
    // its transcript though the other member's party owns it.
    const foreignPhoto = await insertWithShortcode(ctx.db, "run", {
      ledgerPartyId: foreignParty.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic actor",
      actorEmail: "actor@example.test",
      actorLedgerPartyShortcode: foreignParty.shortcode,
      actorLedgerPartyName: foreignParty.name,
      actorLedgerPartyKind: foreignParty.kind,
      trigger: "manual",
      agentSessionId: "synthetic-photo-transcript",
      purpose: "photo_inventory",
      coordinatorModel: coordinatorModelFor("photo_inventory"),
      status: "completed",
      endedAt: new Date(),
    });
    const before = await getDb(ctx.db).select().from(runTable);
    const snapshot = agentConversationSchema.parse({
      status: "idle",
      messages: [
        {
          id: "message-1",
          role: "assistant",
          purpose: "coordinator",
          display: "Synthetic timestamp",
          createdAt: "2026-01-01T00:00:00Z",
          parts: [
            {
              type: "tool",
              toolCallId: "call-1",
              toolName: "claim_next_import_work",
              state: "output-available",
              input: { operationId: "repeated" },
              output: {
                kind: "none",
                token: "synthetic-secret",
                image: "data:image/png;base64,AAAA",
              },
              durationMs: 12,
            },
          ],
        },
        {
          id: "message-2",
          role: "assistant",
          purpose: "coordinator",
          display: "Synthetic timestamp",
          createdAt: "2026-01-01T00:00:01Z",
          parts: [{ type: "text", text: "All admitted work settled." }],
        },
      ],
      settlements: [{ operationId: "submission-1", outcome: "done" }],
    });
    const dispatched: Request[] = [];
    setCfEnv(
      fromPartial<Env>({
        PURCHASE_IMPORT_RUN: {
          getByName: () =>
            fromPartial({
              fetch: async (request: Request) => {
                dispatched.push(request);
                return Response.json(snapshot);
              },
            }),
        },
      }),
    );
    const mcpContext = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const read = (runId: string, cursor?: string) =>
      callMcpTool(
        createMcpServer(),
        "run_read",
        { action: "transcript", input: { runId, pageSize: 1, cursor } },
        mcpContext,
      );
    const first = await read(owned.shortcode);
    expect(first.isError).not.toBe(true);
    expect(first.structuredContent).toMatchObject({
      status: "idle",
      nextCursor: expect.any(String),
      messages: [
        {
          id: "message-1",
          parts: [
            {
              input: { operationId: "repeated" },
              output: {
                kind: "none",
                token: "[redacted]",
                image: "[binary omitted]",
              },
            },
          ],
        },
      ],
      settlements: [{ outcome: "done" }],
    });
    const second = await read(
      owned.shortcode,
      z.object({ nextCursor: z.string() }).parse(first.structuredContent)
        .nextCursor,
    );
    expect(second.isError).not.toBe(true);
    expect(second.structuredContent).toMatchObject({
      messages: [{ id: "message-2" }],
      settlements: [],
      nextCursor: null,
    });
    expect((await read(foreign.shortcode)).isError).toBe(true);
    // The Run page's HTTP proxy holds the same fence for snapshot, stream,
    // prompt and abort requests.
    const memberParty = await mcpContext.currentParty();
    if (!memberParty) throw new Error("Synthetic member party is missing");
    for (const [publicId, status] of [
      ["invalid", 400],
      ["RUN-22222", 403],
    ] as const) {
      const response = await proxyPurchaseAgentRequest({
        request: new Request("https://example.invalid/agent"),
        publicId,
        context: mcpContext,
        party: memberParty,
      });
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    for (const [method, suffix] of [
      ["GET", ""],
      ["GET", "stream"],
      ["POST", ""],
      ["POST", "abort"],
    ] as const) {
      const response = await proxyPurchaseAgentRequest({
        request: new Request("https://example.invalid/agent", { method }),
        publicId: foreign.shortcode,
        suffix,
        context: mcpContext,
        party: memberParty,
      });
      expect(response.status).toBe(403);
    }
    const photo = await read(foreignPhoto.shortcode);
    expect(photo.isError).not.toBe(true);
    expect(photo.structuredContent).toMatchObject({
      messages: [{ id: "message-1" }],
    });
    expect(dispatched).toHaveLength(3);
    for (const request of dispatched) {
      expect(request.method).toBe("GET");
      expect(new URL(request.url).pathname).toBe("/transcript");
      expect(request.headers.has("authorization")).toBe(false);
      expect(request.headers.has("cookie")).toBe(false);
    }
    expect(await getDb(ctx.db).select().from(runTable)).toEqual(before);
    setCfEnv();
    const unavailable = await read(owned.shortcode);
    expect(unavailable.isError).toBe(true);
    expect(unavailable.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining(
          "Purchase Agent conversation service is unavailable",
        ),
      },
    ]);
    expect(await getDb(ctx.db).select().from(runTable)).toEqual(before);
  });
});
