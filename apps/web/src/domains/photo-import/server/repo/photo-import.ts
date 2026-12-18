import type { Entity } from "@cubby/schemas/entity";
import type { RelationshipPathStep } from "@cubby/schemas/entity-integrity";
import {
  type CoverEntity,
  entityManifest,
  imageIngressRouteById,
  isGalleryEntity,
  type GalleryEntity,
  type LogoEntity,
} from "@cubby/schemas/entity-manifest";
import type { RunId } from "@cubby/schemas/identifiers";
import type { ImageId } from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import type { ImageSuggestionSnapshot } from "@cubby/schemas/image";
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import { scheduleAutomaticSubjectLiftIfEligible } from "~/domains/image-processing/server/repo/image-processing-submission";
import { persistVerifiedUpload } from "~/domains/image/server/repo/verified-upload";
import {
  localPhotoAnalysisSchema,
  type LocalPhotoAnalysis,
  type PhotoImportCommitInput,
} from "~/domains/photo-import/photo-import.contract";
import type { Database } from "~/server/db";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  associateUploadedImages,
  galleryBinding,
  nextImageSortOrder,
} from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  aiAnalysis,
  cookbook,
  image,
  location,
  photoRunImage,
  vendor,
} from "~/server/db/schema";
import {
  replaceSingularAttachment,
  type SingularRole,
  singularAttachmentImageIds,
} from "~/server/entity-kernel/repo/singular-attachment";
import { createAppError } from "~/server/errors/app-error";
import { compileTraversal } from "~/server/generic/relatedness/repo/traversal";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

/**
 * The one order every photo-run read uses: capture time, because grouping a
 * tag with its garment depends on the order the photos were taken. `position`
 * is only per-upload picker order — appending a batch to an open run restarts
 * it at 0 — so photos with tied or missing capture times fall back to the
 * order their uploads were finalized, then to `position` within one upload.
 * Undated photos sort last. A read that does not join `PhotoRunImage` passes
 * subqueries for both target columns.
 */
export const photoRunImageOrder = (
  target: { addedAt: AnyColumn | SQL; position: AnyColumn | SQL } = {
    addedAt: photoRunImage.createdAt,
    position: photoRunImage.position,
  },
) => [
  sql`${image.capturedAt} asc nulls last`,
  sql`${target.addedAt} asc nulls last`,
  sql`${target.position} asc nulls last`,
  sql`${image.createdAt} asc`,
  sql`${image.shortcode} asc`,
];

export interface ImportImageRow {
  id: ImageId;
  shortcode: string;
  key: string;
  filename: string;
  contentType: string;
  size: number;
  status: "PENDING" | "UPLOADED" | "FAILED";
  sha256: string | null;
  width: number | null;
  height: number | null;
  renderStatus: "unverified" | "verified" | "failed" | null;
  storageStatus:
    | "unverified"
    | "available"
    | "missing"
    | "metadata_mismatch"
    | null;
}

/**
 * Exact-hash reuse candidates for staging. `runId` (a raw import run id, not
 * a shortcode) scopes a photo-inventory run: a hash already targeted by that
 * run resolves to that same target image first, so re-selecting the same
 * photo within one run always reuses the same row instead of racing the
 * "newest globally uploaded match" pick into a second Image with identical
 * bytes — which `PhotoRunImage`'s membership uniqueness constraint would
 * then see as a distinct target, not the no-op re-selection it is.
 */
export async function findReusableImagesBySha256(
  db: Database,
  hashes: readonly string[],
  runId?: string,
): Promise<Map<string, { shortcode: string }>> {
  if (hashes.length === 0) return new Map();
  const uniqueHashes = [...new Set(hashes)];
  const reusable = new Map<string, { shortcode: string }>();

  if (runId) {
    const targeted = await getDb(db)
      .select({ shortcode: image.shortcode, sha256: image.sha256 })
      .from(photoRunImage)
      .innerJoin(
        image,
        and(eq(image.id, photoRunImage.imageId), notDeleted(image)),
      )
      .where(
        and(
          eq(photoRunImage.runId, parseEntityId("run", runId)),
          inArray(image.sha256, uniqueHashes),
        ),
      );
    for (const row of targeted) {
      if (row.sha256 && !reusable.has(row.sha256)) {
        reusable.set(row.sha256, { shortcode: row.shortcode });
      }
    }
  }

  const remaining = uniqueHashes.filter((hash) => !reusable.has(hash));
  if (remaining.length > 0) {
    const rows = await getDb(db)
      .select({ shortcode: image.shortcode, sha256: image.sha256 })
      .from(image)
      .where(
        and(
          inArray(image.sha256, remaining),
          eq(image.status, "UPLOADED"),
          // Inspected bytes (sha256 present) that rendered or were header-only.
          inArray(image.renderStatus, ["verified", "unverified"]),
          eq(image.storageStatus, "available"),
          notDeleted(image),
        ),
      )
      .orderBy(desc(image.createdAt), desc(image.id));
    for (const row of rows) {
      if (row.sha256 && !reusable.has(row.sha256)) {
        reusable.set(row.sha256, { shortcode: row.shortcode });
      }
    }
  }
  return reusable;
}

export async function getImportImageRows(
  db: Database,
  shortcodes: readonly string[],
): Promise<ImportImageRow[]> {
  return loadImportImageRows(db, shortcodes, false);
}

async function loadImportImageRows(
  db: Database,
  shortcodes: readonly string[],
  lock: boolean,
): Promise<ImportImageRow[]> {
  if (shortcodes.length === 0) return [];
  const query = getDb(db)
    .select({
      id: image.id,
      shortcode: image.shortcode,
      key: image.key,
      filename: image.filename,
      contentType: image.contentType,
      size: image.size,
      status: image.status,
      sha256: image.sha256,
      width: image.width,
      height: image.height,
      renderStatus: image.renderStatus,
      storageStatus: image.storageStatus,
    })
    .from(image)
    .where(and(inArray(image.shortcode, [...shortcodes]), notDeleted(image)));
  return lock ? await query.orderBy(image.id).for("update") : await query;
}

/** Lock existing location destinations before Images, matching attachment writers. */
export async function lockPhotoImportLocationDestinations(
  db: Database,
  input: PhotoImportCommitInput,
) {
  const routes = new Map(
    Object.values(imageIngressRouteById).map((route) => [route.routeId, route]),
  );
  const codes = [
    ...new Set(
      input.images.flatMap((item) =>
        item.destination.kind === "existing" &&
        item.routeId !== undefined &&
        routes.get(item.routeId)?.targetEntity === "location"
          ? [item.destination.candidateId]
          : [],
      ),
    ),
  ];
  if (!codes.length) return;
  const ids = await resolveAllOrThrow(db, "location", codes);
  await getDb(db)
    .select({ id: location.id })
    .from(location)
    .where(and(inArray(location.id, ids), notDeleted(location)))
    .orderBy(location.id)
    .for("update");
}

/** Lock every selected image row for the duration of the import transaction. */
export async function lockImportImageRows(
  db: Database,
  shortcodes: readonly string[],
): Promise<ImportImageRow[]> {
  return loadImportImageRows(db, shortcodes, true);
}

/**
 * Activate all newly staged images as one final database operation. Integrity
 * metadata is written with the same UPDATE so a failed commit cannot expose a
 * half-verified image. The caller compares the returned count with its locked
 * PENDING set and rolls the transaction back on any mismatch.
 */
export async function activateImportImages(
  db: Database,
  staged: readonly {
    row: ImportImageRow;
    integrity: {
      width: number | null;
      height: number | null;
      detectedContentType: string;
      sha256: string;
      renderStatus: "verified" | "unverified" | "failed";
      storageStatus: "available";
      verifiedAt: Date;
    };
    /** Server-owned copy of the verified bytes; the row moves onto it. */
    boundKey?: string;
  }[],
  runId?: RunId,
): Promise<number> {
  if (staged.length === 0) return 0;
  const ids = staged.map(({ row }) => row.id);
  const byId = <T>(
    fallback: AnyColumn,
    pick: (entry: (typeof staged)[number]) => T,
  ) =>
    sql<T>`case ${sql.join(
      staged.map(
        (entry) => sql`when ${image.id} = ${entry.row.id} then ${pick(entry)}`,
      ),
      sql.raw(" "),
    )} else ${fallback} end`;
  const updated = await persistVerifiedUpload(
    db,
    (tx) =>
      tx
        .update(image)
        .set({
          width: byId(image.width, (entry) => entry.integrity.width),
          height: byId(image.height, (entry) => entry.integrity.height),
          detectedContentType: byId(
            image.detectedContentType,
            (entry) => entry.integrity.detectedContentType,
          ),
          sha256: byId(image.sha256, (entry) => entry.integrity.sha256),
          renderStatus: byId(
            image.renderStatus,
            (entry) => entry.integrity.renderStatus,
          ),
          storageStatus: byId(
            image.storageStatus,
            (entry) => entry.integrity.storageStatus,
          ),
          verifiedAt: byId(
            image.verifiedAt,
            (entry) => entry.integrity.verifiedAt,
          ),
          key: byId(image.key, (entry) => entry.boundKey ?? entry.row.key),
          status: "UPLOADED",
          updatedAt: new Date(),
        })
        .where(
          and(
            inArray(image.id, ids),
            eq(image.status, "PENDING"),
            notDeleted(image),
          ),
        )
        .returning(),
    runId,
  );
  return updated.length;
}

export async function persistLocalImageAnalysis(
  db: Database,
  imageId: string,
  analysis: PhotoImportCommitInput["images"][number]["analysis"],
  analysisVersion: number,
  inputFingerprint: string,
  suggestionSnapshot?: ImageSuggestionSnapshot,
): Promise<void> {
  const store = getDb(db);
  // A later device run of the same version carries no snapshot; keep the one
  // captured when the photo was imported.
  const replacement = suggestionSnapshot
    ? { ...analysis, suggestionSnapshot }
    : sql`${JSON.stringify(analysis)}::jsonb || CASE
        WHEN ${aiAnalysis.result} ? 'suggestionSnapshot'
        THEN jsonb_build_object('suggestionSnapshot', ${aiAnalysis.result}->'suggestionSnapshot')
        ELSE '{}'::jsonb END`;
  const activeLegacyAnalysis = and(
    eq(aiAnalysis.entityKind, "image"),
    eq(aiAnalysis.entityId, imageId),
    eq(aiAnalysis.feature, "photo-local-analysis"),
    eq(aiAnalysis.model, "vision-local"),
    eq(aiAnalysis.promptVersion, `analysis-v${analysisVersion}`),
    eq(aiAnalysis.inputFingerprint, inputFingerprint),
    isNull(aiAnalysis.provider),
    isNull(aiAnalysis.resultSchemaRevision),
    notDeleted(aiAnalysis),
  );
  const updated = await store
    .update(aiAnalysis)
    .set({ result: replacement, updatedAt: new Date() })
    .where(activeLegacyAnalysis)
    .returning({ id: aiAnalysis.id });
  if (updated.length > 0) return;

  const inserted = await store
    .insert(aiAnalysis)
    .values({
      entityKind: "image",
      entityId: imageId,
      feature: "photo-local-analysis",
      model: "vision-local",
      promptVersion: `analysis-v${analysisVersion}`,
      inputFingerprint,
      result: suggestionSnapshot
        ? { ...analysis, suggestionSnapshot }
        : analysis,
    })
    .onConflictDoNothing()
    .returning({ id: aiAnalysis.id });
  if (inserted.length > 0) return;

  // A concurrent writer won the partial unique index after our first update.
  // Apply this payload to that canonical active row rather than failing the
  // idempotent import replay.
  await store
    .update(aiAnalysis)
    .set({ result: replacement, updatedAt: new Date() })
    .where(activeLegacyAnalysis);
}

/**
 * Record what was suggested when an already-uploaded image was assigned again.
 * Only the snapshot changes: the retained analysis still describes the original
 * import. `analysis` seeds a row for an image that never had one; pass null when
 * it describes other bytes, and the snapshot is then dropped.
 */
export async function persistReusedImageSuggestions(
  db: Database,
  imageId: string,
  suggestionSnapshot: ImageSuggestionSnapshot,
  analysis: LocalPhotoAnalysis | null,
): Promise<void> {
  const store = getDb(db);
  const [newest] = await store
    .select({ id: aiAnalysis.id })
    .from(aiAnalysis)
    .where(
      and(
        eq(aiAnalysis.entityKind, "image"),
        eq(aiAnalysis.entityId, imageId),
        eq(aiAnalysis.feature, "photo-local-analysis"),
        notDeleted(aiAnalysis),
      ),
    )
    .orderBy(desc(aiAnalysis.createdAt), desc(aiAnalysis.id))
    .limit(1);
  if (newest) {
    await store
      .update(aiAnalysis)
      .set({
        result: sql`${aiAnalysis.result} || ${JSON.stringify({ suggestionSnapshot })}::jsonb`,
        updatedAt: new Date(),
      })
      .where(eq(aiAnalysis.id, newest.id));
  } else if (analysis) {
    await persistLocalImageAnalysis(
      db,
      imageId,
      analysis,
      analysis.analysisVersion,
      analysis.sha256,
      suggestionSnapshot,
    );
  }
}

/**
 * Newest non-deleted `photo-local-analysis` row for an image, or `null` if
 * none exists or the stored `result` no longer matches the current schema
 * (an old row from a retired `analysisVersion` shape) — the diagnostics tab
 * treats either as "nothing persisted yet" rather than a server error.
 */
export async function getLocalImageAnalysis(
  db: Database,
  imageId: string,
): Promise<LocalPhotoAnalysis | null> {
  const [row] = await getDb(db)
    .select({ result: aiAnalysis.result })
    .from(aiAnalysis)
    .where(
      and(
        eq(aiAnalysis.entityKind, "image"),
        eq(aiAnalysis.entityId, imageId),
        eq(aiAnalysis.feature, "photo-local-analysis"),
        notDeleted(aiAnalysis),
      ),
    )
    .orderBy(desc(aiAnalysis.promptVersion), desc(aiAnalysis.updatedAt))
    .limit(1);
  if (!row) return null;
  const parsed = localPhotoAnalysisSchema.safeParse(row.result);
  return parsed.success ? parsed.data : null;
}

export async function withPhotoImportTransaction<T>(
  db: Database,
  operation: (transactionDb: Database) => Promise<T>,
): Promise<T> {
  return withTransactionDatabase(db, operation);
}

export interface PhotoImportRelationTraversal {
  readonly targetEntity: Entity;
  readonly steps: readonly RelationshipPathStep[];
}

/** Expand logical manifest relationship keys into every declared local SQL path. */
export const photoImportRelationTraversals = (
  sourceEntity: Entity,
  relationPath: readonly string[],
): readonly PhotoImportRelationTraversal[] => {
  let traversals: PhotoImportRelationTraversal[] = [
    { targetEntity: sourceEntity, steps: [] },
  ];
  for (const relationshipKey of relationPath) {
    const expanded: PhotoImportRelationTraversal[] = [];
    for (const traversal of traversals) {
      const relationship = entityManifest[
        traversal.targetEntity
      ].relationships.find((candidate) => candidate.key === relationshipKey);
      if (!relationship) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Manifest relationship ${relationshipKey} does not leave ${traversal.targetEntity}`,
        );
      }
      const provenances = [
        relationship.provenance,
        ...relationship.sources.map((source) => source.provenance),
      ];
      for (const provenance of provenances) {
        if (provenance.kind !== "local-path") continue;
        expanded.push({
          targetEntity: relationship.target,
          steps: [...traversal.steps, ...provenance.steps],
        });
      }
    }
    if (expanded.length === 0) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Manifest relationship ${relationshipKey} has no local path`,
      );
    }
    traversals = expanded;
  }
  return traversals;
};

export async function photoImportRelationExists(
  db: Database,
  sourceEntity: Entity,
  sourceCode: string,
  relationPath: readonly string[],
  targetEntity: Entity,
  targetCode: string,
): Promise<boolean> {
  const plans = photoImportRelationTraversals(
    sourceEntity,
    relationPath,
  ).filter((plan) => plan.targetEntity === targetEntity);
  if (plans.length === 0) return false;
  const selects = plans.map((plan, index) => {
    const traversal = compileTraversal(
      sourceEntity,
      plan.steps,
      `photo_import_${index}_`,
      { root: "s", leaf: "t", to: targetEntity },
    );
    return sql`SELECT 1 FROM ${sql.raw(`"${traversal.rootTable}"`)} s
      ${traversal.joins}
      WHERE s."shortcode" = ${sourceCode}
        AND ${notDeleted("s")}
        AND t."shortcode" = ${targetCode}`;
  });
  const result = await getDb(db).execute(
    sql`
    SELECT EXISTS(${sql.join(selects, sql` UNION ALL `)}) AS "related"
  `,
    "objects",
  );
  return z.object({ related: z.boolean() }).parse(result[0]).related;
}

export async function attachImportedGalleryImages<E extends GalleryEntity>(
  db: Database,
  entity: E,
  destinationCode: string,
  imageCodes: readonly string[],
): Promise<void> {
  if (!isGalleryEntity(entity)) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Manifest destination ${String(entity)} does not own a gallery`,
    );
  }
  const destinationId = await resolveOrThrow(db, entity, destinationCode);
  const imageIds = await resolveAllOrThrow(db, "image", imageCodes);
  const client = getDb(db);
  const binding = galleryBinding(entity);
  const startSortOrder = await nextImageSortOrder(
    client,
    binding,
    destinationId,
  );
  await associateUploadedImages(
    client,
    binding,
    destinationId,
    [...imageIds],
    startSortOrder,
    // The import commit holds these rows' locks and activates the verified
    // ones in its final UPDATE, inside this same transaction.
    { pendingActivatedByCaller: true },
  );
  await scheduleAutomaticSubjectLiftIfEligible(db, imageIds);
}

interface SingularImageOwnerBinding {
  role: SingularRole;
  table: typeof cookbook | typeof vendor;
  label: string;
}

const singularImageOwnerBindings = {
  cookbook: { role: "cover", table: cookbook, label: "cookbook cover" },
  vendor: { role: "logo", table: vendor, label: "vendor logo" },
} satisfies Record<CoverEntity | LogoEntity, SingularImageOwnerBinding>;

const singularSlotOccupied = async (
  db: Database,
  entity: keyof typeof singularImageOwnerBindings,
  destinationCode: string,
): Promise<boolean> => {
  const destinationId = await resolveOrThrow(db, entity, destinationCode);
  const binding = singularImageOwnerBindings[entity];
  return (
    await singularAttachmentImageIds(db, [destinationId], binding.role)
  ).has(destinationId);
};

const attachSingularImage = async (
  db: Database,
  entity: keyof typeof singularImageOwnerBindings,
  destinationCode: string,
  imageCode: string,
  replaceConfirmed: boolean,
): Promise<void> => {
  const destinationId = await resolveOrThrow(db, entity, destinationCode);
  const imageId = await resolveOrThrow(db, "image", imageCode);
  const binding: SingularImageOwnerBinding = singularImageOwnerBindings[entity];
  await withTransaction(db, async (tx) => {
    const occupied = (
      await singularAttachmentImageIds(tx, [destinationId], binding.role)
    ).has(destinationId);
    if (occupied && !replaceConfirmed) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Replacing this ${binding.label} requires explicit confirmation`,
      );
    }
    await replaceSingularAttachment(tx, destinationId, binding.role, imageId);
    await scheduleAutomaticSubjectLiftIfEligible(tx, [imageId]);
    await tx
      .update(binding.table)
      .set({ updatedAt: new Date() })
      .where(
        and(eq(binding.table.id, destinationId), notDeleted(binding.table)),
      );
  });
};

export const isSingularImageOwner = (
  entity: string,
): entity is keyof typeof singularImageOwnerBindings =>
  entity in singularImageOwnerBindings;

export const attachImportedSingularImage = async (
  db: Database,
  entity: keyof typeof singularImageOwnerBindings,
  destinationCode: string,
  imageCode: string,
  replaceConfirmed: boolean,
): Promise<void> =>
  attachSingularImage(db, entity, destinationCode, imageCode, replaceConfirmed);

export const importedSingularImageIsOccupied = (
  db: Database,
  entity: keyof typeof singularImageOwnerBindings,
  destinationCode: string,
): Promise<boolean> => singularSlotOccupied(db, entity, destinationCode);
