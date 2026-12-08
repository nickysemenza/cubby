import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { CookbookShortcode } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowClockwise";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";

import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { useBulkStream } from "~/entity/hooks/use-bulk-stream";
import { IngredientUsagePanel } from "~/features/ingredient/ingredient-usage-panel";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { recipeStreams } from "~/integrations/tanstack-query/generated/domains/recipeStreams.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ProgressMeter, countedProgress } from "~/ui/primitives/progress-meter";
import { Spinner } from "~/ui/primitives/spinner";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

/**
 * A book stored in the retired extraction format. Nothing reads it any
 * more: re-importing from source, the run report and sub-recipe links all
 * refuse it. The recipes already imported still work — only the source
 * behind them is unreadable — so this is a notice pointing at the one action
 * that fixes it, not an error.
 */
function ReextractNotice() {
  return (
    <Panel tone="warning" render={<Row align="center" gap="sm" />}>
      <WarningIcon className="size-4 shrink-0 text-warning" />
      <Description as="span" size="xs" className="text-warning-ink">
        Extracted with a retired format — re-extract from the EPUB to restore
        the source, its run report, and sub-recipe links.
      </Description>
      <Link
        to="/recipes/import"
        className="text-xs font-medium text-primary hover:underline"
      >
        Go to import
      </Link>
    </Panel>
  );
}

/**
 * What the book contains: its ingredient usage, and the stored extraction
 * tree behind a disclosure (mounted only when opened — the run report ships
 * the whole book tree with it). A retired-format book has no readable tree.
 */
export const CookbookContents: DetailSlotComponent<"cookbook"> = ({
  record: cookbook,
}) => {
  const effectiveCookbookNeedsReextract = fieldValueOf(
    cookbook.fields.needsReextract,
  );

  return (
    <Stack gap="md">
      <IngredientUsagePanel cookbookId={cookbook.id} />
      {!effectiveCookbookNeedsReextract && (
        <Disclosure summary="Extraction report">
          <EntityReportSlot
            slot="cookbook.extraction-report"
            id={cookbook.id}
          />
        </Disclosure>
      )}
    </Stack>
  );
};

/**
 * Re-derive recipes from the stored extraction (no AI) and selectively
 * import the ones the source holds that the book does not yet.
 */
export const CookbookActions: DetailSlotComponent<"cookbook"> = ({
  record: cookbook,
}) => {
  const effectiveCookbookSourceRecipeCount = fieldValueOf(
    cookbook.fields.sourceRecipeCount,
  );
  const effectiveCookbookRecipeCount = fieldValueOf(
    cookbook.fields.recipeCount,
  );

  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const reprocess = useBulkStream<
    never,
    { reprocessed: number; importableExtras: string[] }
  >();
  const notImported = Math.max(
    (effectiveCookbookSourceRecipeCount ?? 0) -
      (effectiveCookbookRecipeCount ?? 0),
    0,
  );
  const runReprocess = (id: CookbookShortcode) =>
    reprocess.start(
      (signal) =>
        recipeStreams.reprocessCookbook.open({ cookbookId: id }, { signal }),
      {
        successToast: ({ reprocessed, importableExtras }) => {
          const extra =
            importableExtras.length > 0
              ? ` (${importableExtras.length} more in the source not yet imported)`
              : "";
          return `Reprocessed ${countLabel(reprocessed, "recipe")} from ${cookbook.name}${extra}`;
        },
        onDone: () => {
          void invalidateOperationTags(queryClient, ripple.recipeList);
        },
      },
    );
  return (
    <Stack gap="sm">
      <DetailAction>
        <Row gap="sm" wrap>
          {notImported > 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                navigate({
                  to: "/recipes/import",
                  search: { from: cookbook.id },
                })
              }
              title="Selectively import recipes from this cookbook's source (no AI)"
            >
              <PlusIcon />
              Add from source ({notImported})
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void runReprocess(cookbook.id)}
            disabled={reprocess.running}
            title="Re-derive recipes from the stored extraction (no AI)"
          >
            {reprocess.running ? <Spinner /> : <ArrowClockwiseIcon />}
            Reprocess
          </Button>
        </Row>
      </DetailAction>
      {reprocess.running && (
        <ProgressMeter
          value={countedProgress({
            done: reprocess.progress?.done ?? 0,
            total: reprocess.progress?.total ?? null,
            unit: "recipes",
          })}
          label={
            reprocess.progress
              ? `Reprocessing ${reprocess.progress.done} of ${reprocess.progress.total}`
              : "Reprocessing…"
          }
        />
      )}
    </Stack>
  );
};

export const CookbookImportProgress: DetailSlotComponent<"cookbook"> = ({
  record: cookbook,
}) => {
  const effectiveCookbookNeedsReextract = fieldValueOf(
    cookbook.fields.needsReextract,
  );
  const effectiveCookbookRecipeCount = fieldValueOf(
    cookbook.fields.recipeCount,
  );
  const effectiveCookbookSourceRecipeCount = fieldValueOf(
    cookbook.fields.sourceRecipeCount,
  );
  return (
    <Stack gap="sm">
      {effectiveCookbookNeedsReextract && <ReextractNotice />}
      <DetailAction>
        <CookbookActions record={cookbook} />
      </DetailAction>
      <Description size="xs">
        {effectiveCookbookRecipeCount} of {effectiveCookbookSourceRecipeCount}{" "}
        source recipes imported.
      </Description>
    </Stack>
  );
};
