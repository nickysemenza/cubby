import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import type { productMergePreview } from "@cubby/schemas/recommendations";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { type ReactNode, useId, useMemo, useState } from "react";
import type { z } from "zod";

import {
  type ImpactPreviewOperations,
  MergeImpactPreview,
} from "~/entity/actions/entity-operation-impact-preview";
import {
  entityMetadataQueryOptions,
  fieldAttributeIcon,
} from "~/entity/metadata";
import type { MergeDisplayRow, MergeableConfig } from "~/entity/types";
import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { AttributeIcon } from "~/ui/domain/attribute-icon";
import { CheckIcon } from "~/ui/icons/check.gen";
import { Alert } from "~/ui/primitives/alert";
import { ActionChip, Badge } from "~/ui/primitives/badge";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";
import { Stack } from "~/ui/surfaces/stack";

import { mergeConfigFor } from "./entity-merge-config";

/** Display text comes from `mergeable.rowLabel`/`rowStat`, not a hardcoded
 * `name` field — a row shape like `PurchaseOut` (no `name`) works here too. */
type MergeRow = MergeDisplayRow;

/** Keeping the survivor's value changes nothing, so it carries no action. */
const MERGE_ACTION = {
  keep: { label: "Keep left", outcome: null },
  fill: { label: "Fill from right", outcome: "change" },
  combine: { label: "Merge both", outcome: "link" },
  dedupe: { label: "Merge unique", outcome: "link" },
} as const;

function MergeActionChip({ action }: { action: keyof typeof MERGE_ACTION }) {
  const { label, outcome } = MERGE_ACTION[action];
  return outcome ? (
    <ActionChip outcome={outcome}>{label}</ActionChip>
  ) : (
    <Badge variant="secondary">{label}</Badge>
  );
}

const isCopyFactory = (
  value: ReactNode | ((keeperLabel: ReactNode) => ReactNode),
): value is (keeperLabel: ReactNode) => ReactNode =>
  typeof value === "function";

const resolveCopyText = (
  value: ReactNode | ((keeperLabel: ReactNode) => ReactNode) | undefined,
  keeperLabel: ReactNode,
): ReactNode => (isCopyFactory(value) ? value(keeperLabel) : value);

/**
 * Shared merge-confirm dialog. The caller supplies a proposed group, and the
 * dialog deterministically starts with its first row as keeper; the picker is
 * still available when a person needs to choose a different survivor.
 *
 * Does NOT own the merge mutation — the caller fires its own via
 * `onConfirm(keepId, aliasIds)`. Real mutations remain the source of truth for
 * collision and workflow refusals.
 */
export function EntityMergeDialog<T extends MergeRow>({
  entity,
  open,
  onOpenChange,
  onConfirm,
  isPending,
  rows,
  keeper,
  initialAliasIds,
  impactPreviewOperations,
}: {
  entity: BrowserRoutedEntity;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Fires once, with the chosen keeper and the alias ids being merged into it. */
  onConfirm: (keepId: string, aliasIds: string[]) => void | Promise<void>;
  isPending: boolean;
  /** Ranked mode: the full set under consideration (>= 2). Ignored in fixed mode. */
  rows?: T[];
  /** Fixed mode: the anchor row that stays the keeper. Ignored in ranked mode. */
  keeper?: T;
  /** Fixed mode: aliases already chosen by a canonical roster selection. */
  initialAliasIds?: string[];
  /** Test-injectable seam for the per-loser impact preview's `connections` query. */
  impactPreviewOperations?: ImpactPreviewOperations;
}) {
  const config = mergeConfigFor(entity);
  if (!config) return null;

  if (config.keeperMode === "fixed") {
    if (!keeper) return null;
    return (
      <FixedMergeDialog
        config={config}
        keeper={keeper}
        initialAliasIds={initialAliasIds}
        open={open}
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
        isPending={isPending}
        impactPreviewOperations={impactPreviewOperations}
      />
    );
  }

  return (
    <RankedMergeDialog
      entity={entity}
      config={config}
      rows={rows ?? []}
      open={open}
      onOpenChange={onOpenChange}
      onConfirm={onConfirm}
      isPending={isPending}
      impactPreviewOperations={impactPreviewOperations}
    />
  );
}

function ProductMergeDecisions({
  data,
  query,
  isPending,
}: {
  data?: z.output<typeof productMergePreview>;
  query: {
    error: unknown;
    isFetching: boolean;
    refetch: () => Promise<unknown>;
  };
  isPending: boolean;
}) {
  const queryClient = useQueryClient();
  // Decisions name Product fields by label; their icons need its metadata.
  useQuery(entityMetadataQueryOptions("product"));
  const fieldLabel = (field: string) => (
    <span className="inline-flex min-w-0 items-center gap-1">
      <AttributeIcon
        name={fieldAttributeIcon(queryClient, "product", field) ?? "info"}
      />
      <span className="min-w-0 break-words">{field}</span>
    </span>
  );
  const visibleDecisions =
    data?.decisions.filter(
      (decision) =>
        decision.keeper !== "—" ||
        decision.incoming !== "—" ||
        decision.result !== "—",
    ) ?? [];
  return (
    <section aria-label="Product merge decisions" className="min-w-0 space-y-2">
      <h3 className="text-sm font-semibold">
        What the merged product will keep
      </h3>
      {isPending ? (
        <LoadingLine label="Calculating field decisions…" />
      ) : query.error ? (
        <QueryError query={query} title="product merge preview" />
      ) : (
        <>
          {data?.blockers.map((blocker) => (
            <Alert key={blocker} variant="destructive">
              {blocker}
            </Alert>
          ))}
          <Panel
            tone="default"
            flush
            data-testid="product-merge-mobile-decisions"
            className="divide-y divide-border md:hidden"
          >
            {visibleDecisions.map((decision) => (
              <div key={decision.field} className="space-y-1.5 p-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">
                    {fieldLabel(decision.field)}
                  </span>
                  <MergeActionChip action={decision.action} />
                </div>
                <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 gap-y-1 break-words">
                  <span className="text-muted-foreground">Keep</span>
                  <span>{decision.keeper}</span>
                  <span className="text-muted-foreground">Merge in</span>
                  <span>{decision.incoming}</span>
                  <span className="font-medium">Result</span>
                  <span className="font-medium">{decision.result}</span>
                </div>
              </div>
            ))}
          </Panel>
          <Panel
            tone="default"
            flush
            className="hidden overflow-x-auto md:block"
          >
            <StaticTable
              headClassName="sticky top-0 bg-card text-muted-foreground"
              className="w-full min-w-[42rem] table-fixed border-collapse text-left text-xs"
              rows={visibleDecisions}
              rowKey={(decision) => decision.field}
              rowClassName={() => "border-t border-border align-top"}
              columns={(col) => [
                col.text("Field", (decision) => fieldLabel(decision.field), {
                  rowHeader: true,
                  headProps: {
                    scope: "col",
                    className: "sticky left-0 z-10 w-24 bg-card p-2",
                  },
                  cellProps: () => ({
                    scope: "row",
                    className: "sticky left-0 bg-card p-2 font-medium",
                  }),
                }),
                col.text("Keep product", (decision) => decision.keeper, {
                  headProps: { scope: "col", className: "p-2" },
                  cellClassName: "p-2 break-words whitespace-normal",
                }),
                col.text("Merge in", (decision) => decision.incoming, {
                  headProps: { scope: "col", className: "p-2" },
                  cellClassName: "p-2 break-words whitespace-normal",
                }),
                {
                  id: "column-3",
                  header: "Action",
                  headProps: { scope: "col", className: "w-30 p-2" },
                  cellClassName: "p-2",
                  cell: (decision) => (
                    <MergeActionChip action={decision.action} />
                  ),
                },
                col.text("Result", (decision) => decision.result, {
                  headProps: { scope: "col", className: "p-2" },
                  cellClassName:
                    "p-2 font-medium break-words whitespace-normal",
                }),
              ]}
            />
          </Panel>
          <Description size="2xs">
            Only fields with a value are shown. Kept values win; empty fields
            are filled. Names become searchable aliases; images and tags are
            combined, with exact duplicates removed.
          </Description>
        </>
      )}
    </section>
  );
}

// The operation parses its input when the options are built, so an idle
// dialog (no keeper or no single alias yet) must not build them at all.
const useProductMergePreview = (
  active: boolean,
  keepId: string | null,
  aliasIds: readonly string[],
) => {
  const mergeId = aliasIds.length === 1 ? aliasIds[0] : undefined;
  const enabled = active && !!keepId && !!mergeId;
  // SAFETY: skipToken never runs the idle query, so it needs no operation
  // input; `never` keeps the enabled branch's typed data.
  const query = useQuery(
    enabled && keepId && mergeId
      ? product.mergePreview.queryOptions({ keepId, mergeId })
      : ({
          queryKey: ["product.mergePreview", "idle"],
          queryFn: skipToken,
        } as never),
  );
  return { enabled, query };
};

function RankedMergeDialog<T extends MergeRow>({
  entity,
  config,
  rows,
  open,
  onOpenChange,
  onConfirm,
  isPending,
  impactPreviewOperations,
}: {
  entity: BrowserRoutedEntity;
  config: MergeableConfig;
  rows: T[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (keepId: string, aliasIds: string[]) => void | Promise<void>;
  isPending: boolean;
  impactPreviewOperations?: ImpactPreviewOperations;
}) {
  const radioGroupName = useId();
  const [selectedKeepId, setSelectedKeepId] = useState<string | null>(null);
  const effectiveKeepId = rows.some((row) => row.id === selectedKeepId)
    ? selectedKeepId
    : (rows[0]?.id ?? null);
  const aliasIds = useMemo(
    () => rows.filter((row) => row.id !== effectiveKeepId).map((row) => row.id),
    [effectiveKeepId, rows],
  );
  const { enabled: productPreviewEnabled, query: productPreview } =
    useProductMergePreview(
      entity === "product" && open,
      effectiveKeepId,
      aliasIds,
    );

  return (
    <Overlay
      open={open}
      onOpenChange={onOpenChange}
      title={resolveCopyText(config.copy.title, null)}
      description={
        config.copy.description
          ? resolveCopyText(config.copy.description, null)
          : undefined
      }
      onCancel={() => onOpenChange(false)}
      primary={{
        disabled:
          !effectiveKeepId ||
          aliasIds.length === 0 ||
          (productPreviewEnabled &&
            (productPreview.isPending ||
              productPreview.isError ||
              !!productPreview.data?.blockers.length)),
        pending: isPending,
        pendingLabel: "Merging…",
        label: "Merge",
        onClick: () => {
          if (effectiveKeepId) return onConfirm(effectiveKeepId, aliasIds);
        },
      }}
      className={productPreviewEnabled ? "sm:max-w-5xl" : undefined}
    >
      <Stack>
        <fieldset>
          <legend className="mb-1 text-sm font-medium text-muted-foreground">
            Keep (target):
          </legend>
          <div className="flex flex-col gap-1">
            {rows.map((row) => {
              const selected = row.id === effectiveKeepId;
              return (
                <label
                  key={row.id}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded-control border px-2.5 py-1.5 text-left text-sm transition-colors has-focus-visible:ring-2 has-focus-visible:ring-ring",
                    selected
                      ? "border-ring bg-well text-foreground"
                      : "border-border bg-sheet text-foreground hover:bg-muted/50",
                  )}
                >
                  <input
                    type="radio"
                    name={radioGroupName}
                    checked={selected}
                    onChange={() => setSelectedKeepId(row.id)}
                    className="sr-only"
                  />
                  <CheckIcon
                    aria-hidden="true"
                    className={`size-4 shrink-0 ${selected ? "opacity-100" : "opacity-0"}`}
                  />
                  <span className="flex min-w-0 flex-1 flex-col items-start gap-1">
                    <span className="flex min-w-0 items-center gap-1 wrap-anywhere">
                      {config.rowLabel(row)}
                    </span>
                    {config.rowStat && (
                      <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                        {config.rowStat(row)}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
        {config.copy.caution && (
          <Description size="xs">{config.copy.caution}</Description>
        )}
      </Stack>
      {productPreviewEnabled && (
        <ProductMergeDecisions
          data={productPreview.data}
          query={productPreview}
          isPending={productPreview.isPending}
        />
      )}
      <MergeImpactPreview
        losers={rows
          .filter((row) => aliasIds.includes(row.id))
          .map((row) => ({ id: row.id, label: config.rowLabel(row) }))}
        operations={impactPreviewOperations}
      />
    </Overlay>
  );
}

/** "fixed" keeperMode: the record being viewed is always the survivor. */
function FixedMergeDialog<T extends MergeRow>({
  config,
  keeper,
  initialAliasIds,
  open,
  onOpenChange,
  onConfirm,
  isPending,
  impactPreviewOperations,
}: {
  config: MergeableConfig;
  keeper: T;
  initialAliasIds?: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (keepId: string, aliasIds: string[]) => void | Promise<void>;
  isPending: boolean;
  impactPreviewOperations?: ImpactPreviewOperations;
}) {
  const [selected, setSelected] = useState<string[]>(initialAliasIds ?? []);
  const candidatePlan = config.candidateQuery?.(keeper);
  const candidatesQuery = useQuery({
    queryKey: candidatePlan?.queryKey ?? ["merge-candidates", keeper.id],
    meta: candidatePlan?.meta,
    queryFn: async (context) => {
      if (!candidatePlan) {
        throw new Error("Merge configuration has no candidate plan");
      }
      return candidatePlan.execute(context.signal);
    },
    enabled: open && candidatePlan !== undefined,
  });
  const candidates = useMemo(
    () =>
      (candidatesQuery.data?.items ?? []).filter((row) => row.id !== keeper.id),
    [candidatesQuery.data, keeper.id],
  );
  const toggle = (id: string) =>
    setSelected((previous) =>
      previous.includes(id)
        ? previous.filter((value) => value !== id)
        : [...previous, id],
    );
  const keeperLabel = config.rowLabel(keeper);
  const handleOpenChange = (next: boolean) => {
    if (!next) setSelected([]);
    onOpenChange(next);
  };

  return (
    <Overlay
      open={open}
      onOpenChange={handleOpenChange}
      title={resolveCopyText(config.copy.title, keeperLabel)}
      description={
        config.copy.description
          ? resolveCopyText(config.copy.description, keeperLabel)
          : undefined
      }
      onCancel={() => handleOpenChange(false)}
      primary={{
        label: `Merge ${selected.length || ""}`.trim(),
        pending: isPending,
        pendingLabel: "Merging…",
        disabled: selected.length === 0,
        onClick: () => onConfirm(keeper.id, selected),
      }}
    >
      {candidatePlan && candidatesQuery.isPending ? (
        <LoadingLine label="Loading merge candidates…" />
      ) : candidatePlan && candidatesQuery.isError && !candidatesQuery.data ? (
        <QueryError query={candidatesQuery} title="Merge candidates" />
      ) : candidates.length === 0 ? (
        <EmptyState
          size="page"
          description={
            config.copy.emptyDescription ?? "No other rows are on file."
          }
        >
          {config.copy.emptyTitle ?? "Nothing to merge"}
        </EmptyState>
      ) : (
        <Stack gap="xs" className="max-h-64 overflow-y-auto">
          {candidates.map((candidate) => (
            <label
              key={candidate.id}
              className="flex min-w-0 cursor-pointer items-center gap-2 rounded-well border border-border px-2 py-1.5"
            >
              <Checkbox
                checked={selected.includes(candidate.id)}
                onCheckedChange={() => toggle(candidate.id)}
              />
              <span className="min-w-0 flex-1 text-sm wrap-anywhere">
                {config.rowLabel(candidate)}
              </span>
              {config.rowStat && (
                <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                  {config.rowStat(candidate)}
                </span>
              )}
            </label>
          ))}
        </Stack>
      )}
      {config.copy.caution && (
        <Description size="xs">{config.copy.caution}</Description>
      )}
      <MergeImpactPreview
        losers={candidates
          .filter((candidate) => selected.includes(candidate.id))
          .map((candidate) => ({
            id: candidate.id,
            label: config.rowLabel(candidate),
          }))}
        operations={impactPreviewOperations}
      />
    </Overlay>
  );
}
