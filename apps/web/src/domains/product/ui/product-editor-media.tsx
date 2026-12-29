import { resolvedListSchema } from "@cubby/schemas/field-resolution";
import {
  productShortcode,
  type ProductShortcode,
} from "@cubby/schemas/identifiers";
import { imageOut, partitionEntityFiles } from "@cubby/schemas/image";
import {
  productImagePurpose,
  publicImageUrl,
} from "@cubby/schemas/image-summary";
import { productCategoryFeature } from "@cubby/schemas/product-category-fields";
import { lazy, Suspense } from "react";
import { useFormState, useWatch } from "react-hook-form";
import { z } from "zod";

import { FoodEditImpactBanner } from "~/domains/nutrition/ui/food-edit-impact-banner";
import type {
  EntityEditorMediaInput,
  EntityEditorMediaOutput,
} from "~/entity/editing/editor-presentations";
import type { PendingImage } from "~/entity/entity-media/pending-image-upload";
import { readRecordField } from "~/entity/entity-references";

const ProductIdentifyAction = lazy(() =>
  import("./product-editor-fields").then((m) => ({
    default: m.ProductIdentifyAction,
  })),
);
const ProductManualsField = lazy(() =>
  import("./product-editor-fields").then((m) => ({
    default: m.ProductManualsField,
  })),
);

export const attachedImageWithContentType = imageOut.extend({
  purpose: productImagePurpose.nullable(),
});
export const asPendingImage = (
  image: z.output<typeof attachedImageWithContentType>,
): PendingImage => ({
  id: image.id,
  url: publicImageUrl(image) ?? "",
  filename: image.filename,
  key: image.key,
  ...(image.purpose ? { purpose: image.purpose } : {}),
});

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
  onDocumentsPendingChange,
}: EntityEditorMediaInput): EntityEditorMediaOutput {
  const productId = productShortcode.safeParse(record?.id).data;
  const labelImages = z
    .array(attachedImageWithContentType)
    .catch([])
    .parse(record?.labelImages);
  const extraExistingImages =
    partitionEntityFiles(labelImages).images.map(asPendingImage);
  const apparel =
    record &&
    readRecordField(
      record,
      "categoryFeature",
      productCategoryFeature.nullish(),
    ) === "apparel";
  const owners = apparel
    ? readRecordField(record, "owners", resolvedListSchema.nullish())
    : null;
  const knownOwners = (owners ?? []).filter(
    ({ ref, inherited }) =>
      ref?.entityKind === "ledgerParty" || (ref === null && !inherited),
  );
  return {
    actions: (
      <>
        {knownOwners.length > 1 && (
          <SharedGarmentEditWarning
            form={form}
            owners={knownOwners.map(({ label }) => label)}
          />
        )}
        <Suspense fallback={null}>
          <ProductIdentifyAction
            form={form}
            existingImages={existingImages}
            pendingImages={pendingImages}
            creating={!record}
          />
        </Suspense>
      </>
    ),
    extraExistingImages,
    documents: (
      <Suspense fallback={null}>
        {productId && (
          <ProductNutritionEditImpact form={form} productId={productId} />
        )}
        <ProductManualsField
          form={form}
          record={record}
          onPendingChange={onDocumentsPendingChange}
        />
      </Suspense>
    ),
  };
}

const sharedGarmentFields = [
  "name",
  "brandId",
  "size",
  "garmentType",
  "color",
  "colorFamily",
  "secondaryColorFamily",
];
const ownerList = new Intl.ListFormat("en", { type: "conjunction" });

function SharedGarmentEditWarning({
  form,
  owners,
}: {
  form: EntityEditorMediaInput["form"];
  owners: string[];
}) {
  const { dirtyFields } = useFormState({
    control: form.control,
    name: sharedGarmentFields,
    exact: true,
  });
  return (
    <output className="contents">
      {sharedGarmentFields.some((field) => dirtyFields[field] === true) && (
        <span className="block rounded border border-warning bg-warning-surface p-2 text-xs text-warning-ink">
          Saving updates the garment details shared by this product’s inventory.
          Listed owners include {ownerList.format(owners)}.
        </span>
      )}
    </output>
  );
}

function ProductNutritionEditImpact({
  form,
  productId,
}: {
  form: EntityEditorMediaInput["form"];
  productId: ProductShortcode;
}) {
  const [servingGrams, kcal] = useWatch({
    control: form.control,
    name: ["labelNutrition.servingGrams", "labelNutrition.nutrients.kcal"],
  });
  const proposedKcalPer100g =
    typeof servingGrams === "number" &&
    servingGrams > 0 &&
    typeof kcal === "number" &&
    kcal >= 0
      ? (kcal / servingGrams) * 100
      : undefined;
  return (
    <FoodEditImpactBanner
      subject={{ kind: "product", productId }}
      proposedKcalPer100g={proposedKcalPer100g}
    />
  );
}
