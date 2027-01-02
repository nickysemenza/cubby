import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { useQuery } from "@tanstack/react-query";

import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { useFilterOptions } from "~/entity/hooks/use-filter-options";
import { defineListOverride } from "~/entity/list-columns/types";
import { cookbook } from "~/integrations/tanstack-query/generated/domains/cookbook.gen";
import { formatCount } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { FieldRecordValue } from "~/ui/machinery/record-value";
import { Badge } from "~/ui/primitives/badge";
import { NoneValue } from "~/ui/primitives/none-value";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { Row } from "~/ui/surfaces/row";

type CookbookSummary = EntityFieldEnvelopeRead<"cookbook", "output">;

const columnHelper = createCubbyColumnHelper<CookbookSummary>();

const overrides = createCubbyColumnCollection<CookbookSummary>((add) => {
  add(
    columnHelper.accessor((row) => fieldValueOf(row.fields.recipeCount), {
      id: "recipeCount",
      header: "Recipes",
      meta: {
        numeric: true,
        className: "w-36",
      },
      // `sourceRecipeCount` is how many recipes the stored extraction holds;
      // `recipeCount` how many are imported. A book in the retired format is
      // called out rather than left to look under-imported: its source cannot
      // be read, so "12 / 40" would imply 28 recipes are one click away.
      cell: (info) => {
        const row = info.row.original;
        const recipeCount = fieldValueOf(row.fields.recipeCount);
        const sourceRecipeCount = fieldValueOf(row.fields.sourceRecipeCount);
        const needsReextract = fieldValueOf(row.fields.needsReextract);
        const allImported =
          recipeCount !== null &&
          sourceRecipeCount !== null &&
          sourceRecipeCount <= recipeCount;
        return (
          <Row as="span" align="center" justify="end" gap="xs">
            <FieldRecordValue record={row} field="recipeCount">
              <span className="font-mono tabular-nums">
                {recipeCount === null ? (
                  <NoneValue />
                ) : needsReextract ||
                  allImported ||
                  sourceRecipeCount === null ? (
                  recipeCount
                ) : (
                  <>
                    {recipeCount} /{" "}
                    <FieldRecordValue record={row} field="sourceRecipeCount">
                      {sourceRecipeCount}
                    </FieldRecordValue>
                  </>
                )}
              </span>
            </FieldRecordValue>
            {needsReextract && (
              <LazyTooltip content="Extracted with a retired format — re-extract from the EPUB">
                <Badge
                  tabIndex={0}
                  variant="warning"
                  className="outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <WarningIcon className="size-3" aria-hidden />
                  Re-extract
                </Badge>
              </LazyTooltip>
            )}
          </Row>
        );
      },
    }),
  );
});

/** Every subject across the household's books, most-used first, with its book count. */
const subjectOptions = (rows: readonly Pick<CookbookSummary, "subjects">[]) => {
  const counts = new Map<string, number>();
  for (const row of rows)
    for (const subject of new Set(row.subjects))
      counts.set(subject, (counts.get(subject) ?? 0) + 1);
  return [...counts]
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([subject, count]) => ({
      value: subject,
      label: subject,
      hint: formatCount(count),
    }));
};

/**
 * Browse-by-source index over the kernel list: search, sort, the subject
 * filter and paging run on the server. The subject picklist reads the full
 * cookbook roster the recipe pickers already share.
 */
export const cookbookListOverride = defineListOverride<CookbookSummary, object>(
  {
    use() {
      const { data } = useQuery(cookbook.list.queryOptions(null));
      const filterOptions = useFilterOptions({
        subjects: subjectOptions(data ?? EMPTY_COOKBOOKS),
      });
      return {
        overrides,
        list: { filterOptions },
        wrap: (children, { data }) => (
          <EntityDisplayImagesProvider
            refs={data.flatMap((row) =>
              row.product
                ? [{ entityKind: "product" as const, entityId: row.product.id }]
                : [],
            )}
          >
            {children}
          </EntityDisplayImagesProvider>
        ),
      };
    },
  },
);

const EMPTY_COOKBOOKS: CookbookSummary[] = [];
