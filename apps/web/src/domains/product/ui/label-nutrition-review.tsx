import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { imageShortcode } from "@cubby/schemas/identifiers";
import { type ProductLabelNutrition } from "@cubby/schemas/nutrition";
import {
  TIER1_NUTRIENTS,
  isNutrientKey,
  type NutrientKey,
} from "@cubby/schemas/usda-food";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { ShortcodeProse } from "~/entity/prose/shortcode-prose";
import { imageProcessing } from "~/integrations/tanstack-query/generated/domains/imageProcessing.gen";
import { StaticTable } from "~/ui/data-ink/table/static-table";
import { Image } from "~/ui/domain/image";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Stack } from "~/ui/surfaces/stack";

const formatLabelValue = (
  nutrition: ProductLabelNutrition,
  key: NutrientKey,
) => {
  const unit = TIER1_NUTRIENTS[key].unit.toLowerCase();
  const measured = nutrition.nutrients[key];
  if (measured !== undefined) return `${measured} ${unit}`;
  return nutrition.inferredZeroNutrients?.includes(key)
    ? `0 ${unit} (inferred)`
    : "Unknown";
};

/** Current cloud evidence is a proposal until the normal Product editor explicitly saves it. */
export function LabelNutritionReview({
  product,
  label,
}: {
  product: DetailRecordOf<"product">;
  label: DetailRecordOf<"product">["labelImages"][number];
}) {
  const [open, setOpen] = useState(false);
  const id = imageShortcode.parse(label.id);
  const status = useQuery(imageProcessing.status.queryOptions({ id }));
  const analysis = status.data?.analyses.find((entry) => entry.preferred);
  const proposal = useMemo(() => {
    if (!analysis?.result.nutritionFacts) return null;
    return {
      ...analysis.result.nutritionFacts,
      source: `Package label ${id} · analysis ${analysis.createdAt}`,
    } satisfies ProductLabelNutrition;
  }, [analysis, id]);
  const current = product.labelNutrition;
  const original =
    fieldValueOf(label.fields.representations)?.original ??
    fieldValueOf(label.fields.url);
  if (status.error) return <InlineLoadFailure error={status.error} />;
  if (!proposal || current?.source === proposal.source) return null;
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => setOpen(true)}
      >
        Review detected nutrition
      </Button>
      <EntityEditDialog<"product">
        open={open}
        onOpenChange={setOpen}
        request={{
          entity: "product",
          operation: "update",
          intent: "full",
          record: product,
          seed: { labelNutrition: proposal },
        }}
        evidence={
          <Stack gap="md">
            <Description>
              Review the printed values against the source photo. Saving
              replaces the package label nutrition on this Product.
            </Description>
            {original ? (
              <a href={original} target="_blank" rel="noreferrer">
                <Image
                  src={original}
                  alt="Source nutrition panel"
                  displayWidth={240}
                  className="max-h-64 w-60 max-w-full object-contain"
                />
              </a>
            ) : (
              <Image
                src={undefined}
                alt="Source nutrition panel"
                displayWidth={240}
                className="max-h-64 w-60 max-w-full object-contain"
              />
            )}
            <Description>
              <ShortcodeProse>{proposal.source ?? ""}</ShortcodeProse>
            </Description>
            {current ? (
              <Disclosure
                summary={`Current nutrition · ${current.servingGrams} g per serving`}
              >
                <StaticTable
                  rows={[
                    ...new Set([
                      ...Object.keys(current.nutrients),
                      ...Object.keys(proposal.nutrients),
                      ...(current.inferredZeroNutrients ?? []),
                      ...(proposal.inferredZeroNutrients ?? []),
                    ]),
                  ].filter(isNutrientKey)}
                  rowKey={(key) => key}
                  columns={(col) => [
                    col.text(
                      "Nutrient",
                      (key) => TIER1_NUTRIENTS[key].displayName,
                    ),
                    col.text("Current", (key) =>
                      formatLabelValue(current, key),
                    ),
                    col.text("Detected", (key) =>
                      formatLabelValue(proposal, key),
                    ),
                  ]}
                />
              </Disclosure>
            ) : (
              <Description>No nutrition currently on file.</Description>
            )}
          </Stack>
        }
      />
    </>
  );
}
