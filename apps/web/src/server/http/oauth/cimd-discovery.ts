import { createCimdClientDiscovery } from "@better-auth/cimd";
import type {
  ClientDiscovery,
  ClientMetadataResourceFetch,
} from "@better-auth/oauth-provider";

import { createCimdResourceFetcher } from "./cimd-fetch";

/**
 * Cloudflare Workers–safe SEP-991 Client ID Metadata Document discovery for
 * `@better-auth/oauth-provider`.
 *
 * `createCimdClientDiscovery` coalesces concurrent outbound `fetch()` promises
 * in an instance-local map. Because `getAuth()` caches the Better Auth instance
 * per Worker isolate, sharing one discovery resolver across requests would make
 * Request B await Request A's `fetch()` I/O (`Cannot perform I/O on behalf of a
 * different request`). Instantiating the inner resolver per `resolve()` call
 * eliminates cross-request I/O sharing while preserving Better Auth's full
 * `mcp-2026-07-28` validation, DB caching, and `client_id_metadata_document_supported`
 * authorization-server metadata advertisement.
 */
export function createWorkersCimdClientDiscovery(options?: {
  fetchClientMetadataResource?: ClientMetadataResourceFetch;
}): ClientDiscovery {
  const fetchClientMetadataResource =
    options?.fetchClientMetadataResource ?? createCimdResourceFetcher();

  const buildDiscovery = () =>
    createCimdClientDiscovery({
      fetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
      metadataStaleIfError: "6h",
    });

  const descriptor = buildDiscovery();

  return {
    id: descriptor.id,
    matches: descriptor.matches,
    fetchClientMetadataResource: descriptor.fetchClientMetadataResource,
    isCrossOriginJwksUriAllowed: descriptor.isCrossOriginJwksUriAllowed,
    jwksStaleIfError: descriptor.jwksStaleIfError,
    discoveryMetadata: descriptor.discoveryMetadata,
    resolve: (ctx, clientId, existing) =>
      buildDiscovery().resolve(ctx, clientId, existing),
  };
}
