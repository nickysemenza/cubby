import { z } from "zod";

/** Durable facts confirmed for one Product, by attribute key. An absent key is unknown. */
export const productAttributes = z.record(
  z.string().regex(/^[a-z][a-zA-Z0-9]{0,39}$/u, "Use a short camelCase key"),
  z.string().trim().min(1).max(200),
);
export type ProductAttributes = z.infer<typeof productAttributes>;

const productRatingField = z
  .object({
    key: z.string(),
    label: z.string(),
    kind: z.enum(["text", "number", "length", "mass", "volume", "count"]),
    hint: z.string().optional(),
    /** Values worth offering beside free text. */
    options: z.array(z.string()).optional(),
  })
  .meta({ id: "ProductRatingField" });

export const productRatingProfile = z
  .object({
    /** What this kind of Product calls its own fields and each time it is tried. */
    labels: z.object({
      product: z.string(),
      brand: z.string(),
      size: z.string(),
      experience: z.string(),
      experiences: z.string(),
      log: z.string(),
    }),
    /** Attributes this kind of Product states, in display order. */
    fields: z.array(productRatingField),
    /**
     * Products that agree on `brand`, `name`, `size` or attribute keys named here
     * share one rank; an unknown value only agrees with another unknown. Null
     * ranks every Product on its own.
     */
    sameRank: z.array(z.string()).nullable(),
  })
  .meta({ id: "ProductRatingProfile" });
export type ProductRatingProfile = z.infer<typeof productRatingProfile>;

export const DEFAULT_PRODUCT_RATING_PROFILE: ProductRatingProfile = {
  labels: {
    product: "Product",
    brand: "Brand",
    size: "Size",
    experience: "experience",
    experiences: "experiences",
    log: "Log experience",
  },
  fields: [],
  sameRank: null,
};

/** Declarative rating setups a product category can choose. */
export const PRODUCT_RATING_PROFILES = {
  wine: {
    labels: {
      product: "Wine",
      brand: "Producer",
      size: "Bottle size",
      experience: "tasting",
      experiences: "tastings",
      log: "Log tasting",
    },
    fields: [
      {
        key: "vintage",
        label: "Vintage",
        kind: "text",
        hint: "Four-digit year, or NV when the label says non-vintage. Leave unknown when it isn't stated.",
        options: ["NV"],
      },
      { key: "style", label: "Style", kind: "text" },
      { key: "grapes", label: "Grapes", kind: "text" },
      { key: "region", label: "Region", kind: "text" },
      { key: "country", label: "Country", kind: "text" },
      {
        key: "abv",
        label: "ABV",
        kind: "number",
        hint: "Percent alcohol by volume, such as 13.5%",
      },
    ],
    sameRank: ["brand", "name", "vintage"],
  },
} satisfies Record<string, ProductRatingProfile>;

export const productRatingProfileKeys = Object.keys(
  PRODUCT_RATING_PROFILES,
) as (keyof typeof PRODUCT_RATING_PROFILES)[];
export const productRatingProfileKey = z.enum(productRatingProfileKeys);
export type ProductRatingProfileKey = z.infer<typeof productRatingProfileKey>;

/** The attributes that make two Products different ones, such as a vintage. */
export const variantAttributeKeys = ({
  sameRank,
}: Pick<ProductRatingProfile, "sameRank">): string[] =>
  (sameRank ?? []).filter((key) => !["brand", "name", "size"].includes(key));

/** A profile's own label for an attribute, else its key in words. */
export const attributeLabel = (
  key: string,
  { fields }: ProductRatingProfile,
): string =>
  fields.find((field) => field.key === key)?.label ??
  (key.charAt(0).toUpperCase() + key.slice(1)).replace(
    /[A-Z]/gu,
    (letter, at: number) => (at ? ` ${letter.toLowerCase()}` : letter),
  );

export const ratingProfileFor = (
  key: ProductRatingProfileKey | null | undefined,
): ProductRatingProfile =>
  key ? PRODUCT_RATING_PROFILES[key] : DEFAULT_PRODUCT_RATING_PROFILE;
