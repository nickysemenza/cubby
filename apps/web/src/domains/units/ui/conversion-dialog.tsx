import type {
  AmountKind,
  WAmount,
  WAmountExplainedKind,
  WConversionStep,
} from "@cubby/recipebridge";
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
import { isMoneyMapping, isMoneyUnit } from "~/lib/price-mapping-utils";
import type { Result } from "~/lib/result-types";
import {
  priceProductAmounts,
  type ProductMappingInput,
} from "~/lib/unit-mapping-utils";
import { wasm } from "~/lib/wasm";
import { FormWrapper } from "~/ui/forms/form-utils";
import { ConvertIcon } from "~/ui/icons/convert.gen";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { DialogTrigger } from "~/ui/primitives/dialog";
import { Label } from "~/ui/primitives/label";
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
import { UnitMappingGraph } from "./unit-mapping-graph";
import { UnitMappingsTable } from "./unitmappingstable";

const formSchema = z.object({
  amount: amount,
});

type FormValues = z.infer<typeof formSchema>;

interface ConversionDialogProps {
  mappings: UnitMapping[];
  coverage?: ConversionCoverage;
  product?: ProductMappingInput;
  /** Linked products (e.g. for an ingredient or recipe row); priced individually so prices never pool. */
  products?: readonly ProductMappingInput[];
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

/**
 * Render an explained conversion path compactly, e.g. `g ×0.0226→ scoop ×19.995→ cent`.
 * Units are the normalized graph nodes (cup enters at tsp, money at cent) —
 * showing the real traversal is the point.
 */
const formatConversionPath = (path: readonly WConversionStep[]): string => {
  const fmtFactor = (f: number) =>
    Number.parseFloat(f.toPrecision(4)).toString();
  const first = path[0];
  if (!first) return "";
  return [
    first.from_unit,
    ...path.map((s) => `×${fmtFactor(s.factor)}→ ${s.to_unit}`),
  ].join(" ");
};

/** One canonical unit to price per target. Other targets go through weight or volume. */
const PRICED_UNITS: Partial<Record<AmountKind, string>> = {
  weight: "g",
  volume: "ml",
  calories: "kcal",
  time: "second",
  length: "inch",
};

const cheapestPrice = (
  products: readonly ProductMappingInput[],
  amount: Amount,
): number | null => {
  const prices = products
    .flatMap((product) => priceProductAmounts(product, [amount]))
    .filter((price) => price !== null);
  return prices.length > 0 ? Math.min(...prices) : null;
};

/**
 * Convert one amount to each kind. Linked products supply every price, through
 * the same resolver as Unit price and recipe costs, so money mappings only
 * count when there are no products. Physical mappings pool across products.
 */
export const explainDialogAmount = (
  mappings: UnitMapping[],
  products: readonly ProductMappingInput[],
  kinds: readonly AmountKind[],
  amount: Amount,
): WAmountExplainedKind[] => {
  if (products.length === 0) {
    return wasm.conv_amount_explain_kinds(mappings, [...kinds], amount);
  }
  const physical = mappings.filter((mapping) => !isMoneyMapping(mapping));

  if (!isMoneyUnit(amount.unit)) {
    const price = cheapestPrice(products, amount);
    return wasm
      .conv_amount_explain_kinds(physical, [...kinds], amount)
      .map((entry) =>
        entry.kind === "money" && price !== null
          ? { kind: entry.kind, result: { value: price, unit: "dollar" } }
          : entry,
      );
  }

  const dollars = wasm.conv_amount_to_kind([], "money", amount);
  const buy = (kind: AmountKind): WAmount | undefined => {
    for (const unit of new Set([PRICED_UNITS[kind] ?? "g", "g", "ml"])) {
      const price = cheapestPrice(products, { value: 1, unit });
      if (price === null) continue;
      // Any amount of a free product costs $0, so money has no single answer.
      if (price <= 0) return undefined;
      const [bought] = wasm.conv_amount_explain_kinds(physical, [kind], {
        value: dollars.value / price,
        unit,
      });
      if (bought?.result) return bought.result;
    }
    return undefined;
  };
  return kinds.map((kind) => ({
    kind,
    result: kind === "money" ? dollars : buy(kind),
  }));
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
  product?: ProductMappingInput;
  products?: readonly ProductMappingInput[];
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
  const [paths, setPaths] = useState<
    Partial<Record<AmountKind, readonly WConversionStep[]>>
  >({});

  const filteredMappings = showNutrients
    ? mappings
    : mappings.filter((m) => !isNutrientMapping(m));
  const nutrientCount = mappings.filter(isNutrientMapping).length;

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

  // Function to perform conversions using useCallback for memoization
  const performConversions = React.useCallback(
    (currentAmount: Amount) => {
      const results: Partial<Record<AmountKind, Result<WAmount>>> = {};
      const resultPaths: Partial<
        Record<AmountKind, readonly WConversionStep[]>
      > = {};

      try {
        const explained = explainDialogAmount(
          mappings,
          pricingProducts,
          effectiveKinds,
          currentAmount,
        );
        for (const entry of explained) {
          const kind = effectiveKinds.find((k) => k === entry.kind);
          if (!kind) continue;
          if (entry.result) {
            results[kind] = ok(entry.result);
          } else {
            results[kind] = err(
              `Failed to convert '${currentAmount.value} ${currentAmount.unit}' to '${kind}'`,
            );
          }
          if (entry.path && entry.path.length > 0) {
            resultPaths[kind] = entry.path;
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        for (const kind of effectiveKinds) {
          results[kind] = err(message);
        }
      }

      setConversions(results);
      setPaths(resultPaths);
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
      setPaths({});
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
            mappings={filteredMappings}
            coverage={coverage}
            kinds={kinds}
          />

          <Stack gap="sm">
            <h4 className="text-sm font-medium">Conversion Graph</h4>
            <UnitMappingGraph
              mappings={mappings}
              includeNutrients={showNutrients}
              height={220}
            />
          </Stack>
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Stack gap="sm">
            <h4 className="text-sm font-medium">Available Unit Mappings</h4>
            <UnitMappingsTable mappings={filteredMappings} kinds={kinds} />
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
              submitButtonText="Apply"
              onCancel={onClose}
            >
              <AmountFieldGroup
                form={form}
                valuePath="amount.value"
                unitPath="amount.unit"
                step="0.01"
              />
            </FormWrapper>

            {Object.keys(conversions).length > 0 && (
              <Stack gap="sm" className="mt-4">
                <h4 className="text-sm font-medium">Conversion Results</h4>
                <Stack gap="sm">
                  {effectiveKinds.map((kind) => {
                    const result = conversions[kind];
                    const path = paths[kind];
                    const Meta = kindIconFor(kind);
                    return (
                      <div key={kind} className="border-b py-1">
                        <Row align="center" justify="between">
                          <Row as="span" align="center" gap="sm">
                            <Meta.Icon className="size-4" aria-hidden />
                            <span className="font-medium">{Meta.label}</span>
                          </Row>
                          <span>
                            {result?.isOk()
                              ? wasm.format_amount(result.value)
                              : "Not convertible"}
                          </span>
                        </Row>
                        {result?.isOk() && path && (
                          <Description
                            as="div"
                            size="2xs"
                            className="text-right font-mono"
                          >
                            {formatConversionPath(path)}
                          </Description>
                        )}
                      </div>
                    );
                  })}
                </Stack>
              </Stack>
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
      title="Unit Conversion"
      description="Enter an amount to see live conversions to different unit types."
      primary={{ label: "Apply", form: formId }}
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
