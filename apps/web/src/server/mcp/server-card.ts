import { APP_ORIGIN, MCP_RESOURCE } from "~/lib/auth-constants";
import { getRuntimeInfo } from "~/server/cf-env";

/** SEP-2127 Server Card JSON Schema v1 URI. */
export const MCP_SERVER_CARD_SCHEMA =
  "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";

export const MCP_SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json";
export const AI_CATALOG_MEDIA_TYPE = "application/ai-catalog+json";

export const MCP_SERVER_TITLE = "Cubby";
/** <= 100 chars per SEP-2127 Server Card `description` constraint. */
export const MCP_SERVER_DESCRIPTION =
  "Personal household pantry, recipe, meal-planning, and purchase ledger.";

export const MCP_APPS_TITLE = "Cubby Apps";
export const MCP_APPS_DESCRIPTION =
  "Inline Orchard record preview cards for Cubby.";

export function mcpServerIcons(origin: string = APP_ORIGIN) {
  return [
    {
      src: `${origin}/favicon.svg`,
      mimeType: "image/svg+xml",
      sizes: ["any"],
    },
  ];
}

/** Production reports its deployed commit; every other environment marks itself `dev-`. */
export function mcpServerVersion(): string {
  const { release, worker } = getRuntimeInfo();
  return worker.environment === "production"
    ? release.commit
    : `dev-${release.commit}`;
}

interface McpServerCardDocument {
  readonly $schema: string;
  readonly name: string;
  readonly version: string;
  readonly title: string;
  readonly description: string;
  readonly websiteUrl: string;
  readonly icons: ReadonlyArray<{
    readonly src: string;
    readonly mimeType: string;
    readonly sizes: readonly string[];
  }>;
  readonly remotes: ReadonlyArray<{
    readonly type: "streamable-http";
    readonly url: string;
    readonly supportedProtocolVersions: readonly string[];
  }>;
}

interface AiCatalogDocument {
  readonly specVersion: "1.0";
  readonly entries: ReadonlyArray<{
    readonly identifier: string;
    readonly type: typeof MCP_SERVER_CARD_MEDIA_TYPE;
    readonly url: string;
  }>;
}

const SERVER_CARD_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Accept, Content-Type, If-None-Match",
  "Access-Control-Expose-Headers": "ETag",
} as const satisfies Readonly<Record<string, string>>;

/** Build Cubby's SEP-2127 Server Card for pre-connection discovery. */
export function buildMcpServerCard(
  origin: string = APP_ORIGIN,
  endpointUrl: string = MCP_RESOURCE,
): McpServerCardDocument {
  return {
    $schema: MCP_SERVER_CARD_SCHEMA,
    name: "com.nickysemenza.cubby/cubby",
    version: mcpServerVersion(),
    title: MCP_SERVER_TITLE,
    description: MCP_SERVER_DESCRIPTION,
    websiteUrl: origin,
    icons: mcpServerIcons(origin),
    remotes: [
      {
        type: "streamable-http",
        url: endpointUrl,
        supportedProtocolVersions: ["2026-07-28"],
      },
    ],
  };
}

/** Build Cubby's `/.well-known/ai-catalog.json` discovery catalog. */
export function buildAiCatalog(
  endpointUrl: string = MCP_RESOURCE,
): AiCatalogDocument {
  const host = new URL(endpointUrl).hostname;
  return {
    specVersion: "1.0",
    entries: [
      {
        identifier: `urn:air:${host}:mcp:cubby`,
        type: MCP_SERVER_CARD_MEDIA_TYPE,
        url: `${endpointUrl}/server-card`,
      },
    ],
  };
}

async function computeEtag(body: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(body),
  );
  const hex = Array.from(new Uint8Array(digest).slice(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `"${hex}"`;
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  return trimmed
    .split(",")
    .map((candidate) => candidate.trim().replace(/^W\//u, ""))
    .includes(etag);
}

async function serveCachedDiscoveryJson(
  request: Request,
  document: object,
  mediaType: string,
): Promise<Response> {
  const body = JSON.stringify(document);
  const etag = await computeEtag(body);
  const headers = new Headers({
    ...SERVER_CARD_CORS_HEADERS,
    "Content-Type": `${mediaType}; charset=utf-8`,
    "Cache-Control": "public, max-age=3600",
    ETag: etag,
  });

  if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers,
  });
}

export function discoveryPreflightResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: SERVER_CARD_CORS_HEADERS,
  });
}

export function handleMcpServerCardRequest(
  request: Request,
): Promise<Response> {
  return serveCachedDiscoveryJson(
    request,
    buildMcpServerCard(),
    MCP_SERVER_CARD_MEDIA_TYPE,
  );
}

export function handleAiCatalogRequest(request: Request): Promise<Response> {
  return serveCachedDiscoveryJson(
    request,
    buildAiCatalog(),
    AI_CATALOG_MEDIA_TYPE,
  );
}
