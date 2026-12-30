/** Vite SSR entry for the build: the MCP answers that are the same for every
 * caller, taken as the text the real server sends over HTTP. */
import { z } from "zod";

import { compileAgentToolCatalog } from "~/server/mcp/agent-tool-catalog.compile";
import { handleMcpRequest } from "~/server/mcp/server";
import { mcpServerVersion } from "~/server/mcp/server-card";
import type { StaticMcpResults } from "~/server/mcp/static-results-data";

const PROTOCOL_VERSION = "2026-07-28";

const METHODS = {
  full: [
    "server/discover",
    "tools/list",
    "resources/list",
    "resources/templates/list",
    "skills/list",
  ],
  apps: ["server/discover", "tools/list", "resources/list"],
} as const;

const answer = z.object({
  result: z.looseObject({ resultType: z.literal("complete") }),
});

/** The `result` text of one catalog method, split around the server version. */
async function ask(surface: "full" | "apps", method: string) {
  const message = {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "build", version: "1" },
      },
    },
  };
  const response = await handleMcpRequest(
    new Request(`https://build.invalid/api/mcp?surface=${surface}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": method,
      },
      body: JSON.stringify(message),
    }),
    message,
    { token: "", clientId: "build", scopes: [] },
  );
  const text = await response.text();
  answer.parse(JSON.parse(text));
  const start = '{"result":';
  const end = ',"jsonrpc":"2.0","id":1}';
  const version = `"version":${JSON.stringify(mcpServerVersion())}`;
  const at = text.lastIndexOf(version);
  if (!text.startsWith(start) || !text.endsWith(end) || at < 0)
    throw new Error(`Unexpected ${surface} ${method} response text`);
  return {
    head: text.slice(start.length, at + '"version":'.length),
    tail: text.slice(at + version.length, -end.length),
  };
}

export async function catalogInput() {
  let listing = "";
  const surfaces = { full: {}, apps: {} };
  for (const surface of ["full", "apps"] as const)
    for (const method of METHODS[surface]) {
      const { head, tail } = await ask(surface, method);
      const packed = surface === "full" && method === "tools/list";
      if (packed) listing = head;
      Object.assign(surfaces[surface], {
        [method]: { head: packed ? null : head, tail },
      });
    }
  const results: StaticMcpResults = {
    protocolVersion: PROTOCOL_VERSION,
    surfaces,
  };
  return {
    listing,
    results: JSON.stringify(results),
    agent: JSON.stringify(compileAgentToolCatalog()),
  };
}
