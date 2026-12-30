import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { partitionEntityFiles } from "@cubby/schemas/image";
import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import {
  type NutrientKey,
  TIER1_NUTRIENT_KEYS,
  TIER1_NUTRIENTS,
} from "@cubby/schemas/usda-food";
import { useId, useMemo, useRef, useState } from "react";
import {
  type FieldValues,
  type UseFormReturn,
  useWatch,
} from "react-hook-form";
import { z } from "zod";

import {
  IdentifyProductButton,
  type ProductIdentityFormPort,
} from "~/domains/product/ui/identify-product-with-ai";
import { collectionEditSchema } from "~/entity/editing/collection-edit";
import { useDisplaysFieldError } from "~/entity/editing/displayed-errors";
import type { SpecializedIntentRendererProps } from "~/entity/editing/entity-primitive-fields";
import { mergeOwnedIds } from "~/entity/editing/shared-id-field";
import type { EntityEditRecord } from "~/entity/editing/types";
import { PendingDocumentUpload } from "~/entity/entity-media/pending-document-upload";
import type { PendingImage } from "~/entity/entity-media/pending-image-upload";
import { useEntityOptions } from "~/entity/hooks/use-entity-options";
import { useProductCategories } from "~/entity/hooks/use-product-categories";
import { UsdaFoodSearchField } from "~/entity/picker/with-usda-food-search";
import { basisValueOf } from "~/entity/suggestions/field-suggestion";
import { redundantTokens } from "~/lib/redundant-tokens";
import { Image } from "~/ui/domain/image";
import { ChipsInput } from "~/ui/forms/chips-input";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { NullableNumericField, UnifiedTextField } from "~/ui/forms/form-utils";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { FieldError } from "~/ui/primitives/field";
import { Spinner } from "~/ui/primitives/spinner";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { PrefillFromUrl } from "./prefill-from-url";
import { applyBarcodeLookup } from "./product-barcode-lookup";
import {
  attachedImageWithContentType,
  asPendingImage,
} from "./product-editor-media";
import { ProductIdentifierEditor } from "./product-identifier-editor";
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

/** How a redundant tag's warning names the field it restates. */
const restatedLabel: Readonly<Record<string, string>> = {
  brandName: "the brand",
  classification: "the category",
  feature: "the category family",
  alias: "an alias",
};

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
  const tags = useMemo(() => z.array(z.string()).catch([]).parse(raw), [raw]);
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
          chipWarning={(tag) => {
            const match = redundant.get(tag);
            return match
              ? `Restates ${restatedLabel[match.reason] ?? match.reason}: ${match.matched}`
              : undefined;
          }}
        />
      </FormFieldGroup>
    </Stack>
  );
}

/** Barcodes and store/maker codes over the one `externalIds` draft. */
export function ProductExternalIdsField({
  form,
  field,
  mode,
}: SpecializedIntentRendererProps) {
  const productName = useWatch({ control: form.control, name: "name" });
  const brandName = useSelectedBrandName(form);
  return (
    <ProductIdentifierEditor
      form={form}
      name={field.key}
      creating={mode === "create"}
      productName={basisValueOf(productName)}
      brandName={brandName}
    />
  );
}

/**
 * The scalar primary barcode, for an intent without the identifier collection
 * (`quickDetails`). Where that draft is loaded, its Barcodes group is the only
 * barcode control.
 */
export function ProductBarcodeField(props: SpecializedIntentRendererProps) {
  const collection = useWatch({
    control: props.form.control,
    name: "externalIds",
  });
  return collectionEditSchema.safeParse(collection).success ? (
    <span hidden data-barcode-in-identifiers />
  ) : (
    <ScalarBarcodeField {...props} />
  );
}

/** Provider lookup fills identity and price, resolving its Brand claim to a Vendor reference. */
function ScalarBarcodeField({ form, field }: SpecializedIntentRendererProps) {
  const brands = useProductBrandIngress();
  const [lookupPreview, setLookupPreview] = useState<{
    barcode: string;
    imageUrl: string;
  } | null>(null);
  const [isLookingUp, setIsLookingUp] = useState(false);
  const lookupSeqRef = useRef(0);
  const upcValue = z
    .string()
    .nullable()
    .catch(null)
    .parse(useWatch({ control: form.control, name: field.key }));
  const visibleImageUrl =
    lookupPreview && lookupPreview.barcode === upcValue
      ? lookupPreview.imageUrl
      : null;

  const handleLookup = async () => {
    if (!upcValue) return;
    const queriedBarcode = upcValue;
    const seq = ++lookupSeqRef.current;
    setLookupPreview(null);
    setIsLookingUp(true);
    try {
      const answer = await applyBarcodeLookup({
        form,
        brands,
        barcode: queriedBarcode,
        keepExisting: false,
      });
      if (lookupSeqRef.current !== seq) return;
      const currentBarcode = z
        .string()
        .nullable()
        .catch(null)
        .parse(form.getValues(field.key));
      if (answer?.result.imageUrl && currentBarcode === queriedBarcode) {
        setLookupPreview({
          barcode: queriedBarcode,
          imageUrl: answer.result.imageUrl,
        });
      }
      if (answer?.brandError)
        showErrorToast(new Error(answer.brandError), "Brand was not filled");
    } catch (err) {
      if (lookupSeqRef.current === seq) {
        showErrorToast(err, "UPC lookup failed");
      }
    } finally {
      if (lookupSeqRef.current === seq) {
        setIsLookingUp(false);
      }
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
            <SearchIcon className="size-4" />
          )}
          <span className="ml-1">Lookup</span>
        </Button>
      </Row>
      {visibleImageUrl && (
        <Row align="center" gap="sm" className="text-sm text-muted-foreground">
          <Image
            src={visibleImageUrl}
            alt="Product from UPC lookup"
            width={64}
            height={64}
            displayWidth={64}
            className="rounded border object-contain"
          />
          <span>Preview from UPC lookup</span>
        </Row>
      )}
    </Stack>
  );
}

/** `product.fdc_id`: USDA name search plus the raw FDC id field. */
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

// FDA Nutrition Facts label order: `kcal`, the macro block, then the rest of
// `TIER1_NUTRIENTS` in declaration order — matches `NutritionLabel`'s
// `ROW_ORDER` so the read and edit surfaces stay aligned when the catalog grows.
const LABEL_MACRO_ORDER: readonly NutrientKey[] = [
  "kcal",
  "fat",
  "saturated_fat",
  "cholesterol",
  "sodium",
  "carbs",
  "fiber",
  "protein",
];
const LABEL_NUTRIENT_ORDER: readonly NutrientKey[] = [
  ...LABEL_MACRO_ORDER,
  ...TIER1_NUTRIENT_KEYS.filter((key) => !LABEL_MACRO_ORDER.includes(key)),
];

/**
 * `product.labelNutrition`: a package-label nutrition override, collapsed by
 * default — serving grams gates the rest (see the draft/stored split in
 * `definitions.ts`).
 */
export function ProductLabelNutritionField({
  form,
  field,
}: SpecializedIntentRendererProps) {
  const servingPath = `${field.key}.servingGrams`;
  const sourcePath = `${field.key}.source`;
  const servingGrams = useWatch({ control: form.control, name: servingPath });
  const hasServing = servingGrams != null;
  const formulation = useWatch({
    control: form.control,
    name: `${field.key}.formulation`,
  });
  const [labelOpen, setLabelOpen] = useState(hasServing);
  const [formulaOpen, setFormulaOpen] = useState(
    () =>
      formulation != null &&
      Object.values(formulation).some((value) => value != null && value !== ""),
  );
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
      open={labelOpen || !!labelNutritionError}
      onOpenChange={setLabelOpen}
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
            <Disclosure
              summary="Same formulation across packages"
              open={formulaOpen || !!labelNutritionError}
              onOpenChange={setFormulaOpen}
            >
              <Stack gap="sm">
                <Description>
                  Use the same manufacturer reference on confirmed matches, or
                  enter the variant and ingredients for a label comparison.
                  Package prices stay separate.
                </Description>
                <UnifiedTextField
                  form={form}
                  name={`${field.key}.formulation.manufacturerReference`}
                  placeholder="Manufacturer and formula ID"
                  label="Manufacturer formulation reference"
                  nullable
                />
                <UnifiedTextField
                  form={form}
                  name={`${field.key}.formulation.variant`}
                  placeholder="Brand, flavor and preparation"
                  label="Brand and variant"
                  nullable
                />
                <UnifiedTextField
                  form={form}
                  name={`${field.key}.formulation.ingredients`}
                  placeholder="Ingredients in printed order"
                  label="Full ingredient list"
                  nullable
                />
                <NullableNumericField
                  form={form}
                  step="1"
                  name={`${field.key}.formulation.verifiedFdcId`}
                  placeholder="FDC number"
                  label="Verified USDA food ID"
                />
                <Description>
                  Only a verified match can supply nutrients omitted from this
                  label.
                </Description>
                <UnifiedTextField
                  form={form}
                  name={`${field.key}.formulation.evidence`}
                  placeholder="Manufacturer statement or label comparison"
                  label="How you verified the match"
                  nullable
                />
              </Stack>
            </Disclosure>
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

/**
 * `IdentifyProductButton` writes name/brandId/model/packageForm into the form
 * through its port.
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
export function ProductIdentifyAction({
  form,
  existingImages,
  pendingImages,
  creating = false,
}: {
  form: UseFormReturn<FieldValues>;
  existingImages: readonly PendingImage[];
  pendingImages: readonly PendingImage[];
  creating?: boolean;
}) {
  const removedImageIds = z
    .array(z.string())
    .catch([])
    .parse(useWatch({ control: form.control, name: "removeImageIds" }));
  const identifiable = existingImages.filter(
    (image) => !removedImageIds.includes(image.id),
  );
  return (
    <Stack gap="sm">
      {creating && <PrefillFromUrl form={form} />}
      <IdentifyProductButton
        form={productIdentityFormPort(form)}
        existingImages={identifiable}
        pendingImages={pendingImages}
      />
    </Stack>
  );
}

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
export function ProductManualsField({
  form,
  record,
  onPendingChange,
}: {
  form: UseFormReturn<FieldValues>;
  record?: EntityEditRecord;
  onPendingChange?: (pending: boolean) => void;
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
      onPendingChange={onPendingChange}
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
