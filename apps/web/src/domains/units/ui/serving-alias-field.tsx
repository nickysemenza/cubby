import type { AmountKind } from "@cubby/recipebridge";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import {
  manualUnitMapping,
  type UnitMapping,
  type UnitMappingInput,
} from "@cubby/schemas/unitmapping";
import {
  buildNutrients,
  getNutrientUnitString,
  KEY_NUTRIENT_KEYS,
  type NutrientKey,
} from "@cubby/schemas/usda-food";
import { useId, useMemo, useState } from "react";

import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import { useUpdateMutation } from "~/entity/hooks/use-update-mutation";
import { NutrientsSummary } from "~/entity/presentation/nutrients-summary";
import { wasm } from "~/lib/wasm";
import { NumberInput } from "~/ui/forms/number-input";
import { AddIcon } from "~/ui/icons/add.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { Spinner } from "~/ui/primitives/spinner";
import { Row } from "~/ui/surfaces/row";

interface ServingAliasFieldProps {
  productId: ProductShortcode;
  /** Stored (non-synthesized) mappings on the product — the array this appends
   * a new manual edge to and sends whole to `product.update`. */
  storedMappings: UnitMappingInput[];
  /** Full synthesized mappings (stored + food + price) — the graph the preview
   * converts through, same as the costing engine sees. */
  previewMappings: UnitMapping[];
}

/**
 * Quick-add affordance for a custom unit alias on a product — "1 serving = 40
 * g", or any word the user wants to type a recipe amount in. Appends a
 * `manualUnitMapping` edge via the same `product.update` mutation the
 * generic editor's `unit-mappings` renderer uses (see
 * `entities/editing/product-editor-fields.tsx`), so the conversion graph
 * immediately chains alias-unit → g → nutrients/price.
 *
 * The nutrient preview is computed live from the entered grams against the
 * product's EXISTING graph (before save) — it's answering "what does X g of
 * this product contain", which is exactly what "1 alias-unit" will resolve to
 * once saved.
 */
export function ServingAliasField({
  productId,
  storedMappings,
  previewMappings,
}: ServingAliasFieldProps) {
  const [unit, setUnit] = useState("serving");
  const [grams, setGrams] = useState<number | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const unitFieldId = useId();
  const gramsFieldId = useId();
  const errorId = useId();

  const updateProductMutation = useUpdateMutation({
    mutationFn: entityMutationOptionsFactory("product", "update"),
    entity: "product",
  });

  const trimmedUnit = unit.trim();
  const unitInvalid = trimmedUnit.length === 0;
  const gramsInvalid = grams == null || grams <= 0;
  const isValid = !unitInvalid && !gramsInvalid;

  // Live preview: what `grams` grams of this product resolve to for calories +
  // the key nutrients, via the product's already-saved conversion graph. Each
  // target is tried independently — a missing edge (no calorie/nutrient data
  // yet) is normal and just skips that chip, not an error.
  const previewNutrients = useMemo(() => {
    if (grams == null || grams <= 0) return null;
    const values: Partial<Record<NutrientKey, number>> = {};
    for (const key of KEY_NUTRIENT_KEYS) {
      const target: AmountKind =
        key === "kcal" ? "calories" : `nutrient:${getNutrientUnitString(key)}`;
      try {
        const result = wasm.conv_amount_to_kind(previewMappings, target, {
          value: grams,
          unit: "g",
        });
        if (Number.isFinite(result.value)) {
          values[key] = result.value;
        }
      } catch {
        // SILENT: no bridge to this nutrient yet — skip, not an error.
      }
    }
    return Object.keys(values).length > 0 ? buildNutrients(values) : null;
  }, [grams, previewMappings]);

  const handleAdd = () => {
    if (unitInvalid) {
      setValidationError("Enter a unit name.");
      return;
    }
    if (gramsInvalid || grams == null) {
      setValidationError("Enter a weight greater than 0 g.");
      return;
    }
    setValidationError(null);
    const singularized = wasm.singularize_unit(trimmedUnit);
    const newMapping = manualUnitMapping(
      { value: 1, unit: singularized },
      { value: grams, unit: "g" },
      "serving alias",
    );
    updateProductMutation.mutate(
      {
        id: productId,
        data: { unitMappings: [...storedMappings, newMapping] },
      },
      {
        onSuccess: () => {
          setUnit("serving");
          setGrams(null);
          setValidationError(null);
        },
      },
    );
  };

  return (
    <Row
      align="end"
      gap="sm"
      wrap
      className="rounded-control border border-border p-2"
    >
      <div className="min-w-28 flex-1 sm:w-28 sm:flex-none">
        <Label htmlFor={unitFieldId}>Unit</Label>
        <Input
          id={unitFieldId}
          value={unit}
          aria-invalid={Boolean(validationError && unitInvalid)}
          aria-describedby={validationError ? errorId : undefined}
          onChange={(e) => {
            setUnit(e.target.value);
            if (validationError) setValidationError(null);
          }}
          placeholder="serving"
        />
      </div>
      <span className="pb-2 text-muted-foreground">=</span>
      <div className="min-w-24 flex-1 sm:w-24 sm:flex-none">
        <Label htmlFor={gramsFieldId}>Grams</Label>
        <NumberInput
          id={gramsFieldId}
          min={0}
          step="any"
          value={grams}
          aria-invalid={Boolean(validationError && gramsInvalid)}
          aria-describedby={validationError ? errorId : undefined}
          onValueChange={(next) => {
            setGrams(next);
            if (validationError) setValidationError(null);
          }}
          placeholder="g"
        />
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={updateProductMutation.isPending}
        onClick={handleAdd}
      >
        {updateProductMutation.isPending ? (
          <Spinner size="sm" aria-hidden="true" />
        ) : (
          <AddIcon aria-hidden />
        )}
        Add alias
      </Button>
      {validationError && (
        <p
          id={errorId}
          role="alert"
          className="w-full text-xs text-destructive"
        >
          {validationError}
        </p>
      )}
      <output className="block w-full empty:hidden">
        {previewNutrients && grams != null && isValid ? (
          <div className="space-y-1">
            <Description size="xs">
              Unsaved preview for 1 {trimmedUnit} ({grams} g)
            </Description>
            <NutrientsSummary nutrients={previewNutrients} />
          </div>
        ) : null}
      </output>
    </Row>
  );
}
