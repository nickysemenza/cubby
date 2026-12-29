import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { entityDetailFor } from "~/entity/entity-detail";
import { entityMetadataQueryOptions } from "~/entity/metadata";

import {
  type EntitySearchScope,
  type UseEntitySearchConfig,
  useEntitySearchRows,
} from "./entity-search-hooks";
import { useSelectedPickerItems } from "./selected-items";

const code = "PLT-4K7M";
const placeholder = "PLT-2222";
const scope = { locationId: ["LOC-4K7M"], activeOn: "2026-06-24" };
const candidate = { id: code, name: "Test planting" };

function setup(inScope: boolean) {
  const client = new QueryClient();
  client.setQueryData(entityDetailFor("planting").queryKey(placeholder), {
    id: placeholder,
    name: "Cached planting",
  });
  client.setQueryData(entityDetailFor("planting").queryKey(code), candidate);
  const rowState = {
    isLoading: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    onLoadMore: vi.fn(),
    error: null,
    onRetry: vi.fn(),
  };
  const useListSource = vi.fn(
    (_term: string, enabled: boolean, filters?: EntitySearchScope | null) => ({
      ...rowState,
      data:
        enabled && inScope && filters?.locationId === scope.locationId
          ? [candidate]
          : [],
    }),
  );
  const identity = (row: typeof candidate) => row;
  const config: UseEntitySearchConfig<
    string,
    typeof candidate,
    typeof candidate
  > = {
    detailPlaceholder: placeholder,
    splitBlankTyped: true,
    supportsGlobalSearch: false,
    useListSource,
    build: identity,
    buildDetail: identity,
    buildSearchHit: () => candidate,
    useOnCreateNew: () => undefined,
    createNew: "none",
  };
  const initialProps: { filters: EntitySearchScope | null | undefined } = {
    filters: scope,
  };
  const { result, rerender } = renderHook(
    ({ filters }: { filters: EntitySearchScope | null | undefined }) =>
      useEntitySearchRows("planting", config, filters),
    {
      initialProps,
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  return { result, rerender, useListSource };
}

describe("exact picker candidates", () => {
  it("never returns a cached placeholder for another entity's code", () => {
    const { result, rerender } = setup(false);
    rerender({ filters: undefined });
    act(() => result.current.onSearchChange("LOC-4K7M"));
    expect(result.current.items).toEqual([]);
    expect(result.current.onRetry).toBeUndefined();
  });

  it("checks the exact shortcode, location, and date with the list source", () => {
    const { result, rerender, useListSource } = setup(true);
    act(() => result.current.onSearchChange(code));
    expect(useListSource).toHaveBeenLastCalledWith("", true, {
      ...scope,
      ids: [code],
    });
    expect(result.current.items).toEqual([candidate]);

    rerender({ filters: { ...scope, locationId: ["LOC-3K7M"] } });
    expect(result.current.items).toEqual([]);
    rerender({ filters: null });
    expect(result.current.items).toEqual([]);
    rerender({ filters: undefined });
    expect(result.current.items).toEqual([candidate]);
  });

  it("does not use cached detail when the scoped lookup returns no match", () => {
    const { result } = setup(false);
    act(() => result.current.onSearchChange(code));
    expect(result.current.items).toEqual([]);
  });
});

describe("stored picker references", () => {
  it("keeps the stored ID when metadata needed for its display fails", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false } },
    });
    const metadata = entityMetadataQueryOptions("planting");
    await client
      .fetchQuery({
        queryKey: metadata.queryKey,
        queryFn: async () => {
          throw new Error("Test metadata unavailable");
        },
      })
      .catch(() => undefined);
    client.setQueryData(entityDetailFor("planting").queryKey(code), candidate);
    const { result } = renderHook(
      () => useSelectedPickerItems("planting", [code], []),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      },
    );

    await waitFor(() =>
      expect(result.current[0]).toMatchObject({
        id: code,
        unavailable: true,
        detail: "Test metadata unavailable",
      }),
    );
  });
});
