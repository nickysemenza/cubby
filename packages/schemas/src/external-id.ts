import {
  BARCODE_CHECK_DIGIT_MESSAGE,
  BARCODE_RE,
  isGtin,
} from "@cubby/schemas/values/upc";
import { z } from "zod";
import { dateTime } from "./codec";

import { keyedCollectionPatch } from "./entity-collection";

export const externalIdSource = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    "source must be a lowercase kebab-case slug",
  )
  .meta({ mockValue: "example-vendor" });

export const externalIdKind = z.enum([
  "asin",
  "retailer_sku",
  "internet_number",
  "item_number",
  "catalog_number",
  // A brand's part/MPN that names ONE exact variant (a size/color), with
  // `source` is the stable registered issuer namespace. Brand renames never change it. Distinct from
  // `item_number`'s vendor-scoped meaning and from `Product.model`: a shared
  // family/style number stays descriptive in `model` and only ranks candidates.
  "manufacturer_part",
  // Barcodes. They live here rather than in a scalar column because a product
  // routinely carries more than one — a brandName reissues a SKU, a retailer
  // relabels, two listings of one item disagree — and `Product.upc` could hold
  // exactly one, so every merge of two barcoded products destroyed a real
  // identifier.
  //
  // ONE kind, not one per encoding: a 12-digit UPC-A and its 13-digit EAN-13
  // reprint are the same barcode, and storing them under different kinds put
  // them in different slots, where neither the unique index nor duplicate
  // detection could see they were the same. Values are normalized to GTIN-14 on
  // the write boundary (`gtin` below), so the encoding is a presentation
  // concern (`displayGtin`) rather than an identity one.
  "gtin_14",
]);
export type ExternalIdKind = z.infer<typeof externalIdKind>;

/** Shared semantic vocabulary; barcode encoding is never inferred from canonical padding. */
export const identifierKindPresentation = {
  asin: { label: "Amazon ASIN", format: "literal" },
  retailer_sku: { label: "Retailer SKU", format: "literal" },
  internet_number: { label: "Internet number", format: "literal" },
  item_number: { label: "Item number", format: "literal" },
  catalog_number: { label: "Catalog number", format: "literal" },
  manufacturer_part: { label: "Manufacturer part", format: "literal" },
  gtin_14: { label: "GTIN", format: "barcode" },
} satisfies Record<
  ExternalIdKind,
  { label: string; format: "literal" | "barcode" }
>;

export type PresentedIdentifier = Pick<
  ExternalIdInput,
  "source" | "kind" | "externalId" | "url" | "isPrimary"
>;

export function presentIdentifier(
  row: PresentedIdentifier,
  isbn13: (gtin: string) => string | null,
) {
  const metadata = identifierKindPresentation[row.kind];
  const isbn = metadata.format === "barcode" ? isbn13(row.externalId) : null;
  const label = isbn === null ? metadata.label : "ISBN-13";
  const value = isbn ?? row.externalId;
  const role =
    row.isPrimary === undefined
      ? null
      : row.isPrimary
        ? "Primary"
        : "Secondary";
  return {
    label,
    value,
    canonical: value === row.externalId ? null : row.externalId,
    role,
    url: canonicalExternalIdUrl(row),
    text: `${row.source} · ${label}: ${value}${value === row.externalId ? "" : ` (GTIN: ${row.externalId})`}${role === null ? "" : ` · ${role}`}`,
  };
}

/** Group slots in first-seen order, primary first within each slot, preserving secondary order. */
export function groupIdentifiers<T extends PresentedIdentifier>(
  rows: readonly T[],
): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.source, row.kind]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) =>
    group.sort(
      (a, b) => Number(b.isPrimary === true) - Number(a.isPrimary === true),
    ),
  );
}

/** Committed before/after evidence only; malformed or absent projections are not proposed values. */
export function identifierEffects(
  before: unknown,
  after: unknown,
  isbn13: (gtin: string) => string | null,
): string[] | null {
  const previous = z.array(externalIdInput).nullish().safeParse(before);
  const current = z.array(externalIdInput).nullish().safeParse(after);
  if (!previous.success || !current.success) return null;
  if (previous.data === undefined || current.data === undefined) return null;
  const key = (row: PresentedIdentifier) =>
    JSON.stringify([row.source, row.kind, row.externalId]);
  const describe = (row: PresentedIdentifier) => {
    const shown = presentIdentifier(row, isbn13);
    return `${shown.text}${shown.url === null ? "" : ` · ${shown.url}`}`;
  };
  const changes: string[] = [];
  for (const row of previous.data ?? []) {
    if (!(current.data ?? []).some((other) => key(other) === key(row)))
      changes.push(`Removed: ${describe(row)}`);
  }
  for (const row of current.data ?? []) {
    const old = (previous.data ?? []).find((other) => key(other) === key(row));
    if (!old) changes.push(`Added: ${describe(row)}`);
    else {
      if (old.isPrimary !== row.isPrimary)
        changes.push(
          `${row.isPrimary ? "Made primary" : "Made secondary"}: ${describe(row)}`,
        );
      if (storedExternalIdUrl(old) !== storedExternalIdUrl(row))
        changes.push(
          `Changed URL: ${describe(row)} · ${storedExternalIdUrl(old) ?? "(empty)"} → ${storedExternalIdUrl(row) ?? "(empty)"}`,
        );
    }
  }
  return changes;
}

/**
 * The `source` slug for a brandName-scoped identifier. Mirrors the vendor
 * slug rule (lowercase kebab) so one function names both sides of a comparison.
 * Null when the name has no letters or digits.
 */
export const manufacturerSource = (brandName: string): string | null =>
  brandName
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "") || null;

/**
 * Comparison key for a descriptive `Product.model` / style number: lowercase
 * alphanumerics, and only when it is distinctive enough to corroborate (3+
 * characters with a digit). A family/style number shared by sibling sizes and
 * colors is ranking evidence, never identity.
 */
export const comparableModel = (model: string | null | undefined) => {
  const key = (model ?? "").toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, "");
  return key.length >= 3 && /\d/u.test(key) ? key : null;
};

/**
 * How strongly a Product match is proven. Only `proven` may bind or merge
 * without a member: `inferred` is a strong fuzzy/visual/partial-variant match,
 * `candidate` a plausible review suggestion, `none` no plausible match.
 */
export const productIdentityProofTier = z.enum([
  "proven",
  "inferred",
  "candidate",
  "none",
]);
export type ProductIdentityProofTier = z.infer<typeof productIdentityProofTier>;

/**
 * The deterministic evidence that proved a Product match: a shared verified
 * GTIN-14, a shared exact variant identifier (ASIN, manufacturer part, or a
 * corroborated issuer SKU), or the same Brand with the same normalized model,
 * color and size on both sides.
 */
export const productIdentityProvenBasis = z.enum([
  "gtin",
  "exact_variant_id",
  "brand_model_color_size",
]);
export type ProductIdentityProvenBasis = z.infer<
  typeof productIdentityProvenBasis
>;

export const GTIN_SOURCE = "gtin";

export const GTIN_KIND = "gtin_14" satisfies ExternalIdKind;

export const isGtinKind = (kind: ExternalIdKind): boolean => kind === GTIN_KIND;

/**
 * The canonical GTIN-14 form — the identity every encoding of one barcode
 * shares.
 *
 * Returns null for anything that is not an 8, 12, 13 or 14 digit barcode with
 * a correct GS1 check digit (`isGtin`). The length guard is load-bearing on
 * the SQL side: Postgres
 * `lpad(x, 14, '0')` TRUNCATES longer input rather than erroring, so a
 * silently-truncated value would collide with a real barcode under the global
 * `(source, kind, externalId)` unique.
 *
 * Pure-TS half of one rule: `recipebridge`'s `scan_code_gtin14` (wasm, and FFI
 * for Swift) is canonical and additionally resolves ISBN-10 and strips
 * separators, which this package cannot do without wasm. Both read
 * `packages/schemas/golden-vectors/gtin.json`; a caller that may receive an
 * ISBN-10 or a hyphenated code must use the wasm function, not this one.
 */
export const normalizeGtin = (value: string): string | null =>
  isGtin(value) ? value.padStart(14, "0") : null;

export const displayGtin = (value: string): string =>
  value.replace(/^0+/, "").padStart(12, "0");

/**
 * A barcode on the WRITE boundary: any encoding in, canonical GTIN-14 out, so
 * a 12-digit UPC-A and its 13-digit reprint cannot become two rows.
 *
 * `.transform()` rather than `.default()`: a zod default makes the parsed
 * output type wider than the input and react-hook-form's resolver requires the
 * two to agree (see `externalIdValueFields.isPrimary`). A transform from string
 * to string leaves them identical, so the form resolver is unaffected.
 *
 * Distinct from `upc` in `@cubby/schemas/values/upc`, which is the barcode being
 * LOOKED UP against USDA and the UPC provider — those index their own
 * encodings and must not be normalized.
 */
export const gtin = z
  .string()
  .trim()
  .regex(BARCODE_RE, {
    message: "a barcode is 8, 12, 13, or 14 digits",
    abort: true,
  })
  .refine(isGtin, BARCODE_CHECK_DIGIT_MESSAGE)
  .transform((value) => value.padStart(14, "0"))
  .pipe(z.string().regex(/^\d{14}$/))
  .describe("Barcode (UPC/EAN/GTIN); stored canonically as GTIN-14");

/**
 * A barcode as STORED, on read paths only. Rows written before the check-digit
 * rule (`gtin`) can fail it; reads report them verbatim, so one bad identifier
 * cannot fail a Product, inventory or location read, and nothing on the read
 * path rewrites or drops the recorded value. The `productsWithInvalidBarcodes`
 * problem lists them for a reviewed correction back through `gtin`.
 */
export const storedGtin = z
  .string()
  .min(1)
  .describe(
    "Barcode as stored (canonical GTIN-14 when valid; legacy values may fail the check digit)",
  );

export const canonicalExternalIdUrl = (value: {
  source: string;
  kind: ExternalIdKind;
  externalId: string;
  url?: string | null;
}): string | null =>
  value.source === "amazon" && value.kind === "asin"
    ? `https://www.amazon.com/dp/${encodeURIComponent(value.externalId)}`
    : (value.url ?? null);

export const storedExternalIdUrl = (value: {
  source: string;
  kind: ExternalIdKind;
  url?: string | null;
}): string | null =>
  value.source === "amazon" && value.kind === "asin"
    ? null
    : (value.url ?? null);

const externalIdValueFields = {
  source: externalIdSource.describe(
    "Canonical provider slug (e.g. 'amazon', 'home-depot', 'mcmaster')",
  ),
  kind: externalIdKind,
  externalId: z
    .string()
    .min(1)
    .describe("The actual identifier (ASIN, part number, etc.)"),
  url: z
    .string()
    .url()
    .nullish()
    .describe("Optional direct link to the product page"),
  isPrimary: z.boolean().optional(),
};

export const externalIdInput = z.object({
  ...externalIdValueFields,
  id: z.uuid().optional(),
});

export type ExternalIdInput = z.infer<typeof externalIdInput>;

/**
 * A slot may hold many identifiers but only one primary.
 *
 * This used to reject any repeated `(source, kind)`, which is what made
 * `Product.upc` the only place a second barcode could go — and it had room for
 * one. Now it mirrors the partial unique in the database exactly.
 */
type ExternalIdSlot = {
  source: string;
  kind: ExternalIdKind;
  externalId: string;
  isPrimary?: boolean;
};

const uniqueExternalIdSlots = <T extends z.ZodType<ExternalIdSlot>>(item: T) =>
  z.array(item).superRefine((values, ctx) => {
    const primaries = new Set<string>();
    const seen = new Set<string>();
    for (const [index, value] of values.entries()) {
      const entry = value;
      const slot = `${entry.source}\u0000${entry.kind}`;
      const value_ = `${slot}\u0000${entry.externalId}`;
      if (seen.has(value_)) {
        ctx.addIssue({
          code: "custom",
          message: "the same identifier is listed twice for this source/kind",
          path: [index, "externalId"],
        });
      }
      seen.add(value_);
      if (entry.isPrimary === false) continue;
      if (primaries.has(slot)) {
        ctx.addIssue({
          code: "custom",
          message:
            "each Product may have only one PRIMARY identifier per source/kind; mark the others isPrimary: false",
          path: [index, "isPrimary"],
        });
      }
      primaries.add(slot);
    }
    // These payloads REPLACE the identifier set, so a slot whose every entry is
    // a secondary leaves it with no primary. The partial unique only forbids
    // two, so nothing downstream would reject it — the slot would just stop
    // answering, since the next primary upsert's arbiter matches no row.
    for (const [index, value] of values.entries()) {
      const entry = value;
      const slot = `${entry.source}\u0000${entry.kind}`;
      if (primaries.has(slot)) continue;
      ctx.addIssue({
        code: "custom",
        message:
          "each source/kind slot needs one PRIMARY identifier; at least one entry must omit isPrimary or set it true",
        path: [index, "isPrimary"],
      });
    }
  });

export const externalIdInputs = uniqueExternalIdSlots(externalIdInput);

/** An identifier's collection identity: one live `(source, kind, externalId)`. */
const externalIdKey = z.strictObject({
  source: externalIdValueFields.source,
  kind: externalIdKind,
  externalId: externalIdValueFields.externalId,
});
const externalIdAttributes = z.strictObject({
  url: externalIdValueFields.url,
  isPrimary: z
    .boolean()
    .optional()
    .describe(
      "Add preserves the current primary and every existing identifier. Omit to select primary only for an empty slot; true explicitly makes this identifier primary without removing the old one; false adds a secondary.",
    ),
});

/**
 * `externalIds` patch items (`entity.update`). The Product repository applies
 * them: add preserves existing values and primary unless explicitly changed,
 * a remove must name the live identifier exactly, and
 * removing a primary promotes the slot's oldest secondary.
 */
const externalIdPatch = keyedCollectionPatch(
  "ExternalIdPatch",
  externalIdKey,
  externalIdAttributes,
).superRefine((items, ctx) => {
  // Scoped to the identifier, not the slot: a slot holds one primary and any
  // number of secondaries, so patching two of its rows in one call is
  // ordinary. What must stay unique is the row each item addresses — and,
  // separately, the single primary.
  const addressed = new Set<string>();
  const primaries = new Set<string>();
  for (const [index, item] of items.entries()) {
    const slot = `${item.key.source.trim().toLowerCase()}\u0000${item.key.kind}`;
    const identity = `${slot}\u0000${item.key.externalId}`;
    if (addressed.has(identity))
      ctx.addIssue({
        code: "custom",
        path: [index, "key"],
        message: "Each external ID may be patched only once",
      });
    addressed.add(identity);
    const takesPrimary =
      item.op === "add"
        ? item.value?.isPrimary === true
        : item.op === "replace" && item.value.isPrimary === true;
    if (!takesPrimary) continue;
    if (primaries.has(slot))
      ctx.addIssue({
        code: "custom",
        path: [index, "value", "isPrimary"],
        message:
          "Each external-ID slot may take only one PRIMARY per call; mark the others isPrimary: false",
      });
    primaries.add(slot);
  }
});
export type ExternalIdPatch = z.infer<typeof externalIdPatch>;

/**
 * `externalIds` on `entity.update`: a full replacement set or patch items.
 * Regression: a replacement row stripped unknown keys, so a malformed patch
 * item (`{op: "remove", source, kind, externalId}`, no `key`) parsed as a
 * one-row replacement and silently dropped every other identifier on the
 * Product. Replacement rows here are strict, so such an item falls through to
 * the patch schema and fails there with the expected shape.
 */
export const externalIdUpdate = z.union([
  uniqueExternalIdSlots(externalIdInput.strict()),
  externalIdPatch,
]);

export const externalIdOut = z.object({
  id: z.uuid(),
  source: externalIdSource.describe(
    "Canonical provider slug (e.g. 'amazon', 'home-depot', 'mcmaster')",
  ),
  kind: externalIdKind,
  externalId: z
    .string()
    .min(1)
    .describe("The actual identifier (ASIN, part number, etc.)"),
  url: z
    .string()
    .url()
    .nullish()
    .describe("Optional direct link to the product page"),
  isPrimary: z.boolean(),
  createdAt: dateTime,
  updatedAt: dateTime,
});

/**
 * Every identifier kind the generic `EntityExternalId` table accepts, and the
 * entity kinds each may attach to. The generator emits the table's
 * `(entityKind, kind)` CHECK from this map. `externalIdKind` above stays the
 * Product-facing subset that product editors and AI suggestions offer.
 *
 * `primarySlot`: whether one identifier per `(entity, source, kind)` is the
 * primary. Settlement references are plain references — one card charge can
 * carry several order ids — so they have no primary.
 *
 * Every kind is globally unique among live rows on `(source, kind,
 * externalId)`: an identifier names at most one live entity.
 */
export const EXTERNAL_ID_KINDS = {
  asin: { entities: ["product"], primarySlot: true },
  retailer_sku: { entities: ["product"], primarySlot: true },
  internet_number: { entities: ["product"], primarySlot: true },
  item_number: { entities: ["product"], primarySlot: true },
  catalog_number: { entities: ["product"], primarySlot: true },
  manufacturer_part: { entities: ["product"], primarySlot: true },
  gtin_14: { entities: ["product"], primarySlot: true },
  platform_order_id: { entities: ["purchase"], primarySlot: false },
  order_status_token: { entities: ["purchase"], primarySlot: false },
  invoice_number: { entities: ["purchase"], primarySlot: false },
  shopify_domain: { entities: ["vendor"], primarySlot: false },
  shopify_shop_id: { entities: ["vendor"], primarySlot: false },
  platform_shop_id: { entities: ["vendor"], primarySlot: false },
  folder: { entities: ["project"], primarySlot: true },
  spotify_artist_id: { entities: ["artist"], primarySlot: true },
  musicbrainz_mbid: { entities: ["artist"], primarySlot: true },
  calendar_occurrence_id: { entities: ["outing"], primarySlot: false },
} as const satisfies Record<
  string,
  { entities: readonly string[]; primarySlot: boolean }
>;

export type EntityExternalIdKind = keyof typeof EXTERNAL_ID_KINDS;

export const entityExternalIdKind = z.enum(
  // SAFETY: Object.keys of a non-empty const literal returns exactly its declared keys.
  Object.keys(EXTERNAL_ID_KINDS) as [
    EntityExternalIdKind,
    ...EntityExternalIdKind[],
  ],
);

/** Sources that are not vendors but still name where an identifier came from. */
export const GOOGLE_DRIVE_SOURCE = "google-drive";
export const GOOGLE_CALENDAR_SOURCE = "google-calendar";
export const SPOTIFY_SOURCE = "spotify";
export const MUSICBRAINZ_SOURCE = "musicbrainz";
