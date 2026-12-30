export const SEMANTIC_MIN_QUERY_LENGTH = 3;

/**
 * Reranker relevance floor for entity matching (product combobox fallback and
 * location vision lookup) when cross-encoder scores from bge-reranker-base are
 * available.
 */
export const SEMANTIC_RERANK_MIN_SCORE = 0.25;

/**
 * Reranker relevance floor for global "Related meaning" results: drops
 * clearly unrelated ANN noise while keeping broad topical matches.
 */
export const SEMANTIC_SEARCH_RERANK_MIN_SCORE = 0.1;

/**
 * Fallback cosine similarity floor used when reranking is unavailable or
 * skipped (such as provider-free preparation).
 */
export const SEMANTIC_MATCH_MIN_SIMILARITY = 0.55;

/**
 * Cosine floor for ⌘K "Related", which skips the reranker. Calibrated on live
 * descriptive queries: useful matches score 0.48-0.56, so the stricter floor
 * above would leave most of them empty.
 */
export const SEMANTIC_RELATED_MIN_SIMILARITY = 0.48;

/**
 * Minimum similarity / reranker score required for "Similar" entity results so
 * unrelated score-0 or low-noise items never appear on record detail rails.
 */
export const RELATEDNESS_MIN_SCORE = 0.2;
