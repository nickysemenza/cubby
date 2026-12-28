import {
  productShortcode,
  type ProductShortcode,
} from "@cubby/schemas/identifiers";
import { imageOut, partitionEntityFiles } from "@cubby/schemas/image";
import {
  productImagePurpose,
  publicImageUrl,
} from "@cubby/schemas/image-summary";
import { lazy, Suspense } from "react";
import { useWatch } from "react-hook-form";
import { z } from "zod";

import { FoodEditImpactBanner } from "~/domains/nutrition/ui/food-edit-impact-banner";
import type {
  EntityEditorMediaInput,
  EntityEditorMediaOutput,
} from "~/entity/editing/editor-presentations";
import type { PendingImage } from "~/entity/entity-media/pending-image-upload";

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
}: EntityEditorMediaInput): EntityEditorMediaOutput {
  const productId = productShortcode.safeParse(record?.id).data;
  const labelImages = z
    .array(attachedImageWithContentType)
    .catch([])
    .parse(record?.labelImages);
  const extraExistingImages =
    partitionEntityFiles(labelImages).images.map(asPendingImage);
  return {
    actions: (
      <Suspense fallback={null}>
        <ProductIdentifyAction
          form={form}
          existingImages={existingImages}
          pendingImages={pendingImages}
          creating={!record}
        />
      </Suspense>
    ),
    extraExistingImages,
    documents: (
      <Suspense fallback={null}>
        {productId && (
          <ProductNutritionEditImpact form={form} productId={productId} />
        )}
        <ProductManualsField form={form} record={record} />
      </Suspense>
    ),
  };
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
