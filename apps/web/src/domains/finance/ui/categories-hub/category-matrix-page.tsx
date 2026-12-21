import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { useMemo, useState } from "react";

import {
  suggestedFooterRows,
  suggestedSpendText,
} from "~/domains/expense/ui/suggested-spend";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Page } from "~/entity/page/page";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { formatCompactMatrixCurrency } from "~/ui/data-ink/matrix/matrix-export";
import { MatrixSlicePanel } from "~/ui/data-ink/matrix/matrix-slice-panel";
import {
  collectBranchIds,
  flattenMatrixTree,
  type MatrixTreeNode,
} from "~/ui/data-ink/matrix/matrix-tree";
import {
  type CrossTabFooterRow,
  RelationalMatrix,
  type RelationalMatrixColumn,
  type RelationalMatrixSelection,
} from "~/ui/data-ink/matrix/relational-matrix";
import { TreeExpandAllButton } from "~/ui/data-ink/table/tree-node-cell";
import { Picker } from "~/ui/forms/picker";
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
  type CategoryWorkspaceData,
  type ProductCategoryRow,
  type SpendingCategoryRow,
  UNCATEGORIZED_SPENDING_KEY,
  useCategoryWorkspaceData,
} from "./use-category-workspace-data";

type ColumnGranularity = "roots" | "all";

interface SpendingColumnData {
  id: string;
  name: string;
  emoji: string | null;
  isUncategorized: boolean;
  groupOnly?: boolean;
  rootName?: string;
}

const GRANULARITY_OPTIONS = [
  { value: "roots", label: "Root groups" },
  { value: "all", label: "All spending" },
] as const;

function CategoryMatrixSlice({
  selectedCat,
  selectedSpc,
  isUncategorizedSelection,
  isDivergedSelection,
  workspace,
  onClose,
}: {
  selectedCat: ProductCategoryRow | null;
  selectedSpc: SpendingCategoryRow | null;
  isUncategorizedSelection: boolean;
  isDivergedSelection: boolean;
  workspace: CategoryWorkspaceData;
  onClose: () => void;
}) {
  const [sliceTab, setSliceTab] = useState<LinkedRecordsTab>("expenses");
  const [reclassifyOpen, setReclassifyOpen] = useState(false);
  const [proposeColumnMap, setProposeColumnMap] = useState(false);

  const mappedTarget =
    isDivergedSelection && selectedCat?.spendingCategoryMapping?.category
      ? selectedCat.spendingCategoryMapping.category
      : null;
  const mappedSpcRow = mappedTarget
    ? workspace.spendingById.get(mappedTarget.id)
    : undefined;
  const suggestedExpenseCategory = mappedTarget
    ? {
        id: mappedTarget.id,
        name: mappedTarget.name,
        emoji: mappedSpcRow
          ? (fieldValueOf(mappedSpcRow.fields.emoji) ?? null)
          : null,
      }
    : null;

  const canRemapItemCategory = Boolean(
    selectedCat &&
    (isDivergedSelection ||
      isUncategorizedSelection ||
      workspace.hasProductGap(selectedCat)),
  );

  return (
    <MatrixSlicePanel
      title={
        <span className="flex flex-wrap items-center gap-1.5">
          {selectedCat ? (
            <EntityRefLink
              entity="productCategory"
              id={selectedCat.id}
              name={selectedCat.name}
            />
          ) : (
            <Badge variant="secondary" size="sm">
              All item categories
            </Badge>
          )}
          <span aria-hidden="true" className="text-muted-foreground">
            ×
          </span>
          {selectedSpc ? (
            <EntityRefLink
              entity="spendingCategory"
              id={selectedSpc.id}
              name={selectedSpc.name}
            />
          ) : isUncategorizedSelection ? (
            <Badge variant="destructive" size="sm">
              Unclassified
            </Badge>
          ) : (
            <Badge variant="secondary" size="sm">
              All spending categories
            </Badge>
          )}
        </span>
      }
      badges={
        <>
          {mappedTarget && (
            <Badge variant="warning" size="sm">
              Configured map → {mappedTarget.name}
            </Badge>
          )}
          {selectedCat && workspace.hasProductGap(selectedCat) && (
            <Badge variant="warning" size="sm">
              Unmapped item category
            </Badge>
          )}
        </>
      }
      actions={
        <>
          {canRemapItemCategory && (
            <Button
              type="button"
              size="xs"
              variant={sliceTab === "edit" ? "secondary" : "outline"}
              onClick={() => {
                setReclassifyOpen(false);
                setProposeColumnMap(Boolean(selectedSpc));
                setSliceTab("edit");
              }}
            >
              {selectedSpc ? `Map → ${selectedSpc.name}` : "Map item category"}
            </Button>
          )}
          <Button
            type="button"
            size="xs"
            variant={
              sliceTab === "expenses" && reclassifyOpen
                ? "secondary"
                : "outline"
            }
            onClick={() => {
              setSliceTab("expenses");
              setReclassifyOpen((current) => !current);
            }}
          >
            Reclassify expenses
          </Button>
        </>
      }
      onClose={onClose}
    >
      <CategoryLinkedRecords
        target={{
          productCategoryId: selectedCat?.id ?? null,
          spendingCategoryId: selectedSpc?.id ?? null,
          uncategorizedSpending: isUncategorizedSelection,
        }}
        workspace={workspace}
        activeTab={sliceTab}
        onTabChange={(next) => {
          setSliceTab(next);
          if (next !== "edit") setProposeColumnMap(false);
        }}
        reclassifyOpen={reclassifyOpen}
        onReclassifyOpenChange={setReclassifyOpen}
        suggestedMappingCategory={
          proposeColumnMap && selectedSpc
            ? {
                id: selectedSpc.id,
                name: selectedSpc.name,
                emoji: fieldValueOf(selectedSpc.fields.emoji) ?? null,
              }
            : null
        }
        suggestedExpenseCategory={suggestedExpenseCategory}
      />
    </MatrixSlicePanel>
  );
}

function CategoryMatrixWorkspace() {
  const workspace = useCategoryWorkspaceData();
  const [granularity, setGranularity] = useState<ColumnGranularity>("roots");
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [search, setSearch] = useState("");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [selection, setSelection] = useState<RelationalMatrixSelection | null>(
    null,
  );

  const productNodes = useMemo(
    (): MatrixTreeNode<ProductCategoryRow>[] =>
      workspace.productRows.map((cat) => ({
        id: cat.id,
        parentId: cat.parentId ?? null,
        data: cat,
      })),
    [workspace.productRows],
  );

  const branchIds = useMemo(
    () => collectBranchIds(productNodes),
    [productNodes],
  );
  const allExpanded =
    branchIds.length > 0 && branchIds.every((id) => expandedIds.has(id));

  const queryTerm = search.trim().toLowerCase();
  const hasFilter = queryTerm.length > 0 || onlyIssues;

  const rows = useMemo(
    () =>
      flattenMatrixTree(productNodes, {
        expandedIds,
        expandMatchingAncestors: queryTerm.length > 0,
        predicate: hasFilter
          ? (node) => {
              const cat = node.data;
              if (
                queryTerm &&
                !cat.name.toLowerCase().includes(queryTerm) &&
                !cat.id.toLowerCase().includes(queryTerm)
              ) {
                return false;
              }
              if (onlyIssues) {
                const count = fieldValueOf(cat.fields.productCount) ?? 0;
                return (
                  workspace.hasSpendDivergence(cat.id) ||
                  workspace.hasProductGap(cat) ||
                  count === 0
                );
              }
              return true;
            }
          : undefined,
        compare: (a, b) => a.data.name.localeCompare(b.data.name),
      }),
    [productNodes, expandedIds, hasFilter, queryTerm, onlyIssues, workspace],
  );

  const columns = useMemo((): RelationalMatrixColumn<SpendingColumnData>[] => {
    const list: RelationalMatrixColumn<SpendingColumnData>[] = [];

    if (granularity === "roots") {
      for (const root of workspace.spendingRoots) {
        const total = workspace.spendingRootTotals.get(root.id);
        const hasMapped = workspace.productRows.some((cat) => {
          const eff = cat.spendingCategoryMapping?.category?.id;
          return eff && workspace.isSpendingDescendant(eff, root.id);
        });
        if (!total && !hasMapped) continue;
        list.push({
          key: root.id,
          title: root.name,
          exportLabel: root.name,
          data: {
            id: root.id,
            name: root.name,
            emoji: fieldValueOf(root.fields.emoji) ?? null,
            isUncategorized: false,
            groupOnly: root.groupOnly,
          },
        });
      }
    } else {
      const active = workspace.spendingRows
        .filter((spc) => {
          const hasSpend = workspace.activeLeafSpendingIds.has(spc.id);
          const hasDirectMap = workspace.productRows.some(
            (cat) => cat.spendingCategoryMapping?.category?.id === spc.id,
          );
          return hasSpend || hasDirectMap;
        })
        .toSorted((a, b) => {
          const aRoot =
            workspace.spendingById.get(workspace.spendingRootOf(a.id))?.name ??
            a.name;
          const bRoot =
            workspace.spendingById.get(workspace.spendingRootOf(b.id))?.name ??
            b.name;
          const rootCmp = aRoot.localeCompare(bRoot);
          return rootCmp !== 0 ? rootCmp : a.name.localeCompare(b.name);
        });

      for (const spc of active) {
        const rootId = workspace.spendingRootOf(spc.id);
        const rootName = workspace.spendingById.get(rootId)?.name ?? spc.name;
        list.push({
          key: spc.id,
          groupKey: rootId,
          title: `${rootName} · ${spc.name}`,
          exportLabel: spc.name,
          data: {
            id: spc.id,
            name: spc.name,
            emoji: fieldValueOf(spc.fields.emoji) ?? null,
            isUncategorized: false,
            groupOnly: spc.groupOnly,
            rootName,
          },
        });
      }
    }

    if (workspace.hasUncategorizedMatrixSpend) {
      list.push({
        key: UNCATEGORIZED_SPENDING_KEY,
        groupKey:
          granularity === "all" ? UNCATEGORIZED_SPENDING_KEY : undefined,
        title: "Expenses without a resolved Spending category",
        exportLabel: "Unclassified",
        data: {
          id: UNCATEGORIZED_SPENDING_KEY,
          name: "Unclassified",
          emoji: null,
          isUncategorized: true,
        },
      });
    }

    return list;
  }, [granularity, workspace]);

  const footer = useMemo((): CrossTabFooterRow[] => {
    const totalsMap =
      granularity === "roots"
        ? workspace.spendingRootTotals
        : workspace.spendingColumnTotals;
    const totalProducts = workspace.productRows
      .filter((row) => !row.parentId)
      .reduce(
        (sum, row) => sum + (fieldValueOf(row.fields.productCount) ?? 0),
        0,
      );
    return [
      {
        key: "totals",
        label: "Booked spend ($)",
        pinnedCell: (pinnedKey) =>
          pinnedKey === "products" ? formatCount(totalProducts) : null,
        cell: (columnKey) => {
          const metric = totalsMap.get(columnKey);
          if (!metric || (metric.netCents === 0 && metric.count === 0)) {
            return null;
          }
          return formatCompactMatrixCurrency(metric.netCents / 100);
        },
      },
      ...suggestedFooterRows(totalsMap),
    ];
  }, [granularity, workspace]);

  const selectedCat = selection?.rowId
    ? (workspace.productById.get(selection.rowId) ?? null)
    : null;
  const selectedSpc =
    selection?.columnKey && selection.columnKey !== UNCATEGORIZED_SPENDING_KEY
      ? (workspace.spendingById.get(selection.columnKey) ?? null)
      : null;
  const isUncategorizedSelection =
    selection?.columnKey === UNCATEGORIZED_SPENDING_KEY;

  const isDivergedSelection = Boolean(
    selectedCat &&
    selectedSpc &&
    selectedCat.spendingCategoryMapping?.category?.id &&
    !workspace.isSpendingDescendant(
      selectedSpc.id,
      selectedCat.spendingCategoryMapping.category.id,
    ) &&
    !workspace.isSpendingDescendant(
      selectedCat.spendingCategoryMapping.category.id,
      selectedSpc.id,
    ),
  );

  return (
    <Stack gap="md">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Picker
            mode="segmented"
            label="Spending category columns"
            options={GRANULARITY_OPTIONS}
            value={granularity}
            onValueChange={(value) => {
              if (value === "roots" || value === "all") {
                setGranularity(value);
                setSelection(null);
              }
            }}
          />
          <Badge variant="positive" size="sm">
            Mapped
          </Badge>
          <Badge variant="warning" size="sm">
            <span
              aria-hidden="true"
              className="size-1.5 rotate-45 bg-warning-ink"
            />
            Spend override
          </Badge>
          <Badge variant="destructive" size="sm">
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-destructive"
            />
            Unclassified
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
          placeholder="Filter item categories…"
          className="h-8 max-w-64 min-w-44"
          aria-label="Filter item categories"
        />
        <Button
          type="button"
          size="xs"
          variant={onlyIssues ? "default" : "outline"}
          onClick={() => {
            const next = !onlyIssues;
            setOnlyIssues(next);
            if (next) setExpandedIds(new Set(branchIds));
          }}
        >
          Only splits &amp; gaps
        </Button>
        <Description className="text-xs">
          Click any cell, row, or column header to inspect linked records below.
        </Description>
      </div>

      {workspace.error && (
        <ErrorDisplay
          error={workspace.error}
          onRetry={() => void workspace.refetch()}
        />
      )}

      {workspace.matrixTooLarge && (
        <Description>
          This allocation matrix exceeded its row/cell budget. Filter a narrower
          scope in the Expense Ledger.
        </Description>
      )}

      {workspace.isLoading && workspace.productRows.length === 0 ? (
        <Description>Loading allocation matrix…</Description>
      ) : (
        <RelationalMatrix
          caption="Item category hierarchy crossed with booked Spending categories"
          cornerLabel="Item category"
          rows={rows}
          columns={columns}
          valueModeLabel="$"
          hasActiveFilter={hasFilter}
          getRowExportLabel={(row) => row.data.name}
          leadingColumns={[
            {
              key: "products",
              header: "Products",
              align: "right",
              exportValue: (row) =>
                String(fieldValueOf(row.data.fields.productCount) ?? 0),
              cell: (row) => {
                const count = fieldValueOf(row.data.fields.productCount) ?? 0;
                return (
                  <span
                    className={
                      count === 0 ? "text-muted-foreground opacity-55" : ""
                    }
                  >
                    {formatCount(count)}
                  </span>
                );
              },
            },
          ]}
          renderRowHeader={(row) => {
            const emoji = fieldValueOf(row.data.fields.emoji);
            const isGroupOnly = row.data.groupOnly;
            return (
              <span className="flex min-w-0 items-center gap-1.5">
                {emoji && <span aria-hidden="true">{emoji}</span>}
                <span className="truncate">{row.data.name}</span>
                {isGroupOnly && (
                  <Badge variant="outline" size="xs" className="shrink-0">
                    Group
                  </Badge>
                )}
              </span>
            );
          }}
          onToggleRowExpand={(id) =>
            setExpandedIds((current) => {
              const next = new Set(current);
              if (next.has(id)) next.delete(id);
              else next.add(id);
              return next;
            })
          }
          renderGroupHeader={
            granularity === "all"
              ? (groupKey) =>
                  groupKey === UNCATEGORIZED_SPENDING_KEY
                    ? "Unclassified"
                    : (workspace.spendingById.get(groupKey)?.name ?? groupKey)
              : undefined
          }
          renderColumnHeader={(col) => (
            <span className="inline-flex min-w-0 items-center gap-1">
              {col.data.emoji && (
                <span aria-hidden="true">{col.data.emoji}</span>
              )}
              <span className="truncate">{col.data.name}</span>
              {col.data.groupOnly && (
                <Badge variant="outline" size="xs" className="shrink-0">
                  Group
                </Badge>
              )}
            </span>
          )}
          getCell={(row, col) => {
            const splitsMap =
              granularity === "roots"
                ? workspace.rootSplitsByProduct.get(row.id)
                : workspace.splitsByProduct.get(row.id);
            const metric = splitsMap?.get(col.key);
            const effSpcId =
              row.data.spendingCategoryMapping?.category?.id ?? null;

            const isMapped = Boolean(
              effSpcId &&
              !col.data.isUncategorized &&
              (granularity === "roots"
                ? workspace.isSpendingDescendant(effSpcId, col.key)
                : effSpcId === col.key ||
                  workspace.isSpendingDescendant(effSpcId, col.key)),
            );

            if (!metric || (metric.netCents === 0 && metric.count === 0)) {
              if (!isMapped) return null;
              return {
                content: "0",
                exportText: formatCurrency(0, 0),
                numericValue: 0,
                tone: "muted",
                title: `${row.data.name} maps to ${col.data.name}, with no booked spend yet`,
                ariaLabel: `${row.data.name} in ${col.data.name}: mapped, $0 booked`,
              };
            }

            const compactLabel = formatCompactMatrixCurrency(
              metric.netCents / 100,
            );
            const fullLabel = formatCurrency(metric.netCents / 100, 0);
            const hasDiverged = metric.divergedCount > 0;
            const hasUnmapped = metric.unmappedCount > 0;
            const tone = col.data.isUncategorized
              ? "destructive"
              : hasDiverged || hasUnmapped
                ? "warning"
                : "positive";
            const marker = col.data.isUncategorized
              ? ("unclassified" as const)
              : hasDiverged || hasUnmapped
                ? ("override" as const)
                : undefined;
            const statusDetail = col.data.isUncategorized
              ? "unclassified"
              : hasDiverged
                ? `${formatCount(metric.divergedCount)} override configured mapping`
                : hasUnmapped
                  ? `${formatCount(metric.unmappedCount)} from unmapped item categories`
                  : "matches configured mapping";
            const suggested = suggestedSpendText(
              metric.suggestedCents === undefined
                ? null
                : metric.suggestedCents / 100,
            );
            const detail = suggested
              ? `${statusDetail} · ${suggested}`
              : statusDetail;

            return {
              content: compactLabel,
              exportText: fullLabel,
              numericValue: metric.netCents / 100,
              tone,
              marker,
              title: `${row.data.name} × ${col.data.name}: ${formatCurrency(metric.netCents / 100, 2, { fixedCents: true })} (${formatCount(metric.count)} expenses · ${detail})`,
              ariaLabel: `${row.data.name} in ${col.data.name}: ${fullLabel}, ${detail}`,
            };
          }}
          selection={selection}
          onClearSelection={() => setSelection(null)}
          onSelect={(next) =>
            setSelection((current) =>
              current &&
              current.rowId === next.rowId &&
              current.columnKey === next.columnKey
                ? null
                : next,
            )
          }
          footer={footer}
          emptyMessage="No Item categories match the current filter."
        />
      )}

      {selection && (selection.rowId || selection.columnKey) && (
        <CategoryMatrixSlice
          key={`${selection.rowId ?? "*"}:${selection.columnKey ?? "*"}`}
          selectedCat={selectedCat}
          selectedSpc={selectedSpc}
          isUncategorizedSelection={isUncategorizedSelection}
          isDivergedSelection={isDivergedSelection}
          workspace={workspace}
          onClose={() => setSelection(null)}
        />
      )}
    </Stack>
  );
}

export function CategoryMatrixPage() {
  return (
    <Page variant="list" title="Category matrix" layout="full">
      <div className="mx-auto w-full max-w-7xl px-4 py-4 md:px-6">
        <CategoryMatrixWorkspace />
      </div>
    </Page>
  );
}
