import { z } from "zod";
import { plainDate } from "./base-entity";
import { dateTime } from "./codec";
import {
  artistShortcode,
  ledgerPartyShortcode,
  placeShortcode,
} from "./identifier-fields";

export const MAX_PLACE_TREE_DEPTH = 10;

export const PLACE_KIND_LABELS = {
  venue: "Venue",
  festival_grounds: "Festival grounds",
  restaurant: "Restaurant",
  theater: "Theater",
  stadium: "Stadium",
  other: "Other",
} as const;

export const placeKindValues = [
  "venue",
  "festival_grounds",
  "restaurant",
  "theater",
  "stadium",
  "other",
] as const satisfies readonly (keyof typeof PLACE_KIND_LABELS)[];
export type PlaceKind = (typeof placeKindValues)[number];
export const placeKindSchema = z.enum(placeKindValues);

export const OUTING_KIND_LABELS = {
  concert: "Concert",
  festival: "Festival",
  comedy: "Comedy",
  theater: "Theater",
  sports: "Sports",
  dining: "Dining",
  other: "Other",
} as const;

export const outingKindValues = [
  "concert",
  "festival",
  "comedy",
  "theater",
  "sports",
  "dining",
  "other",
] as const satisfies readonly (keyof typeof OUTING_KIND_LABELS)[];
export type OutingKind = (typeof outingKindValues)[number];
export const outingKindSchema = z.enum(outingKindValues);

export const OUTING_SET_TYPE_LABELS = {
  live: "Live",
  dj: "DJ",
  comedy: "Comedy",
} as const;

export const outingSetTypeValues = [
  "live",
  "dj",
  "comedy",
] as const satisfies readonly (keyof typeof OUTING_SET_TYPE_LABELS)[];
export type OutingSetType = (typeof outingSetTypeValues)[number];
export const outingSetTypeSchema = z.enum(outingSetTypeValues);

export const OUTING_TIER_LABELS = {
  ga: "GA",
  vip: "VIP",
} as const;

export const outingTierValues = [
  "ga",
  "vip",
] as const satisfies readonly (keyof typeof OUTING_TIER_LABELS)[];
export type OutingTier = (typeof outingTierValues)[number];
export const outingTierSchema = z.enum(outingTierValues);

/** 1–10 score with at most one decimal place (matches Postgres numeric(3,1)). */
const outingRatingSchema = z
  .number()
  .min(1)
  .max(10)
  .refine(
    (value) => Math.abs(value * 10 - Math.round(value * 10)) < 1e-6,
    "Rating must have at most one decimal place",
  )
  .transform((value) => Math.round(value * 10) / 10);

export const publicSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(
    /^[a-z0-9][a-z0-9_-]*$/u,
    "Slug must start with a lowercase letter or digit and use lowercase letters, digits, hyphens, or underscores",
  );

/**
 * Deterministic locality formatting:
 * - US / CA: "City, ST" (falling back to city or region when one is absent)
 * - Other countries: "City, Country" (falling back to city or country)
 */
export function formatPlaceLocality(input: {
  city: string | null | undefined;
  region: string | null | undefined;
  country: string | null | undefined;
}): string | null {
  const city = input.city?.trim() || null;
  const region = input.region?.trim() || null;
  const country = input.country?.trim() || null;
  const normalizedCountry = country?.toUpperCase() ?? null;
  if (
    normalizedCountry === "US" ||
    normalizedCountry === "USA" ||
    normalizedCountry === "CA" ||
    normalizedCountry === "CAN" ||
    (!normalizedCountry && region)
  ) {
    if (city && region) return `${city}, ${region}`;
    return city ?? region ?? country;
  }
  if (city && country) return `${city}, ${country}`;
  if (city && region) return `${city}, ${region}`;
  return city ?? country ?? region;
}

const outingSetArtistInput = z.strictObject({
  artistId: artistShortcode,
  position: z.number().int().min(0).optional(),
});

const outingSetArtistOut = z.object({
  artistId: artistShortcode,
  artistName: z.string(),
  position: z.number().int().min(0),
});

export const outingSetInput = z.strictObject({
  /** Existing set UUID to update in place; omit to create a new set. */
  id: z.uuid().optional(),
  date: plainDate,
  sortOrder: z.number().int().min(0).default(0),
  setType: outingSetTypeSchema.default("live"),
  stage: z.string().trim().min(1).max(200).nullable().optional(),
  placeOverrideId: placeShortcode.nullable().optional(),
  placeholderLabel: z.string().trim().min(1).max(200).nullable().optional(),
  publicSlug: publicSlugSchema.nullable().optional(),
  artists: z.array(outingSetArtistInput).max(20).default([]),
});
export type OutingSetInput = z.infer<typeof outingSetInput>;

const outingSetAttendanceOut = z.object({
  ledgerPartyId: ledgerPartyShortcode,
  ledgerPartyName: z.string(),
  rating: z.number().min(1).max(10).nullable(),
  notes: z.string().nullable(),
});

export const outingSetOut = z.object({
  id: z.uuid(),
  date: plainDate,
  sortOrder: z.number().int().min(0),
  setType: outingSetTypeSchema,
  stage: z.string().nullable(),
  placeOverrideId: placeShortcode.nullable(),
  placeOverrideName: z.string().nullable(),
  placeholderLabel: z.string().nullable(),
  publicSlug: z.string().nullable(),
  artists: z.array(outingSetArtistOut),
  attendances: z.array(outingSetAttendanceOut),
  createdAt: dateTime,
  updatedAt: dateTime,
});
export type OutingSetOut = z.infer<typeof outingSetOut>;

export const outingAttendanceInput = z.strictObject({
  ledgerPartyId: ledgerPartyShortcode,
  tier: outingTierSchema.nullable().optional(),
  rating: outingRatingSchema.nullable().optional(),
  review: z.string().trim().min(1).max(10_000).nullable().optional(),
  publishToSite: z.boolean().optional(),
  historicalTicketPriceCents: z.number().int().min(0).nullable().optional(),
});
export type OutingAttendanceInput = z.infer<typeof outingAttendanceInput>;

export const outingAttendanceOut = z.object({
  ledgerPartyId: ledgerPartyShortcode,
  ledgerPartyName: z.string(),
  tier: outingTierSchema.nullable(),
  rating: z.number().min(1).max(10).nullable(),
  review: z.string().nullable(),
  publishToSite: z.boolean(),
  historicalTicketPriceCents: z.number().int().min(0).nullable(),
  /** Derived net confirmed ticket share in cents when linked expenses exist. */
  confirmedTicketPriceCents: z.number().int().nullable(),
  /** Effective ticket price cents (confirmed expense wins over historical fallback). */
  effectiveTicketPriceCents: z.number().int().nullable(),
  /** Strict public-safe ticket price cents (explicit-beneficiary expense wins over historical fallback; never uses paying-account fallback). */
  publicEffectiveTicketPriceCents: z.number().int().nullable(),
  ticketPriceSource: z.enum(["expense", "historical", "none"]),
  hasDualTicketPrice: z.boolean(),
});
export type OutingAttendanceOut = z.infer<typeof outingAttendanceOut>;

export const outingSetAttendanceInput = z.strictObject({
  outingSetId: z.uuid(),
  ledgerPartyId: ledgerPartyShortcode,
  rating: outingRatingSchema.nullable().optional(),
  notes: z.string().trim().min(1).max(5_000).nullable().optional(),
});
export type OutingSetAttendanceInput = z.infer<typeof outingSetAttendanceInput>;
