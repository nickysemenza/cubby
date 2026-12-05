import type {
  AiSearchSearchRequest,
  AiSearchSearchResponse,
} from "@cloudflare/workers-types";
import {
  documentSearchOutSchema,
  type DocumentSearchHit,
  type DocumentSearchInput,
  type DocumentSearchOut,
} from "@cubby/schemas/search";
import { getErrorMessage } from "@cubby/shared";
import { createLogger } from "@cubby/worker-tracing";
import { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";

import { env } from "~/env";
import { getDocsSearch } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { resolveDocumentSearchKeys } from "~/server/generic/search/repo/document-search";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import { SearchTimings } from "./search-diagnostics";

const log = createLogger("document-search");

const MAX_SNIPPET_CHARS = 280;

export interface DocumentSearchPort {
  readonly search: (
    params: AiSearchSearchRequest,
  ) => Promise<AiSearchSearchResponse>;
}

const productionDocumentSearchPort = (): DocumentSearchPort | null => {
  const binding = getDocsSearch();
  if (!binding) return null;
  return { search: (params) => binding.search(params) };
};

function clipSnippet(text: string): string {
  const normalized = text.trim().replace(/\s+/gu, " ");
  if (normalized.length <= MAX_SNIPPET_CHARS) return normalized;
  return `${normalized.slice(0, MAX_SNIPPET_CHARS - 1).trimEnd()}…`;
}

/**
 * Search PDF manuals and purchase documents indexed by Cloudflare AI Search
 * (`cubby-documents`), enforcing the `{R2_KEY_PREFIX}/documents/` prefix and
 * resolving live `Image` + owning entity metadata in Postgres.
 */
export async function searchDocumentPdfs(
  db: Database,
  input: DocumentSearchInput,
  port?: DocumentSearchPort | null,
): Promise<DocumentSearchOut> {
  const timings = new SearchTimings();
  const diagnostics = (candidateCount: number, returnedCount: number) =>
    timings.diagnostics({
      readPolicy: "cached",
      candidateCount,
      returnedCount,
    });
  const query = input.query.trim();
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 20);
  if (!query)
    return { status: "ready", results: [], diagnostics: diagnostics(0, 0) };

  const resolvedPort =
    port === undefined ? productionDocumentSearchPort() : port;
  if (!resolvedPort) {
    return {
      status: "unavailable",
      results: [],
      diagnostics: diagnostics(0, 0),
    };
  }

  return withTrace(TraceNames.service("search", "documents"), async (span) => {
    span.setAttributes({ "search.limit": limit });
    let response: AiSearchSearchResponse;
    try {
      response = await timings.measure("aiSearch", () =>
        resolvedPort.search({
          query,
          ai_search_options: {
            retrieval: {
              retrieval_type: "hybrid",
              max_num_results: Math.min(limit * 3, 30),
            },
            reranking: { enabled: true },
          },
        }),
      );
    } catch (error) {
      const detail = scrubErrorMessage(getErrorMessage(error));
      log.warn("Cloudflare AI Search document lookup failed", {
        error: detail,
      });
      return {
        status: "unavailable",
        results: [],
        detail,
        diagnostics: diagnostics(0, 0),
      };
    }

    const documentsPrefix = `${env.R2_KEY_PREFIX}/documents/`;
    const bestChunkByKey = new Map<
      string,
      { score: number; snippet: string }
    >();
    for (const chunk of response.chunks) {
      const key = chunk.item?.key?.replace(/^\/+/u, "");
      if (!key || !key.startsWith(documentsPrefix)) continue;
      const snippet = clipSnippet(chunk.text ?? "");
      if (!snippet) continue;
      const existing = bestChunkByKey.get(key);
      if (!existing || chunk.score > existing.score) {
        bestChunkByKey.set(key, { score: chunk.score, snippet });
      }
    }

    if (bestChunkByKey.size === 0) {
      return { status: "ready", results: [], diagnostics: diagnostics(0, 0) };
    }

    const resolved = await timings.measure("resolveDocuments", () =>
      resolveDocumentSearchKeys(db, [...bestChunkByKey.keys()]),
    );
    const hits: DocumentSearchHit[] = [];
    for (const [key, match] of bestChunkByKey) {
      const record = resolved.get(key);
      if (!record) continue;
      hits.push({
        id: record.id,
        filename: record.filename,
        url: record.url,
        snippet: match.snippet,
        score: match.score,
        owner: record.owner,
      });
    }

    hits.sort((left, right) => right.score - left.score);
    const results = hits.slice(0, limit);
    return documentSearchOutSchema.parse({
      status: "ready",
      results,
      diagnostics: diagnostics(bestChunkByKey.size, results.length),
    });
  });
}
