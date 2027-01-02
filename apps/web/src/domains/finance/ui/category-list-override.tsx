import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useMemo } from "react";

import { unpricedExpensesText } from "~/domains/expense/ui/expense-summary-metrics";
import { SuggestedSpendNote } from "~/domains/expense/ui/suggested-spend";
import { CategorySpendingRemainders } from "~/domains/finance/ui/category-spending-remainders";
import { CategoryWorkspaceArrangement } from "~/domains/finance/ui/category-workspace-arrangement";
import {
  useCategoryContextTree,
  type CategoryContextRow,
} from "~/domains/finance/ui/use-category-context-tree";
import { useCategorySpending } from "~/domains/finance/ui/use-category-spending";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { listNested, nestSearchValue } from "~/entity/entity-list/list-nesting";
import {
  type ColumnAdder,
  defineListOverride,
  type EntityListOverrideResult,
} from "~/entity/list-columns/types";
import type { EntityListParamsByEntity } from "~/entity/model/list-contracts";
import { formatCount, formatCurrency } from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
  type CubbyColumnCollection,
  type CubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { Badge } from "~/ui/primitives/badge";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";

type CategoryEntity = "productCategory" | "spendingCategory";
type CategoryFilters = {
  productCategory: EntityListParamsByEntity["productCategory"]["filters"];
  spendingCategory: EntityListParamsByEntity["spendingCategory"]["filters"];
};
type CategoryTreeRow<E extends CategoryEntity> = CategoryContextRow<
  ListRowOf<E>
>;
type AddCategoryColumns<E extends CategoryEntity> = (
  add: ColumnAdder<CategoryTreeRow<E>>,
  helper: CubbyColumnHelper<CategoryTreeRow<E>>,
) => void;

/**
 * The shared Item/Spending category list: a context tree with ancestor rows,
 * the subtree net-spending column, the nesting switch, and spending remainders.
 * Each entity adds its own inspector, explanatory copy, and the columns that
 * sit before or after `subtreeNet`.
 */
export function defineCategoryListOverride<E extends CategoryEntity>({
  entity,
  preview,
  description,
  columnsBeforeNet,
  columnsAfterNet,
}: {
  entity: E;
  preview: NonNullable<
    EntityListOverrideResult<
      CategoryTreeRow<E>,
      CategoryFilters[E],
      ListRowOf<E>
    >["list"]
  >["preview"];
  description: ReactNode;
  columnsBeforeNet?: AddCategoryColumns<E>;
  columnsAfterNet?: AddCategoryColumns<E>;
}) {
  return defineListOverride<
    CategoryTreeRow<E>,
    CategoryFilters[E],
    ListRowOf<E>
  >({
    use(context) {
      const client = useQueryClient();
      const nested = listNested(client, entity, context.search);
      const spending = useCategorySpending(entity);
      const hierarchy = useCategoryContextTree(spending.records, nested);
      const compose = useMemo(
        () => (declared: CubbyColumnCollection<CategoryTreeRow<E>>) =>
          createCubbyColumnCollection<CategoryTreeRow<E>>((add) => {
            declared.visit(add);
            const helper = createCubbyColumnHelper<CategoryTreeRow<E>>();
            columnsBeforeNet?.(add, helper);
            add(
              helper.accessor(
                (row) =>
                  spending.totals
                    ? (spending.totals.cents.get(row.id) ?? 0) / 100
                    : null,
                {
                  id: "subtreeNet",
                  header: "Subtree net",
                  enableSorting: false,
                  meta: {
                    provenance: null,
                    numeric: true,
                  },
                  cell: ({ getValue, row }) => {
                    const value = getValue();
                    if (value === null)
                      return spending.isLoading ? "Loading…" : "Unavailable";
                    const suggested = spending.totals?.suggestedCents.get(
                      row.original.id,
                    );
                    const unpricedCount =
                      spending.totals?.unpricedCounts.get(row.original.id) ?? 0;
                    const unpricedSummary =
                      unpricedCount > 0
                        ? unpricedExpensesText({
                            actual: 0,
                            committed: 0,
                            credits: 0,
                            net: value,
                            unpricedCount,
                          })
                        : null;
                    return (
                      <>
                        {formatCurrency(value, 2, {
                          fixedCents: true,
                        })}
                        {unpricedCount > 0 && (
                          <span
                            title={unpricedSummary ?? undefined}
                            className="ml-1.5 text-2xs text-warning-ink"
                          >
                            +{formatCount(unpricedCount)} unpriced
                          </span>
                        )}
                        <SuggestedSpendNote
                          amount={
                            suggested === undefined ? null : suggested / 100
                          }
                        />
                      </>
                    );
                  },
                },
              ),
            );
            columnsAfterNet?.(add, helper);
          }),
        [spending.totals, spending.isLoading],
      );
      const list = useMemo(
        () => ({
          preview,
          nameSuffix: (row: CategoryTreeRow<E>) => {
            const isGroupOnly = row.groupOnly;
            if (!row.categoryContext && !isGroupOnly) return null;
            return (
              <span className="flex shrink-0 items-center gap-1.5">
                {isGroupOnly ? (
                  <Badge variant="outline" size="xs">
                    Group
                  </Badge>
                ) : null}
                {row.categoryContext ? (
                  <span className="text-xs text-muted-foreground">
                    Ancestor
                  </span>
                ) : null}
              </span>
            );
          },
        }),
        [],
      );
      return {
        compose,
        list,
        tree: hierarchy.tree,
        useWorkbench: hierarchy.useWorkbench,
        above: () => (
          <>
            <CategoryWorkspaceArrangement
              nested={nested}
              onChange={(value) =>
                context.navigate(
                  { nest: nestSearchValue(client, entity, value) },
                  { replace: true },
                )
              }
            />
            <Description>{description}</Description>
            {spending.error && <QueryError query={spending} />}
            {spending.status === "too_large" && (
              <Description>
                Spending is unavailable because the report exceeds its limit.
              </Description>
            )}
          </>
        ),
        below: () => <CategorySpendingRemainders entity={entity} />,
      };
    },
  });
}
