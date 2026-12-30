import type {
  AiSearchSearchRequest,
  AiSearchSearchResponse,
} from "@cloudflare/workers-types";
import {
  documentSearchOutSchema,
  type DocumentSearchHit,
  type DocumentSearchInput,
  type DocumentSearchOut,
  type DocumentSearchScoringDetails,
} from "@cubby/schemas/search";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import { env } from "~/env";
import { getDocsSearch } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { resolveDocumentSearchKeys } from "~/server/generic/search/repo/document-search";
import { createLogger } from "~/server/observability/log";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import { raceWithSignal } from "./optional-search-deadline";
import { SearchTimings } from "./search-diagnostics";

const log = createLogger("document-search");

const MAX_SNIPPET_CHARS = 280;
const EXPANDED_CHUNK_SNIPPET_CHARS = 1200;

/**
 * Vector candidate gate before hybrid fusion (`retrieval.match_threshold`).
 * Keeps weak vector-only noise out while BM25 keyword matches still enter.
 */
const RETRIEVAL_MATCH_THRESHOLD = 0.4;

/**
 * Cross-encoder cutoff (`reranking.match_threshold`) calibrated on live
 * `cubby-documents` receipt/manual queries: `DEFAULT_RERANKER_MODEL`
 * scores unrelated PDFs <= 0.002 and real short-keyword receipt matches >= 0.03.
 */
const RERANKING_MATCH_THRESHOLD = 0.02;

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

function clipSnippet(text: string, maxChars: number): string {
  const normalized = text.trim().replace(/\s+/gu, " ");
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

type RawScoringDetails =
  AiSearchSearchResponse["chunks"][number]["scoring_details"];

function mapScoringDetails(
  raw: RawScoringDetails,
): DocumentSearchScoringDetails | undefined {
  if (!raw) return undefined;
  const details: DocumentSearchScoringDetails = {
    ...(typeof raw.vector_score === "number" &&
    Number.isFinite(raw.vector_score)
      ? { vectorScore: raw.vector_score }
      : {}),
    ...(typeof raw.keyword_score === "number" &&
    Number.isFinite(raw.keyword_score)
      ? { keywordScore: raw.keyword_score }
      : {}),
    ...(typeof raw.vector_rank === "number" && Number.isInteger(raw.vector_rank)
      ? { vectorRank: raw.vector_rank }
      : {}),
    ...(typeof raw.keyword_rank === "number" &&
    Number.isInteger(raw.keyword_rank)
      ? { keywordRank: raw.keyword_rank }
      : {}),
    ...(typeof raw.reranking_score === "number" &&
    Number.isFinite(raw.reranking_score)
      ? { rerankingScore: raw.reranking_score }
      : {}),
    ...(raw.fusion_method === "rrf" || raw.fusion_method === "max"
      ? { fusionMethod: raw.fusion_method }
      : {}),
  };
  return Object.keys(details).length > 0 ? details : undefined;
}

function isSyncCooldownError(message: string): boolean {
  return (
    message.includes("sync_in_cooldown") ||
    message.includes("7020") ||
    message.includes("429")
  );
}

/**
 * Best-effort trigger for an incremental `cubby-documents` R2 sync job when
 * PDFs under `{R2_KEY_PREFIX}/documents/` are created or removed. Cooldown
 * rejections (`7020` / `sync_in_cooldown`, 30s window) are expected under burst
 * uploads and ignored quietly.
 */
export async function triggerDocumentSearchSync(reason: string): Promise<void> {
  const binding = getDocsSearch();
  if (!binding) return;
  try {
    await binding.jobs.create({
      description: `Cubby sync (${reason})`.slice(0, 255),
    });
  } catch (error) {
    const detail = getErrorMessage(error);
    if (isSyncCooldownError(detail)) return;
    log.warn("Cloudflare AI Search sync trigger failed", {
      reason,
      error: detail,
    });
  }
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
  signal?: AbortSignal,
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
  const contextExpansion =
    input.contextExpansion !== undefined
      ? Math.min(Math.max(Math.trunc(input.contextExpansion), 0), 3)
      : 0;
  const maxSnippetChars =
    MAX_SNIPPET_CHARS + contextExpansion * EXPANDED_CHUNK_SNIPPET_CHARS;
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

  const documentsPrefix = `${env.R2_KEY_PREFIX}/documents/`;
  // ASCII range upper bound: '0' (0x30) immediately follows '/' (0x2f).
  const documentsPrefixUpperBound = `${env.R2_KEY_PREFIX}/documents0`;

  return withTrace(TraceNames.service("search", "documents"), async (span) => {
    span.setAttributes({ "search.limit": limit });
    const keywordOnly = input.mode === "keyword";
    let response: AiSearchSearchResponse;
    try {
      signal?.throwIfAborted();
      response = await raceWithSignal(
        timings.measure("aiSearch", () =>
          resolvedPort.search({
            query,
            ai_search_options: {
              retrieval: {
                retrieval_type: keywordOnly ? "keyword" : "hybrid",
                ...(keywordOnly
                  ? {}
                  : {
                      fusion_method: "rrf",
                      match_threshold: RETRIEVAL_MATCH_THRESHOLD,
                    }),
                // Without the reranker to drop them, "or" returns documents that
                // share only one common word with the query.
                keyword_match_mode: keywordOnly ? "and" : "or",
                max_num_results: Math.min(limit * 3, 30),
                filters: {
                  folder: {
                    $gte: documentsPrefix,
                    $lt: documentsPrefixUpperBound,
                  },
                },
                ...(contextExpansion > 0
                  ? { context_expansion: contextExpansion }
                  : {}),
              },
              reranking: keywordOnly
                ? { enabled: false }
                : {
                    enabled: true,
                    match_threshold: RERANKING_MATCH_THRESHOLD,
                  },
              // Prefix filtering + live Postgres verification enforce isolation
              // and remove deleted records; super_strict_match avoids false
              // hits between distinct short-keyword receipt/model queries.
              cache: {
                enabled: true,
                cache_threshold: "super_strict_match",
              },
            },
          }),
        ),
        signal,
      );
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const detail = getErrorMessage(error);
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

    const bestChunkByKey = new Map<
      string,
      {
        score: number;
        snippet: string;
        scoringDetails?: DocumentSearchScoringDetails;
      }
    >();
    for (const chunk of response.chunks) {
      const key = chunk.item?.key?.replace(/^\/+/u, "");
      if (!key || !key.startsWith(documentsPrefix)) continue;
      const snippet = clipSnippet(chunk.text ?? "", maxSnippetChars);
      if (!snippet) continue;
      const existing = bestChunkByKey.get(key);
      if (!existing || chunk.score > existing.score) {
        bestChunkByKey.set(key, {
          score: chunk.score,
          snippet,
          scoringDetails: mapScoringDetails(chunk.scoring_details),
        });
      }
    }

    if (bestChunkByKey.size === 0) {
      return { status: "ready", results: [], diagnostics: diagnostics(0, 0) };
    }

    signal?.throwIfAborted();
    const resolved = await raceWithSignal(
      timings.measure("resolveDocuments", () =>
        resolveDocumentSearchKeys(db, [...bestChunkByKey.keys()]),
      ),
      signal,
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
        ...(match.scoringDetails
          ? { scoringDetails: match.scoringDetails }
          : {}),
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
