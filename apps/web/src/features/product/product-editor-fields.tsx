import {
  externalIdInput,
  identifierKindPresentation,
  externalIdKind,
} from "@cubby/schemas/external-id";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { imageOut, partitionEntityFiles } from "@cubby/schemas/image";
import { publicImageUrl } from "@cubby/schemas/image-summary";
import type { UnitMappingInput } from "@cubby/schemas/unitmapping";
import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import { redundantTokens } from "@cubby/shared/redundant-tokens";
import { type NutrientKey, TIER1_NUTRIENTS } from "@cubby/usda";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useRef, useState } from "react";
import {
  type FieldValues,
  type UseFormReturn,
  useWatch,
} from "react-hook-form";
import { z } from "zod";

import { ProductExternalIds } from "~/entity/components/product-external-ids";
import { collectionEditSchema } from "~/entity/editing/collection-edit";
import { useDisplaysFieldError } from "~/entity/editing/displayed-errors";
import { structuredSchemaFor } from "~/entity/editing/structured-schema";
import { StructuredValueField } from "~/entity/editing/structured-value-field";
import { PendingDocumentUpload } from "~/entity/entity-media/pending-document-upload";
import type { PendingImage } from "~/entity/entity-media/pending-image-upload";
import { useEntityOptions } from "~/entity/hooks/use-entity-options";
import { useProductCategories } from "~/entity/hooks/use-product-categories";
import { UsdaFoodSearchField } from "~/entity/picker/with-usda-food-search";
import { basisValueOf } from "~/entity/suggestions/field-suggestion";
import { ExternalIdKindSuggestion } from "~/features/product/external-id-kind-suggestion";
import { IdentifyProductButton } from "~/features/product/identify-product-with-ai";
import { UnitMappingPairField } from "~/features/units/unit-mapping-pair-field";
import { upc as upcLookup } from "~/integrations/tanstack-query/generated/domains/upc.gen";
import { barcodeForLookup } from "~/lib/barcode";
import { showErrorToast } from "~/ui/feedback/error-details";
import { ArrayFieldManager } from "~/ui/forms/array-field-manager";
import { ChipsInput } from "~/ui/forms/chips-input";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { NullableNumericField, UnifiedTextField } from "~/ui/forms/form-utils";
import { Disclosure } from "~/ui/layout/disclosure";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Image } from "~/ui/media/image";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { FieldError } from "~/ui/primitives/field";
import { Spinner } from "~/ui/primitives/spinner";
import { Description } from "~/ui/text/description";

import type {
  EntityEditorMediaInput,
  EntityEditorMediaOutput,
} from "../../entity/editing/editor-presentations";
import type { SpecializedIntentRendererProps } from "../../entity/editing/entity-primitive-fields";
import { mergeOwnedIds } from "../../entity/editing/shared-id-field";
import type { EntityEditRecord } from "../../entity/editing/types";
import { PrefillFromUrl } from "./prefill-from-url";
import { useProductBrandIngress } from "./use-product-brand-ingress";

/** The label of the Brand currently selected in the form's `brandId`, so
 * name checks follow create, replace and clear rather than the loaded
 * `brandName` projection. `undefined` while the Vendor roster is loading, so
 * callers can wait instead of asking with no Brand. */
function useSelectedBrandName(
  form: UseFormReturn<FieldValues>,
): string | null | undefined {
  const brandId = basisValueOf(
    useWatch({ control: form.control, name: "brandId" }),
  );
  const { items, isLoading } = useEntityOptions("vendor", {
    enabled: brandId != null,
  });
  if (brandId == null) return null;
  const label = items.find((item) => item.id === brandId)?.label;
  return label ?? (isLoading ? undefined : null);
}

/** Compatibility tags with redundant-token suggestions. */
export function ProductTagsField({
  form,
  field,
}: SpecializedIntentRendererProps) {
  const tagsId = useId();
  const brandName = useSelectedBrandName(form);
  const [aliases, categoryId] = useWatch({
    control: form.control,
    name: ["aliases", "categoryId"],
  });
  const { categories } = useProductCategories();
  const category = useMemo(
    () =>
      categories.find((candidate) => candidate.id === basisValueOf(categoryId)),
    [categories, categoryId],
  );
  const raw = useWatch({ control: form.control, name: field.key });
  const value = z.array(z.string()).catch([]).parse(raw);
  const tags = value;
  const redundant = useMemo(
    () =>
      new Map(
        redundantTokens({
          values: tags,
          restating: {
            brandName: brandName ?? null,
            classification: (category
              ? (fieldValueOf(category.fields.path) ?? [])
              : []
            ).map((node) => node.name),
            feature: category ? fieldValueOf(category.fields.feature) : null,
            alias: z.array(z.string()).catch([]).parse(aliases),
          },
        }).map((match) => [match.value, match]),
      ),
    [tags, brandName, category, aliases],
  );
  const write = (nextTags: string[]) =>
    form.setValue(field.key, nextTags, {
      shouldDirty: true,
    });
  return (
    <Stack gap="sm">
      <FormFieldGroup label="Tags" htmlFor={tagsId}>
        <ChipsInput
          id={tagsId}
          value={tags}
          onChange={write}
          placeholder="e.g. grinder-4.5in, M18"
          chipClassName={(tag) =>
            redundant.has(tag) ? "border-warning text-warning-ink" : undefined
          }
          renderChip={(tag) => {
            const match = redundant.get(tag);
            return (
              <span
                title={
                  match
                    ? `Restates ${match.reason}: ${match.matched}`
                    : undefined
                }
              >
                {tag}
              </span>
            );
          }}
        />
      </FormFieldGroup>
    </Stack>
  );
}

/**
 * `product.unitMappings`: the "A = B" conversion/price-edge editor, ported
 * from the retired `ProductUnitMappings`. Row `id`s round-trip through
 * `FieldOptions.initial` (`definitions.ts`) so resending an untouched row
 * updates it in place instead of delete+recreate — the same MCP contract
 * `find/get/list` document for `unitMappings[].id`.
 */
export function ProductUnitMappingsField({
  form,
  field,
}: SpecializedIntentRendererProps) {
  return (
    <ArrayFieldManager<UnitMappingInput>
      form={form}
      name={field.key}
      title="Unit conversions"
      addButtonText="Add conversion"
      emptyValue={{
        a: { value: 1, unit: "" },
        b: { value: 1, unit: "" },
        source: null,
      }}
    >
      {(_, index) => (
        <UnitMappingPairField
          form={form}
          valueAPath={`${field.key}.${index}.a.value`}
          unitAPath={`${field.key}.${index}.a.unit`}
          valueBPath={`${field.key}.${index}.b.value`}
          unitBPath={`${field.key}.${index}.b.unit`}
          sourcePath={`${field.key}.${index}.source`}
          showSource
        />
      )}
    </ArrayFieldManager>
  );
}

/** The identifier adapter supplies row vocabulary and the existing kind suggestion to the generic editor. */
export function ProductExternalIdsField({
  form,
  field,
  entity,
  mode,
}: SpecializedIntentRendererProps) {
  const productName = useWatch({ control: form.control, name: "name" });
  const brandName = useSelectedBrandName(form);
  const queryClient = useQueryClient();
  const schema = structuredSchemaFor(queryClient, entity, field.key);
  const collection = "collection" in field ? field.collection : undefined;
  if (
    !schema ||
    !collection ||
    collection.key === "value" ||
    !("primary" in collection) ||
    !collection.primary
  )
    throw new Error("Identifier controls need declared collection metadata.");
  const labeled =
    "array" in schema.node && "object" in schema.node.array.item.node
      ? {
          ...schema,
          node: {
            array: {
              ...schema.node.array,
              item: {
                ...schema.node.array.item,
                node: {
                  object: {
                    ...schema.node.array.item.node.object,
                    fields: schema.node.array.item.node.object.fields.map(
                      (child) =>
                        child.key === "kind" && "enum" in child.schema.node
                          ? {
                              ...child,
                              schema: {
                                ...child.schema,
                                node: {
                                  enum: {
                                    options: child.schema.node.enum.options.map(
                                      (option) => ({
                                        ...option,
                                        label:
                                          identifierKindPresentation[
                                            externalIdKind.parse(option.value)
                                          ].label,
                                      }),
                                    ),
                                  },
                                },
                              },
                            }
                          : child,
                    ),
                  },
                },
              },
            },
          },
        }
      : schema;
  return (
    <StructuredValueField
      form={form}
      name={field.key}
      label={field.label}
      schema={labeled}
      creating={mode === "create"}
      collection={{ key: collection.key, primary: collection.primary }}
      newRow={(row) => ({ ...row, kind: "" })}
      rowSummary={(row) => {
        const parsed = externalIdInput.safeParse(row);
        return parsed.success ? (
          <ProductExternalIds identifiers={[parsed.data]} />
        ) : (
          Object.values(row)
            .filter((value) => typeof value === "string")
            .join(" · ")
        );
      }}
      rowHelper={(path) => (
        <ExternalIdKindSuggestion
          form={form}
          kindPath={`${path}.kind`}
          sourcePath={`${path}.source`}
          externalIdPath={`${path}.externalId`}
          urlPath={`${path}.url`}
          productName={basisValueOf(productName)}
          brandName={brandName}
        />
      )}
    />
  );
}

/** Provider lookup fills identity and price, resolving its Brand claim to a Vendor reference. */
export function ProductBarcodeField({
  form,
  field,
  mode,
}: SpecializedIntentRendererProps) {
  const brands = useProductBrandIngress();
  const [lookupImageUrl, setLookupImageUrl] = useState<string | null>(null);
  const [isLookingUp, setIsLookingUp] = useState(false);
  const upcValue = z
    .string()
    .nullable()
    .catch(null)
    .parse(useWatch({ control: form.control, name: field.key }));
  const collection = useWatch({ control: form.control, name: "externalIds" });
  if (mode === "edit" && collectionEditSchema.safeParse(collection).success)
    return null;

  const handleLookup = async () => {
    if (!upcValue) return;
    setIsLookingUp(true);
    try {
      const result = await upcLookup.lookup.call({
        upc: barcodeForLookup(upcValue),
      });
      if (result) {
        if (result.name)
          form.setValue("name", result.name, { shouldDirty: true });
        const brandId = await brands.resolve(
          result.brand ?? result.manufacturer,
        );
        if (brandId) form.setValue("brandId", brandId, { shouldDirty: true });
        if (result.priceDollars) {
          form.setValue("price", result.priceDollars, { shouldDirty: true });
        }
        if (result.imageUrl) setLookupImageUrl(result.imageUrl);
      }
    } catch (err) {
      showErrorToast(err, "UPC lookup failed");
    } finally {
      setIsLookingUp(false);
    }
  };

  return (
    <Stack gap="sm">
      <Row align="end" gap="sm">
        <div className="flex-1">
          <UnifiedTextField
            form={form}
            name={field.key}
            label={field.label}
            placeholder="12-digit UPC code"
            nullable
          />
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={() => void handleLookup()}
          disabled={isLookingUp || !upcValue}
        >
          {isLookingUp ? (
            <Spinner aria-hidden="true" />
          ) : (
            <MagnifyingGlassIcon className="size-4" />
          )}
          <span className="ml-1">Lookup</span>
        </Button>
      </Row>
      {lookupImageUrl && (
        <Row align="center" gap="sm" className="text-sm text-muted-foreground">
          <Image
            src={lookupImageUrl}
            alt="Product from UPC lookup"
            width={64}
            height={64}
            displayWidth={64}
            className="rounded border object-contain"
          />
          <span>Image will be imported on save</span>
        </Row>
      )}
    </Stack>
  );
}

/** `product.fdc_id`: a USDA name search (sets `fdc_id` and, when the name is
 * still blank, `name`) plus the raw FDC id field — ported from the retired
 * `UsdaFoodSearchField` wiring in `ProductCommerceFields`. */
export function ProductUsdaFoodField({
  form,
  field,
}: SpecializedIntentRendererProps) {
  const [name, fdcValue, upcValue] = useWatch({
    control: form.control,
    name: ["name", field.key, "barcode"],
  });
  const handleSelect = (food: UsdaFoodListRow) => {
    form.setValue(field.key, food.fdc_id, { shouldDirty: true });
    if (!basisValueOf(name)) {
      form.setValue("name", food.foodInfo.description ?? "", {
        shouldDirty: true,
      });
    }
  };
  return (
    <Stack gap="sm">
      <UsdaFoodSearchField
        initialQuery={basisValueOf(name) ?? undefined}
        onSelect={handleSelect}
      />
      <NullableNumericField
        form={form}
        step="1"
        name={field.key}
        label={field.label}
        placeholder="set via USDA search above"
      />
      {(basisValueOf(upcValue) || basisValueOf(fdcValue)) && (
        <Description size="xs">
          USDA link:{" "}
          {basisValueOf(fdcValue) ? "via FDC id (explicit)" : "via UPC (auto)"}
        </Description>
      )}
    </Stack>
  );
}

// FDA Nutrition Facts label order: the macro block, then `TIER1_NUTRIENTS`'
// own grouping — matches `NutritionLabel`'s `ROW_ORDER` so the read and edit
// surfaces agree on nutrient ordering.
const LABEL_NUTRIENT_ORDER: readonly NutrientKey[] = [
  "kcal",
  "fat",
  "saturated_fat",
  "cholesterol",
  "sodium",
  "carbs",
  "fiber",
  "protein",
  "calcium",
  "iron",
  "potassium",
  "vitamin_d",
  "magnesium",
  "zinc",
  "selenium",
  "vitamin_a",
  "vitamin_e",
  "vitamin_k",
  "vitamin_c",
  "vitamin_b6",
  "vitamin_b12",
  "folate",
];

/**
 * `product.labelNutrition`: a package-label nutrition override, collapsed by
 * default — serving grams gates the rest (see the draft/stored split in
 * `definitions.ts`). Ported from the retired `LabelNutritionFields`, at
 * `field.key`-rooted paths instead of a caller-supplied `paths` prop.
 */
export function ProductLabelNutritionField({
  form,
  field,
}: SpecializedIntentRendererProps) {
  const servingPath = `${field.key}.servingGrams`;
  const sourcePath = `${field.key}.source`;
  const servingGrams = useWatch({ control: form.control, name: servingPath });
  const hasServing = servingGrams != null;
  const inferredPath = `${field.key}.inferredZeroNutrients`;
  const inferredZeroNutrients = z
    .array(z.string())
    .catch([])
    .parse(useWatch({ control: form.control, name: inferredPath }));
  useDisplaysFieldError(form.control, field.key);
  // SAFETY: `formState.errors[field.key]` is a plain `FieldError` for this
  // whole-object field (the kernel's `validate` attaches it to `field.key`
  // directly, see `productLabelNutritionValidate`), not a nested error tree.
  const labelNutritionError = form.formState.errors[field.key] as
    | { message?: string }
    | undefined;

  return (
    <Disclosure
      summary={`Package label${hasServing ? "" : " (optional)"}`}
      defaultOpen={form.getValues(servingPath) != null}
    >
      <Stack gap="sm">
        <NullableNumericField
          form={form}
          step="1"
          name={servingPath}
          label="Serving size, as printed (g)"
          placeholder="e.g. 44"
        />
        {hasServing && (
          <>
            <UnifiedTextField
              form={form}
              name={sourcePath}
              label="Source"
              placeholder="e.g. Hero package label"
              nullable
            />
            <div className="grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-3">
              {LABEL_NUTRIENT_ORDER.map((key) => {
                const info = TIER1_NUTRIENTS[key];
                return (
                  <Stack gap="xs" key={key}>
                    <NullableNumericField
                      form={form}
                      step="0.1"
                      name={`${field.key}.nutrients.${key}`}
                      label={`${info.displayName} (${info.unit.toLowerCase()})`}
                      placeholder="Unknown"
                    />
                    <label
                      htmlFor={`${field.key}-inferred-${key}`}
                      className="flex items-center gap-2 text-xs text-muted-foreground"
                    >
                      <Checkbox
                        id={`${field.key}-inferred-${key}`}
                        checked={inferredZeroNutrients.includes(key)}
                        onCheckedChange={(checked) => {
                          const next = inferredZeroNutrients.filter(
                            (value) => value !== key,
                          );
                          form.setValue(
                            inferredPath,
                            checked ? [...next, key] : next,
                            { shouldDirty: true },
                          );
                          if (checked)
                            form.setValue(
                              `${field.key}.nutrients.${key}`,
                              null,
                              { shouldDirty: true },
                            );
                        }}
                      />
                      Inferred zero from label evidence
                    </label>
                  </Stack>
                );
              })}
            </div>
            {inferredZeroNutrients.length > 0 && (
              <UnifiedTextField
                form={form}
                name={`${field.key}.inferenceEvidence`}
                label="Evidence for inferred zeros"
                placeholder="Transcribe the panel's explicit statement, or record your reviewed confirmation"
                nullable
              />
            )}
            <Description>
              Blank fields remain unknown. Enter printed numbers as measured
              values; infer zero only from explicit evidence.
            </Description>
          </>
        )}
        <FieldError errors={[labelNutritionError]} />
      </Stack>
    </Disclosure>
  );
}

/** The form port `IdentifyProductButton` accepts — see its own `form` prop. */
interface ProductIdentityFormPort {
  setValue(update: {
    field: "name" | "brandId" | "model";
    value: string;
  }): void;
}

/**
 * `IdentifyProductButton` writes name/brandId/model into the form through
 * a small port, the same shape the retired `product-form-fields.tsx` used.
 */
function productIdentityFormPort(
  form: UseFormReturn<FieldValues>,
): ProductIdentityFormPort {
  return {
    setValue: (update) =>
      form.setValue(update.field, update.value, { shouldDirty: true }),
  };
}

/**
 * The product `media` hook's `actions` slot: a just-removed existing image
 * is client-only until save, so it stays out of the identify read set —
 * otherwise the model would be asked to read a photo the operator is mid-
 * detaching (the regression `IdentifyProductButton`'s own doc comment names).
 */
function ProductIdentifyAction({
  form,
  existingImages,
  pendingImages,
}: {
  form: UseFormReturn<FieldValues>;
  existingImages: readonly PendingImage[];
  pendingImages: readonly PendingImage[];
}) {
  const removedImageIds = z
    .array(z.string())
    .catch([])
    .parse(useWatch({ control: form.control, name: "removeImageIds" }));
  const identifiable = existingImages.filter(
    (image) => !removedImageIds.includes(image.id),
  );
  return (
    <IdentifyProductButton
      form={productIdentityFormPort(form)}
      existingImages={[...identifiable]}
      pendingImages={[...pendingImages]}
    />
  );
}

const attachedImageWithContentType = imageOut.extend({
  purpose: z.enum(["item", "label"]).nullable(),
});
const asPendingImage = (
  image: z.output<typeof attachedImageWithContentType>,
): PendingImage => ({
  id: image.id,
  url: publicImageUrl(image) ?? "",
  filename: image.filename,
  key: image.key,
  ...(image.purpose ? { purpose: image.purpose } : {}),
});

/**
 * The product `media` hook's `documents` slot: manuals share the Product
 * `images` relation with item/label photos, distinguished only by content
 * type (`partitionEntityFiles`) — they can live in either `record.images` or
 * `record.labelImages`. Its uploads/removals write into the shared
 * `pendingImageIds`/`removeImageIds` the image block owns, merging rather
 * than overwriting (`entity-edit-dialog-content.tsx`'s own matching merge on
 * the image side) — each writer tracks and replaces only the slice of the
 * shared array it previously contributed.
 */
function ProductManualsField({
  form,
  record,
}: {
  form: UseFormReturn<FieldValues>;
  record?: EntityEditRecord;
}) {
  // `EntityEditRecord.id` is always a string; no narrowing needed.
  const documentFolder = record?.id;
  const existingDocuments = useMemo(() => {
    const images = z
      .array(attachedImageWithContentType)
      .catch([])
      .parse(record?.images);
    const labelImages = z
      .array(attachedImageWithContentType)
      .catch([])
      .parse(record?.labelImages);
    return partitionEntityFiles([...images, ...labelImages]).documents.map(
      (document) => ({ ...asPendingImage(document), size: undefined }),
    );
  }, [record]);
  const ownPendingDocumentIds = useRef<readonly string[]>([]);
  const ownRemovedDocumentIds = useRef<readonly string[]>([]);
  return (
    <PendingDocumentUpload
      entityKind="PRODUCT"
      folder={documentFolder}
      existingDocuments={existingDocuments}
      onDocumentsChange={(documents) =>
        mergeOwnedIds(
          form,
          "pendingImageIds",
          ownPendingDocumentIds,
          documents.map((document) => document.id),
        )
      }
      onExistingDocumentsRemove={(removedIds) =>
        mergeOwnedIds(form, "removeImageIds", ownRemovedDocumentIds, removedIds)
      }
    />
  );
}

/**
 * Product's `EntityEditorPresentation.media` hook: `IdentifyProductButton`
 * as `actions`, `record.labelImages`' displayable images merged into the
 * gallery as `extraExistingImages`, and the manuals dropzone as `documents`.
 */
export function productMedia({
  form,
  record,
  pendingImages,
  existingImages,
}: EntityEditorMediaInput): EntityEditorMediaOutput {
  const labelImages = z
    .array(attachedImageWithContentType)
    .catch([])
    .parse(record?.labelImages);
  const extraExistingImages =
    partitionEntityFiles(labelImages).images.map(asPendingImage);
  return {
    actions: (
      <Stack gap="sm">
        {!record && <PrefillFromUrl form={form} />}
        <ProductIdentifyAction
          form={form}
          existingImages={existingImages}
          pendingImages={pendingImages}
        />
      </Stack>
    ),
    extraExistingImages,
    documents: <ProductManualsField form={form} record={record} />,
  };
}
