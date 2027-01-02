import { GTIN_KIND, normalizeGtin } from "@cubby/schemas/external-id";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  PhotoGroupProposal,
  PhotoGroupReview,
  PhotoRunImage,
} from "@cubby/schemas/photo-import-run";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { brandNameKey } from "@cubby/schemas/vendor";
import { and, sql } from "drizzle-orm";
import { z } from "zod";

import { loadImageAnalysisEvidence } from "~/domains/image/server/repo/image-analysis-summary";
import { fieldInputFingerprint } from "~/server/ai/fields/repo/field-input-fence";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendor } from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { canonicalJson } from "~/server/lib/canonical-json";
import { textArraySomeSql } from "~/server/lib/name-alias-match";

/** Canonical GTIN-14s from verified `gtin_14` identifiers. */
export function verifiedGtinsOf(
  externalIds: readonly { kind: string; externalId: string }[] | undefined,
): string[] {
  return [
    ...new Set(
      (externalIds ?? []).flatMap((id) =>
        id.kind === GTIN_KIND
          ? (normalizeGtin(id.externalId.trim()) ?? [])
          : [],
      ),
    ),
  ];
}

async function photoReviewEvidence(db: Database, imageIds: string[]) {
  const imageEvidence = await loadImageAnalysisEvidence(db, imageIds);
  return imageIds.map((imageId) => ({
    imageId,
    recognizedText:
      imageEvidence.summaries.get(imageId)?.recognizedText ?? null,
    description: imageEvidence.descriptionEvidence.get(imageId) ?? null,
  }));
}

export async function photoBrandCreateInputFingerprint(
  db: Database,
  productId: string,
  imageIds: string[],
) {
  const id = await resolveOrThrow(db, "product", productId);
  return sha256Hex(
    canonicalJson({
      product: await fieldInputFingerprint(db, "product", id, "brandId"),
      photos: await photoReviewEvidence(db, imageIds),
    }),
  );
}

/** A draft's review key covers its retained source evidence; approval records the field Decision. */
async function photoFieldKey(
  db: Database,
  productId: string,
  field: string,
  value: z.infer<ReturnType<typeof z.json>>,
  review: PhotoGroupReview,
  photoEvidence: Awaited<ReturnType<typeof photoReviewEvidence>>,
) {
  const fingerprint = await fieldInputFingerprint(
    db,
    "product",
    productId,
    field,
    { lock: true },
  );
  const hash = await sha256Hex(
    canonicalJson({
      productId,
      field,
      value,
      fingerprint,
      photoEvidence,
      observedName: review.observedName,
      decisionRevision: review.fieldDecisionRevisions?.[field] ?? null,
    }),
  );
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function eligibleProductChanges(
  changes: PhotoGroupReview["productChanges"],
): Array<[string, z.JSONType]> {
  const result: Array<[string, z.JSONType]> = [];
  for (const [field, raw] of Object.entries(changes ?? {})) {
    if (
      raw === undefined ||
      field === "brandCreate" ||
      field === "externalIds" ||
      (field === "brandId" && changes?.brandCreate)
    )
      continue;
    result.push([field, z.json().parse(raw)]);
  }
  return result;
}

function findRetainedSuggestion(
  retained: PhotoGroupReview["fieldSuggestions"],
  field: string,
  value: z.JSONType,
) {
  const canonical = canonicalJson(value);
  return retained?.find(
    (candidate) =>
      candidate.field === field && canonicalJson(candidate.value) === canonical,
  );
}

export async function photoProductSuggestions(
  db: Database,
  input: {
    productId: string;
    review: PhotoGroupReview;
    imageIds: string[];
    retained?: PhotoGroupReview["fieldSuggestions"];
  },
): Promise<NonNullable<PhotoGroupReview["fieldSuggestions"]>> {
  const id = await resolveOrThrow(db, "product", input.productId);
  const photos = await photoReviewEvidence(db, input.imageIds);
  const suggestions: NonNullable<PhotoGroupReview["fieldSuggestions"]> = [];
  for (const [field, value] of eligibleProductChanges(
    input.review.productChanges,
  )) {
    const retained = findRetainedSuggestion(input.retained, field, value);
    suggestions.push(
      retained ?? {
        id: await photoFieldKey(db, id, field, value, input.review, photos),
        field,
        value,
      },
    );
  }
  return suggestions;
}

/** Validate the captured proposal before any approval write; saved-field receipts only validate the result. */
export async function assertPhotoProductReviewCurrent(
  db: Database,
  productId: string,
  review: PhotoGroupReview,
  imageIds: string[],
) {
  const photoEvidence = await photoReviewEvidence(db, imageIds);
  const id = await resolveOrThrow(db, "product", productId);
  for (const [field, value] of eligibleProductChanges(review.productChanges)) {
    const retained = findRetainedSuggestion(
      review.fieldSuggestions,
      field,
      value,
    );
    if (!retained)
      throw new Error(
        "Product correction has no retained review evidence; save the draft again before approval",
      );
    if (
      retained.id !==
      (await photoFieldKey(db, id, field, value, review, photoEvidence))
    )
      throw new Error(
        "Product or photo correction inputs changed; clear and reselect the proposed field after reviewing current evidence",
      );
  }
  if (
    review.productChanges?.brandCreate &&
    review.brandCreateInputFingerprint !==
      (await sha256Hex(
        canonicalJson({
          product: await fieldInputFingerprint(db, "product", id, "brandId", {
            lock: true,
          }),
          photos: photoEvidence,
        }),
      ))
  )
    throw new Error(
      "Product Brand inputs changed; clear and reenter the new Brand after reviewing the Product and photo evidence",
    );
}

/** Only literal retained OCR/label claims support a Brand choice; catalog identity is not evidence. */
export async function photoBrandEvidence(
  db: Database,
  images: readonly Pick<
    PhotoRunImage,
    "id" | "recognizedText" | "descriptionEvidence"
  >[],
  labelImageIds: ReadonlySet<string> = new Set(),
): Promise<NonNullable<PhotoGroupProposal["brandEvidence"]>> {
  const sources = images.flatMap((image) => [
    ...(image.recognizedText
      ? [{ id: image.id, text: image.recognizedText, kind: "ocr" as const }]
      : []),
    ...(image.descriptionEvidence?.claims ?? [])
      .filter((claim) => claim.evidenceKind !== "visual")
      .map((claim) => ({
        id: image.id,
        text: claim.text,
        kind: claim.evidenceKind,
      })),
  ]);
  if (!sources.length) return [];
  const literal = ` ${brandNameKey(sources.map((source) => source.text).join(" "))} `;
  // ASCII names can be filtered in SQL. Keep non-ASCII names and aliases
  // for the authoritative NFKC and Unicode letter matching below.
  const matches = await getDb(db)
    .select({
      id: vendor.shortcode,
      name: vendor.name,
      aliases: vendor.aliases,
    })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        textArraySomeSql(
          sql`ARRAY[${vendor.name}] || ${vendor.aliases}`,
          (value) =>
            sql`octet_length(${value}) > char_length(${value}) OR
                position(' ' || trim(regexp_replace(lower(${value} COLLATE "C"), '[^a-z0-9]+', ' ', 'g')) || ' ' IN ${literal}) > 0`,
        ),
      ),
    );
  type LocalBrandEvidence = NonNullable<
    PhotoGroupProposal["brandEvidence"]
  >[number] & {
    prefillImageIds: string[];
  };
  const preparedMatches = matches.map((match) => {
    const keys = [match.name, ...match.aliases]
      .map((name) => brandNameKey(name))
      .filter((key) => key !== "");
    return {
      match,
      nameKey: brandNameKey(match.name),
      keys,
      labelKeys: keys.filter((key) => key.length >= 4),
    };
  });
  const matchedBrandKeys = new Set(
    preparedMatches.flatMap((entry) => entry.keys),
  );
  const evidence = new Map<string, LocalBrandEvidence>();
  for (const source of sources) {
    const words = ` ${brandNameKey(source.text)} `;
    const lines = source.text.split("\n").map((line) => line.trim());
    const lineKeys = new Set(lines.map((line) => brandNameKey(line)));
    const explicitNames = lines.flatMap((line) => {
      const name = /^brand(?: name)?\s*[:=]\s*(.{1,500})$/i
        .exec(line)?.[1]
        ?.trim();
      return name ? [name] : [];
    });
    const explicitKeys = new Set(
      explicitNames.map((name) => brandNameKey(name)),
    );
    const isLabelSource =
      source.kind === "label" || labelImageIds.has(source.id);
    for (const { match, nameKey, keys, labelKeys } of preparedMatches) {
      if (!keys.some((key) => words.includes(` ${key} `))) continue;
      const entry = evidence.get(nameKey) ?? {
        name: match.name,
        imageIds: [],
        prefillImageIds: [],
        matches: [],
      };
      if (!entry.imageIds.includes(source.id)) entry.imageIds.push(source.id);
      const explicit = keys.some((key) => explicitKeys.has(key));
      const printedLabel =
        isLabelSource && labelKeys.some((key) => lineKeys.has(key));
      if (
        (explicit || printedLabel) &&
        !entry.prefillImageIds.includes(source.id)
      ) {
        entry.prefillImageIds.push(source.id);
      }
      if (!entry.matches.some((candidate) => candidate.id === match.id))
        entry.matches.push({
          id: parseShortcodeFor("vendor", match.id),
          name: match.name,
        });
      evidence.set(nameKey, entry);
    }
    // A new roster entry needs an explicit brand claim, never an arbitrary OCR word.
    for (const name of explicitNames) {
      const key = brandNameKey(name);
      if (matchedBrandKeys.has(key)) continue;
      const entry = evidence.get(key) ?? {
        name,
        imageIds: [],
        prefillImageIds: [],
        matches: [],
      };
      if (!entry.imageIds.includes(source.id)) entry.imageIds.push(source.id);
      evidence.set(key, entry);
    }
  }
  return [...evidence.values()];
}
