import { entitySchema } from "@cubby/schemas/entity";
import { measuredGarmentColorFamily } from "@cubby/schemas/garment";
import { imageSourceEvidence } from "@cubby/schemas/image-capture-fields";
import {
  garmentPhotoObservation,
  imageDerivativePurpose,
  imageDerivativeStatus,
} from "@cubby/schemas/image-processing";
import { productImagePurpose } from "@cubby/schemas/image-summary";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { compatibleSubjectLiftOutputs } from "~/domains/image-processing/server/repo/processor-policy";
import { categoryFeatureSql } from "~/domains/product-category/server/repo/category-feature";
import { getMediaObject } from "~/server/clients/s3";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { mediaWasm } from "~/server/wasm-media";

import type { GarmentPhoto } from "./garment-evidence";

const maxPhotos = 8;
const evidenceRow = z.object({
  analysisId: z.string().nullable(),
  sourceHash: z.string(),
  observation: garmentPhotoObservation.nullable().catch(null),
  cutout: z.object({ key: z.string(), hash: z.string() }).nullable(),
});

/** Current evidence from a saved apparel Product's item photos. Labels,
 * packaging, screenshots, and descriptions corrected by a person are ineligible. */
export async function loadGarmentPhotoEvidence(
  db: RepositoryQueryInput,
  productId: string,
  lock = false,
): Promise<GarmentPhoto[]> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT i.sha256 AS "sourceHash", analysis.id AS "analysisId", analysis.observation,
      CASE WHEN cutout.sha256 IS NOT NULL
        THEN jsonb_build_object('key', cutout.key, 'hash', cutout.sha256) END AS cutout
    FROM "Product" p
    JOIN "EntityAttachment" attachment ON attachment."entityId" = p.id
      AND attachment."entityKind" = ${entitySchema.enum.product}
      AND attachment.purpose = ${productImagePurpose.enum.item}
      AND ${notDeleted("attachment")}
    JOIN "Image" i ON i.id = attachment."imageId"
      AND ${notDeleted("i")} AND i.source <> ${imageSourceEvidence.shape.value.enum.screenshot}
      AND i.sha256 IS NOT NULL
    LEFT JOIN LATERAL (
      SELECT a.id, a.result->'garment' AS observation
      FROM "AiAnalysis" a
      WHERE a."entityKind" = ${entitySchema.enum.image} AND a."entityId" = i.id
        AND a.feature = 'image-description' AND ${notDeleted("a")}
        AND CASE WHEN pg_input_is_valid(a."inputFingerprint", 'jsonb')
          THEN a."inputFingerprint"::jsonb->>'sourceContentHash' END = i.sha256
      ORDER BY a."createdAt" DESC, a.id DESC LIMIT 1
    ) analysis ON NOT (i."descriptionContentHash" IS NOT DISTINCT FROM i.sha256
      AND i."confirmedDescription" IS NOT NULL)
    LEFT JOIN LATERAL (
      SELECT d.key, d.sha256
      FROM "ImageDerivative" d
      WHERE d."imageId" = i.id AND d."sourceContentHash" = i.sha256
        AND d.purpose = ${imageDerivativePurpose.enum.transparent}
        AND d.status = ${imageDerivativeStatus.enum.ready}
        AND d."processorRevision" = ANY(${columnArrayParam(compatibleSubjectLiftOutputs)})
        AND d."maskMetrics"->'instanceCount' = '1'::jsonb
        AND (d."maskMetrics"->>'foregroundShare')::real BETWEEN 0.12 AND 0.85
        AND (d."maskMetrics"->>'dominantInstanceShare')::real >= 0.98
        AND (d."maskMetrics"->>'edgeContactShare')::real <= 0.08
        AND d."maskMetrics"->>'rejectionReason' IS NULL
      ORDER BY d."updatedAt" DESC, d.id DESC LIMIT 1
    ) cutout ON true
    WHERE p.id = ${productId}::uuid AND ${notDeleted("p")}
      AND ${categoryFeatureSql(sql`p."categoryId"`, "apparel")}
    ORDER BY attachment."sortOrder", attachment.id
    LIMIT ${maxPhotos + 1}
    ${lock ? sql`FOR SHARE OF attachment, i` : sql``}
  `);
  if (rows.length > maxPhotos) return [];
  return z
    .array(evidenceRow)
    .parse(rows)
    .flatMap((row) =>
      row.analysisId && row.observation
        ? [{ ...row, analysisId: row.analysisId, observation: row.observation }]
        : [],
    );
}

async function sampleCutout(cutout: NonNullable<GarmentPhoto["cutout"]>) {
  const object = await getMediaObject(cutout.key);
  if (!object || object.size > 3 * 1024 * 1024) return null;
  const bytes = await object.arrayBuffer();
  if ((await sha256Hex(bytes)) !== cutout.hash) return null;
  return mediaWasm.sample_garment_swatch(new Uint8Array(bytes)) ?? null;
}

/** A measured shade needs two different angles, matching masks and close pixel
 * measurements. The catalog falls back to a family swatch without this proof. */
export async function measureGarmentSwatch(
  family: string,
  photos: readonly GarmentPhoto[],
): Promise<string | null> {
  if (
    photos.some(
      ({ observation }) =>
        !observation.colorUncertain &&
        observation.primary != null &&
        observation.primary !== family,
    )
  )
    return null;
  const candidates = photos.filter(
    ({ cutout, observation }) =>
      cutout &&
      !observation.colorUncertain &&
      observation.primary === family &&
      (observation.view === "front" ||
        observation.view === "back" ||
        observation.view === "side"),
  );
  const first = candidates[0];
  const second = candidates.find(
    (photo) =>
      photo.sourceHash !== first?.sourceHash &&
      photo.observation.view !== first?.observation.view,
  );
  if (!first?.cutout || !second?.cutout) return null;
  const [sample, check] = await Promise.all([
    sampleCutout(first.cutout),
    sampleCutout(second.cutout),
  ]);
  if (
    !sample ||
    !check ||
    measuredGarmentColorFamily(sample) !== family ||
    measuredGarmentColorFamily(check) !== family
  )
    return null;
  const close = [1, 3, 5].every(
    (offset) =>
      Math.abs(
        Number.parseInt(sample.slice(offset, offset + 2), 16) -
          Number.parseInt(check.slice(offset, offset + 2), 16),
      ) <= 24,
  );
  return close ? sample : null;
}
