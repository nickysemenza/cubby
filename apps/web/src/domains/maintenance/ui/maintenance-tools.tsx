import type { Amount } from "@cubby/schemas/codec";
import { CULL_PENDING_IMAGES_DEFAULT_HOURS } from "@cubby/schemas/image";
import type {
  ClassifyImageProvenanceOut,
  SearchRebuildResult,
} from "@cubby/schemas/maintenance";
import type { MaintenanceCounts } from "@cubby/schemas/problems";
import { DRY_RUN_RECOMPUTE_DEFAULT_PAGE_SIZE } from "@cubby/schemas/recipe";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryOptions,
} from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { imageUpload } from "~/integrations/tanstack-query/generated/domains/imageUpload.gen";
import { maintenance } from "~/integrations/tanstack-query/generated/domains/maintenance.gen";
import { problems } from "~/integrations/tanstack-query/generated/domains/problems.gen";
import { problemsStreams } from "~/integrations/tanstack-query/generated/domains/problemsStreams.gen";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { recipeStreams } from "~/integrations/tanstack-query/generated/domains/recipeStreams.gen";
import { formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { tryFormatAmount } from "~/ui/primitives/format-amount";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { BackfillButton, type BackfillButtonProps } from "./backfill-button";
import { BACKFILL } from "./backfill-registry";
import { PendingButton } from "./pending-button";
import { openSearchIndexRepairStream } from "./search-streams";

/** Comparisons span the row below its description, never the narrow action slot. */
function MaintenanceRow({
  label,
  description,
  showCount = false,
  count,
  approximate = false,
  action,
  actionPlacement = "inline",
}: {
  label: string;
  description: string;
  showCount?: boolean;
  count?: number;
  /** External lookups attempt a candidate set rather than guaranteeing every change. */
  approximate?: boolean;
  action: ReactNode;
  actionPlacement?: "inline" | "below";
}) {
  const controls = (
    <Row align="center" gap="sm" className="max-w-full min-w-0 max-md:w-full">
      {showCount ? (
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          {count == null
            ? "—"
            : approximate
              ? `up to ${formatCount(count)}`
              : `${formatCount(count)} to do`}
        </span>
      ) : null}
      {action}
    </Row>
  );
  return (
    <fieldset className="grid min-w-0 gap-2 py-3" aria-label={label}>
      <Row align="start" justify="between" gap="md" className="max-md:flex-col">
        <Stack gap="tight">
          <span className="text-sm font-medium">{label}</span>
          <Description size="xs" className="max-w-prose">
            {description}
          </Description>
        </Stack>
        {actionPlacement === "inline" ? controls : null}
      </Row>
      {actionPlacement === "below" ? (
        <div className="min-w-0">{action}</div>
      ) : null}
    </fieldset>
  );
}

// Shared layout for a Maintenance action whose "N affected" figure is too
// expensive for an always-on count, so it's fetched on demand: an optional
// summary, a "Dry run" button that triggers it, and the streaming "fix all"
// button. Each action component owns its own typed dry-run query and backfill,
// then feeds the resolved pieces into the shared row.
function MaintenanceDryRunRow({
  summary,
  onDryRun,
  dryRunPending,
  backfill,
}: {
  summary: ReactNode;
  onDryRun: () => void;
  dryRunPending: boolean;
  backfill: ReactNode;
}) {
  return (
    <Row align="center" gap="sm" wrap>
      {summary && (
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          {summary}
        </span>
      )}
      <Button
        variant="outline"
        size="sm"
        onClick={onDryRun}
        disabled={dryRunPending}
      >
        {dryRunPending ? "Checking…" : "Preview"}
      </Button>
      {backfill}
    </Row>
  );
}

// Recompute's accurate "would change" needs a full compute+diff (~as costly as
// recomputing), so it's an on-demand preview rather than an always-on count.
// The force-recompute button stays — it's the only path that catches
// logic-change drift the stale flag misses. It publishes bounded queue tasks
// rather than holding one request open for the full CPU-heavy pass.
export function RecomputeAction({
  operations = {
    dryRunRecomputeTotals: recipe.dryRunRecomputeTotals.queryOptions,
  },
}: {
  operations?: {
    dryRunRecomputeTotals: typeof recipe.dryRunRecomputeTotals.queryOptions;
  };
} = {}) {
  const queryClient = useQueryClient();
  const abortRef = useRef<AbortController | null>(null);
  const [dryRunPending, setDryRunPending] = useState(false);
  const [dryRunError, setDryRunError] = useState<unknown>(null);
  const [dryRunProgress, setDryRunProgress] = useState<{
    scanned: number;
    wouldChange: number;
    total: number;
    done: boolean;
  } | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const runDryRun = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setDryRunPending(true);
    setDryRunError(null);
    setDryRunProgress(null);
    try {
      let cursor: string | undefined;
      let scanned = 0;
      let wouldChange = 0;
      let total = 0;
      do {
        const page = await queryClient.fetchQuery({
          ...operations.dryRunRecomputeTotals({
            cursor,
            pageSize: DRY_RUN_RECOMPUTE_DEFAULT_PAGE_SIZE,
          }),
          staleTime: 0,
        });
        if (controller.signal.aborted) return;
        scanned += page.scanned;
        wouldChange += page.wouldChange;
        total = page.total;
        cursor = page.nextCursor ?? undefined;
        setDryRunProgress({ scanned, wouldChange, total, done: !cursor });
      } while (cursor);
    } catch (error) {
      if (!controller.signal.aborted) setDryRunError(error);
    } finally {
      if (!controller.signal.aborted) setDryRunPending(false);
    }
  }, [operations, queryClient]);

  // Cheap always-on count of recipes whose totals are stale — shares
  // MaintenanceTools' cached query, so no extra round-trip.
  const { data: counts } = useQuery(
    problems.getMaintenanceCounts.queryOptions(),
  );
  const summary = dryRunProgress
    ? dryRunProgress.done
      ? `${formatCount(dryRunProgress.wouldChange)} of ${formatCount(dryRunProgress.total)} would change`
      : `Checking ${formatCount(dryRunProgress.scanned)} of ${formatCount(dryRunProgress.total)}… (${formatCount(dryRunProgress.wouldChange)} would change)`
    : counts && counts.staleRecipeTotals > 0
      ? `${countLabel(counts.staleRecipeTotals, "recipe", { formatted: true })} pending recompute`
      : null;
  return (
    <Stack gap="sm">
      <MaintenanceDryRunRow
        summary={summary}
        onDryRun={() => void runDryRun()}
        dryRunPending={dryRunPending}
        backfill={
          <BackfillButton<{ enqueued: number; total: number }>
            run={(signal) =>
              recipeStreams.recomputeAllDurable.open(undefined, { signal })
            }
            invalidateTags={ripple.recipe}
            idleLabel="Run"
            pendingLabel="Publishing…"
            toastResult={(r) => ({
              tone: r.enqueued > 0 ? "success" : "info",
              message:
                r.enqueued > 0
                  ? `Published ${countLabel(r.enqueued, "recipe")} for recompute; they run in the background.`
                  : "Nothing to recompute.",
            })}
          />
        }
      />
      {dryRunError ? (
        <InlineLoadFailure
          title="Recipe totals preview"
          error={dryRunError}
          live="alert"
          onRetry={() => void runDryRun()}
        />
      ) : null}
    </Stack>
  );
}

function RecomputeStaleAction() {
  return (
    <BackfillButton<{ enqueued: number; total: number }>
      run={(signal) =>
        recipeStreams.recomputeStaleDurable.open(undefined, { signal })
      }
      invalidateTags={ripple.recipeList}
      idleLabel="Run"
      pendingLabel="Publishing…"
      toastResult={(r) => ({
        tone: r.enqueued > 0 ? "success" : "info",
        message:
          r.enqueued > 0
            ? `Queued ${countLabel(r.enqueued, "recipe")} for recompute.`
            : "No stale recipe totals.",
      })}
    />
  );
}

function CullPendingImagesAction() {
  const cull = useActionMutation({
    mutationFn: imageUpload.cullPendingImages.mutationOptions,
    success: (r) =>
      r.count
        ? `Culled ${countLabel(r.count, "pending image")}`
        : "No abandoned uploads.",
  });
  return (
    <PendingButton
      onClick={() =>
        cull.mutate({ olderThanHours: CULL_PENDING_IMAGES_DEFAULT_HOURS })
      }
      isPending={cull.isPending}
      idleLabel="Run"
      pendingLabel="Culling…"
    />
  );
}

function reparsePreviewCell(
  name: string,
  amounts: readonly Amount[],
  modifier: string | null,
) {
  return (
    <span>
      {name} · {amounts.map(tryFormatAmount).join(", ")}
      {modifier ? ` · ${modifier}` : ""}
    </span>
  );
}

function PreviewApplyAction<
  TPreview extends { sample: readonly unknown[] },
  TResult,
  TQueryKey extends readonly unknown[],
>({
  queryOptions,
  summary,
  canApply,
  run,
  invalidateTags,
  idleLabel,
  pendingLabel,
  toastResult,
  previewTitle,
  previewNote,
  rowKey,
  columns,
}: {
  queryOptions: UseQueryOptions<TPreview, Error, TPreview, TQueryKey>;
  summary: (data: TPreview) => string;
  canApply: (data: TPreview) => boolean;
  run: BackfillButtonProps<TResult>["run"];
  invalidateTags: BackfillButtonProps<TResult>["invalidateTags"];
  idleLabel: string;
  pendingLabel: string;
  toastResult: BackfillButtonProps<TResult>["toastResult"];
  previewTitle: string;
  previewNote: (data: TPreview) => string;
  rowKey: (row: TPreview["sample"][number]) => string;
  columns: Parameters<
    typeof StaticTable<TPreview["sample"][number]>
  >[0]["columns"];
}) {
  const [previewed, setPreviewed] = useState(false);
  const dryRun = useQuery({
    ...queryOptions,
    enabled: false,
  });
  const runPreview = () => {
    setPreviewed(false);
    void dryRun.refetch().then((result) => setPreviewed(result.isSuccess));
  };
  return (
    <Stack gap="sm">
      <MaintenanceDryRunRow
        summary={dryRun.data ? summary(dryRun.data) : null}
        onDryRun={runPreview}
        dryRunPending={dryRun.isFetching}
        backfill={
          <BackfillButton<TResult>
            disabled={
              !previewed ||
              dryRun.isFetching ||
              !dryRun.data ||
              !canApply(dryRun.data)
            }
            run={(signal) => {
              setPreviewed(false);
              return run(signal);
            }}
            invalidateTags={invalidateTags}
            foreground
            idleLabel={idleLabel}
            pendingLabel={pendingLabel}
            toastResult={toastResult}
          />
        }
      />
      {dryRun.error ? (
        <InlineLoadFailure
          title={previewTitle}
          error={dryRun.error}
          live="alert"
          onRetry={runPreview}
        />
      ) : null}
      {previewed && dryRun.data ? (
        <Stack gap="sm">
          <p className="max-w-prose text-xs text-muted-foreground">
            {previewNote(dryRun.data)}
          </p>
          <StaticTable
            rows={dryRun.data.sample}
            rowKey={rowKey}
            columns={columns}
            emptyMessage="No changes would be made."
          />
        </Stack>
      ) : null}
    </Stack>
  );
}

// Re-parse imported recipe lines with the current parser (the WASM sweep that
// used to run on every Problems-page load). Dry run counts the drifted lines;
// "Re-parse all" applies + recomputes affected totals.
function ReparseAction() {
  return (
    <PreviewApplyAction
      queryOptions={problems.dryRunReparse.queryOptions()}
      summary={(data) =>
        `${formatCount(data.wouldChange)} of ${formatCount(data.total)} would change`
      }
      canApply={(data) => data.wouldChange > 0}
      run={(signal) => problemsStreams.reparseStale.open(undefined, { signal })}
      invalidateTags={ripple.recipe}
      idleLabel="Apply reparse repair"
      pendingLabel="Re-parsing…"
      toastResult={(r: { updated: number; recipesAffected: number }) => ({
        tone: r.updated > 0 ? "success" : "info",
        message:
          r.updated > 0
            ? `Re-parsed ${countLabel(r.updated, "line")} across ${countLabel(r.recipesAffected, "recipe")}.`
            : "Nothing to re-parse.",
      })}
      previewTitle="Recipe reparse preview"
      previewNote={(data) =>
        `Showing ${formatCount(data.sample.length)} of ${formatCount(data.wouldChange)} changed lines. This repair can overwrite manual amounts, modifiers and ingredient choices. The server checks current eligibility again when applying; this preview does not lock the records.`
      }
      rowKey={(line) => line.recipeSectionIngredientId}
      columns={(col) => [
        col.text("Recipe / original line", (line) => (
          <Stack gap="tight">
            <EntityRefLink entity="recipe" id={line.recipeId} />
            <span>{line.rawLine}</span>
          </Stack>
        )),
        {
          id: "current",
          header: "Current",
          cell: (line) =>
            reparsePreviewCell(
              line.storedName,
              line.storedAmounts,
              line.storedModifier,
            ),
        },
        {
          id: "proposed",
          header: "Proposed",
          cell: (line) =>
            reparsePreviewCell(
              line.parsedName,
              line.parsedAmounts,
              line.parsedModifier,
            ),
        },
      ]}
    />
  );
}

// Strip aliases that no recipe line matches (or that duplicate the name) from
// every ingredient at once — the other WASM sweep, also re-homed here. Dry run
// counts what would be pruned; "Prune all" applies it.
function PruneAliasesAction() {
  return (
    <PreviewApplyAction
      queryOptions={problems.dryRunPruneAliases.queryOptions()}
      summary={(data) =>
        `${countLabel(data.wouldPrune, "alias")} across ${countLabel(data.ingredients, "ingredient")}`
      }
      canApply={(data) => data.wouldPrune > 0}
      run={(signal) =>
        problemsStreams.pruneAllUnusedAliases.open(undefined, { signal })
      }
      invalidateTags={ripple.ingredient}
      idleLabel="Apply alias pruning"
      pendingLabel="Pruning…"
      toastResult={(r: { pruned: number }) => ({
        tone: r.pruned > 0 ? "success" : "info",
        message:
          r.pruned > 0
            ? `Pruned ${countLabel(r.pruned, "alias")}.`
            : "No unused aliases to prune.",
      })}
      previewTitle="Alias pruning preview"
      previewNote={(data) =>
        `Showing ${formatCount(data.sample.length)} of ${formatCount(data.ingredients)} affected Ingredients. Applying removes all eligible unused aliases, including aliases outside this sample. Cubby checks eligibility again when applying.`
      }
      rowKey={(item) => item.id}
      columns={(col) => [
        col.text("Ingredient", (item) => (
          <EntityRefLink entity="ingredient" id={item.id} />
        )),
        col.text("Current aliases", (item) => item.aliases.join(", ")),
        col.text("Remove", (item) => item.unusedAliases.join(", ")),
      ]}
    />
  );
}

function RepairIndexAction() {
  return (
    <BackfillButton<SearchRebuildResult>
      run={openSearchIndexRepairStream}
      invalidateTags={ripple.search}
      idleLabel="Run"
      pendingLabel="Repairing…"
      toastResult={(r) => ({
        tone: r.failedPages ? "info" : "success",
        message: `Rebuild finished: ${countLabel(r.processedRecords, "record computation")}, ${countLabel(r.failedPages, "failed page")}.`,
      })}
    />
  );
}

// Decision classification for weak image-source evidence; Preview runs the
// same frozen candidate roster without publishing results.
export function ImageProvenanceAction({
  operations = {
    classifyImageProvenance:
      maintenance.classifyImageProvenance.mutationOptions,
  },
}: {
  operations?: {
    classifyImageProvenance: typeof maintenance.classifyImageProvenance.mutationOptions;
  };
}) {
  const [previewCursor, setPreviewCursor] = useState<string | undefined>();
  const [applyCursor, setApplyCursor] = useState<string | undefined>();
  const classify = useMutation(operations.classifyImageProvenance());
  const result = classify.data;
  return (
    <Stack gap="sm">
      <MaintenanceDryRunRow
        summary={result ? <ProvenanceSummary result={result} /> : null}
        onDryRun={() =>
          classify.mutate(
            {
              dryRun: true,
              batchSize: 25,
              maxBatches: 1,
              afterId: previewCursor,
            },
            {
              onSuccess: (page) =>
                setPreviewCursor(page.nextCursor ?? undefined),
            },
          )
        }
        dryRunPending={classify.isPending}
        backfill={
          <Button
            size="sm"
            disabled={classify.isPending}
            onClick={() =>
              classify.mutate(
                {
                  dryRun: false,
                  batchSize: 25,
                  maxBatches: 20,
                  afterId: applyCursor,
                },
                {
                  onSuccess: (page) =>
                    setApplyCursor(page.nextCursor ?? undefined),
                },
              )
            }
          >
            {applyCursor ? "Continue" : "Apply"}
          </Button>
        }
      />
      {classify.error ? (
        <ActionFailureNotice
          title="Couldn't classify image provenance"
          error={classify.error}
        />
      ) : null}
    </Stack>
  );
}

const BATCH_STOPPED_LABEL = {
  complete: "no more candidates",
  limit: "batch limit reached — more may remain",
  no_progress: "the last batch made no progress",
} satisfies Record<ClassifyImageProvenanceOut["stopped"], string>;

function ProvenanceSummary({ result }: { result: ClassifyImageProvenanceOut }) {
  const detail = [
    BATCH_STOPPED_LABEL[result.stopped],
    result.capturedAtSeeded > 0 &&
      `seeded capture date on ${countLabel(result.capturedAtSeeded, "image", { formatted: true })}`,
    result.unresolved > 0 &&
      `${formatCount(result.unresolved)} remain unresolved`,
  ].filter(Boolean);
  return (
    <span title={detail.join(" · ")}>
      {result.dryRun ? "would classify" : "classified"}{" "}
      {formatCount(result.classified)} of {formatCount(result.scanned)} ·{" "}
      {formatCount(result.remaining)} unknown
    </span>
  );
}

// One-off tools, grouped by what they rebuild. Declared as data (each row's
// typed action lives in `action`); the card maps groups then rows. Rows share
// one grammar — plain description, an always-on count only where it is cheap,
// one primary action, a Preview only where a dry run exists.
type MaintenanceTool = {
  label: string;
  description: string;
  // Always-on affected count; omitted for tools whose accurate count is
  // expensive (recompute uses an on-demand preview instead).
  count?: (c: MaintenanceCounts) => number;
  // Count is a candidate set the action only attempts (external lookup/API may
  // not change every one) → shown as "up to N" rather than "N affected".
  approximate?: boolean;
  action: ReactNode;
  actionPlacement?: "inline" | "below";
};

const MAINTENANCE_GROUPS: { group: string; tools: MaintenanceTool[] }[] = [
  {
    group: "Search",
    tools: [
      {
        label: "Repair index",
        description:
          "Compare the search index with every live record: retire documents whose record is gone, rebuild missing or stale ones, and refresh their embeddings in the background. The repair continues if you leave this page.",
        action: <RepairIndexAction />,
      },
    ],
  },
  {
    group: "Recipes",
    tools: [
      {
        label: "Recompute stale totals",
        description:
          "Rebuild the cost, calorie, and macro rollup of recipes marked stale.",
        count: (c) => c.staleRecipeTotals,
        action: <RecomputeStaleAction />,
      },
      {
        label: "Recompute all totals",
        description:
          "Rebuild every recipe's cost, calorie, and macro rollup — even ones not marked stale — for when the costing logic itself changed.",
        action: <RecomputeAction />,
      },
      {
        label: "Re-parse lines",
        description:
          "Re-run the ingredient parser over each recipe line as it was originally written. Overwrites manual edits to those lines, so preview first.",
        action: <ReparseAction />,
        actionPlacement: "below",
      },
      {
        label: "Prune unused aliases",
        description:
          "Remove ingredient aliases that no recipe line matches or that duplicate the ingredient's name. The ingredients themselves stay.",
        action: <PruneAliasesAction />,
        actionPlacement: "below",
      },
    ],
  },
  {
    group: "Images",
    tools: [
      {
        label: "Cull abandoned uploads",
        description: `Remove pending images whose upload never finished after ${CULL_PENDING_IMAGES_DEFAULT_HOURS} hours.`,
        count: (c) => c.cullablePendingImages,
        action: <CullPendingImagesAction />,
      },
      {
        label: "Classify provenance",
        description:
          "Review still-unknown image sources using bounded evidence and seed a missing capture date from on-device photo analysis. Preview first — Apply writes only high-confidence classifications.",
        action: <ImageProvenanceAction />,
      },
    ],
  },
  {
    group: "Products",
    tools: [
      {
        label: "Fetch UPC images",
        description:
          "Pull product images from the UPC database for products missing one.",
        count: (c) => c.productsWithNoImages,
        // A UPC lookup can return no image, so not every candidate gets one.
        approximate: true,
        action: <BackfillButton {...BACKFILL.fetchUpcImages} />,
      },
    ],
  },
];

/** Settings tools for repairs outside the routine maintenance pass. */
export function MaintenanceTools() {
  // Always-on "N to do" figures — one cheap DB query (no USDA/UPC network).
  const { data: counts } = useQuery(
    problems.getMaintenanceCounts.queryOptions(),
  );

  return (
    <Stack gap="lg">
      {MAINTENANCE_GROUPS.map(({ group, tools }) => (
        <Section key={group} headingAs="h3" title={group} compact>
          <div className="divide-y divide-border/60">
            {tools.map((t) => (
              <MaintenanceRow
                key={t.label}
                label={t.label}
                description={t.description}
                showCount={!!t.count}
                count={t.count && counts ? t.count(counts) : undefined}
                approximate={t.approximate}
                action={t.action}
                actionPlacement={t.actionPlacement}
              />
            ))}
          </div>
        </Section>
      ))}
    </Stack>
  );
}
