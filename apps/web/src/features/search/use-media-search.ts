import { useQuery } from "@tanstack/react-query";

import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";

export function useMediaSearch(query: string, enabled: boolean, limit: number) {
  const input = { query: enabled ? query : "inactive-search", limit };
  const photos = useQuery({
    ...search.photos.queryOptions(input),
    enabled,
    staleTime: 30_000,
  });
  const documents = useQuery({
    ...search.documents.queryOptions(input),
    enabled,
    staleTime: 30_000,
  });
  const photosPending = enabled && (photos.isPending || photos.isFetching);
  const documentsPending =
    enabled && (documents.isPending || documents.isFetching);
  return {
    photos: enabled ? (photos.data?.results ?? []) : [],
    documents: enabled ? (documents.data?.results ?? []) : [],
    pending: enabled && (photos.isFetching || documents.isFetching),
    photosPending,
    photosStatus: enabled ? photos.data?.status : undefined,
    photosReason: enabled ? photos.data?.reason : undefined,
    photosDetail: enabled ? photos.data?.detail : undefined,
    photosError: enabled ? photos.error : null,
    refetchPhotos: () => void photos.refetch(),
    documentsPending,
    documentsStatus: enabled ? documents.data?.status : undefined,
    documentsDetail: enabled ? documents.data?.detail : undefined,
    documentsError: enabled ? documents.error : null,
    refetchDocuments: () => void documents.refetch(),
  };
}
