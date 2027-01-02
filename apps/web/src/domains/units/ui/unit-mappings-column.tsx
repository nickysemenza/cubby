import { lazy, Suspense } from "react";

import {
  type BaseKind,
  type ConversionCoverage,
  gradedKinds,
} from "~/lib/conversion-coverage";
import type { ProductQuoteInput } from "~/lib/unit-mapping-utils";
import type { CubbyColumnHelper as ColumnHelper } from "~/ui/data-ink/table/table-features";
import { Skeleton } from "~/ui/primitives/skeleton";
const UnitMappingDisplay = lazy(() =>
  import("./unit-mapping-display").then((m) => ({
    default: m.UnitMappingDisplay,
  })),
);

type UnitMapping = Parameters<
  typeof import("./unit-mapping-display").UnitMappingDisplay
>[0]["mappings"][number];

export type UnitMappingsCellValue =
  | UnitMapping[]
  | {
      mappings: UnitMapping[];
      coverage?: ConversionCoverage;
      products?: readonly ProductQuoteInput[];
    };

export function createUnitMappingsColumn<
  // `ingredient.naKinds` is the coverage opt-out; optional so the ingredient
  // list (whose rows ARE the ingredient) and any future caller still fit.
  T extends { id: string; ingredient?: { naKinds?: BaseKind[] | null } | null },
>(
  columnHelper: ColumnHelper<T>,
  /** A lookup, so callers keep the column stable while their map grows. */
  mappingsFor: (id: string) => UnitMappingsCellValue | undefined,
  options?: {
    id?: string;
    header?: string;
    className?: string;
    enableSorting?: boolean;
    compact?: boolean;
  },
) {
  const compact = options?.compact ?? true;
  return columnHelper.display({
    id: options?.id ?? "unitMappings",
    header: options?.header ?? "Unit Mappings",
    enableSorting: options?.enableSorting ?? false,
    meta: {
      className:
        options?.className ?? (compact ? "min-w-0 w-32" : "w-96 max-w-96"),
    },
    cell: (info) => {
      const entity = info.row.original;
      const entry = mappingsFor(entity.id);
      const mappings = Array.isArray(entry) ? entry : (entry?.mappings ?? []);
      const coverage = Array.isArray(entry) ? undefined : entry?.coverage;
      const products = Array.isArray(entry) ? undefined : entry?.products;
      return (
        <div className="w-full">
          <Suspense fallback={<Skeleton className="h-5 w-20" />}>
            <UnitMappingDisplay
              mappings={mappings}
              coverage={coverage}
              products={products}
              title=""
              compact={compact}
              showTier={compact}
              // Grade against the linked ingredient's applicable kinds, same as
              // the Problems panel and the enrichment workbench. Without this the
              // list graded against all four BASE_KINDS and disagreed with both —
              // an ingredient that opted out of `volume` read worse here than on
              // the page you'd go to act on it.
              kinds={gradedKinds(entity.ingredient?.naKinds)}
            />
          </Suspense>
        </div>
      );
    },
  });
}
