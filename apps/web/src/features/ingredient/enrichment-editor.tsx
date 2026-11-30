import { type IngredientOut } from "@cubby/schemas/entities/ingredient";
import type { UnitMapping } from "@cubby/schemas/unitmapping";
import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import { getErrorMessage } from "@cubby/shared";
import { TIER1_NUTRIENT_KEYS, TIER1_NUTRIENTS } from "@cubby/usda";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { cn } from "cn";
import {
  type ReactNode,
  type Ref,
  useCallback,
  useImperativeHandle,
  useMemo,
  useState,
} from "react";
import { toast } from "sonner";

import type { IngredientEnrichmentRead } from "~/contracts/ingredient.contract";
import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import { useEntityActionMutation } from "~/entity/hooks/use-action-mutation";
import { buildProductComboboxItem } from "~/entity/picker/combobox-builders";
import { Picker } from "~/entity/picker/picker";
import { ConversionCapabilities } from "~/features/units/conversion-capabilities";
import { UnitMappingGraph } from "~/features/units/unit-mapping-graph";
import { UnitMappingsTable } from "~/features/units/unitmappingstable";
import { BASE_KINDS } from "~/lib/conversion-coverage";
import { savedWithBackgroundWork } from "~/lib/recompute-summary";
import { draftNumber, NumberInput, numberDraft } from "~/ui/forms/number-input";
import { RemoveButton } from "~/ui/forms/remove-button";
import { Disclosure } from "~/ui/layout/disclosure";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Description } from "~/ui/text/description";

import type { EquivalenceDraft } from "./equivalence-workbench-link";
import {
  analyzeGaps,
  blankConvRow,
  buildPreviewMappings,
  buildPriceAndMappings,
  buildProductWrite,
  type ConvRow,
  defaultPriceUnit,
  UnitInput,
} from "./workbench-editor-core";

const productCreateMutationOptions = entityMutationOptionsFactory(
  "product",
  "create",
);
const productUpdateMutationOptions = entityMutationOptionsFactory(
  "product",
  "update",
);
const ingredientUpdateMutationOptions = entityMutationOptionsFactory(
  "ingredient",
  "update",
);

function PriceField({
  qty,
  unit,
  dollars,
  onQty,
  onUnit,
  onDollars,
}: {
  qty: number | null;
  unit: string;
  dollars: number | null;
  onQty: (v: number | null) => void;
  onUnit: (v: string) => void;
  onDollars: (v: number | null) => void;
}) {
  return (
    <Stack gap="xs">
      <p className="text-xs font-medium">Set a price</p>
      <Row align="center" gap="sm" className="text-sm">
        <NumberInput
          min={0}
          value={qty}
          onValueChange={onQty}
          className="w-12"
          aria-label="Price quantity"
        />
        <UnitInput value={unit} onChange={onUnit} ariaLabel="Price unit" />
        <span>= $</span>
        <NumberInput
          min={0}
          step={0.01}
          placeholder="0.00"
          value={dollars}
          onValueChange={onDollars}
          className="w-20"
          aria-label="Price"
        />
      </Row>
      <Description size="xs">
        For foods, price by the package, e.g. 2&nbsp;lb = $5.99. Use “each” for
        count items.
      </Description>
    </Stack>
  );
}

function ConversionRowsField({
  rows,
  hint,
  onPatch,
  onAdd,
  onRemove,
}: {
  rows: ConvRow[];
  hint: { title: string; detail: string };
  onPatch: (id: string, patch: Partial<ConvRow>) => void;
  onAdd: () => void;
  onRemove: (id: string) => void;
}) {
  return (
    <Stack gap="sm">
      <p className="text-xs font-medium">
        {hint.title}{" "}
        <span className="font-normal text-muted-foreground">{hint.detail}</span>
      </p>
      {rows.map((c) => (
        <Row key={c.id} align="center" gap="sm" className="text-sm">
          <NumberInput
            min={0}
            value={draftNumber(c.fromQty)}
            onValueChange={(value) =>
              onPatch(c.id, { fromQty: numberDraft(value) })
            }
            className="w-12"
            aria-label="From quantity"
          />
          <UnitInput
            value={c.fromUnit}
            onChange={(v) => onPatch(c.id, { fromUnit: v })}
            placeholder="cup"
            ariaLabel="From unit"
          />
          <span>=</span>
          <NumberInput
            min={0}
            value={draftNumber(c.toQty)}
            onValueChange={(value) =>
              onPatch(c.id, { toQty: numberDraft(value) })
            }
            className="w-14"
            aria-label="To quantity"
          />
          <UnitInput
            value={c.toUnit}
            onChange={(v) => onPatch(c.id, { toUnit: v })}
            placeholder="g"
            ariaLabel="To unit"
          />
          {rows.length > 1 && (
            <RemoveButton
              type="button"
              onClick={() => onRemove(c.id)}
              className="text-muted-foreground"
              aria-label="Remove conversion"
            />
          )}
        </Row>
      ))}
      <Row
        as="button"
        type="button"
        align="center"
        gap="xs"
        onClick={onAdd}
        className="text-xs text-muted-foreground hover:text-foreground"
      >
        <PlusIcon className="size-3" /> Add another
      </Row>
    </Stack>
  );
}

function NaKindsField({
  naKinds,
  onToggle,
  disabled,
}: {
  naKinds: IngredientOut["naKinds"];
  onToggle: (kind: IngredientOut["naKinds"][number]) => void;
  disabled: boolean;
}) {
  // The Picker reports the whole set; the opt-out write is a per-kind toggle.
  const toggleChanged = (
    kinds: readonly IngredientOut["naKinds"][number][],
    values: readonly string[],
  ) => {
    for (const kind of kinds)
      if (naKinds.includes(kind) !== values.includes(kind)) onToggle(kind);
  };
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-1">
      <span className="text-xs font-medium text-muted-foreground">N/A</span>
      <Picker
        mode="choose"
        multiple
        compact
        label="Not applicable"
        placeholder="None"
        disabled={disabled}
        options={BASE_KINDS.map((kind) => ({
          value: kind,
          label: kind === "money" ? "price" : kind,
        }))}
        values={naKinds.filter((kind) => BASE_KINDS.some((k) => k === kind))}
        onValuesChange={(values) => toggleChanged(BASE_KINDS, values)}
        className="w-40"
      />
      <Disclosure summary="Nutrient opt-outs" className="w-full">
        <div className="pb-2">
          <Picker
            mode="choose"
            multiple
            label="Opted-out nutrients"
            placeholder="None"
            disabled={disabled}
            options={TIER1_NUTRIENT_KEYS.map((key) => ({
              value: key,
              label: TIER1_NUTRIENTS[key].displayName,
            }))}
            values={naKinds.filter((kind) =>
              TIER1_NUTRIENT_KEYS.some((key) => key === kind),
            )}
            onValuesChange={(values) =>
              toggleChanged(TIER1_NUTRIENT_KEYS, values)
            }
          />
        </div>
        <Description>
          Opted-out nutrients stay unavailable; they are never counted as
          measured zero.
        </Description>
      </Disclosure>
    </div>
  );
}

function LivePanels({
  row,
  previewMappings,
  currentMappings,
  linkedFoods,
  naKinds,
  onToggleNa,
  naDisabled,
  className,
}: {
  row: IngredientEnrichmentRead;
  previewMappings: UnitMapping[];
  currentMappings: UnitMapping[];
  linkedFoods: { foodInfo: { description: string } }[];
  naKinds: IngredientOut["naKinds"];
  onToggleNa: (kind: IngredientOut["naKinds"][number]) => void;
  naDisabled: boolean;
  className?: string;
}) {
  return (
    <Stack className={cn("shrink-0 lg:w-72", className)}>
      {(linkedFoods.length > 0 || currentMappings.length > 0) && (
        <Stack
          gap="xs"
          className="border border-[var(--border)] bg-background/60 p-2 text-xs"
        >
          {linkedFoods.length > 0 && (
            <Row as="p" align="center" gap="xs">
              <CheckIcon className="size-3 text-positive" />
              <span className="text-muted-foreground">Linked USDA:</span>{" "}
              {linkedFoods.map((f) => f.foodInfo.description).join(", ")}
            </Row>
          )}
          {currentMappings.length > 0 && (
            <Stack gap="xs">
              <p className="font-medium">Current conversions</p>
              <UnitMappingsTable mappings={currentMappings} />
            </Stack>
          )}
        </Stack>
      )}
      <Stack gap="xs">
        <p className="text-xs font-medium text-muted-foreground">
          Unit graph (live)
        </p>
        <UnitMappingGraph mappings={previewMappings} />
      </Stack>
      <Stack gap="xs">
        <p className="text-xs font-medium text-muted-foreground">
          Coverage (live)
        </p>
        <div className="border border-[var(--border)] bg-background/60 p-2">
          <ConversionCapabilities
            mappings={previewMappings}
            kinds={row.coverage.applicable}
            hideConvertButton
          />
        </div>
        <NaKindsField
          naKinds={naKinds}
          onToggle={onToggleNa}
          disabled={naDisabled}
        />
      </Stack>
    </Stack>
  );
}

export interface EnrichmentEditorHandle {
  save: () => void;
}

export type EnrichmentEditorLayout = "side" | "compact" | "panel";

const livePanelsClassName = (layout: EnrichmentEditorLayout) => {
  if (layout === "compact") return "w-full lg:w-auto";
  if (layout === "panel") return "w-full";
  return undefined;
};

const conversionHintForGaps = (gaps: ReturnType<typeof analyzeGaps>) => {
  if (gaps.priceIslanded) {
    return {
      title: "Connect the price",
      detail: `— links “${gaps.islandedUnit}” to grams so your price is reachable`,
    };
  }
  if (gaps.conversionNeeded) {
    return {
      title: "Add conversions",
      detail: `— covers ${gaps.conversionGaps.join(", ")} (e.g. 1 cup = 240 g)`,
    };
  }
  return {
    title: "Add conversions",
    detail: "— optional, e.g. 1 cup = 240 g",
  };
};

function EnrichmentEditorBody({
  layout,
  editorFields,
  livePanels,
  footer,
}: {
  layout: EnrichmentEditorLayout;
  editorFields: ReactNode;
  livePanels: ReactNode;
  footer: ReactNode;
}) {
  if (layout === "compact") {
    return (
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_20rem] xl:items-start">
        <Stack className="min-w-0">
          {editorFields}
          {footer}
        </Stack>
        <div className="min-w-0">{livePanels}</div>
      </div>
    );
  }
  if (layout === "panel") {
    return (
      <Stack>
        <Stack className="min-w-0">{editorFields}</Stack>
        <div className="min-w-0">{livePanels}</div>
        {footer}
      </Stack>
    );
  }
  return (
    <Stack>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <Stack className="min-w-0 flex-1">{editorFields}</Stack>
        {livePanels}
      </div>
      {footer}
    </Stack>
  );
}

/** Slot API: the surface supplies chrome; the editor owns the editing body. */
interface EnrichmentEditorSlots {
  /** Above the body (Browse: nothing; Queue: AI confidence + position). */
  header?: ReactNode;
  /** The USDA picker, rendered only when the row isn't already linked. */
  usdaPicker: (api: {
    food: UsdaFoodListRow | null;
    setFood: (food: UsdaFoodListRow) => void;
  }) => ReactNode;
  /** Action bar (Browse: Save/Cancel; Queue: Apply). */
  actions: (api: { save: () => void; isPending: boolean }) => ReactNode;
  /** Below the body (Browse: recipe usages; Queue: merge list + legend). */
  footer?: ReactNode;
}

/**
 * The one gap-aware enrichment editor. Owns draft state (food, price,
 * conversions, N/A), the create/update writes, and the live graph + coverage —
 * and shows only the inputs that close the row's actual gaps. Both the Browse
 * table editor and the Review-queue card render this with their own chrome via
 * slots, so the two surfaces cannot drift.
 */
export function EnrichmentEditor({
  row,
  initialFood = null,
  initialPriceUnit,
  initialConversion,
  onSaved,
  onUnitChange,
  slots,
  layout = "side",
  ref,
}: {
  row: IngredientEnrichmentRead;
  initialFood?: UsdaFoodListRow | null;
  /** Seed the price unit (Queue carries the last-used unit across cards). */
  initialPriceUnit?: string;
  /** Candidate carried from the equivalences report; the user still saves it. */
  initialConversion?: EquivalenceDraft;
  onSaved?: () => void;
  onUnitChange?: (unit: string) => void;
  slots: EnrichmentEditorSlots;
  layout?: EnrichmentEditorLayout;
  ref?: Ref<EnrichmentEditorHandle>;
}) {
  const gaps = useMemo(() => analyzeGaps(row), [row]);
  const product = row.product[0] ?? null;
  const [mappingProductId, setMappingProductId] = useState<string | null>(
    product?.id ?? null,
  );
  const productItems = useMemo(
    () =>
      row.product.map((candidate) =>
        buildProductComboboxItem({
          ...candidate,
          brandName: fieldValueOf(candidate.fields.brandName) ?? null,
        }),
      ),
    [row.product],
  );

  const [food, setFood] = useState<UsdaFoodListRow | null>(initialFood);
  const [priceQty, setPriceQty] = useState<number | null>(1);
  const [priceUnit, setPriceUnitState] = useState(
    initialPriceUnit ?? defaultPriceUnit(row),
  );
  const [price, setPrice] = useState<number | null>(null);
  const [convRows, setConvRows] = useState<ConvRow[]>([
    initialConversion
      ? blankConvRow(initialConversion.fromUnit, {
          fromValue: initialConversion.fromValue,
          toValue: initialConversion.toValue,
          toUnit: initialConversion.toUnit,
        })
      : blankConvRow(gaps.islandedUnit ?? ""),
  ]);

  const setPriceUnit = (u: string) => {
    setPriceUnitState(u);
    onUnitChange?.(u);
  };
  const patchConvRow = (id: string, patch: Partial<ConvRow>) =>
    setConvRows((rows) =>
      rows.map((r) => (r.id === id ? { ...r, ...patch } : r)),
    );
  const addConvRow = () => setConvRows((rows) => [...rows, blankConvRow()]);
  const removeConvRow = (id: string) =>
    setConvRows((rows) => rows.filter((r) => r.id !== id));

  const previewMappings = useMemo<UnitMapping[]>(
    () =>
      buildPreviewMappings(row, {
        food,
        dollars: price,
        qty: priceQty,
        unit: priceUnit,
        convRows,
      }),
    [row, food, price, priceQty, priceUnit, convRows],
  );

  const createProduct = useEntityActionMutation({
    entity: "product",
    operation: "create",
    mutationFn: productCreateMutationOptions,
    success: (d) =>
      savedWithBackgroundWork(d.sideEffects, `Enriched ${d.name}`),
    onSuccess: () => onSaved?.(),
    error: (err) => `Failed to create product: ${getErrorMessage(err)}`,
  });
  const updateProduct = useEntityActionMutation({
    entity: "product",
    operation: "update",
    intent: "full",
    mutationFn: productUpdateMutationOptions,
    success: (d) => savedWithBackgroundWork(d.sideEffects, `Updated ${d.name}`),
    onSuccess: () => onSaved?.(),
    error: (err) => `Failed to update: ${getErrorMessage(err)}`,
  });
  const updateIngredient = useEntityActionMutation({
    entity: "ingredient",
    operation: "update",
    intent: "full",
    mutationFn: ingredientUpdateMutationOptions,
    success: `Updated ${row.name}.`,
    error: (err) => `Failed to update: ${getErrorMessage(err)}`,
  });

  const naKinds = row.naKinds;
  const toggleNaKind = (kind: IngredientOut["naKinds"][number]) => {
    const next = new Set(naKinds);
    if (next.has(kind)) next.delete(kind);
    else next.add(kind);
    updateIngredient.mutate({ id: row.id, data: { naKinds: [...next] } });
  };

  const save = useCallback(() => {
    const built = buildPriceAndMappings({
      price,
      priceQty,
      priceUnit,
      convRows,
    });
    if ("error" in built) {
      toast.error(built.error);
      return;
    }
    const { eachPrice, newMappings } = built;
    if (food == null && eachPrice == null && newMappings.length === 0) {
      toast.error("Link a USDA food, set a price, or add a conversion first");
      return;
    }
    const write = buildProductWrite(row, {
      food,
      eachPrice,
      newMappings,
      productId: mappingProductId ?? undefined,
    });
    if (write.kind === "create") createProduct.mutate(write.input);
    else updateProduct.mutate({ id: write.id, data: write.data });
  }, [
    row,
    food,
    price,
    priceQty,
    priceUnit,
    convRows,
    mappingProductId,
    createProduct,
    updateProduct,
  ]);

  useImperativeHandle(ref, () => ({ save }), [save]);

  const isPending = createProduct.isPending || updateProduct.isPending;

  const convHint = conversionHintForGaps(gaps);

  const editorFields = (
    <>
      {slots.header}

      {product != null && !gaps.isComplete && gaps.missingKinds.length > 0 && (
        <p className="text-xs">
          <span className="font-medium text-warning-ink">Still missing:</span>{" "}
          {gaps.missingKinds.join(", ")}
        </p>
      )}

      {initialConversion && row.product.length > 1 && (
        <Stack gap="xs">
          <p className="text-xs font-medium">Store this conversion on</p>
          <Picker
            mode="choose"
            entity="product"
            items={productItems}
            value={
              productItems.find((item) => item.id === mappingProductId) ?? null
            }
            setValue={(item) => setMappingProductId(item?.id ?? null)}
            label="product"
            placeholder="Choose a product"
          />
          <Description size="xs">
            Unit mappings belong to a concrete product, not the abstract
            ingredient.
          </Description>
        </Stack>
      )}

      {!gaps.usdaLinked && (
        <Stack gap="xs">
          <p className="text-xs font-medium">
            Link a USDA food{" "}
            <span className="font-normal text-muted-foreground">
              — fills weight, volume &amp; calories
            </span>
          </p>
          {slots.usdaPicker({ food, setFood })}
        </Stack>
      )}

      {gaps.priceIslanded && (
        <p className="border bg-warning/10 px-2 py-2 text-xs text-warning-ink">
          Already priced, but “{gaps.islandedUnit}” isn’t linked to a weight —
          so the price can’t be reached from a recipe measure. Connect it below
          (e.g. 1 {gaps.islandedUnit} = N&nbsp;g) instead of adding a new price.
        </p>
      )}

      {gaps.moneyMissing && !gaps.priceIslanded && (
        <PriceField
          qty={priceQty}
          unit={priceUnit}
          dollars={price}
          onQty={setPriceQty}
          onUnit={setPriceUnit}
          onDollars={setPrice}
        />
      )}

      <ConversionRowsField
        rows={convRows}
        hint={convHint}
        onPatch={patchConvRow}
        onAdd={addConvRow}
        onRemove={removeConvRow}
      />

      {slots.actions({ save, isPending })}
    </>
  );

  const livePanels = (
    <LivePanels
      row={row}
      previewMappings={previewMappings}
      currentMappings={gaps.currentMappings}
      linkedFoods={gaps.linkedFoods}
      naKinds={naKinds}
      onToggleNa={toggleNaKind}
      naDisabled={updateIngredient.isPending}
      className={livePanelsClassName(layout)}
    />
  );

  return (
    <EnrichmentEditorBody
      layout={layout}
      editorFields={editorFields}
      livePanels={livePanels}
      footer={slots.footer}
    />
  );
}
import { fieldValueOf } from "@cubby/schemas/field-envelope";
