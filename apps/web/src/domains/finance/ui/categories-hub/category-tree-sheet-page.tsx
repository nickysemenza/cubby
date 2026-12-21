import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { SuggestedSpendNote } from "~/domains/expense/ui/suggested-spend";
import { CategorySpendingRemainders } from "~/domains/finance/ui/category-spending-remainders";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { formatCount } from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import {
  HierarchicalSheet,
  type HierarchicalSheetColumn,
} from "~/ui/data-ink/matrix/hierarchical-sheet";
import {
  collectBranchIds,
  flattenMatrixTree,
  type FlattenedMatrixRow,
  type MatrixTreeNode,
} from "~/ui/data-ink/matrix/matrix-tree";
import { TreeExpandAllButton } from "~/ui/data-ink/table/tree-node-cell";
import { Picker } from "~/ui/forms/picker";
import { CloseIcon } from "~/ui/icons/close.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { Stack } from "~/ui/surfaces/stack";

import {
  CategoryLinkedRecords,
  type LinkedRecordsTab,
} from "./category-linked-records";
import {
  type ProductCategoryRow,
  type SpendingCategoryRow,
  useCategoryWorkspaceData,
} from "./use-category-workspace-data";

type SheetAxis = "spending-first" | "item-first";
type SheetFilter = "all" | "overrides" | "gaps" | "empty";

type UnifiedCategoryNodeData =
  | {
      kind: "spending";
      record: SpendingCategoryRow;
      products: number;
      expenses: number;
      netCents: number;
      suggestedCents: number | undefined;
      unpricedCount: number;
      hasGap: boolean;
      hasDivergence: boolean;
    }
  | {
      kind: "product";
      record: ProductCategoryRow;
      products: number;
      expenses: number;
      netCents: number;
      unpricedCount: number;
      hasGap: boolean;
      hasDivergence: boolean;
    }
  | {
      kind: "unmapped-bucket";
      name: string;
      products: number;
      expenses: number;
      netCents: number;
      unpricedCount: number;
    };

const AXIS_OPTIONS = [
  { value: "spending-first", label: "Spending → Item" },
  { value: "item-first", label: "Item → Spending" },
] as const;

const UNMAPPED_BUCKET_ID = "__unmapped_items__";

function formatPolicyPill(record: SpendingCategoryRow) {
  const itemize = fieldValueOf(record.fields.itemizationExpectation);
  const product = fieldValueOf(record.fields.productExpectation);
  if (itemize === "unknown" || product === "unknown") {
    return (
      <Badge variant="destructive" size="sm">
        Policy unclassified
      </Badge>
    );
  }
  const itemizeLabel = itemize === "required" ? "Itemize" : "1-line";
  const productLabel =
    product === "required"
      ? "PRD req"
      : product === "not_allowed"
        ? "No PRD"
        : "PRD opt";
  return (
    <Badge variant="secondary" size="sm">
      {itemizeLabel} · {productLabel}
    </Badge>
  );
}

function UnifiedCategoryTreeSheet() {
  const workspace = useCategoryWorkspaceData();
  const [axis, setAxis] = useState<SheetAxis>("spending-first");
  const [filter, setFilter] = useState<SheetFilter>("all");
  const [search, setSearch] = useState("");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [drawer, setDrawer] = useState<{
    rowId: string;
    tab: LinkedRecordsTab;
  } | null>(null);

  const nodes = useMemo((): MatrixTreeNode<UnifiedCategoryNodeData>[] => {
    const {
      productRows,
      spendingRows,
      productById,
      productSubtreeMetrics,
      spendingSubtreeMetrics,
      productCountBySpending,
      hasSpendDivergence,
      hasProductGap,
      hasSpendingGap,
      isSpendingDescendant,
    } = workspace;

    if (axis === "item-first") {
      return productRows.map((cat) => {
        const metrics = productSubtreeMetrics.get(cat.id);
        return {
          id: cat.id,
          parentId: cat.parentId ?? null,
          data: {
            kind: "product",
            record: cat,
            products: fieldValueOf(cat.fields.productCount) ?? 0,
            expenses: metrics?.count ?? 0,
            netCents: metrics?.netCents ?? 0,
            unpricedCount: metrics?.unpricedCount ?? 0,
            hasGap: hasProductGap(cat),
            hasDivergence: hasSpendDivergence(cat.id),
          },
        };
      });
    }

    const result: MatrixTreeNode<UnifiedCategoryNodeData>[] = [];

    for (const spc of spendingRows) {
      const metrics = spendingSubtreeMetrics.get(spc.id);
      const spcDiverged = productRows.some((cat) => {
        const effSpcId = cat.spendingCategoryMapping?.category?.id;
        return (
          effSpcId &&
          isSpendingDescendant(effSpcId, spc.id) &&
          hasSpendDivergence(cat.id)
        );
      });
      result.push({
        id: spc.id,
        parentId: spc.parentId ?? null,
        data: {
          kind: "spending",
          record: spc,
          products: productCountBySpending.get(spc.id) ?? 0,
          expenses: metrics?.count ?? 0,
          netCents: metrics?.netCents ?? 0,
          suggestedCents: metrics?.suggestedCents,
          unpricedCount: metrics?.unpricedCount ?? 0,
          hasGap: hasSpendingGap(spc),
          hasDivergence: spcDiverged,
        },
      });
    }

    const unmappedCats: ProductCategoryRow[] = [];
    for (const cat of productRows) {
      const effSpcId = cat.spendingCategoryMapping?.category?.id ?? null;
      const metrics = productSubtreeMetrics.get(cat.id);
      if (!effSpcId) {
        unmappedCats.push(cat);
        continue;
      }
      const parentCat = cat.parentId ? productById.get(cat.parentId) : null;
      const parentEffSpcId =
        parentCat?.spendingCategoryMapping?.category?.id ?? null;
      // Attach under its parent CAT- when the parent shares the same SPC-;
      // otherwise attach directly under its effective SpendingCategory.
      const attachedParent =
        parentCat && parentEffSpcId === effSpcId ? parentCat.id : effSpcId;

      result.push({
        id: cat.id,
        parentId: attachedParent,
        data: {
          kind: "product",
          record: cat,
          products: fieldValueOf(cat.fields.productCount) ?? 0,
          expenses: metrics?.count ?? 0,
          netCents: metrics?.netCents ?? 0,
          unpricedCount: metrics?.unpricedCount ?? 0,
          hasGap: hasProductGap(cat),
          hasDivergence: hasSpendDivergence(cat.id),
        },
      });
    }

    if (unmappedCats.length > 0) {
      const unmappedTop = unmappedCats.filter(
        (cat) =>
          !cat.parentId ||
          Boolean(
            productById.get(cat.parentId)?.spendingCategoryMapping?.category
              ?.id,
          ),
      );
      const bucketProducts = unmappedTop.reduce(
        (sum, cat) => sum + (fieldValueOf(cat.fields.productCount) ?? 0),
        0,
      );
      const bucketExpenses = unmappedTop.reduce(
        (sum, cat) => sum + (productSubtreeMetrics.get(cat.id)?.count ?? 0),
        0,
      );
      const bucketNetCents = unmappedTop.reduce(
        (sum, cat) => sum + (productSubtreeMetrics.get(cat.id)?.netCents ?? 0),
        0,
      );
      const bucketUnpriced = unmappedTop.reduce(
        (sum, cat) =>
          sum + (productSubtreeMetrics.get(cat.id)?.unpricedCount ?? 0),
        0,
      );

      result.push({
        id: UNMAPPED_BUCKET_ID,
        parentId: null,
        data: {
          kind: "unmapped-bucket",
          name: "Unmapped or blocked item categories",
          products: bucketProducts,
          expenses: bucketExpenses,
          netCents: bucketNetCents,
          unpricedCount: bucketUnpriced,
        },
      });

      const unmappedIds = new Set(unmappedCats.map((cat) => cat.id));
      for (const cat of unmappedCats) {
        const metrics = productSubtreeMetrics.get(cat.id);
        const parentId =
          cat.parentId && unmappedIds.has(cat.parentId)
            ? cat.parentId
            : UNMAPPED_BUCKET_ID;
        result.push({
          id: cat.id,
          parentId,
          data: {
            kind: "product",
            record: cat,
            products: fieldValueOf(cat.fields.productCount) ?? 0,
            expenses: metrics?.count ?? 0,
            netCents: metrics?.netCents ?? 0,
            unpricedCount: metrics?.unpricedCount ?? 0,
            hasGap: hasProductGap(cat),
            hasDivergence: hasSpendDivergence(cat.id),
          },
        });
      }
    }

    return result;
  }, [axis, workspace]);

  const filterCounts = useMemo(() => {
    let overrides = 0;
    let gaps = 0;
    let empty = 0;
    for (const node of nodes) {
      if (node.data.kind === "product") {
        if (node.data.hasDivergence) overrides += 1;
        if (node.data.hasGap) gaps += 1;
        if (node.data.products === 0 && node.data.expenses === 0) empty += 1;
      } else if (node.data.kind === "spending") {
        if (node.data.hasGap) gaps += 1;
        if (node.data.products === 0 && node.data.expenses === 0) empty += 1;
      }
    }
    return { overrides, gaps, empty };
  }, [nodes]);

  const branchIds = useMemo(() => collectBranchIds(nodes), [nodes]);
  const allExpanded =
    branchIds.length > 0 && branchIds.every((id) => expandedIds.has(id));

  const queryTerm = search.trim().toLowerCase();
  const hasActiveFilter = queryTerm.length > 0 || filter !== "all";

  const rows = useMemo(
    () =>
      flattenMatrixTree(nodes, {
        expandedIds,
        expandMatchingAncestors: queryTerm.length > 0,
        predicate: hasActiveFilter
          ? (node) => {
              const name =
                node.data.kind === "unmapped-bucket"
                  ? node.data.name
                  : node.data.record.name;
              if (
                queryTerm &&
                !name.toLowerCase().includes(queryTerm) &&
                !node.id.toLowerCase().includes(queryTerm)
              ) {
                return false;
              }
              if (filter === "overrides") {
                return node.data.kind === "product" && node.data.hasDivergence;
              }
              if (filter === "gaps") {
                return node.data.kind !== "unmapped-bucket" && node.data.hasGap;
              }
              if (filter === "empty") {
                return (
                  node.data.kind !== "unmapped-bucket" &&
                  node.data.products === 0 &&
                  node.data.expenses === 0
                );
              }
              return true;
            }
          : undefined,
        compare: (a, b) => {
          // Keep Spending categories before Item categories under the same parent,
          // and keep the Unmapped bucket at the bottom of roots.
          if (a.id === UNMAPPED_BUCKET_ID) return 1;
          if (b.id === UNMAPPED_BUCKET_ID) return -1;
          if (a.data.kind !== b.data.kind) {
            return a.data.kind === "spending" ? -1 : 1;
          }
          const aName =
            a.data.kind === "unmapped-bucket"
              ? a.data.name
              : a.data.record.name;
          const bName =
            b.data.kind === "unmapped-bucket"
              ? b.data.name
              : b.data.record.name;
          return aName.localeCompare(bName);
        },
      }),
    [nodes, expandedIds, hasActiveFilter, queryTerm, filter],
  );

  const openDrawer = (rowId: string, tab: LinkedRecordsTab) => {
    setDrawer((current) =>
      current && current.rowId === rowId && current.tab === tab
        ? null
        : { rowId, tab },
    );
  };

  const columns = useMemo(
    (): HierarchicalSheetColumn<UnifiedCategoryNodeData>[] => [
      {
        id: "policy",
        header:
          axis === "spending-first" ? "Policy / Mapping" : "Effective spending",
        cell: (row) => {
          if (row.data.kind === "unmapped-bucket") {
            return (
              <Badge variant="destructive" size="sm">
                Needs mapping
              </Badge>
            );
          }
          if (row.data.kind === "spending") {
            return formatPolicyPill(row.data.record);
          }
          const mapping = row.data.record.spendingCategoryMapping;
          const mappedBadge =
            mapping?.state === "blocked" ? (
              <Badge variant="warning" size="sm">
                Blocked
              </Badge>
            ) : !mapping?.category ? (
              <Badge variant="destructive" size="sm">
                Unmapped
              </Badge>
            ) : axis === "item-first" ? (
              <EntityRefLink
                entity="spendingCategory"
                id={mapping.category.id}
                name={mapping.category.name}
              />
            ) : mapping.state === "direct" ? (
              <Badge variant="secondary" size="sm">
                Direct
              </Badge>
            ) : (
              <Badge variant="secondary" size="sm">
                Inherited · {mapping.source?.name ?? "Ancestor"}
              </Badge>
            );
          return (
            <div className="flex items-center gap-1.5">
              {mappedBadge}
              {row.data.hasDivergence && (
                <Badge
                  variant="warning"
                  size="sm"
                  title="Actual expenses also landed in another Spending category"
                >
                  Split
                </Badge>
              )}
            </div>
          );
        },
      },
      {
        id: "products",
        header: "Products",
        align: "right",
        cell: (row) => {
          const active = drawer?.rowId === row.id && drawer.tab === "products";
          return (
            <Button
              type="button"
              variant={active ? "secondary" : "ghost"}
              size="xs"
              className={cn(
                "h-6 min-w-8 justify-end px-1.5 font-mono tabular-nums",
                row.data.products === 0 && "text-muted-foreground opacity-60",
                active && "border border-primary text-primary",
              )}
              onClick={(event) => {
                event.stopPropagation();
                openDrawer(row.id, "products");
              }}
            >
              {formatCount(row.data.products)}
            </Button>
          );
        },
      },
      {
        id: "expenses",
        header: "Expenses",
        align: "right",
        cell: (row) => {
          const active = drawer?.rowId === row.id && drawer.tab === "expenses";
          return (
            <Button
              type="button"
              variant={active ? "secondary" : "ghost"}
              size="xs"
              className={cn(
                "h-6 min-w-8 justify-end px-1.5 font-mono tabular-nums",
                row.data.expenses === 0 && "text-muted-foreground opacity-60",
                active && "border border-primary text-primary",
              )}
              onClick={(event) => {
                event.stopPropagation();
                openDrawer(row.id, "expenses");
              }}
            >
              {formatCount(row.data.expenses)}
            </Button>
          );
        },
      },
      {
        id: "net",
        header: "Subtree net",
        align: "right",
        cell: (row) => (
          <span className="font-mono tabular-nums">
            <CurrencyValue value={row.data.netCents / 100} />
            {row.data.kind === "spending" &&
              row.data.suggestedCents !== undefined && (
                <SuggestedSpendNote amount={row.data.suggestedCents / 100} />
              )}
          </span>
        ),
      },
      ...(nodes.some((node) => node.data.unpricedCount > 0)
        ? [
            {
              id: "unpriced",
              header: "Unpriced",
              align: "left" as const,
              width: "6.5rem",
              cell: (row: FlattenedMatrixRow<UnifiedCategoryNodeData>) =>
                row.data.unpricedCount > 0 ? (
                  <Badge variant="warning" size="xs">
                    +{formatCount(row.data.unpricedCount)} unpriced
                  </Badge>
                ) : null,
            },
          ]
        : []),
    ],
    [axis, drawer, nodes],
  );

  return (
    <Stack gap="md">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Picker
            mode="segmented"
            label="Category sheet grouping axis"
            options={AXIS_OPTIONS}
            value={axis}
            onValueChange={(value) => {
              if (value === "spending-first" || value === "item-first") {
                setAxis(value);
                setDrawer(null);
              }
            }}
          />
          <Badge variant="info" size="sm">
            {formatCount(workspace.spendingRows.length)} Spending
          </Badge>
          <Badge variant="secondary" size="sm">
            {formatCount(workspace.productRows.length)} Item
          </Badge>
        </div>

        <TreeExpandAllButton
          allExpanded={allExpanded}
          hasExpandable={branchIds.length > 0}
          onToggleAll={() =>
            setExpandedIds(allExpanded ? new Set() : new Set(branchIds))
          }
        />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Filter categories or codes…"
          className="h-8 max-w-64 min-w-44"
          aria-label="Filter categories"
        />
        <Button
          type="button"
          size="xs"
          variant={filter === "all" ? "default" : "outline"}
          onClick={() => setFilter("all")}
        >
          All
        </Button>
        <Button
          type="button"
          size="xs"
          variant={filter === "overrides" ? "default" : "outline"}
          onClick={() => {
            const next = filter === "overrides" ? "all" : "overrides";
            setFilter(next);
            if (next !== "all") setExpandedIds(new Set(branchIds));
          }}
        >
          Spend overrides ({formatCount(filterCounts.overrides)})
        </Button>
        <Button
          type="button"
          size="xs"
          variant={filter === "gaps" ? "default" : "outline"}
          onClick={() => {
            const next = filter === "gaps" ? "all" : "gaps";
            setFilter(next);
            if (next !== "all") setExpandedIds(new Set(branchIds));
          }}
        >
          Policy &amp; map gaps ({formatCount(filterCounts.gaps)})
        </Button>
        <Button
          type="button"
          size="xs"
          variant={filter === "empty" ? "default" : "outline"}
          onClick={() => {
            const next = filter === "empty" ? "all" : "empty";
            setFilter(next);
            if (next !== "all") setExpandedIds(new Set(branchIds));
          }}
        >
          Empty ({formatCount(filterCounts.empty)})
        </Button>
      </div>

      {workspace.error && (
        <ErrorDisplay
          error={workspace.error}
          onRetry={() => void workspace.refetch()}
        />
      )}

      {workspace.matrixTooLarge && (
        <Description>
          Cross-category spend breakdown exceeded the report limit. Totals from
          the Spending category rollup remain shown.
        </Description>
      )}

      {workspace.isLoading && workspace.productRows.length === 0 ? (
        <Description>Loading category hierarchies and spend…</Description>
      ) : (
        <HierarchicalSheet
          ariaLabel="Unified categories tree sheet"
          rows={rows}
          treeColumnHeader="Hierarchy"
          columns={columns}
          onToggleExpand={(id) =>
            setExpandedIds((current) => {
              const next = new Set(current);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            })
          }
          selectedRowId={drawer?.rowId ?? null}
          expandedDetailRowId={drawer?.rowId ?? null}
          onRowClick={(row) => {
            setDrawer((current) =>
              current?.rowId === row.id
                ? null
                : { rowId: row.id, tab: "expenses" },
            );
          }}
          renderTreeCell={(
            row: FlattenedMatrixRow<UnifiedCategoryNodeData>,
          ) => {
            if (row.data.kind === "unmapped-bucket") {
              return (
                <span className="truncate font-medium text-destructive">
                  {row.data.name}
                </span>
              );
            }
            const record = row.data.record;
            const emoji = fieldValueOf(record.fields.emoji);
            return (
              <span className="flex min-w-0 items-center gap-1.5">
                {emoji && <span aria-hidden="true">{emoji}</span>}
                <span className="truncate">{record.name}</span>
              </span>
            );
          }}
          treeTrailing={(row) => {
            if (row.data.kind === "spending") {
              const isGroupOnly = row.data.record.groupOnly;
              return (
                <span className="inline-flex items-center gap-1">
                  {isGroupOnly && (
                    <Badge variant="outline" size="xs">
                      Group
                    </Badge>
                  )}
                  <Badge variant="info" size="xs">
                    SPC
                  </Badge>
                </span>
              );
            }
            if (row.data.kind === "product") {
              const isGroupOnly = row.data.record.groupOnly;
              return (
                <span className="inline-flex items-center gap-1">
                  {isGroupOnly && (
                    <Badge variant="outline" size="xs">
                      Group
                    </Badge>
                  )}
                  <Badge variant="secondary" size="xs">
                    CAT
                  </Badge>
                </span>
              );
            }
            return (
              <Badge variant="destructive" size="xs">
                GAP
              </Badge>
            );
          }}
          renderRowDetail={(row) => {
            if (!drawer) return null;
            if (row.data.kind === "unmapped-bucket") {
              return (
                <Stack gap="sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground-strong">
                      Unmapped or blocked item categories
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setDrawer(null)}
                    >
                      <CloseIcon aria-hidden="true" className="size-3.5" />
                      Close
                    </Button>
                  </div>
                  <CategoryLinkedRecords
                    key={`${row.id}:${drawer.tab}`}
                    target={{ uncategorizedSpending: true }}
                    workspace={workspace}
                    initialTab={drawer.tab}
                  />
                </Stack>
              );
            }

            const isProduct = row.data.kind === "product";
            const record = row.data.record;
            return (
              <Stack gap="sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <EntityRefLink
                      entity={
                        isProduct ? "productCategory" : "spendingCategory"
                      }
                      id={record.id}
                      name={record.name}
                    />
                    {row.data.hasDivergence && (
                      <Badge variant="warning" size="xs">
                        Spend splits across multiple Spending categories
                      </Badge>
                    )}
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setDrawer(null)}
                  >
                    <CloseIcon aria-hidden="true" className="size-3.5" />
                    Close
                  </Button>
                </div>
                <CategoryLinkedRecords
                  key={`${row.id}:${drawer.tab}`}
                  target={
                    row.data.kind === "product"
                      ? { productCategoryId: row.data.record.id }
                      : { spendingCategoryId: row.data.record.id }
                  }
                  workspace={workspace}
                  initialTab={drawer.tab}
                />
              </Stack>
            );
          }}
          footer={
            <>
              <div className="flex flex-wrap items-center gap-3">
                <span>
                  All booked net:{" "}
                  <strong className="font-mono text-foreground tabular-nums">
                    {workspace.scopeNet != null ? (
                      <CurrencyValue value={workspace.scopeNet} />
                    ) : (
                      "—"
                    )}
                    {workspace.scopeUnpricedCount > 0 ? " + unknown" : ""}
                  </strong>
                </span>
                {workspace.tailNet != null && workspace.tailNet !== 0 && (
                  <span>
                    Uncategorized:{" "}
                    <strong className="font-mono text-warning-ink tabular-nums">
                      <CurrencyValue value={workspace.tailNet} />
                    </strong>
                  </span>
                )}
              </div>
              <span>
                All history, including planned. Parent totals include
                descendants.
              </span>
            </>
          }
        />
      )}

      <CategorySpendingRemainders entity="spendingCategory" />
    </Stack>
  );
}

export function CategoryTreeSheetPage() {
  return (
    <Page variant="list" title="Categories" layout="full">
      <div className="mx-auto w-full max-w-7xl px-4 py-4 md:px-6">
        <UnifiedCategoryTreeSheet />
      </div>
    </Page>
  );
}
