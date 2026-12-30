import { describe, expect, it } from "vite-plus/test";

import { parseCatalogRequest } from "./static-results";

const VERSION = "2026-07-28";

const meta = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
  "io.modelcontextprotocol/clientInfo": { name: "synthetic", version: "1" },
};
const message = {
  jsonrpc: "2.0",
  id: "a",
  method: "tools/list",
  params: { _meta: meta },
};
const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  "mcp-protocol-version": VERSION,
  "mcp-method": "tools/list",
};
const parse = (
  overrides: {
    headers?: Record<string, string>;
    message?: Parameters<typeof parseCatalogRequest>[1];
  } = {},
) =>
  parseCatalogRequest(
    new Request("https://cubby.invalid/api/mcp", {
      method: "POST",
      headers: overrides.headers ?? headers,
      body: "{}",
    }),
    "message" in overrides ? overrides.message : message,
    VERSION,
  );

describe("parseCatalogRequest", () => {
  it("answers the request a conforming client sends", () => {
    expect(parse()).toEqual({ method: "tools/list", id: "a" });
  });

  it.each([
    ["no parsed body", { message: undefined }],
    ["a batch", { message: [message] }],
    ["a notification", { message: { ...message, id: undefined! } }],
    [
      "a page cursor",
      { message: { ...message, params: { _meta: meta, cursor: "2" } } },
    ],
    ["no envelope", { message: { ...message, params: {} } }],
    [
      "another protocol version",
      {
        message: {
          ...message,
          params: {
            _meta: {
              ...meta,
              "io.modelcontextprotocol/protocolVersion": "2025-06-18",
            },
          },
        },
      },
    ],
    [
      "a mismatched version header",
      { headers: { ...headers, "mcp-protocol-version": "2025-06-18" } },
    ],
    [
      "a mismatched method header",
      { headers: { ...headers, "mcp-method": "tools/call" } },
    ],
    [
      "another content type",
      { headers: { ...headers, "content-type": "text/plain" } },
    ],
    ["a narrower accept", { headers: { ...headers, accept: "*/*" } }],
  ])("leaves %s to the SDK", (_case, overrides) => {
    expect(parse(overrides)).toBeNull();
  });
});
