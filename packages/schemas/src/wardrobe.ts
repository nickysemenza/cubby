import { z } from "zod";

import { dateTime } from "./codec";
import { garmentType } from "./garment";
import {
  imageShortcode,
  inventoryShortcode,
  ledgerPartyShortcode,
  productShortcode,
  vendorShortcode,
} from "./identifier-fields";
import { productColorFamily, productSwatchHex } from "./product-color";
import { shortcodeSchema } from "./values/shortcode";
import { withNativeMeta } from "./values/native-schema-meta";

const memberId = ledgerPartyShortcode;
const lookId = shortcodeSchema("inventorySet");
const productIds = z.array(productShortcode).min(1).max(30);
const filteredProducts = z.array(productShortcode).max(80);
const undoToken = z.uuid();
const label = z.string();

export const wardrobeColorFilter = withNativeMeta(
  z.enum([...productColorFamily.options, "none"]),
  { swiftType: "String" },
);

export const wardrobeInput = z.object({
  q: z.string().trim().max(240).optional(),
  color: wardrobeColorFilter.optional(),
  cursor: z.string().min(1).max(2048).optional(),
  pageSize: z.int().min(1).max(100).optional(),
});
export type WardrobeInput = z.infer<typeof wardrobeInput>;

const wardrobeTile = z
  .object({
    id: inventoryShortcode,
    name: label,
    size: label.nullable(),
    place: label,
    color: wardrobeColorFilter.nullable(),
    photoUrl: z.url().nullable(),
    quantity: z.number().positive(),
    unit: label,
  })
  .meta({ id: "WardrobeTile" });

export const wardrobeOut = z.object({
  items: z.array(wardrobeTile),
  colors: z.array(
    z.object({
      value: wardrobeColorFilter,
      hex: productSwatchHex.nullable(),
      count: z.int().positive(),
    }),
  ),
  total: z.int().nonnegative(),
  filteredTotal: z.int().nonnegative(),
  nextCursor: z.string().nullable(),
});
export type WardrobeOut = z.infer<typeof wardrobeOut>;

export const productFitVerdict = z
  .enum(["fits", "tooSmall", "tooLarge", "afterAlterations"])
  .meta({ id: "ProductFitVerdict" });
const wardrobeMember = z
  .object({ id: memberId, name: label })
  .meta({ id: "WardrobeMember" });

const productFitRecord = z
  .object({
    productId: productShortcode,
    memberId,
    memberName: label,
    canEdit: z.boolean(),
    verdict: productFitVerdict,
    updatedAt: dateTime,
  })
  .meta({ id: "ProductFitRecord" });

export const wardrobeFitsInput = z.strictObject({
  memberId: memberId.optional(),
  productId: productShortcode.optional(),
});
export const wardrobeFitsOut = z.object({
  fits: z.array(productFitRecord),
  members: z.array(wardrobeMember),
  viewerMemberId: memberId.nullable(),
});
export const setProductFitInput = z.strictObject({
  actionId: z.uuid(),
  productId: productShortcode,
  verdict: productFitVerdict.nullable(),
});
export const setProductFitOut = z.object({
  fit: productFitRecord.nullable(),
  undoToken: undoToken.nullable(),
});

const wardrobeFitChoice = z
  .object({
    productId: productShortcode,
    name: label,
    vendorId: vendorShortcode.nullable(),
    brand: label.nullable(),
    garmentType: label.nullable(),
    cut: label.nullable(),
    size: label.nullable(),
    verdict: productFitVerdict.nullable(),
  })
  .meta({ id: "WardrobeFitChoice" });
export const wardrobeFitComparisonInput = z.strictObject({
  memberId: memberId.optional(),
  productId: productShortcode.optional(),
  vendorId: vendorShortcode.optional(),
  garmentType: garmentType.optional(),
  cut: z.string().trim().min(1).max(120).optional(),
  size: z.string().trim().min(1).max(120).optional(),
});
export const wardrobeFitComparisonOut = z.object({
  confirmed: z.array(wardrobeFitChoice),
  altered: z.array(wardrobeFitChoice),
  otherJudgments: z.array(wardrobeFitChoice),
  unconfirmed: z.array(wardrobeFitChoice),
});

export const logProductUseInput = z.strictObject({
  productIds,
  localDate: z.iso.date(),
  actionId: z.uuid(),
});
export const logProductUseOut = z.object({
  recordedProductIds: z.array(productShortcode),
  undoToken: undoToken.nullable(),
});
export const undoWardrobeInput = z.strictObject({ undoToken });
export const undoWardrobeOut = z.object({ undone: z.boolean() });

const wardrobeLookPiece = z
  .object({
    productId: productShortcode,
    name: label,
    available: z.boolean(),
  })
  .meta({ id: "WardrobeLookPiece" });
const wardrobeLook = z
  .object({
    id: lookId,
    authorMemberId: memberId,
    authorName: label,
    canEdit: z.boolean(),
    name: label,
    inspirationImageId: imageShortcode.nullable(),
    pieces: z.array(wardrobeLookPiece),
    updatedAt: dateTime,
  })
  .meta({ id: "WardrobeLook" });
export const wardrobeLooksInput = z.strictObject({
  memberId: memberId.optional(),
});
export const wardrobeLooksOut = z.object({
  looks: z.array(wardrobeLook),
  members: z.array(wardrobeMember),
  viewerMemberId: memberId.nullable(),
});
export const saveWardrobeLookInput = z.strictObject({
  actionId: z.uuid(),
  id: lookId.optional(),
  name: z.string().trim().min(1).max(120),
  productIds,
  inspirationImageId: imageShortcode.nullable().optional(),
  shareInspirationImage: z.boolean().optional(),
});
export const saveWardrobeLookOut = z.object({
  look: wardrobeLook,
  undoToken: undoToken.nullable(),
});
export const deleteWardrobeLookInput = z.strictObject({
  actionId: z.uuid(),
  id: lookId,
});
export const deleteWardrobeLookOut = z.object({
  undoToken: undoToken.nullable(),
});

const wardrobeOwnershipBucket = z
  .object({
    label,
    count: z.number().nonnegative(),
    productIds: z.array(productShortcode),
    /** The shade to draw beside a color; null for any other group. */
    hex: productSwatchHex.nullable(),
  })
  .meta({ id: "WardrobeOwnershipBucket" });
const wardrobeWearSummary = z
  .object({
    productId: productShortcode,
    name: label,
    loggedDays: z.int().positive(),
  })
  .meta({ id: "WardrobeWearSummary" });
export const wardrobeInsightsInput = z
  .strictObject({
    memberId: memberId.optional(),
    startDate: z.iso.date().optional(),
    endDate: z.iso.date().optional(),
  })
  .refine(
    ({ startDate, endDate }) => !startDate || !endDate || startDate <= endDate,
    "Choose an end date on or after the start date.",
  );
export const wardrobeInsightsOut = z.object({
  brands: z.array(wardrobeOwnershipBucket),
  colors: z.array(wardrobeOwnershipBucket),
  wear: z.array(wardrobeWearSummary),
  members: z.array(wardrobeMember),
  viewerMemberId: memberId.nullable(),
});

const wardrobeDescription = z.object({
  name: label,
  brand: label.nullable(),
  garmentType: label.nullable(),
  color: label.nullable(),
  cut: label.nullable(),
});
const wardrobeStyleCandidatePreview = wardrobeDescription
  .extend({
    productId: productShortcode,
  })
  .meta({ id: "WardrobeStyleCandidatePreview" });
export const wardrobeStylePreviewInput = z.strictObject({
  anchorProductId: productShortcode.optional(),
  candidateProductIds: filteredProducts.min(1),
  excludedProductIds: filteredProducts,
});
export const wardrobeStylePreviewOut = z.object({
  candidates: z.array(wardrobeStyleCandidatePreview),
  previewToken: z.string(),
});
const wardrobeInspirationImage = z
  .strictObject({
    mediaType: z.enum(["image/jpeg", "image/png", "image/webp"]),
    base64: z.base64().min(1).max(2_800_000),
  })
  .meta({ id: "WardrobeInspirationImage" });
const styleRequest = z.string().trim().min(1).max(1200);
export const styleWardrobeInput = wardrobeStylePreviewInput.extend({
  request: styleRequest,
  previewToken: z.string().min(1).max(256),
  inspirationImage: wardrobeInspirationImage.optional(),
  consent: z.literal(true),
});
const optionText = {
  reason: z.string().trim().min(1).max(500),
  gaps: z.array(z.string().trim().min(1).max(200)).max(5),
};
const wardrobeStyleOption = z
  .object({
    productIds: z.array(productShortcode).min(1).max(12),
    ...optionText,
  })
  .meta({ id: "WardrobeStyleOption" });
export const styleWardrobeOut = z.object({
  options: z.array(wardrobeStyleOption).max(2),
});

const providerRef = z.string().regex(/^p[1-9][0-9]*$/);
export const wardrobeStyleProviderOut = z.strictObject({
  options: z
    .array(
      z.strictObject({
        refs: z.array(providerRef).min(1).max(12),
        ...optionText,
      }),
    )
    .max(2),
});
const wardrobeStyleProviderInput = z.strictObject({
  anchorRef: providerRef.optional(),
  request: styleRequest,
  candidates: z.array(wardrobeDescription.extend({ ref: providerRef })),
  inspirationImage: wardrobeInspirationImage.optional(),
});
export type WardrobeStyleProviderInput = z.infer<
  typeof wardrobeStyleProviderInput
>;
export type WardrobeStyleProviderOut = z.infer<typeof wardrobeStyleProviderOut>;
export type ProductFitVerdict = z.infer<typeof productFitVerdict>;

const wardrobeOutfitSlot = z
  .enum(["top", "bottom", "onePiece", "shoes", "outerwear", "accessory"])
  .meta({ id: "WardrobeOutfitSlot" });
export type WardrobeOutfitSlot = z.infer<typeof wardrobeOutfitSlot>;

const wardrobeOutfitPiece = z
  .object({
    id: inventoryShortcode,
    productId: productShortcode,
    title: label,
    type: label.nullable(),
    slot: wardrobeOutfitSlot.nullable(),
    color: label.nullable(),
    secondaryColor: label.nullable(),
    photoUrl: z.url().nullable(),
    availableQuantity: z.number().nonnegative(),
  })
  .meta({ id: "WardrobeOutfitPiece" });
export type WardrobeOutfitPiece = z.infer<typeof wardrobeOutfitPiece>;

const wardrobeOutfit = z
  .object({
    id: z.string(),
    pieces: z.array(wardrobeOutfitPiece),
    explanation: z.string(),
    gaps: z.array(z.string()),
  })
  .meta({ id: "WardrobeOutfit" });
export type WardrobeOutfit = z.infer<typeof wardrobeOutfit>;

export const wardrobeOutfitsInput = z.strictObject({
  prompt: z.string().trim().max(1200).optional(),
  photoColor: z.string().trim().max(64).optional(),
  anchorProductId: productShortcode.optional(),
  excludedProductIds: filteredProducts.optional(),
  alternativesFor: z
    .strictObject({
      outfitProductIds: z.array(productShortcode).min(1).max(12),
      replaceProductId: productShortcode,
    })
    .optional(),
});
export type WardrobeOutfitsInput = z.infer<typeof wardrobeOutfitsInput>;

export const wardrobeOutfitsOut = z
  .object({
    outfits: z.array(wardrobeOutfit),
    /** Immediate swap candidates for each piece appearing in `outfits`. */
    swapsByProductId: z.record(z.string(), z.array(wardrobeOutfitPiece)),
    /** Explicit alternatives when `alternativesFor` was requested. */
    alternatives: z.array(wardrobeOutfitPiece).optional(),
    /** Pre-filtered, slot-cycled candidates (up to 80) ready for AI styling. */
    hostedCandidates: z.array(wardrobeOutfitPiece),
    eligibleCount: z.int().nonnegative(),
    excludedByPromptCount: z.int().nonnegative(),
  })
  .meta({ id: "WardrobeOutfitsOut" });
export type WardrobeOutfitsOut = z.infer<typeof wardrobeOutfitsOut>;
