import type {
  productCreateManyInput,
  productMarkUsdaUnavailableManyInput,
} from "@cubby/schemas/product";
import { getErrorMessage } from "@cubby/shared";
import { countLabel } from "@cubby/shared/pluralize";
import { SparkleIcon } from "@phosphor-icons/react/dist/csr/Sparkle";
import {
  hashKey,
  useMutation,
  useQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { match } from "ts-pattern";
import type { z } from "zod";

import type { IngredientEnrichmentRead } from "~/contracts/ingredient.contract";
import { verbDef } from "~/entity/actions/action-verbs";
import { entityDetailFor } from "~/entity/entity-detail";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { useBulkActionMutation } from "~/entity/hooks/use-bulk-action-mutation";
import { useClientEntityList } from "~/entity/hooks/use-client-entity-list";
import {
  type EntityPreviewRendererProps,
  useEntityPreview,
} from "~/entity/hooks/use-entity-preview";
import { EntityMergeDialog } from "~/entity/merge/entity-merge-dialog";
import { confidenceColor } from "~/entity/suggestions/ai-proposal-card";
import {
  createImageColumn,
  createNameColumn,
} from "~/entity/table/column-helpers";
import { ListWorkbench } from "~/entity/table/list-workbench";
import {
  createManyProductsStream,
  markProductsUsdaUnavailableStream,
} from "~/features/product/product-streams";
import { CoverageChips } from "~/features/units/coverage-chips";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { ingredient } from "~/integrations/tanstack-query/generated/domains/ingredient.gen";
import { savedWithBackgroundWork } from "~/lib/recompute-summary";
import { Picker } from "~/ui/combobox/picker";
import type { PickerOption } from "~/ui/combobox/picker-option";
import type { BulkActionsConfig } from "~/ui/data-table/bulk-actions.types";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-table/table-features";
import { EmptyState } from "~/ui/feedback/empty-state";
import { showErrorToast } from "~/ui/feedback/error-details";
import { ListLoadingSkeleton } from "~/ui/feedback/loading-skeletons";
import { ProgressMeter, countedProgress } from "~/ui/feedback/progress-meter";
import { QuerySection } from "~/ui/feedback/query-section";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Badge } from "~/ui/reui/badge";

import {
  type EquivalenceDraft,
  enrichmentWorkbenchQueryInput,
} from "./equivalence-workbench-link";
import { ReviewQueue } from "./review-queue";
import { SuggestionReviewTray } from "./suggestion-review-tray";
import {
  buildPackagePrice,
  hasUsdaLink,
  isCookbookOnly,
} from "./workbench-editor-core";
import { fixBadgeLabel } from "./workbench-fix-label";
import { EnrichmentWorkbenchInspector, type Suggestion } from "./workbench-row";

type FilterKey = "all" | "no-product" | "partial" | "no-usda";
type WorkbenchView = "browse" | "review";

const WORKBENCH_VIEW_OPTIONS: readonly (PickerOption & {
  value: WorkbenchView;
})[] = [
  { value: "browse", label: "Browse" },
  { value: "review", label: "Review" },
];
const WORKBENCH_FILTER_OPTIONS = [
  ["all", "All"],
  ["no-product", "No product"],
  ["partial", "Partial"],
  ["no-usda", "No USDA"],
] as const;

type MergeSuggestion = { targetId: string; targetName: string };

type EnrichmentTableRow = IngredientEnrichmentRead & {
  focusRank: number;
  suggestion: Suggestion | null;
  mergeSuggestion: MergeSuggestion | null;
};

const ENRICHMENT_TABLE_STATE = {
  initialSort: "focusRank",
  initialSortDesc: false,
  initialPagination: { pageIndex: 0, pageSize: 50 },
  urlSync: false,
  readUrlState: false,
  syncPaginationToUrl: false,
} as const;

// Single-sourced from the action-verb registry so the workbench can't drift
// from the ingredient list's own Merge — it had been rendering `GitMerge`
// where every other merge affordance uses `Merge`.
const { icon: MergeIcon, label: mergeLabel } = verbDef("merge");

function canMarkAllSelectedNoUsda(
  rows: readonly { hasProduct: boolean; hasUsdaLink: boolean }[],
): boolean {
  return (
    rows.length > 0 && rows.every((row) => row.hasProduct && !row.hasUsdaLink)
  );
}

function WorkbenchScopeBanner({
  recipeId,
  recipeName,
}: {
  recipeId: string | undefined;
  recipeName: string | undefined;
}) {
  if (!recipeId) return null;
  return (
    <Row
      align="center"
      wrap
      gap="sm"
      className="border border-[var(--border)] bg-muted/40 px-4 py-2 text-sm"
    >
      <Badge variant="secondary">Scoped</Badge>
      <span className="text-muted-foreground">
        {recipeName ?? "this recipe"} + sub-recipes
      </span>
      <Link
        to="/ingredients/workbench"
        className="ml-auto text-muted-foreground underline underline-offset-2 hover:text-foreground"
      >
        Clear
      </Link>
    </Row>
  );
}

function WorkbenchFilterToolbar({
  filter,
  counts,
  cookbookOnlyCount,
  hideCookbookOnly,
  view,
  onFilterChange,
  onToggleCookbookOnly,
  onViewChange,
}: {
  filter: FilterKey;
  counts: Record<FilterKey, number>;
  cookbookOnlyCount: number;
  hideCookbookOnly: boolean;
  view: WorkbenchView;
  onFilterChange: (filter: FilterKey) => void;
  onToggleCookbookOnly: () => void;
  onViewChange: (view: WorkbenchView) => void;
}) {
  return (
    <Row align="center" wrap gap="sm">
      {WORKBENCH_FILTER_OPTIONS.map(([key, label]) => (
        <Button
          type="button"
          key={key}
          onClick={() => onFilterChange(key)}
          variant={filter === key ? "secondary" : "outline"}
          size="sm"
          aria-pressed={filter === key}
        >
          {label} {counts[key]}
        </Button>
      ))}
      {cookbookOnlyCount > 0 && (
        <Button
          type="button"
          onClick={onToggleCookbookOnly}
          aria-pressed={hideCookbookOnly}
          variant={hideCookbookOnly ? "secondary" : "outline"}
          size="sm"
        >
          Hide cookbook-only ({cookbookOnlyCount})
        </Button>
      )}
      <Picker
        mode="segmented"
        className="ml-auto"
        label="Workbench view"
        options={WORKBENCH_VIEW_OPTIONS}
        value={view}
        onValueChange={(next) => {
          const choice = WORKBENCH_VIEW_OPTIONS.find(
            (option) => option.value === next,
          );
          if (choice) onViewChange(choice.value);
        }}
      />
    </Row>
  );
}

/**
 * Dense bulk-enrichment table for ingredients with incomplete totals data —
 * the bare ones EPUB imports leave behind (no product) plus those with a product
 * whose conversion graph is still incomplete. Each row shows its coverage and the
 * single recommended fix. The current row opens in a responsive inspector for
 * focused editing, while selection independently drives AI and bulk operations.
 */
export function EnrichmentWorkbench({
  focus,
  recipeId,
  initialConversion,
}: {
  focus?: string;
  recipeId?: string;
  initialConversion?: EquivalenceDraft;
}) {
  // Pass no input when unscoped so the query key matches the plain worklist.
  const options = ingredient.enrichmentWorkbench.queryOptions(
    enrichmentWorkbenchQueryInput({ focus, recipeId, initialConversion }),
  );
  // Recipe-scoped worklist: fetch the recipe name for the scope banner.
  const { data: scopeRecipe } = useQuery({
    ...entityDetailFor("recipe").queryOptions(recipeId ?? ""),
    enabled: !!recipeId,
  });
  return (
    <Stack>
      <WorkbenchScopeBanner
        recipeId={recipeId}
        recipeName={scopeRecipe?.name}
      />
      {/* Keyed by the read: another scope shows its own placeholder, never
          the previous scope's rows. */}
      <QuerySection
        key={hashKey(options.queryKey)}
        title="the ingredient worklist"
        fallback={<EnrichmentWorkbenchPlaceholder />}
      >
        <EnrichmentWorkbenchBody
          options={options}
          focus={focus}
          initialConversion={initialConversion}
        />
      </QuerySection>
    </Stack>
  );
}

/** The filter chips, view switch and worklist rows as static boxes. */
function EnrichmentWorkbenchPlaceholder() {
  return (
    <>
      <Row align="center" wrap gap="sm" aria-hidden>
        {WORKBENCH_FILTER_OPTIONS.map(([key]) => (
          <Skeleton key={key} className="h-8 w-24" />
        ))}
        <Skeleton className="ml-auto h-8 w-36" />
      </Row>
      <ListLoadingSkeleton label="Loading ingredient worklist…" />
    </>
  );
}

function EnrichmentWorkbenchBody({
  options,
  focus,
  initialConversion,
}: {
  options: ReturnType<typeof ingredient.enrichmentWorkbench.queryOptions>;
  focus?: string;
  initialConversion?: EquivalenceDraft;
}) {
  const [filter, setFilter] = useState<FilterKey>("all");
  const [view, setView] = useState<WorkbenchView>("browse");
  // Layered on top of the chips: drop ingredients used only in imported cookbook
  // recipes (the long noise tail) from counts + the visible/review set.
  const [hideCookbookOnly, setHideCookbookOnly] = useState(false);
  const [suggestions, setSuggestions] = useState<Record<string, Suggestion>>(
    {},
  );
  // Optional package price typed per suggestion in the review tray, so bulk
  // create can land a fully-costable product (fdc_id covers weight/volume/cal
  // via synthesis; price is the only thing create can't infer).
  const [suggestionPrices, setSuggestionPrices] = useState<
    Record<string, { dollars: string; qty: string; unit: string }>
  >({});
  // The order of ids sent to the last createMany, so its index-keyed failures
  // map back to rows (the hook's onSuccess doesn't see the variables).
  const createOrderRef = useRef<string[]>([]);
  const [mergeSuggestions, setMergeSuggestions] = useState<
    Record<string, MergeSuggestion>
  >({});
  // The ingredient pair awaiting a merge — fed to the shared MergeConfirmation,
  // which lets the user pick the keeper (the candidate is listed first, so it's
  // the default target). `mergeTargetRef` mirrors that choice for onExecute.
  const [mergeConfirm, setMergeConfirm] = useState<
    { id: string; name: string }[] | null
  >(null);
  const setSelectionRef = useRef<(ids: readonly string[]) => void>(
    () => undefined,
  );

  const { data: rows, error, refetch } = useSuspenseQuery(options);

  const cookbookOnlyCount = useMemo(
    () => rows.filter((r) => isCookbookOnly(r)).length,
    [rows],
  );

  // The set the chips count + filter against — the cookbook toggle reduces it so
  // the chip counts stay honest about what's actually shown.
  const base = useMemo(
    () => (hideCookbookOnly ? rows.filter((r) => !isCookbookOnly(r)) : rows),
    [rows, hideCookbookOnly],
  );

  const counts = useMemo(
    () => ({
      all: base.length,
      "no-product": base.filter((r) => r.recommendedFix === "no-product")
        .length,
      partial: base.filter((r) => r.recommendedFix !== "no-product").length,
      "no-usda": base.filter((r) => !hasUsdaLink(r)).length,
    }),
    [base],
  );

  const visible = useMemo(
    () =>
      match(filter)
        .with("all", () => base)
        .with("no-product", () =>
          base.filter((r) => r.recommendedFix === "no-product"),
        )
        .with("partial", () =>
          base.filter((r) => r.recommendedFix !== "no-product"),
        )
        .with("no-usda", () => base.filter((r) => !hasUsdaLink(r)))
        .exhaustive(),
    [base, filter],
  );

  const suggestUsda = useMutation(
    ai.suggestUsdaFoodBatch.mutationOptions({
      // No toast here: `handleSuggest`'s catch below already turns any
      // failure into one `showErrorToast`; a populated `onError` would
      // additionally trigger the global toast.
      onError: () => {},
    }),
  );
  const createMany = useBulkActionMutation({
    run: (vars: z.input<typeof productCreateManyInput>) =>
      createManyProductsStream(vars),
    success: (data) =>
      data.failed.length === 0
        ? `Created ${countLabel(data.created, "product")}.`
        : `Created ${data.created}, ${data.failed.length} failed.`,
    invalidateTags: ripple.ingredientProduct,
    onSuccess: (data) => {
      // Drop only the suggestions that actually created; keep failed rows (and
      // their selection) so they can be retried without re-suggesting.
      const failedIdx = new Set(data.failed.map((f) => f.index));
      const succeeded = createOrderRef.current.filter(
        (_, i) => !failedIdx.has(i),
      );
      const failed = new Set(
        createOrderRef.current.filter((_, i) => failedIdx.has(i)),
      );
      setSuggestions((prev) => {
        const next = { ...prev };
        for (const id of succeeded) delete next[id];
        return next;
      });
      setSuggestionPrices((prev) => {
        const next = { ...prev };
        for (const id of succeeded) delete next[id];
        return next;
      });
      setSelectionRef.current([...failed]);
      for (const f of data.failed) {
        toast.error(`${f.name}: ${f.error}`);
      }
    },
    error: (err) => `Create failed: ${getErrorMessage(err)}`,
  });
  const markNoUsda = useBulkActionMutation({
    run: (vars: z.input<typeof productMarkUsdaUnavailableManyInput>) =>
      markProductsUsdaUnavailableStream(vars),
    success: "Marked: no USDA entry.",
    invalidateTags: ripple.ingredientProduct,
    onSuccess: () => setSelectionRef.current([]),
    error: (err) => `Failed: ${getErrorMessage(err)}`,
  });
  const markNoUsdaMutateAsync = markNoUsda.mutateAsync;
  const suggestMerges = useMutation(
    ai.suggestIngredientMergeBatch.mutationOptions({
      // No toast here: `handleSuggestMerges`'s catch below already turns any
      // failure into one `showErrorToast`; a populated `onError` would
      // additionally trigger the global toast.
      onError: () => {},
    }),
  );
  const suggestUsdaAsync = suggestUsda.mutateAsync;
  const suggestMergesAsync = suggestMerges.mutateAsync;
  const mergeMutation = useActionMutation({
    mutationFn: ingredient.merge.mutationOptions,
    success: (data) => savedWithBackgroundWork(data.sideEffects, "Merged"),
    error: (err) => `Merge failed: ${getErrorMessage(err)}`,
  });

  const handleSuggestMerges = useCallback(
    async (selectedRows: readonly EnrichmentTableRow[]) => {
      const ingredients = selectedRows.map((row) => ({
        id: row.id,
        name: row.name,
      }));
      if (ingredients.length === 0) return false;
      try {
        const results = await suggestMergesAsync({ ingredients });
        const next: Record<string, MergeSuggestion> = {};
        let matched = 0;
        for (const result of results) {
          if (result.target) {
            next[result.source.id] = {
              targetId: result.target.id,
              targetName: result.target.name,
            };
            matched++;
          }
        }
        setMergeSuggestions((previous) => ({ ...previous, ...next }));
        toast.success(`AI found ${countLabel(matched, "merge")}.`);
        return true;
      } catch (caught) {
        showErrorToast(caught, "Merge suggestion failed");
        return false;
      }
    },
    [suggestMergesAsync],
  );

  // Open the shared merge confirmation for a pair. Merge candidates are
  // suggestions — the AI ones and especially the trigram ones have false
  // positives (e.g. "red wine vinegar" ~ "white wine vinegar") — so the user
  // confirms and picks the keeper. The candidate goes first so it's the default
  // target (it's the one likelier to already have a product/enrichment).
  const requestMerge = useCallback(
    (pair: {
      source: { id: string; name: string };
      target: { id: string; name: string };
    }) => setMergeConfirm([pair.target, pair.source]),
    [],
  );

  // Execute the merge the user confirmed: keeper = the chosen target, the other
  // becomes an alias (deleted, its recipe lines + products repoint to the keeper).
  const confirmMerge = (keepId: string, aliasIds: string[]) => {
    mergeMutation.mutate({ keepId, mergeIds: aliasIds });
    setMergeSuggestions((prev) => {
      const next = { ...prev };
      for (const aliasId of aliasIds) delete next[aliasId];
      return next;
    });
    setMergeConfirm(null);
  };

  const handleSuggest = useCallback(
    async (selectedRows: readonly EnrichmentTableRow[]) => {
      const ingredients = selectedRows.map((row) => ({
        id: row.id,
        name: row.name,
      }));
      if (ingredients.length === 0) return false;
      const byName = new Map(
        selectedRows.map((row) => [row.name.toLowerCase(), row.id]),
      );
      try {
        const results = await suggestUsdaAsync({ ingredients });
        const next: Record<string, Suggestion> = {};
        let matched = 0;
        for (const result of results) {
          const id = byName.get(result.name.toLowerCase());
          if (id && result.food) {
            next[id] = {
              food: result.food,
              confidence: result.confidence,
              reasoning: result.reasoning,
            };
            matched++;
          }
        }
        setSuggestions((previous) => ({ ...previous, ...next }));
        toast.success(`AI matched ${matched}/${ingredients.length}.`);
        return true;
      } catch (caught) {
        showErrorToast(caught, "Suggestion failed");
        return false;
      }
    },
    [suggestUsdaAsync],
  );

  const rejectSuggestion = (id: string) => {
    setSuggestions((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setSuggestionPrices((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const setSuggestionPrice = (
    id: string,
    patch: Partial<{ dollars: string; qty: string; unit: string }>,
  ) =>
    setSuggestionPrices((prev) => ({
      ...prev,
      [id]: { dollars: "", qty: "1", unit: "lb", ...prev[id], ...patch },
    }));

  const suggestionCount = Object.keys(suggestions).length;

  const tableRows = useMemo<EnrichmentTableRow[]>(
    () =>
      visible.map((row) => ({
        ...row,
        focusRank: row.id === focus ? 0 : 1,
        suggestion: suggestions[row.id] ?? null,
        mergeSuggestion: mergeSuggestions[row.id] ?? null,
      })),
    [focus, mergeSuggestions, suggestions, visible],
  );

  const renderInspector = useCallback(
    ({ preview, onClose }: EntityPreviewRendererProps) => {
      const row = tableRows.find((candidate) => candidate.id === preview.id);
      if (!row) return null;
      return (
        <EnrichmentWorkbenchInspector
          key={row.id}
          row={row}
          initialFood={row.suggestion?.food ?? null}
          initialConversion={row.id === focus ? initialConversion : undefined}
          onDone={onClose}
        />
      );
    },
    [focus, initialConversion, tableRows],
  );
  const {
    onRowClick,
    inspectRow,
    onRowHover,
    onRowHoverEnd,
    PreviewSheet,
    preview,
    dockedInspector,
    inspectorToggle,
  } = useEntityPreview("ingredient", {
    responsiveInspector: true,
    mobileBehavior: "sheet",
    renderInspector,
  });

  const handledFocusRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focus || handledFocusRef.current === focus) return;
    handledFocusRef.current = focus;
    const row = tableRows.find((candidate) => candidate.id === focus);
    if (!row) {
      toast.info("That ingredient isn't in the workbench worklist.");
      return;
    }
    onRowClick({ id: row.id, original: row });
  }, [focus, onRowClick, tableRows]);

  const columnHelper = useMemo(
    () => createCubbyColumnHelper<EnrichmentTableRow>(),
    [],
  );
  const columns = useMemo(
    () =>
      createCubbyColumnCollection<EnrichmentTableRow>((add) => {
        add(
          createImageColumn(columnHelper, {
            imageRef: (row) => ({ entityKind: "ingredient", entityId: row.id }),
          }),
        );
        add(
          columnHelper.accessor("focusRank", {
            header: "Focus",
            enableSorting: true,
            meta: { mobile: { slot: "hidden" } },
          }),
        );
        add(
          createNameColumn(columnHelper, "ingredient", "name", {
            header: "Ingredient",
            className: "w-72",
            nameSuffix: (row) =>
              row.suggestion ? (
                <Badge
                  variant="secondary"
                  className={cn(
                    "max-w-32 truncate font-normal",
                    confidenceColor[row.suggestion.confidence],
                  )}
                  title={`AI: ${row.suggestion.food.foodInfo.description}`}
                >
                  AI {row.suggestion.confidence}
                </Badge>
              ) : null,
          }),
        );
        add(
          columnHelper.accessor((row) => row.coverage.tier, {
            id: "coverage",
            header: "Coverage",
            enableSorting: false,
            meta: {
              className: "w-48",
              mobile: { slot: "subtitle", priority: 10, label: "Coverage" },
            },
            cell: (info) => (
              <CoverageChips
                covered={info.row.original.coverage.covered}
                applicable={info.row.original.coverage.applicable}
              />
            ),
          }),
        );
        add(
          columnHelper.accessor("recommendedFix", {
            id: "recommendedFix",
            header: "Next",
            enableSorting: false,
            meta: {
              className: "w-64",
              mobile: {
                slot: "meta",
                priority: 20,
                label: "Next",
                interactive: true,
              },
            },
            cell: (info) => {
              const row = info.row.original;
              const candidate =
                row.mergeSuggestion ?? row.mergeCandidates[0] ?? null;
              const mergeTarget = candidate
                ? "targetId" in candidate
                  ? {
                      id: candidate.targetId,
                      name: candidate.targetName,
                    }
                  : { id: candidate.id, name: candidate.name }
                : null;
              return (
                <Row align="center" gap="xs" className="min-w-0">
                  <Badge variant="outline" className="shrink-0 font-normal">
                    {fixBadgeLabel(row)}
                  </Badge>
                  {mergeTarget ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 min-w-0 px-2"
                      title={`Merge with ${mergeTarget.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        requestMerge({
                          source: { id: row.id, name: row.name },
                          target: mergeTarget,
                        });
                      }}
                    >
                      <MergeIcon className="size-3" />
                      <span className="truncate">{mergeLabel}</span>
                    </Button>
                  ) : null}
                </Row>
              );
            },
          }),
        );
      }),
    [columnHelper, requestMerge],
  );

  const bulkActions = useMemo<BulkActionsConfig<EnrichmentTableRow>>(
    () => ({
      clearSelectionOnComplete: false,
      actions: [
        {
          id: "suggest-usda",
          label: "Suggest USDA",
          icon: <SparkleIcon className="size-3.5" />,
          preserveSelection: true,
          onExecute: async (selectedRows) => ({
            success: await handleSuggest(
              selectedRows.map((row) => row.original),
            ),
          }),
        },
        {
          id: "suggest-merges",
          label: "Suggest merges",
          icon: <SparkleIcon className="size-3.5" />,
          preserveSelection: true,
          onExecute: async (selectedRows) => ({
            success: await handleSuggestMerges(
              selectedRows.map((row) => row.original),
            ),
          }),
        },
        {
          id: "mark-no-usda",
          label: "Mark no-USDA",
          availability: (selectedRows) =>
            canMarkAllSelectedNoUsda(
              selectedRows.map((row) => ({
                hasProduct: row.original.product.length > 0,
                hasUsdaLink: hasUsdaLink(row.original),
              })),
            )
              ? { status: "available" }
              : {
                  status: "disabled",
                  reason:
                    "Every selected ingredient must have a product without a USDA link.",
                },
          onExecute: async (selectedRows) => {
            await markNoUsdaMutateAsync({
              ids: selectedRows.flatMap((row) =>
                row.original.product[0] ? [row.original.product[0].id] : [],
              ),
            });
            return { success: true };
          },
        },
      ],
    }),
    [handleSuggest, handleSuggestMerges, markNoUsdaMutateAsync],
  );

  const { workbench } = useClientEntityList<EnrichmentTableRow>({
    entity: "ingredient",
    data: tableRows,
    error,
    columns,
    bulkActions,
    onInspectRow: inspectRow,
    includeCatalogActions: false,
    tableStateOptions: ENRICHMENT_TABLE_STATE,
    initialColumnVisibility: {
      focusRank: false,
      createdAt: false,
      updatedAt: false,
    },
  });

  useEffect(() => {
    setSelectionRef.current = (ids) =>
      workbench.table.setRowSelection(
        Object.fromEntries(ids.map((id) => [id, true])),
      );
  }, [workbench.table]);

  const selectedRows = workbench.table
    .getFilteredSelectedRowModel()
    .rows.map((row) => row.original);
  const creatable = selectedRows.filter(
    (row) => row.product.length === 0 && suggestions[row.id],
  );
  const handleCreate = () => {
    if (creatable.length === 0) {
      toast.error("No selected rows have an AI suggestion yet. Suggest first.");
      return;
    }
    createOrderRef.current = creatable.map((row) => row.id);
    createMany.mutate(
      creatable.map((row) => {
        const packagePrice = suggestionPrices[row.id];
        const { eachPrice, mapping } = packagePrice
          ? buildPackagePrice(
              packagePrice.dollars,
              packagePrice.qty,
              packagePrice.unit,
            )
          : { eachPrice: null, mapping: null };
        return {
          name: row.name,
          brandId: null,
          barcode: null,
          expectedQuantity: null,
          ingredientId: row.id,
          fdc_id: suggestions[row.id]!.food.fdc_id,
          price: eachPrice,
          unitMappings: mapping ? [mapping] : [],
        };
      }),
    );
  };

  const tableEmptyState = (
    <EmptyState
      size="page"
      description={
        rows.length === 0
          ? "Every recipe ingredient is fully costable."
          : "Choose another workbench filter."
      }
    >
      {rows.length === 0 ? "Nothing to enrich" : "No matching ingredients"}
    </EmptyState>
  );

  const contextualStatus = error ? (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => void refetch()}
    >
      Try again
    </Button>
  ) : markNoUsda.progress ? (
    <Row align="center" gap="sm" className="min-w-48">
      <ProgressMeter
        variant="row"
        value={countedProgress({
          done: markNoUsda.progress.done,
          total: markNoUsda.progress.total,
          unit: "ingredients",
        })}
        label={`Marking ${markNoUsda.progress.done}/${markNoUsda.progress.total}`}
      />
    </Row>
  ) : null;

  return (
    <>
      <WorkbenchFilterToolbar
        filter={filter}
        counts={counts}
        cookbookOnlyCount={cookbookOnlyCount}
        hideCookbookOnly={hideCookbookOnly}
        view={view}
        onFilterChange={setFilter}
        onToggleCookbookOnly={() => setHideCookbookOnly((value) => !value)}
        onViewChange={setView}
      />

      {view === "review" && (
        <ReviewQueue rows={visible} onExit={() => setView("browse")} />
      )}

      {view === "browse" && (
        <>
          {suggestionCount > 0 && (
            <SuggestionReviewTray
              rows={rows}
              suggestions={suggestions}
              suggestionPrices={suggestionPrices}
              creatableCount={creatable.length}
              isPending={createMany.isPending}
              progress={createMany.progress}
              onCreate={handleCreate}
              onReject={rejectSuggestion}
              onPriceChange={setSuggestionPrice}
            />
          )}

          <div
            className={cn(
              "min-w-0",
              dockedInspector &&
                "xl:grid xl:grid-cols-[minmax(0,1fr)_var(--side-panel-width)]",
            )}
          >
            <ListWorkbench
              model={workbench}
              mode="embedded"
              ariaLabel="Ingredient enrichment workbench"
              contextualStatus={contextualStatus}
              emptyState={tableEmptyState}
              showColumnMenu
              onRowClick={onRowClick}
              onRowHover={onRowHover}
              onRowHoverEnd={onRowHoverEnd}
              currentRowId={preview?.rowKey}
              inspectorToggle={inspectorToggle}
              disableMobileDetailsHref
            />
            {dockedInspector ? (
              <aside className="hidden max-h-[60vh] overflow-y-auto border border-l-0 border-[var(--border)] bg-card xl:block">
                {dockedInspector}
              </aside>
            ) : null}
          </div>
          <PreviewSheet />

          <EntityMergeDialog
            entity="ingredient"
            rows={mergeConfirm ?? []}
            open={mergeConfirm != null}
            onOpenChange={(o) => {
              if (!o) setMergeConfirm(null);
            }}
            onConfirm={confirmMerge}
            isPending={mergeMutation.isPending}
          />
        </>
      )}
    </>
  );
}
