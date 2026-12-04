/**
 * Canonical entity-embedding repository barrel.
 *
 * `softDeleteEntitySearchArtifactsTx` stays outside this barrel so removal
 * paths go through `repo/removal`'s `cascadeRemoval` and `repo/merge`'s
 * `finalizeMerge`.
 */
export { getSearchDocumentDeletedAtForRef } from "./entity-embedding-cleanup";
export * from "./entity-embedding-search";
export { seedSearchDocumentEmbedding } from "~/server/generic/search/repo/search-document";
