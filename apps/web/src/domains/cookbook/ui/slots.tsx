import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { CookbookShortcode } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { IngredientUsageList } from "~/domains/ingredient/ui/ingredient-usage-panel";
import { DetailAction } from "~/entity/entity-detail/detail-action-bar";
import type {
  DetailHeaderAction,
  DetailSlotComponent,
} from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { useBulkStream } from "~/entity/hooks/use-bulk-stream";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { recipeStreams } from "~/integrations/tanstack-query/generated/domains/recipeStreams.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatCount } from "~/lib/number-format";
import { AddIcon } from "~/ui/icons/add.gen";
import { RefreshIcon } from "~/ui/icons/refresh.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { ProgressMeter, countedProgress } from "~/ui/primitives/progress-meter";
import { Spinner } from "~/ui/primitives/spinner";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

/** The ingredients the book's recipes use, most used first. */
export const CookbookContents: DetailSlotComponent<"cookbook"> = ({
  record: cookbook,
  place,
}) => <IngredientUsageList cookbookId={cookbook.id} place={place} />;

/**
 * Re-derive recipes from the stored extraction (no AI) and selectively
 * import the ones the source holds that the book does not yet.
 */
export const CookbookActions: DetailHeaderAction<"cookbook"> = ({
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
            <LazyTooltip content="Selectively import recipes from this cookbook's source (no AI)">
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  navigate({
                    to: "/recipes/import",
                    search: { from: cookbook.id },
                  })
                }
              >
                <AddIcon aria-hidden />
                Add from source ({formatCount(notImported)})
              </Button>
            </LazyTooltip>
          )}
          <LazyTooltip content="Re-derive recipes from the stored extraction (no AI)">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void runReprocess(cookbook.id)}
              disabled={reprocess.running}
            >
              {reprocess.running ? <Spinner /> : <RefreshIcon aria-hidden />}
              Reprocess
            </Button>
          </LazyTooltip>
        </Row>
      </DetailAction>
      {reprocess.running && (
        <output className="block">
          <ProgressMeter
            value={countedProgress({
              done: reprocess.progress?.done ?? 0,
              total: reprocess.progress?.total ?? null,
              unit: "recipes",
            })}
            label={
              reprocess.progress
                ? `Reprocessing ${formatCount(reprocess.progress.done)} of ${formatCount(reprocess.progress.total)}`
                : "Reprocessing…"
            }
          />
        </output>
      )}
    </Stack>
  );
};

/**
 * How much of the book's source became recipes. The recipes still missing are
 * listed on request, because that read opens the whole stored book. A book in
 * the retired extraction format has no readable source: its recipes still
 * work, and re-extracting it is the one way to get the rest.
 */
export const CookbookImportProgress: DetailSlotComponent<"cookbook"> = ({
  record: cookbook,
}) => {
  const [listing, setListing] = useState(false);
  if (fieldValueOf(cookbook.fields.needsReextract))
    return (
      <Alert variant="warning">
        <WarningIcon aria-hidden />
        <AlertTitle>Source can’t be read</AlertTitle>
        <AlertDescription>
          This book was extracted in a retired format. Extract the EPUB again to
          restore its source, its report and its sub-recipe links.{" "}
          <Link
            to="/recipes/import"
            className="text-link underline underline-offset-4"
          >
            Go to import
          </Link>
        </AlertDescription>
      </Alert>
    );
  if (listing)
    return (
      <EntityReportSlot
        slot="cookbook.import-progress"
        id={cookbook.id}
        nested
      />
    );
  const imported = fieldValueOf(cookbook.fields.recipeCount) ?? 0;
  const source = fieldValueOf(cookbook.fields.sourceRecipeCount) ?? 0;
  return (
    <Stack gap="xs" className="items-start">
      <span className="text-sm">
        {formatCount(imported)} of {countLabel(source, "source recipe")}{" "}
        imported
      </span>
      {imported < source ? (
        <Button
          variant="link"
          size="xs"
          className="px-0 text-xs"
          onClick={() => setListing(true)}
        >
          Show what’s missing
        </Button>
      ) : null}
    </Stack>
  );
};
