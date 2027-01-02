import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";

import type { LabelItem } from "./sheet-layouts";

// Stable fallback for disabled queries: an inline `= []` default creates a new
// reference every render, which destabilizes the `items` memo and loops the QR
// effect in useQrUrls (infinite re-render when only one entity type is present).
const NO_ROWS: never[] = [];

export function useShortcodeLookups(shortcodes: string[]) {
  const { locationCodes, productCodes } = useMemo(() => {
    const locs: string[] = [];
    const prods: string[] = [];
    for (const code of shortcodes) {
      const parsed = parseShortcode(code);
      if (parsed?.type === "location") locs.push(code);
      else if (parsed?.type === "product") prods.push(code);
    }
    return { locationCodes: locs, productCodes: prods };
  }, [shortcodes]);

  // Batch fetch: one query per entity type instead of N individual queries
  const {
    data: locationData = NO_ROWS,
    isLoading: locationsLoading,
    isFetching: locationsFetching,
    error: locationsError,
    refetch: refetchLocations,
  } = useQuery({
    ...location.getByShortcodes.queryOptions({
      shortcodes: locationCodes,
    }),
    enabled: locationCodes.length > 0,
  });

  const {
    data: productData = NO_ROWS,
    isLoading: productsLoading,
    isFetching: productsFetching,
    error: productsError,
    refetch: refetchProducts,
  } = useQuery({
    ...product.getByShortcodes.queryOptions({ shortcodes: productCodes }),
    enabled: productCodes.length > 0,
  });

  const items: LabelItem[] = useMemo(() => {
    const locs = locationData.map((d) => ({
      shortcode: d.id,
      name: d.name,
      entityKind: "location" as const,
      locationType: fieldValueOf(d.fields.type) ?? undefined,
      parentName: d.parentName,
    }));
    const prods = productData.map((d) => ({
      shortcode: d.id,
      name: d.name,
      entityKind: "product" as const,
      productFeature: fieldValueOf(d.fields.categoryFeature),
    }));
    return [...locs, ...prods];
  }, [locationData, productData]);

  const isLoading = locationsLoading || productsLoading;
  const isFetching = locationsFetching || productsFetching;
  const error = locationsError ?? productsError;
  const refetch = async () => {
    const retries: Promise<unknown>[] = [];
    if (locationCodes.length > 0 && locationsError)
      retries.push(refetchLocations());
    if (productCodes.length > 0 && productsError)
      retries.push(refetchProducts());
    await Promise.all(retries);
  };

  return { items, isLoading, isFetching, error, refetch };
}
