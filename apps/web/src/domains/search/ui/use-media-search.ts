import type { DocumentSearchMode } from "@cubby/schemas/search";

import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";

import {
  useSearchLaneQuery,
  type SearchLaneGate,
  type SearchTimeline,
} from "./use-search-lane-timing";

export function useMediaSearch(
  query: string,
  gate: SearchLaneGate,
  limit: number,
  timeline: SearchTimeline,
  options?: { documentsMode?: DocumentSearchMode },
) {
  const enabled = gate === "active";
  const activeQuery = enabled ? query : "inactive-search";
  const photoInput = { query: activeQuery, limit };
  const documentInput = {
    query: activeQuery,
    limit,
    ...(options?.documentsMode ? { mode: options.documentsMode } : {}),
  };
  const { query: photos, metrics: photosMetrics } = useSearchLaneQuery(
    timeline,
    "photos",
    gate,
    {
      ...search.photos.queryOptions(photoInput),
      enabled,
      staleTime: 30_000,
    },
  );
  const { query: documents, metrics: documentsMetrics } = useSearchLaneQuery(
    timeline,
    "documents",
    gate,
    {
      ...search.documents.queryOptions(documentInput),
      enabled,
      staleTime: 30_000,
    },
  );
  const photosPending = enabled && (photos.isPending || photos.isFetching);
  const documentsPending =
    enabled && (documents.isPending || documents.isFetching);
  return {
    photos: enabled ? (photos.data?.results ?? []) : [],
    documents: enabled ? (documents.data?.results ?? []) : [],
    pending: enabled && (photos.isFetching || documents.isFetching),
    photosPending,
    photosMetrics,
    photosStatus: enabled ? photos.data?.status : undefined,
    photosReason: enabled ? photos.data?.reason : undefined,
    photosDetail: enabled ? photos.data?.detail : undefined,
    photosError: enabled ? photos.error : null,
    refetchPhotos: () => void photos.refetch(),
    documentsPending,
    documentsMetrics,
    documentsStatus: enabled ? documents.data?.status : undefined,
    documentsDetail: enabled ? documents.data?.detail : undefined,
    documentsError: enabled ? documents.error : null,
    refetchDocuments: () => void documents.refetch(),
  };
}
