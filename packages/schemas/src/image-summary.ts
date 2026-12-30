import { computedFieldEnvelope, fieldValueOf } from "./field-envelope";
import { z } from "zod";

/** The ProductImage join's purpose, shared by attachment reads and edits. */
export const productImagePurposeValues = [
  "item",
  "packaging",
  "label",
] as const;
export const productImagePurpose = z.enum(productImagePurposeValues);
export type ProductImagePurpose = z.infer<typeof productImagePurpose>;

export const borrowedImageDisplaySourceClassValues = [
  "subject-evidence",
  "catalog-reference",
  "context",
  "brand-mark",
] as const;

export const imageDisplaySourceClassValues = [
  "own",
  ...borrowedImageDisplaySourceClassValues,
] as const;

export const imageStorageSchema = z.union(
  [z.literal(false), z.enum(["gallery", "cover", "logo"])],
  { error: 'must be false, "gallery", "cover" or "logo"' },
);

export const imageDisplayOrderingSchema = z.enum([
  "declared",
  "newest",
  "oldest",
]);
export type ImageDisplaySourceClass =
  (typeof imageDisplaySourceClassValues)[number];
export type BorrowedImageDisplaySourceClass = Exclude<
  ImageDisplaySourceClass,
  "own"
>;

export const imageRepresentations = z.object({
  original: z.url(),
  transparent: z.url().nullable(),
  preferred: z.url(),
  preferredKind: z.enum(["original", "transparent"]),
});
export type ImageRepresentations = z.infer<typeof imageRepresentations>;
export const optionalImageRepresentations = imageRepresentations.optional();

export const imageUrlSummary = z.object({
  url: z.url(),
  representations: optionalImageRepresentations,
});
export type ImageUrlSummary = z.infer<typeof imageUrlSummary>;

export function preferredImageUrl(image: {
  url: string;
  representations?: ImageRepresentations;
}): string {
  return image.representations?.preferred ?? image.url;
}

export type DisplayMediaSurface =
  | "avatar"
  | "strip"
  | "gallery"
  | "hero"
  | "viewer"
  | "evidence";

export const CUTOUT_ELIGIBLE_ENTITY_KINDS = new Set([
  "product",
  "ingredient",
  "device",
  "cookbook",
  "inventory",
  "vendor",
]);

const CONTAIN_FIT_ENTITY_KINDS = new Set([
  "product",
  "ingredient",
  "device",
  "cookbook",
  "inventory",
  "vendor",
  "purchase",
  "expense",
  "shopOrder",
  "shipment",
  "financialTransaction",
  "sourceTransactionRecord",
]);

/**
 * Surface-aware representation selector shared across web surfaces.
 * Galleries, strips, viewers, evidence rows, and scene heroes always show the
 * uncropped original; compact avatars/marks for physical catalog items and
 * vendor logos use the vetted transparent cutout unless overridden.
 */
export function selectImageRepresentationUrl(
  image: {
    url: string;
    representations?: ImageRepresentations;
  },
  options: {
    surface: DisplayMediaSurface;
    entityKind?: string | null;
    forceOriginal?: boolean;
  },
): string {
  const original = image.representations?.original ?? image.url;
  if (options.forceOriginal) return original;
  if (
    options.surface === "gallery" ||
    options.surface === "strip" ||
    options.surface === "viewer" ||
    options.surface === "evidence"
  ) {
    return original;
  }
  if (
    options.entityKind != null &&
    CUTOUT_ELIGIBLE_ENTITY_KINDS.has(options.entityKind)
  ) {
    return image.representations?.preferred ?? original;
  }
  return original;
}

/** Shared fit rule: contain on tinted paper for catalog items/logos/labels/screenshots; cover for scenes. */
export function shouldContainImageFit(options: {
  entityKind?: string | null;
  purpose?: string | null;
  source?: string | null;
}): boolean {
  if (options.purpose === "label" || options.source === "screenshot") {
    return true;
  }
  return (
    options.entityKind != null &&
    CONTAIN_FIT_ENTITY_KINDS.has(options.entityKind)
  );
}

/** Current Image values for public media consumers. */
export const publicImageUrlSummary = z.object({
  fields: z.object({
    url: computedFieldEnvelope(z.url()),
    representations: computedFieldEnvelope(imageRepresentations).optional(),
  }),
});
export type PublicImageUrlSummary = z.output<typeof publicImageUrlSummary>;

export function publicImageUrl(
  image: PublicImageUrlSummary,
): string | undefined {
  const representations = image.fields.representations;
  return (
    (representations ? fieldValueOf(representations)?.preferred : undefined) ??
    fieldValueOf(image.fields.url) ??
    undefined
  );
}

export function publicOriginalImageUrl(
  image: PublicImageUrlSummary,
): string | undefined {
  const representations = image.fields.representations;
  return (
    (representations ? fieldValueOf(representations)?.original : undefined) ??
    fieldValueOf(image.fields.url) ??
    undefined
  );
}
