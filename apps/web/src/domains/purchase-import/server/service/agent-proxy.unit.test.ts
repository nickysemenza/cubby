import { describe, expect, it } from "vite-plus/test";

import {
  hideBlockedMessages,
  normalizeAgentJsonValue,
  purchaseAgentRequestIsWritable,
  createPurchaseAgentRequest,
  redactAgentEventLine,
} from "./agent-proxy";

describe("purchase-agent proxy mutation fence", () => {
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
    expect(
      new URL(
        createPurchaseAgentRequest(
          new Request("https://example.invalid/agent", { method: "POST" }),
          "",
        ).url,
      ).pathname,
    ).toBe("/");
  });

  it("allows the fenced abort to reach the agent while keeping other terminal writes view-only", () => {
    expect(
      purchaseAgentRequestIsWritable({
        method: "POST",
        status: "failed",
        suffix: "abort",
      }),
    ).toBe(true);
    expect(
      purchaseAgentRequestIsWritable({
        method: "POST",
        status: "failed",
        suffix: "",
      }),
    ).toBe(false);
    expect(
      purchaseAgentRequestIsWritable({
        method: "GET",
        status: "completed",
        suffix: "",
      }),
    ).toBe(true);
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

  it("hides what a transcript says of a blocked site, and only that", () => {
    const messages = [
      {
        id: "1",
        role: "assistant" as const,
        purpose: "coordinator",
        display: "",
        createdAt: "",
        parts: [
          { type: "text" as const, text: "See https://blocked.example/a." },
          { type: "text" as const, text: "See https://notblocked.example/a" },
          {
            type: "tool" as const,
            toolCallId: "call",
            toolName: "browser_read",
            state: "output-available" as const,
            input: { url: "https://www.blocked.example/orders" },
            output: { output: { text: "Synthetic order" } },
          },
        ],
      },
    ];
    const read = (deniedDomains: string[]) =>
      hideBlockedMessages(messages, { deniedDomains });
    expect(read([])).toEqual(messages);
    const [message] = read(["blocked.example"]);
    expect(message?.parts).toMatchObject([
      { type: "text", text: expect.stringContaining("block") },
      { type: "text", text: "See https://notblocked.example/a" },
      { type: "tool", toolCallId: "call", state: "output-available" },
    ]);
    expect(JSON.stringify(message)).not.toMatch(
      /Synthetic|\/\/(?:www\.)?blocked/u,
    );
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
});
