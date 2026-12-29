import type { ProductRatingProfile } from "@cubby/schemas/product-rating-profiles";
import type {
  ProductExperienceOut,
  RankingScopesOut,
  RatedProductOut,
} from "@cubby/schemas/ranking";

import { formatPlainDate } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";

/** One rateable category with the wording, fields and shared-rank rule it uses. */
export type ProductScope = RankingScopesOut["scopes"][number];
export type Participant = ProductExperienceOut["participants"][number];

/** Attributes that separate one rank from another, such as a vintage. */
export const rankFields = (profile: ProductRatingProfile) =>
  profile.fields.filter((field) => profile.sameRank?.includes(field.key));

/** The name with whatever sets its rank apart; an unknown value is left off, never guessed. */
export function productTitle(
  product: Pick<RatedProductOut, "name" | "attributes">,
  profile: ProductRatingProfile,
): string {
  const stated = rankFields(profile).flatMap(({ key }) => {
    const value = product.attributes[key];
    return value && !product.name.includes(value) ? [value] : [];
  });
  return [product.name, ...stated].join(" ");
}

/** What sits under a `productTitle`: maker, what is still unknown, then the other facts. */
export function productSummary(
  product: Omit<RatedProductOut, "id" | "categoryId" | "photoUrl">,
  profile: ProductRatingProfile,
): string {
  const ranked = rankFields(profile);
  return [
    product.brand,
    ...ranked
      .filter(({ key }) => !product.attributes[key])
      .map(({ label }) => `${label} unknown`),
    ...profile.fields
      .filter((field) => !ranked.includes(field))
      .map(({ key, label, kind }) => {
        const value = product.attributes[key];
        return value && kind !== "text" ? `${label} ${value}` : value;
      }),
    product.size,
  ]
    .filter(Boolean)
    .join(" · ");
}

export const experienceContext = (
  experience: Pick<ProductExperienceOut, "date" | "place">,
): string =>
  [
    experience.date ? formatPlainDate(experience.date) : "No date",
    experience.place?.name,
  ]
    .filter(Boolean)
    .join(" · ");

export const experiencePhoto = (experience: ProductExperienceOut) =>
  experience.photo?.url ?? experience.product.photoUrl;

export const formatScore = (score: number) => `${formatCount(score, 1)} / 10`;

export const hasEntry = (
  participant: Pick<Participant, "note" | "score"> | undefined,
) =>
  participant !== undefined &&
  (participant.note !== null || participant.score !== null);

export const sentenceCase = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);
