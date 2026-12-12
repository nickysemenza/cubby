import { describe, expect, it } from "vite-plus/test";

import {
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

  it("scrubs credential-shaped strings in transcript values while keeping diagnostics raw", () => {
    const line = redactAgentEventLine(
      `data: ${JSON.stringify({
        errorText:
          'Failed query: select * from vendor where name = $1 params: ["Synthetic Market"] SQLSTATE 23505 Authorization: Bearer synthetic-bearer-value',
        output: {
          url: "https://user:synthetic-pass@vendor.invalid/orders?client_secret=synthetic-query-secret&page=2",
          body: "upstream 401: key sk-syntheticfixturekey000000000 rejected",
        },
      })}`,
    );
    expect(line).not.toContain("synthetic-bearer-value");
    expect(line).not.toContain("synthetic-pass");
    expect(line).not.toContain("synthetic-query-secret");
    expect(line).not.toContain("sk-syntheticfixturekey000000000");
    expect(line).toContain(
      'Failed query: select * from vendor where name = $1 params: [\\"Synthetic Market\\"] SQLSTATE 23505',
    );
    expect(line).toContain("page=2");
    expect(line).toContain("upstream 401");
  });
});
