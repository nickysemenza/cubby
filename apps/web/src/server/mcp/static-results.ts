import type { JSONType } from "zod";
import { z } from "zod";

import { mcpServerVersion } from "~/server/mcp/server-card";

import { staticMcpResults, type StaticMcpResults } from "./static-results-data";

/**
 * Catalog answers that are the same for every caller of a deploy: discovery,
 * the tool and resource lists, and the skill list. The Worker build asks the
 * real server for each one and ships the text, so a cold catalog read loads
 * neither the server nor any tool's schemas.
 *
 * Only the exact request shape a conforming client sends is answered here.
 * Everything else reaches the SDK, which owns every refusal. The details inside
 * a declared client capability go unchecked, because no answer here uses them.
 */

export type McpServerSurface = "full" | "apps";

export const mcpServerSurface = (request: Request): McpServerSurface =>
  new URL(request.url).searchParams.get("surface") === "apps" ? "apps" : "full";

const PROTOCOL_VERSION_KEY = "io.modelcontextprotocol/protocolVersion";

const catalogRequest = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.int()]),
  method: z.string(),
  params: z.strictObject({
    _meta: z.looseObject({
      [PROTOCOL_VERSION_KEY]: z.string(),
      "io.modelcontextprotocol/clientCapabilities": z.record(
        z.string(),
        z.looseObject({}),
      ),
      "io.modelcontextprotocol/clientInfo": z.looseObject({
        name: z.string(),
        version: z.string(),
      }),
      progressToken: z.union([z.string(), z.int()]).optional(),
    }),
  }),
});

const jsonContentType = /^application\/json(?:\s*;\s*charset=utf-8)?$/iu;

/** The catalog method and id `request` asks for, or null for anything unusual. */
export function parseCatalogRequest(
  request: Request,
  message: JSONType | undefined,
  protocolVersion: string,
): { method: string; id: string | number } | null {
  const parsed = catalogRequest.safeParse(message).data;
  if (!parsed) return null;
  const { headers } = request;
  const accept = headers.get("accept") ?? "";
  return request.method === "POST" &&
    jsonContentType.test(headers.get("content-type") ?? "") &&
    accept.includes("application/json") &&
    accept.includes("text/event-stream") &&
    parsed.params._meta[PROTOCOL_VERSION_KEY] === protocolVersion &&
    headers.get("mcp-protocol-version") === protocolVersion &&
    headers.get("mcp-method") === parsed.method &&
    !headers.has("mcp-name")
    ? { method: parsed.method, id: parsed.id }
    : null;
}

async function unpack(base64: string): Promise<Uint8Array<ArrayBuffer>> {
  // Decode directly. Iterating the binary string creates a large temporary
  // array alongside the uncompressed catalog in a busy isolate.
  const stream = new Response(Buffer.from(base64, "base64")).body!.pipeThrough(
    new DecompressionStream("gzip"),
  );
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface StaticCatalogDependencies {
  readonly results: StaticMcpResults | undefined;
  readonly loadPackedToolList: () => Promise<string | undefined>;
  readonly unpack?: (base64: string) => Promise<Uint8Array<ArrayBuffer>>;
  readonly version?: () => string;
}

/**
 * Build a static catalog responder that memoizes the unpacked `tool-list-data`
 * bytes across concurrent and repeated `tools/list` calls while preserving
 * per-request JSON-RPC `id` and `mcpServerVersion()` substitution.
 */
export function createStaticCatalog({
  results,
  loadPackedToolList,
  unpack: unpackImpl = unpack,
  version = mcpServerVersion,
}: StaticCatalogDependencies) {
  let unpackedToolList: Promise<Uint8Array<ArrayBuffer> | null> | undefined;

  function loadUnpackedToolList(): Promise<Uint8Array<ArrayBuffer> | null> {
    if (!unpackedToolList) {
      unpackedToolList = (async () => {
        const packed = await loadPackedToolList();
        if (!packed) {
          unpackedToolList = undefined;
          return null;
        }
        return await unpackImpl(packed);
      })().catch((error) => {
        unpackedToolList = undefined;
        throw error;
      });
    }
    return unpackedToolList;
  }

  /** The prebuilt `result` for `method`, as the parts of one JSON text. */
  async function staticResultParts(
    surface: McpServerSurface,
    method: string,
  ): Promise<(string | Uint8Array<ArrayBuffer>)[] | null> {
    const surfaceResults = results?.surfaces[surface];
    if (!surfaceResults || !Object.hasOwn(surfaceResults, method)) return null;
    const result = surfaceResults[method];
    if (!result) return null;
    let head: string | Uint8Array<ArrayBuffer> | null = result.head;
    if (head === null) {
      head = await loadUnpackedToolList();
      if (!head) return null;
    }
    return [head, JSON.stringify(version()), result.tail];
  }

  /** The prebuilt `tools/list` tools, for a request the SDK has to answer. */
  async function staticToolList(
    surface: McpServerSurface,
  ): Promise<string | null> {
    const parts = await staticResultParts(surface, "tools/list");
    return parts && new Blob(parts).text();
  }

  /** Answer a catalog request from the build, or null to let the SDK answer. */
  async function staticCatalogResponse(
    request: Request,
    message: JSONType | undefined,
  ): Promise<Response | null> {
    if (!results) return null;
    const asked = parseCatalogRequest(
      request,
      message,
      results.protocolVersion,
    );
    const parts =
      asked &&
      (await staticResultParts(mcpServerSurface(request), asked.method));
    if (!asked || !parts) return null;
    // Buffered: the private Worker binding closes its database client when fetch
    // returns, so a response must not stream past dispatch.
    const body = await new Blob([
      '{"result":',
      ...parts,
      `,"jsonrpc":"2.0","id":${JSON.stringify(asked.id)}}`,
    ]).arrayBuffer();
    return new Response(body, {
      headers: { "content-type": "application/json" },
    });
  }

  return { staticToolList, staticCatalogResponse };
}

const defaultStaticCatalog = createStaticCatalog({
  results: staticMcpResults,
  loadPackedToolList: async () => {
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- the packed tool list is over 100 kB and only `tools/list` reads it.
    const { packedToolList } = await import("./tools/tool-list-data");
    return packedToolList;
  },
});

/** The prebuilt `tools/list` tools, for a request the SDK has to answer. */
export const staticToolList = defaultStaticCatalog.staticToolList;

/** Answer a catalog request from the build, or null to let the SDK answer. */
export const staticCatalogResponse = defaultStaticCatalog.staticCatalogResponse;
