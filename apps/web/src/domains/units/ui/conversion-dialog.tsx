import type { AmountKind, WAmount, WAveragedPrices } from "@cubby/recipebridge";
import { type Amount, amount } from "@cubby/schemas/codec";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import { zodResolver } from "@hookform/resolvers/zod";
import { err, ok } from "neverthrow";
import * as React from "react";
import { useId, useState } from "react";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";

import { AmountFieldGroup } from "~/domains/inventory/ui/amount-field-group";
import type { BaseKind, ConversionCoverage } from "~/lib/conversion-coverage";
import {
  type AmountKindExplanation,
  explainAmountConversion,
  formatConvertedAmount,
} from "~/lib/conversion-explain";
import { filterDisplayMappings } from "~/lib/price-mapping-utils";
import type { Result } from "~/lib/result-types";
import type { ProductQuoteInput } from "~/lib/unit-mapping-utils";
import { FormWrapper } from "~/ui/forms/form-utils";
import { ConvertIcon } from "~/ui/icons/convert.gen";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { DialogTrigger } from "~/ui/primitives/dialog";
import { Label } from "~/ui/primitives/label";
import { Skeleton } from "~/ui/primitives/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "~/ui/primitives/tooltip";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { ConversionCapabilitiesSummary } from "./conversion-capabilities-summary";
import { kindIconFor } from "./kind-icons";
import { UnitMappingsTable } from "./unitmappingstable";

const UnitMappingGraph = React.lazy(() =>
  import("./unit-mapping-graph").then((m) => ({
    default: m.UnitMappingGraph,
  })),
);

const formSchema = z.object({
  amount: amount,
});

type FormValues = z.infer<typeof formSchema>;

interface ConversionDialogProps {
  mappings: UnitMapping[];
  coverage?: ConversionCoverage;
  product?: ProductQuoteInput;
  /** Linked products (e.g. for an ingredient or recipe row); priced individually so prices never pool. */
  products?: readonly ProductQuoteInput[];
  /** Icon-only, no label — for dense table cells where the coverage icons lead. */
  compact?: boolean;
  /** Restrict the kinds shown (USDA passes USDA_KINDS to drop money). */
  kinds?: readonly BaseKind[];
}

const amountKinds: AmountKind[] = [
  "weight",
  "volume",
  "money",
  "calories",
  "time",
  "temperature",
  "length",
  "other",
];

const isNutrientMapping = (m: UnitMapping) => m.source === "USDA nutrition";

const formatAveragedPrices = (averaged: WAveragedPrices): string => {
  const allEstimated =
    averaged.groups.length > 0 && averaged.groups.every((g) => g.estimated);
  if (averaged.count === 1) {
    return allEstimated ? "1 estimated price" : "1 price";
  }
  const base = allEstimated
    ? `Average of ${averaged.count} estimated prices`
    : `Average of ${averaged.count} prices`;
  if (averaged.groups.length > 1) {
    const breakdown = averaged.groups
      .map((g) => `${g.count} per ${g.unit}`)
      .join(", ");
    return `${base} (${breakdown})`;
  }
  return base;
};

const formatMoneyMeta = (
  entry: Pick<AmountKindExplanation, "averaged" | "productName">,
  multipleProducts: boolean,
): string | null => {
  const parts: string[] = [];
  if (multipleProducts && entry.productName) parts.push(entry.productName);
  if (entry.averaged) parts.push(formatAveragedPrices(entry.averaged));
  return parts.length > 0 ? parts.join(" · ") : null;
};

function ConversionDialogContent({
  mappings,
  coverage,
  product,
  products,
  onClose,
  formId,
  kinds,
}: {
  mappings: UnitMapping[];
  coverage?: ConversionCoverage;
  product?: ProductQuoteInput;
  products?: readonly ProductQuoteInput[];
  onClose: () => void;
  formId: string;
  kinds?: readonly BaseKind[];
}) {
  // BaseKind ⊆ AmountKind, so a restricted set just narrows the rows shown.
  const effectiveKinds: readonly AmountKind[] = kinds ?? amountKinds;
  const showNutrientsId = useId();
  const [showNutrients, setShowNutrients] = useState(false);
  const [conversions, setConversions] = useState<
    Partial<Record<AmountKind, Result<WAmount>>>
  >({});
  const [explanations, setExplanations] = useState<
    Partial<Record<AmountKind, AmountKindExplanation>>
  >({});

  const displayMappings = React.useMemo(
    () => filterDisplayMappings(mappings),
    [mappings],
  );
  const filteredMappings = showNutrients
    ? displayMappings
    : displayMappings.filter((m) => !isNutrientMapping(m));
  const summaryMappings = showNutrients
    ? mappings
    : mappings.filter((m) => !isNutrientMapping(m));
  const nutrientCount = displayMappings.filter(isNutrientMapping).length;

  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      amount: {
        value: 1,
        unit: "cup",
      },
    },
  });

  const pricingProducts = React.useMemo(
    () => products ?? (product ? [product] : []),
    [products, product],
  );
  const multipleProducts = pricingProducts.length > 1;

  const performConversions = React.useCallback(
    (currentAmount: Amount) => {
      const results: Partial<Record<AmountKind, Result<WAmount>>> = {};
      const nextExplanations: Partial<
        Record<AmountKind, AmountKindExplanation>
      > = {};

      try {
        const explained = explainAmountConversion(
          mappings,
          pricingProducts,
          effectiveKinds,
          currentAmount,
        );
        for (const entry of explained) {
          const kind = effectiveKinds.find((k) => k === entry.kind);
          if (!kind) continue;
          nextExplanations[kind] = entry;
          if (entry.result) {
            results[kind] = ok(entry.result);
          } else {
            results[kind] = err(
              entry.unavailableReason ??
                `Failed to convert '${currentAmount.value} ${currentAmount.unit}' to '${kind}'`,
            );
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        for (const kind of effectiveKinds) {
          results[kind] = err(message);
        }
      }

      setConversions(results);
      setExplanations(nextExplanations);
    },
    [mappings, effectiveKinds, pricingProducts],
  );

  const watchedAmount = useWatch({ control: form.control, name: "amount" });
  const watchedValue = watchedAmount?.value;
  const watchedUnit = watchedAmount?.unit;
  React.useEffect(() => {
    if (
      typeof watchedValue === "number" &&
      Number.isFinite(watchedValue) &&
      watchedUnit?.trim()
    ) {
      performConversions({ value: watchedValue, unit: watchedUnit });
    } else {
      setConversions({});
      setExplanations({});
    }
  }, [watchedValue, watchedUnit, performConversions]);

  return (
    <>
      <Stack gap="sm" className="py-2">
        {nutrientCount > 0 && (
          <Row align="center" gap="sm">
            <Checkbox
              id={showNutrientsId}
              checked={showNutrients}
              onCheckedChange={(checked) => setShowNutrients(checked)}
            />
            <Label htmlFor={showNutrientsId} className="text-sm">
              Show nutrient mappings ({nutrientCount})
            </Label>
          </Row>
        )}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <ConversionCapabilitiesSummary
            mappings={summaryMappings}
            coverage={coverage}
            kinds={kinds}
          />

          <Stack gap="sm">
            <h3 className="text-sm font-medium">Conversion graph</h3>
            <React.Suspense
              fallback={
                <Skeleton
                  className="w-full rounded-sheet"
                  style={{ height: 220 }}
                />
              }
            >
              <UnitMappingGraph
                mappings={displayMappings}
                includeNutrients={showNutrients}
                height={220}
              />
            </React.Suspense>
          </Stack>
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Stack gap="sm">
            <h3 className="text-sm font-medium">Available unit mappings</h3>
            <UnitMappingsTable
              mappings={filteredMappings}
              kinds={kinds}
              covered={coverage?.covered}
            />
          </Stack>
          <div>
            <FormWrapper
              form={form}
              id={formId}
              hideActions
              onSubmit={() => {
                onClose();
              }}
              isPending={false}
              submitButtonText="Close"
              onCancel={onClose}
            >
              <AmountFieldGroup
                form={form}
                valuePath="amount.value"
                unitPath="amount.unit"
                step="0.01"
              />
            </FormWrapper>

            {Object.keys(conversions).length > 0 ? (
              <Stack gap="sm" className="mt-4">
                <h3 className="text-sm font-medium">Conversion results</h3>
                <Stack gap="sm">
                  {effectiveKinds.map((kind) => {
                    const result = conversions[kind];
                    const explanation = explanations[kind];
                    const pathText = explanation?.pathText;
                    const metaNote = explanation
                      ? formatMoneyMeta(explanation, multipleProducts)
                      : null;
                    const Meta = kindIconFor(kind);
                    return (
                      <div key={kind} className="border-b py-1">
                        <Row align="center" justify="between" gap="sm">
                          <Row as="span" align="center" gap="sm">
                            <Meta.Icon
                              className="size-4 shrink-0"
                              aria-hidden
                            />
                            <span className="font-medium">{Meta.label}</span>
                          </Row>
                          <span
                            className={
                              result?.isOk()
                                ? "tabular-nums"
                                : "text-right text-muted-foreground"
                            }
                          >
                            {result?.isOk()
                              ? formatConvertedAmount(result.value)
                              : (explanation?.unavailableReason ??
                                "Not convertible")}
                          </span>
                        </Row>
                        {result?.isOk() && pathText && (
                          <Description
                            as="div"
                            size="2xs"
                            className="text-right font-mono"
                          >
                            {pathText}
                          </Description>
                        )}
                        {(result?.isOk() || explanation?.unavailableReason) &&
                          metaNote && (
                            <Description
                              as="div"
                              size="2xs"
                              className="text-right"
                            >
                              {metaNote}
                            </Description>
                          )}
                      </div>
                    );
                  })}
                </Stack>
              </Stack>
            ) : (
              <Description size="xs" className="mt-4">
                Enter a positive amount to preview conversions.
              </Description>
            )}
          </div>
        </div>
      </Stack>
    </>
  );
}

export function ConversionDialog({
  mappings,
  coverage,
  product,
  products,
  compact = false,
  kinds,
}: ConversionDialogProps) {
  const [open, setOpen] = useState(false);
  const formId = useId();

  return (
    <Overlay
      open={open}
      onOpenChange={setOpen}
      size="2xl"
      title="Unit conversion"
      description="Enter an amount to see live conversions to different unit types."
      cancelLabel="Close"
      trigger={
        <Tooltip>
          <DialogTrigger
            render={
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size={compact ? "icon-sm" : "sm"}
                    // Compact mode drops the "Convert" text, leaving only the
                    // icon — the tooltip below doesn't supply an accessible
                    // name, so mirror its wording here.
                    aria-label={compact ? "Open unit converter" : undefined}
                    className="flex items-center gap-1 text-muted-foreground"
                  />
                }
              />
            }
          >
            <ConvertIcon className="size-3" />
            {!compact && <span>Convert</span>}
          </DialogTrigger>
          <TooltipContent sideOffset={6}>Open unit converter</TooltipContent>
        </Tooltip>
      }
    >
      {open && (
        <ConversionDialogContent
          mappings={mappings}
          coverage={coverage}
          product={product}
          products={products}
          formId={formId}
          onClose={() => setOpen(false)}
          kinds={kinds}
        />
      )}
    </Overlay>
  );
}
