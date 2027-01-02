import { testShortcode } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import * as runControl from "~/domains/run/server/repo/run-control";
import { withCfEnv } from "~/server/cf-env";
import type {
  AuthenticatedRequestContext,
  CurrentParty,
} from "~/server/http/request-context";

import {
  normalizeAgentJsonValue,
  proxyPurchaseAgentRequest,
  createPurchaseAgentRequest,
  redactAgentEventLine,
} from "./agent-proxy";

describe("purchase-agent observation proxy", () => {
  it("propagates caller cancellation while stripping credentials from the internal request", () => {
    const abort = new AbortController();
    const internal = createPurchaseAgentRequest(
      new Request("https://example.invalid/agent/stream?cursor=synthetic", {
        headers: {
          authorization: "Bearer synthetic-token",
          cookie: "synthetic-cookie",
          host: "example.invalid",
        },
        signal: abort.signal,
      }),
      "stream",
    );
    expect(internal.url).toBe(
      "https://purchase-agent.internal/stream?cursor=synthetic",
    );
    expect(internal.headers.has("authorization")).toBe(false);
    expect(internal.headers.has("cookie")).toBe(false);
    expect(internal.headers.has("host")).toBe(false);
    abort.abort();
    expect(internal.signal.aborted).toBe(true);
  });

  it("sends snapshots to retained storage and lets the host decide whether a stream is live", () => {
    for (const [suffix, pathname] of [
      ["", "/transcript"],
      ["stream", "/stream"],
    ] as const) {
      const request = createPurchaseAgentRequest(
        new Request("https://example.invalid/agent"),
        suffix,
      );
      expect(new URL(request.url).pathname).toBe(pathname);
    }
  });

  it("rejects legacy instruction POSTs without contacting the Run coordinator", async () => {
    const actorUserId = "synthetic-user";
    const ledgerPartyId = "synthetic-party";
    const scope = vi
      .spyOn(runControl, "findRunScopeByShortcode")
      .mockResolvedValue(
        fromPartial({
          actorUserId,
          ledgerPartyId,
          public: { purpose: "purchase_repair", status: "running" },
        }),
      );
    const getByName = vi.fn();
    try {
      await withCfEnv(
        fromPartial<Env>({ PURCHASE_IMPORT_RUN: fromPartial({ getByName }) }),
        async () => {
          const response = await proxyPurchaseAgentRequest({
            request: new Request("https://example.invalid/agent", {
              method: "POST",
              body: JSON.stringify({
                kind: "user",
                body: "Synthetic instruction",
              }),
            }),
            publicId: testShortcode("run", "retired-prompt"),
            context: fromPartial<AuthenticatedRequestContext>({
              auth: { userId: actorUserId },
            }),
            party: fromPartial<CurrentParty>({ id: ledgerPartyId }),
          });
          expect(response.status).toBe(410);
          expect(await response.json()).toEqual({
            error: "Sending instructions to Runs has been retired.",
          });
          expect(getByName).not.toHaveBeenCalled();
        },
      );
    } finally {
      scope.mockRestore();
    }
  });

  it("returns a readable gateway error for a malformed upstream snapshot", async () => {
    const actorUserId = "synthetic-user";
    const ledgerPartyId = "synthetic-party";
    const publicId = testShortcode("run", "agent-proxy");
    const scope = vi
      .spyOn(runControl, "findRunScopeByShortcode")
      .mockResolvedValue(
        fromPartial({
          actorUserId,
          ledgerPartyId,
          public: {
            purpose: "agent_work",
            status: "completed",
            agentId: "synthetic-agent",
          },
        }),
      );
    const upstream = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("{", {
          headers: {
            "content-type": "application/json",
            "set-cookie": "synthetic=private",
          },
        }),
      )
      .mockResolvedValueOnce(Response.json(null));
    try {
      await withCfEnv(
        fromPartial<Env>({
          PURCHASE_IMPORT_RUN: {
            getByName: () => fromPartial({ fetch: upstream }),
          },
        }),
        async () => {
          const read = () =>
            proxyPurchaseAgentRequest({
              request: new Request("https://example.invalid/agent/stream"),
              suffix: "stream",
              publicId,
              context: fromPartial<AuthenticatedRequestContext>({
                auth: { userId: actorUserId },
              }),
              party: fromPartial<CurrentParty>({ id: ledgerPartyId }),
            });
          const malformed = await read();
          expect(malformed.status).toBe(502);
          expect(malformed.headers.get("cache-control")).toBe(
            "private, no-store",
          );
          expect(malformed.headers.has("set-cookie")).toBe(false);
          expect(await malformed.json()).toEqual({
            error: "Purchase Agent returned an invalid JSON response",
          });

          const validNull = await read();
          expect(validNull.status).toBe(200);
          expect(await validNull.text()).toBe("data: null\n\n");
        },
      );
    } finally {
      scope.mockRestore();
    }
  });

  it("redacts secrets and binary payloads in live transcript events", () => {
    expect(
      redactAgentEventLine(
        `data: ${JSON.stringify({ token: "reusable", result: { image: `data:image/png;base64,${"A".repeat(5_000)}` } })}`,
      ),
    ).toBe(
      `data: ${JSON.stringify({ token: "[redacted]", result: { image: "[binary omitted]" } })}`,
    );
    expect(redactAgentEventLine("event: message")).toBe("event: message");
    expect(redactAgentEventLine("data: [DONE]")).toBe("data: [DONE]");
  });

  it("drops undefined optional fields when normalizing overlaid browserState to JSON", () => {
    expect(
      normalizeAgentJsonValue({
        browserCommands: [
          {
            kind: "open",
            status: "completed",
            elapsedMs: undefined,
            pickupMs: undefined,
          },
        ],
        latestProposal: undefined,
      }),
    ).toEqual({
      browserCommands: [{ kind: "open", status: "completed" }],
    });
  });

  it("strips response bodies for HEAD requests while preserving status and headers", async () => {
    const actorUserId = "synthetic-user";
    const ledgerPartyId = "synthetic-party";
    const publicId = testShortcode("run", "agent-head");
    const scope = vi
      .spyOn(runControl, "findRunScopeByShortcode")
      .mockResolvedValue(
        fromPartial({
          actorUserId,
          ledgerPartyId,
          public: {
            purpose: "agent_work",
            status: "completed",
            agentId: "synthetic-agent",
          },
        }),
      );
    const upstream = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ events: ["synthetic"] }))
      .mockResolvedValueOnce(Response.json({ events: ["synthetic"] }));
    try {
      await withCfEnv(
        fromPartial<Env>({
          PURCHASE_IMPORT_RUN: {
            getByName: () => fromPartial({ fetch: upstream }),
          },
        }),
        async () => {
          const transcriptHead = await proxyPurchaseAgentRequest({
            request: new Request("https://example.invalid/agent", {
              method: "HEAD",
            }),
            publicId,
            context: fromPartial<AuthenticatedRequestContext>({
              auth: { userId: actorUserId },
            }),
            party: fromPartial<CurrentParty>({ id: ledgerPartyId }),
          });
          expect(transcriptHead.status).toBe(200);
          expect(await transcriptHead.text()).toBe("");
          expect(transcriptHead.headers.get("content-type")).toContain(
            "application/json",
          );

          const streamHead = await proxyPurchaseAgentRequest({
            request: new Request("https://example.invalid/agent/stream", {
              method: "HEAD",
            }),
            suffix: "stream",
            publicId,
            context: fromPartial<AuthenticatedRequestContext>({
              auth: { userId: actorUserId },
            }),
            party: fromPartial<CurrentParty>({ id: ledgerPartyId }),
          });
          expect(streamHead.status).toBe(200);
          expect(await streamHead.text()).toBe("");
          expect(streamHead.headers.get("content-type")).toBe(
            "text/event-stream",
          );
          expect(streamHead.headers.get("x-cubby-agent-observation")).toBe(
            "snapshot",
          );
        },
      );
    } finally {
      scope.mockRestore();
    }
  });
});
