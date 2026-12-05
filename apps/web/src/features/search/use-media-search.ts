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
) {
  const enabled = gate === "active";
  const input = { query: enabled ? query : "inactive-search", limit };
  const { query: photos, metrics: photosMetrics } = useSearchLaneQuery(
    timeline,
    "photos",
    gate,
    {
      ...search.photos.queryOptions(input),
      enabled,
      staleTime: 30_000,
    },
  );
  const { query: documents, metrics: documentsMetrics } = useSearchLaneQuery(
    timeline,
    "documents",
    gate,
    {
      ...search.documents.queryOptions(input),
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
    photosDiagnostics: enabled ? (photos.data?.diagnostics ?? null) : null,
    photosDataUpdatedAt: photos.dataUpdatedAt,
    photosStatus: enabled ? photos.data?.status : undefined,
    photosReason: enabled ? photos.data?.reason : undefined,
    photosDetail: enabled ? photos.data?.detail : undefined,
    photosError: enabled ? photos.error : null,
    refetchPhotos: () => void photos.refetch(),
    documentsPending,
    documentsMetrics,
    documentsDiagnostics: enabled
      ? (documents.data?.diagnostics ?? null)
      : null,
    documentsDataUpdatedAt: documents.dataUpdatedAt,
    documentsStatus: enabled ? documents.data?.status : undefined,
    documentsDetail: enabled ? documents.data?.detail : undefined,
    documentsError: enabled ? documents.error : null,
    refetchDocuments: () => void documents.refetch(),
  };
}
