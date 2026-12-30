import { gzipSync } from "node:zlib";

import { describe, expect, it, vi } from "vite-plus/test";

import { createStaticCatalog, parseCatalogRequest } from "./static-results";
import type { StaticMcpResults } from "./static-results-data";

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

describe("createStaticCatalog", () => {
  const headText = '{"tools":[{"name":"synthetic_tool"}],"version":';
  const tailText = "}";
  const packedBase64 = gzipSync(Buffer.from(headText, "utf8")).toString(
    "base64",
  );
  const results: StaticMcpResults = {
    protocolVersion: VERSION,
    surfaces: {
      full: {
        "tools/list": { head: null, tail: tailText },
      },
      apps: {},
    },
  };

  function makeRequest(id: string | number) {
    const body = { ...message, id };
    const req = new Request("https://cubby.invalid/api/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    return { req, body };
  }

  it("memoizes unpacked tool-list-data bytes across concurrent and repeated calls while preserving per-request id and version", async () => {
    let releasePack!: (value: string) => void;
    const loadPackedToolList = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releasePack = resolve;
        }),
    );
    let versionTick = 0;
    const version = vi.fn(() => `1.0.${++versionTick}`);
    const catalog = createStaticCatalog({
      results,
      loadPackedToolList,
      version,
    });

    const first = makeRequest("req-1");
    const second = makeRequest(42);

    const pendingFirst = catalog.staticCatalogResponse(first.req, first.body);
    const pendingSecond = catalog.staticCatalogResponse(
      second.req,
      second.body,
    );
    const pendingList = catalog.staticToolList("full");

    releasePack(packedBase64);

    const [res1, res2, listText] = await Promise.all([
      pendingFirst,
      pendingSecond,
      pendingList,
    ]);

    expect(loadPackedToolList).toHaveBeenCalledTimes(1);
    expect(res1).not.toBeNull();
    expect(res2).not.toBeNull();
    expect(await res1!.json()).toEqual({
      jsonrpc: "2.0",
      id: "req-1",
      result: { tools: [{ name: "synthetic_tool" }], version: "1.0.1" },
    });
    expect(await res2!.json()).toEqual({
      jsonrpc: "2.0",
      id: 42,
      result: { tools: [{ name: "synthetic_tool" }], version: "1.0.2" },
    });
    expect(JSON.parse(listText!)).toEqual({
      tools: [{ name: "synthetic_tool" }],
      version: "1.0.3",
    });

    // Subsequent sequential call reuses the memoized bytes with a new request id.
    const third = makeRequest("req-3");
    const res3 = await catalog.staticCatalogResponse(third.req, third.body);
    expect(loadPackedToolList).toHaveBeenCalledTimes(1);
    expect(await res3!.json()).toEqual({
      jsonrpc: "2.0",
      id: "req-3",
      result: { tools: [{ name: "synthetic_tool" }], version: "1.0.4" },
    });
  });

  it("clears the memoized unpack promise on failure so subsequent calls recover", async () => {
    const loadPackedToolList = vi
      .fn<() => Promise<string | undefined>>()
      .mockRejectedValueOnce(new Error("transient unpack failure"))
      .mockResolvedValueOnce(packedBase64);
    const catalog = createStaticCatalog({
      results,
      loadPackedToolList,
      version: () => "2.0.0",
    });

    const first = makeRequest("fail-1");
    await expect(
      catalog.staticCatalogResponse(first.req, first.body),
    ).rejects.toThrow("transient unpack failure");

    const second = makeRequest("recover-2");
    const res = await catalog.staticCatalogResponse(second.req, second.body);
    expect(loadPackedToolList).toHaveBeenCalledTimes(2);
    expect(await res!.json()).toEqual({
      jsonrpc: "2.0",
      id: "recover-2",
      result: { tools: [{ name: "synthetic_tool" }], version: "2.0.0" },
    });
  });
});
