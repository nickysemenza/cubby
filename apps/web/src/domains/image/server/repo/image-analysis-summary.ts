import {
  imageAnalysisSummarySchema,
  imageSuggestionSnapshotSchema,
} from "@cubby/schemas/image";
import type {
  ImageAnalysisSummary,
  ImageSuggestionSnapshot,
} from "@cubby/schemas/image";
import type { ImageIdentificationResult } from "@cubby/schemas/image-identification";
import { imageDescriptionResult } from "@cubby/schemas/image-processing";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { loadImageIdentifications } from "~/domains/image/server/repo/image-identification";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  type ImageReadScope,
  imageScopeEmpty,
  imageScopeSql,
} from "~/server/db/computed/image-read-scope";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { aiAnalysis, image } from "~/server/db/schema";

import { loadSelectedDescriptionEvidence } from "./image-description-selection";

/**
 * The slice of an on-device `photo-local-analysis` row this reader needs.
 * Deliberately narrower than the full local-analysis payload (which also
 * carries `sha256`/`featurePrint`/`provenance` etc. for import reconciliation,
 * owned by `~/domains/photo-import/photo-import.contract`) — a row failing this laxer
 * parse still contributes nothing rather than dropping the whole summary.
 */
const localAnalysisRowSchema = z.object({
  classifications: z
    .array(z.object({ identifier: z.string(), confidence: z.number() }))
    .default([]),
  recognizedText: z
    .array(z.object({ text: z.string(), confidence: z.number() }))
    .default([]),
});

/** The identification input has already passed the retained reader's freshness and live-Product guards. */
function composeImageAnalysisSummary(
  localRaw: unknown,
  descriptionRaw: unknown,
  identification?: ImageIdentificationResult,
): ImageAnalysisSummary | null {
  const local = localAnalysisRowSchema.safeParse(localRaw);
  const description = imageDescriptionResult.safeParse(descriptionRaw);
  if (!local.success && !description.success && identification === undefined)
    return null;
  return imageAnalysisSummarySchema.parse({
    description: description?.success ? description.data.description : null,
    classifications: local?.success
      ? [...local.data.classifications]
          .sort((a, b) => b.confidence - a.confidence)
          .slice(0, 3)
          .map((entry) => entry.identifier)
      : [],
    recognizedText:
      local?.success && local.data.recognizedText.length > 0
        ? local.data.recognizedText.map((entry) => entry.text).join("\n")
        : null,
    ...(identification === undefined ? {} : { identification }),
  });
}

/**
 * Newest non-deleted row per image (keyed by the public `IMG-` shortcode) for
 * local analysis, in one query. SQL selects one row and only classifications/OCR
 * per image; full historical payloads stay in retained storage. Equal timestamps
 * use descending IDs; full timestamp precision is retained. Page readers select
 * by internal IDs; embedded Product media selects by public codes. Both scopes
 * keep the same code-keyed output without an identity-resolution query.
 */
async function loadNewestLocalAnalysisByImage(
  db: Database | DrizzleTransaction,
  imageShortcodes: ImageReadScope,
): Promise<Map<string, unknown>> {
  const latest = unwrapDb(db)
    .selectDistinctOn([image.shortcode], {
      shortcode: image.shortcode,
      result: aiAnalysis.result,
    })
    .from(aiAnalysis)
    .innerJoin(image, eq(image.id, aiAnalysis.entityId))
    .where(
      and(
        eq(aiAnalysis.entityKind, "image"),
        imageScopeSql(imageShortcodes),
        eq(aiAnalysis.feature, "photo-local-analysis"),
        notDeleted(aiAnalysis),
      ),
    )
    .orderBy(image.shortcode, desc(aiAnalysis.createdAt), desc(aiAnalysis.id))
    .as("newest_local_analysis");
  // Select the winners before inspecting JSON, so history is not detoasted
  // just to discard it. Missing keys default to [], explicit null stays invalid.
  const rows = await unwrapDb(db)
    .select({
      shortcode: latest.shortcode,
      result: sql<unknown>`CASE WHEN jsonb_typeof(${latest.result}) = 'object' THEN
        CASE WHEN ${latest.result} ? 'classifications'
          THEN jsonb_build_object('classifications', ${latest.result}->'classifications') ELSE '{}'::jsonb END
        || CASE WHEN ${latest.result} ? 'recognizedText'
          THEN jsonb_build_object('recognizedText', ${latest.result}->'recognizedText') ELSE '{}'::jsonb END
        ELSE 'null'::jsonb END`,
    })
    .from(latest);
  return new Map(rows.map((row) => [row.shortcode, row.result]));
}

/**
 * Batched analysis summary for a page of images: the newest non-deleted
 * `photo-local-analysis` (on-device Vision) and selected `image-description`
 * `AiAnalysis` row per image, condensed to what the photo-inventory-import
 * agent needs to decide whether an image is worth opening — top
 * classifications, OCR text joined into lines, the corrected/preferred current description, and
 * current unconfirmed Product suggestions or identification abstention.
 *
 * Every feature is loaded in a batch, including freshness and live-Product
 * filtering for identification; query count stays independent of page size.
 * Both summary and description-evidence maps are keyed by the public
 * `IMG-` shortcode, matching every other batched image loader in this repo
 * (`loadImageRepresentations`, `loadImageProcessingIssues`). An image with
 * no retained analysis yet is simply absent from the summary map —
 * callers read that as `analysisSummary: null`.
 */
/**
 * Lightweight OCR + selected cloud description batch for paged photo-run
 * context reads, skipping identification lookups and keeping DB concurrency
 * within the two-socket Worker pool.
 */
export async function loadImageTextEvidence(
  db: Database | DrizzleTransaction,
  imageShortcodes: ImageReadScope,
) {
  if (imageScopeEmpty(imageShortcodes))
    return {
      recognizedTextByImage: new Map<string, string | null>(),
      descriptionEvidence: await loadSelectedDescriptionEvidence(
        db,
        imageShortcodes,
      ),
    };
  const [localByImage, descriptionEvidence] = await Promise.all([
    loadNewestLocalAnalysisByImage(db, imageShortcodes),
    loadSelectedDescriptionEvidence(db, imageShortcodes),
  ]);
  const recognizedTextByImage = new Map<string, string | null>();
  for (const [shortcode, localRaw] of localByImage) {
    const local = localAnalysisRowSchema.safeParse(localRaw);
    if (local.success && local.data.recognizedText.length > 0)
      recognizedTextByImage.set(
        shortcode,
        local.data.recognizedText.map((entry) => entry.text).join("\n"),
      );
  }
  return { recognizedTextByImage, descriptionEvidence };
}

export async function loadImageAnalysisEvidence(
  db: Database | DrizzleTransaction,
  imageShortcodes: ImageReadScope,
) {
  const shortcodes = imageShortcodes;
  if (imageScopeEmpty(shortcodes))
    return {
      summaries: new Map<string, ImageAnalysisSummary>(),
      descriptionEvidence: await loadSelectedDescriptionEvidence(
        db,
        shortcodes,
      ),
    };

  const [localByImage, descriptionEvidence] = await Promise.all([
    loadNewestLocalAnalysisByImage(db, shortcodes),
    loadSelectedDescriptionEvidence(db, shortcodes),
  ]);
  const identificationByImage = await loadImageIdentifications(db, shortcodes);

  const summaries = new Map<string, ImageAnalysisSummary>();
  for (const shortcode of new Set([
    ...localByImage.keys(),
    ...descriptionEvidence.keys(),
    ...identificationByImage.keys(),
  ])) {
    const description = descriptionEvidence.get(shortcode)?.description;
    const summary = composeImageAnalysisSummary(
      localByImage.get(shortcode),
      description
        ? {
            description,
            claims: [],
            cutoutEligibility: "review",
          }
        : undefined,
      identificationByImage.get(shortcode)?.result,
    );
    if (summary) summaries.set(shortcode, summary);
  }
  return { summaries, descriptionEvidence };
}

/** Summary-only consumers project from the same selected evidence. */
export async function loadImageAnalysisSummaries(
  db: Database | DrizzleTransaction,
  imageShortcodes: ImageReadScope,
): Promise<Map<string, ImageAnalysisSummary>> {
  return (await loadImageAnalysisEvidence(db, imageShortcodes)).summaries;
}

/**
 * The newest retained suggestion snapshot per image, for single-record reads.
 * It selects among rows that carry one, so a later analysis recorded without a
 * snapshot never hides the one captured at import. An absent image has none.
 */
export async function loadImageSuggestionSnapshots(
  db: Database | DrizzleTransaction,
  imageShortcodes: ImageReadScope,
): Promise<Map<string, ImageSuggestionSnapshot>> {
  if (imageScopeEmpty(imageShortcodes)) return new Map();
  const rows = await unwrapDb(db)
    .selectDistinctOn([image.shortcode], {
      shortcode: image.shortcode,
      snapshot: sql<unknown>`${aiAnalysis.result}->'suggestionSnapshot'`,
    })
    .from(aiAnalysis)
    .innerJoin(image, eq(image.id, aiAnalysis.entityId))
    .where(
      and(
        eq(aiAnalysis.entityKind, "image"),
        imageScopeSql(imageShortcodes),
        eq(aiAnalysis.feature, "photo-local-analysis"),
        sql`${aiAnalysis.result} ? 'suggestionSnapshot'`,
        notDeleted(aiAnalysis),
      ),
    )
    .orderBy(image.shortcode, desc(aiAnalysis.createdAt), desc(aiAnalysis.id));
  return new Map(
    rows.flatMap(({ shortcode, snapshot }) => {
      const parsed = imageSuggestionSnapshotSchema.safeParse(snapshot);
      return parsed.success ? [[shortcode, parsed.data] as const] : [];
    }),
  );
}
