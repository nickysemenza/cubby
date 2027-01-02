import type { ActorContext } from "@cubby/schemas/context";
import {
  imageRawDetailOut as rawImageDetail,
  type ImageRawDetailOut as RawImageDetail,
} from "@cubby/schemas/entity-contracts/image";
import {
  isGalleryEntity,
  type GalleryEntity,
} from "@cubby/schemas/entity-manifest";
/** Image data boundary: derive association and cascade behavior from INCOMING_EDGES.image. */
import type {
  EntityRef,
  ImageId,
  ImageShortcode,
  LedgerPartyId,
  ProductId,
  ProjectId,
  RecipeId,
  UserId,
} from "@cubby/schemas/identifiers";
import {
  parseEntityId,
  parseEntityRef,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  type AttachableImageEntity,
  type ImageAssociation,
  type ImageRenderStatus,
  type ImageStatus,
  type ImageStorageStatus,
  type ImageListFilters,
  type ImageHashIndex,
  type ImportTargetSummary,
  type SetPerceptualHashesInput,
  type SetPerceptualHashesOutput,
  type ImageUpdateInput,
  type ProductImagePurpose,
  type StoredImageEmbeddedMetadata,
} from "@cubby/schemas/image";
import {
  attachableImageEntity,
  attachableImageEntityId,
  attachmentRoleForEntity,
  IMAGE_METADATA_REVISION,
  storedImageEmbeddedMetadataSchema,
} from "@cubby/schemas/image";
import {
  imageProvenanceEvidence,
  imageSourceEvidence,
  type ImageMetadataOutcome,
  type ImageProvenanceEvidence,
} from "@cubby/schemas/image-capture-fields";
import type { ImageSightingOut } from "@cubby/schemas/image-sighting";
import {
  imageSightingSourceType,
  imageSightingMatchKind,
} from "@cubby/schemas/image-sighting-fields";
import { oneOrManyValues } from "@cubby/schemas/pagination";
import type { PurchaseDocumentKind } from "@cubby/schemas/purchase";
import { runTargetState } from "@cubby/schemas/purchase-import";
import { searchableEntitySchema } from "@cubby/schemas/search";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { getColumnTable } from "drizzle-orm";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  not,
  or,
  type SQL,
  type GetColumnData,
  sql,
} from "drizzle-orm";
import {
  type PgColumn,
  type PgTable,
  type PgUpdateSetSource,
  QueryBuilder,
} from "drizzle-orm/pg-core";

import { imageExecutionReceiptsForJobs } from "~/domains/image-processing/server/repo/execution-receipts";
import {
  loadImageRepresentations,
  queueGarmentPhotoFields,
} from "~/domains/image-processing/server/repo/image-processing";
import {
  imageProcessingIssueExpression,
  loadImageProcessingIssues,
} from "~/domains/image-processing/server/repo/image-processing-issues";
import { scheduleAutomaticSubjectLiftIfEligible } from "~/domains/image-processing/server/repo/image-processing-submission";
import {
  loadImageAnalysisSummaries,
  loadImageSuggestionSnapshots,
} from "~/domains/image/server/repo/image-analysis-summary";
import type {
  DeriveImageCaptureCurrent as ImageCaptureStateRow,
  DeriveImageCaptureSighting as SightingCaptureRow,
} from "~/domains/image/server/repo/image-capture-derivation";
import { displayableImageWhere } from "~/domains/image/server/repo/image-displayability";
import type { BoundImageUpload } from "~/domains/image/server/repo/image-storage";
import { imageSearch } from "~/domains/image/server/repo/search-read-image";
import { persistVerifiedUpload } from "~/domains/image/server/repo/verified-upload";
import { mealTitleSql } from "~/domains/meal/server/repo/meal-title";
import { localPhotoAnalysisSchema } from "~/domains/photo-import/photo-import.contract";
import { photoRunImageOrder } from "~/domains/photo-import/server/repo/run/photo-run-lookup";
import { cancelCoverLookupsForDeletedImages } from "~/domains/product/server/repo/cover-lookup-intent";
import { imageRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.image.gen";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import { deleteStoredObjects } from "~/server/clients/s3";
import type { Database, DrizzleClient, DrizzleTransaction } from "~/server/db";
import { browserMediaReservation } from "~/server/db/browser-companion-schema";
import {
  type ImageReadScope,
  imageScopeEmpty,
  imageScopeSql,
} from "~/server/db/computed/image-read-scope";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import {
  edgeScopeWhere,
  INCOMING_EDGES,
  type IncomingEdge,
  type IncomingEdgeKey,
} from "~/server/db/entity-incoming-edges";
import {
  databaseForTransaction,
  getDb,
  unwrapDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  associateUploadedImages,
  galleryBinding,
  type ImageJoinBinding,
  type ImageJoinTable,
  nextImageSortOrder,
  updateAndReturn,
  touchUpdatedAt,
} from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  isNotDeleted,
  shortcodeSetCondition,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { outer, related } from "~/server/db/helpers/related";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import {
  imageDerivative,
  imageProcessingOrphan,
  imageProcessingJob,
} from "~/server/db/image-processing-schema";
import {
  checkPiWriteScope,
  hasPiWriteScope,
} from "~/server/db/pi-write-context";
import { getRelationalDb } from "~/server/db/relational";
import {
  aiAnalysis,
  entityAttachment,
  image,
  inventorySet,
  imageSighting,
  importPreparedOrder,
  sourceOrderObservation,
  run as runTable,
  photoRunImage,
  ledgerParty,
  orderMailAttachment,
  productExperience,
  photoGroupProposal,
  purchase,
} from "~/server/db/schema";
import { provenanceEvidenceLabel } from "~/server/entity-kernel/repo/detail-display-labels";
import { tombstoneEntityIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  type MutationReceipt,
  createEntityReader,
  defineMutationWriter,
} from "~/server/entity-kernel/repo/repository";
import {
  replaceSingularAttachment,
  singularAttachmentImageIds,
} from "~/server/entity-kernel/repo/singular-attachment";
import { createAppError } from "~/server/errors/app-error";
import { findPgError } from "~/server/errors/db-errors";
import { DECLARED_EDGE_DELETE_POLICIES } from "~/server/generated/declared-edges.gen";
import { DECLARED_EDGE_DELETE_HOOKS } from "~/server/generated/declared-edges.gen";
import {
  logAuditEntries,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { softDeleteEntitySearchArtifactsTx } from "~/server/generic/embedding/repo/entity-embedding-cleanup";
import { shortcodeIdsSql } from "~/server/generic/list/repo/declared-filters";
import { hierarchyDescendantsSql } from "~/server/generic/list/repo/hierarchy";
import { listScaffold } from "~/server/generic/list/repo/list";
import {
  lookupEntityReferences,
  resolveAllPresent,
  resolveOrThrow,
  resolveShortcode,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  SHORTCODE_TABLE,
  type ShortcodeTable,
} from "~/server/generic/shortcode/repo/shortcode-tables";
import {
  insertManyWithShortcode,
  insertWithShortcode,
} from "~/server/generic/shortcode/repo/shortcode-utils";

/** The attachment role already chose gallery storage for this target. */
const galleryTarget = (entity: AttachableImageEntity): GalleryEntity => {
  if (!isGalleryEntity(entity))
    throw new Error(`${entity} has no image gallery`);
  return entity;
};

/** An image target's discriminator and branded private ID travel together. */
export type AttachableImageRef = Extract<
  EntityRef,
  { entity: AttachableImageEntity }
>;

const attachExistingWithBinding = async <
  TTable extends ImageJoinTable,
  TParentColumn extends PgColumn,
>(
  tx: DrizzleTransaction,
  binding: ImageJoinBinding<TTable, TParentColumn>,
  parentId: GetColumnData<TParentColumn>,
  imageId: ImageId,
  sortOrder: number | undefined,
): Promise<boolean> => {
  const joinTable: ImageJoinTable = binding.table;
  const existing = await tx
    .select({
      id: sql<string>`${joinTable.id}`,
      deletedAt: sql<Date | null>`${joinTable.deletedAt}`,
    })
    .from(joinTable)
    .where(
      and(eq(binding.parentIdColumn, parentId), eq(joinTable.imageId, imageId)),
    )
    .orderBy(desc(joinTable.updatedAt), desc(joinTable.id));
  if (existing.some((row) => row.deletedAt === null)) return true;
  const now = new Date();
  const order = sortOrder ?? (await nextImageSortOrder(tx, binding, parentId));
  if (sortOrder !== undefined) {
    // SAFETY: the manifest binding guarantees these dynamic columns exist on every gallery join table.
    await tx
      .update(joinTable)
      .set({ sortOrder: sql`${joinTable.sortOrder} + 1` })
      .where(
        and(
          eq(binding.parentIdColumn, parentId),
          sql`${joinTable.sortOrder} >= ${order}`,
          sql`${joinTable.deletedAt} IS NULL`,
        ),
      );
  }
  const detached = existing.find((row) => row.deletedAt !== null);
  if (detached) {
    // SAFETY: the manifest binding guarantees these dynamic columns exist on every gallery join table.
    await tx
      .update(joinTable)
      .set({ deletedAt: null, updatedAt: now, sortOrder: order })
      .where(
        and(
          sql`${joinTable.id} = ${detached.id}`,
          isNotNull(joinTable.deletedAt),
        ),
      );
  } else {
    await tx
      .insert(binding.table)
      .values(binding.insertRow(parentId, imageId, order));
  }
  return false;
};

/** Verification already found these bytes unrenderable or gone; attaching
 * them would add (or swap a cover/logo for) an image nothing can display. */
const refuseUnrenderableImage = (
  row: {
    renderStatus: ImageRenderStatus | null;
    storageStatus: ImageStorageStatus | null;
  },
  imageId: string,
): void => {
  if (
    row.renderStatus === "failed" ||
    row.storageStatus === "missing" ||
    row.storageStatus === "metadata_mismatch"
  )
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `Image ${imageId} failed verification (render ${row.renderStatus}, storage ${row.storageStatus})`,
    );
};

/** Attach an existing uploaded image without moving or re-uploading its bytes. */
export const attachExistingImageToEntity = async (
  db: Database,
  input: {
    imageId: ImageShortcode;
    targetId: string;
    sortOrder?: number;
    purpose?: ProductImagePurpose;
    role?: ImageAssociation["role"];
  },
  actor: ActorContext,
): Promise<{ reused: boolean }> => {
  const imageId = await resolveOrThrow(db, "image", input.imageId);
  const target = await resolveShortcode(db, input.targetId);
  if (!target || !attachableImageEntityId.safeParse(input.targetId).success) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `Target ${input.targetId} is not a live image-bearing record`,
    );
  }
  // SAFETY: target shortcode validation restricts the resolved live ref to declared image targets.
  const entity = target as AttachableImageRef;

  const attached = await withTransaction(db, async (tx) => {
    await lockAttachableEntity(tx, entity);
    const role = attachmentRoleForEntity(entity.entity);
    const current =
      role === "attachment"
        ? undefined
        : (await singularAttachmentImageIds(tx, [entity.id], role)).get(
            entity.id,
          );
    // Lock incoming and outgoing images together: opposite replacements must
    // not each hold the image the other transaction needs for cleanup.
    const locked = await tx
      .select({
        id: image.id,
        status: image.status,
        contentType: image.contentType,
        renderStatus: image.renderStatus,
        storageStatus: image.storageStatus,
      })
      .from(image)
      .where(
        and(
          inArray(image.id, [
            ...new Set([imageId, ...(current ? [current] : [])]),
          ]),
          notDeleted(image),
        ),
      )
      .orderBy(asc(image.id))
      .for("update");
    const source = locked.find((row) => row.id === imageId);
    if (!source || source.status !== "UPLOADED") {
      throw createAppError(
        "IMAGE_ATTACH_FAILED",
        `Image ${input.imageId} is not a live uploaded image`,
      );
    }
    // Under the lock, before any slot replacement can reap a working image.
    refuseUnrenderableImage(source, input.imageId);

    if (
      attachmentRoleForEntity(entity.entity) !== "attachment" &&
      !source.contentType.startsWith("image/")
    ) {
      throw createAppError(
        "IMAGE_ATTACH_FAILED",
        "Covers and logos require an image, not a document",
      );
    }
    const now = new Date();
    let previousImageId: string | null = null;
    const replace = async (role: "cover" | "logo") => {
      const current = await singularAttachmentImageIds(tx, [entity.id], role);
      if (current.get(entity.id) === imageId) return true;
      ({ previousImageId } = await replaceSingularAttachment(
        tx,
        entity.id,
        role,
        imageId,
      ));
      return false;
    };
    const slot = attachmentRoleForEntity(entity.entity);
    const reused =
      slot !== "attachment"
        ? await replace(slot)
        : await attachExistingWithBinding(
            tx,
            galleryBinding(galleryTarget(entity.entity)),
            entity.id,
            imageId,
            input.sortOrder,
          );

    let previousPurpose: ProductImagePurpose | null | undefined;
    if (entity.entity === "product" && input.purpose !== undefined) {
      const attachedWhere = and(
        eq(entityAttachment.entityId, entity.id),
        eq(entityAttachment.imageId, imageId),
        eq(entityAttachment.role, "attachment"),
        notDeleted(entityAttachment),
      );
      const [attachment] = await tx
        .select({ purpose: entityAttachment.purpose })
        .from(entityAttachment)
        .where(attachedWhere);
      if (attachment && attachment.purpose !== input.purpose) {
        previousPurpose = attachment.purpose;
        await tx
          .update(entityAttachment)
          .set({ purpose: input.purpose })
          .where(attachedWhere);
      }
    }
    const purposeChanged = previousPurpose !== undefined;

    if (!reused || purposeChanged) {
      await touchAttachableEntity(tx, entity, now);
      await logAuditEntry(tx, actor, {
        entityKind: entity.entity,
        entityId: entity.id,
        action: "update",
        changes: {
          images: purposeChanged
            ? {
                from: reused
                  ? [{ imageId: input.imageId, purpose: previousPurpose }]
                  : [],
                to: [{ imageId: input.imageId, purpose: input.purpose }],
              }
            : { from: [], to: [input.imageId] },
        },
      });
      if (entity.entity === "product")
        await queueGarmentPhotoFields(tx, imageId, entity.id);
      await recordChange(tx, {
        kind: "source",
        categories: ["image", "relatedData"],
      });
    }
    const detached = await reapUnreferencedImages(
      tx,
      previousImageId ? [previousImageId] : [],
    );
    return { reused, detachedImageKeys: detached.deletedKeys };
  });
  await deleteStoredObjects(attached.detachedImageKeys);
  return { reused: attached.reused };
};

type PendingImageParams = {
  wardrobeUploadUserId?: UserId;
  key: string;
  filename: string;
  contentType: string;
  size: number;
  perceptualHash?: string;
  sourceFingerprint?: { hash: string; aspectRatio: number };
  width?: number;
  height?: number;
  source?: "own" | "catalog" | "unknown" | "screenshot";
  sourcePageUrl?: string | null;
  sourceAssetUrl?: string | null;
  sourceName?: string | null;
};

/**
 * Register PENDING rows for objects about to be written, in input order: one
 * identity insert and one payload insert however many files a batch stages.
 */
export const createPendingImageRecords = async (
  db: Database,
  records: readonly PendingImageParams[],
) => {
  if (records.length === 0) return [];
  return withTransaction(db, async (tx) => {
    const created = await insertManyWithShortcode(
      tx,
      "image",
      records.map((record) => ({
        key: record.key,
        filename: record.filename,
        size: record.size,
        contentType: record.contentType,
        status: "PENDING",
        perceptualHash: record.perceptualHash,
        sourceFingerprint: record.sourceFingerprint,
        width: record.width,
        height: record.height,
        source: record.source,
        sourcePageUrl: record.sourcePageUrl,
        sourceAssetUrl: record.sourceAssetUrl,
        sourceName: record.sourceName,
        wardrobeUploadUserId: record.wardrobeUploadUserId,
      })),
    );
    await recordChange(tx, {
      kind: "source",
      categories: ["image", "relatedData"],
    });
    return created;
  });
};

export const createPendingImageRecord = async (
  db: Database,
  record: PendingImageParams,
) => {
  const [created] = await createPendingImageRecords(db, [record]);
  if (!created) throw new Error("Pending image was not persisted");
  return created;
};

type UploadedImageParams = {
  key: string;
  filename: string;
  contentType: string;
  size: number;
  width?: number | null;
  height?: number | null;
  detectedContentType?: string | null;
  sha256?: string | null;
  renderStatus?: ImageRenderStatus | null;
  storageStatus?: ImageStorageStatus | null;
  verifiedAt?: Date | null;
  targetType?: string | null;
  targetId?: string | null;
  idempotencyKey?: string | null;
  source?: "own" | "catalog" | "unknown" | "screenshot";
  sourcePageUrl?: string | null;
  sourceAssetUrl?: string | null;
  sourceName?: string | null;
  provenanceEvidence?: { basis: "import-url" } | null;
};

const insertUploadedImageRecord = async (
  db: Database | DrizzleTransaction,
  params: UploadedImageParams,
) => {
  const [row] = await persistVerifiedUpload(db, async (tx) => [
    await insertWithShortcode(tx, "image", { ...params, status: "UPLOADED" }),
  ]);
  if (!row) throw new Error("Uploaded image was not persisted");
  return row;
};

/** Persist an uploaded image and its source intent together. */
export const createUploadedImageRecord = async (
  db: Database,
  params: UploadedImageParams,
) => {
  return withTransaction(db, async (tx) => {
    const created = await insertUploadedImageRecord(tx, params);
    await recordChange(tx, {
      kind: "source",
      categories: ["image", "relatedData"],
    });
    return created;
  });
};

export const getImageHashIndex = async (
  db: Database,
): Promise<ImageHashIndex> => {
  const rows = await getRelationalDb(db).query.image.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(
            eq(image.status, "UPLOADED"),
            notDeleted(image),
            displayableImageWhere,
          ),
        ),
    },
    orderBy: (table: PgTable) =>
      [desc(image.createdAt), desc(image.id)].map((value) =>
        relationalSql(table, value),
      ),
    with: imageEntityRelations,
  });
  return {
    algorithmRevision: 1,
    items: rows.map((row) => ({
      id: parseShortcodeFor("image", row.shortcode),
      perceptualHash: row.perceptualHash,
      sourceFingerprint: row.sourceFingerprint,
      width: row.width,
      height: row.height,
      directOwnerShortcodes: imageAssociations(row).map(
        ({ entityId }) => entityId,
      ),
    })),
    repair: rows
      .filter((row) => row.perceptualHash === null)
      .map((row) => ({
        id: parseShortcodeFor("image", row.shortcode),
        // Hash repair must read original bytes even when a display derivative is preferred.
        originalUrl: getR2PublicUrl(row.key),
      })),
  };
};

export const setImagePerceptualHashes = async (
  db: Database,
  input: SetPerceptualHashesInput,
): Promise<SetPerceptualHashesOutput> => {
  const requested = new Map(
    input.items.map((item) => [item.id, item.perceptualHash] as const),
  );
  if (requested.size === 0) return { items: [], unavailable: [] };

  return withTransaction(db, async (tx) => {
    const codes = [...requested.keys()];
    const eligible = await tx
      .select({
        id: image.id,
        shortcode: image.shortcode,
        perceptualHash: image.perceptualHash,
      })
      .from(image)
      .where(
        and(
          inArray(image.shortcode, codes),
          eq(image.status, "UPLOADED"),
          notDeleted(image),
          displayableImageWhere,
        ),
      )
      .for("update");

    const fillable = eligible.filter((row) => row.perceptualHash === null);
    if (fillable.length > 0) {
      const cases = fillable.map(
        (row) =>
          sql`when ${image.id} = ${row.id} then ${requested.get(parseShortcodeFor("image", row.shortcode))!}`,
      );
      await tx
        .update(image)
        .set({
          perceptualHash: sql<string>`case ${sql.join(cases, sql.raw(" "))} else ${image.perceptualHash} end`,
        })
        .where(
          inArray(
            image.id,
            fillable.map((row) => row.id),
          ),
        );
    }

    if (eligible.length === 0) {
      return { items: [], unavailable: codes };
    }
    const canonical = await tx
      .select({
        shortcode: image.shortcode,
        perceptualHash: image.perceptualHash,
      })
      .from(image)
      .where(
        inArray(
          image.id,
          eligible.map((row) => row.id),
        ),
      );
    const byCode = new Map(
      canonical.map((row) => [
        parseShortcodeFor("image", row.shortcode),
        row.perceptualHash,
      ]),
    );
    return {
      items: codes.flatMap((id) => {
        const perceptualHash = byCode.get(id);
        return perceptualHash ? [{ id, perceptualHash }] : [];
      }),
      unavailable: codes.filter((id) => !byCode.has(id)),
    };
  });
};

/**
 * Persist a Worker-computed perceptual hash only while the live uploaded image
 * row still has `perceptualHash IS NULL`, so a client-supplied Apple hash (or
 * an earlier repair write) is never overwritten.
 */
export async function setImagePerceptualHashIfMissing(
  db: Database | DrizzleTransaction,
  imageId: ImageId,
  perceptualHash: string,
): Promise<boolean> {
  const updated = await unwrapDb(db)
    .update(image)
    .set({ perceptualHash })
    .where(
      and(
        eq(image.id, imageId),
        eq(image.status, "UPLOADED"),
        notDeleted(image),
        displayableImageWhere,
        isNull(image.perceptualHash),
      ),
    )
    .returning({ id: image.id });
  return updated.length > 0;
}

type NamedSubject = { name: string; shortcode: string; deletedAt: Date | null };

/**
 * Owners whose association label is domain-shaped (a Purchase's order, a
 * garden entry's kind, date and place, a meal's name or date); every other
 * owner a declaration gives image storage is named by its own `name`.
 */
const LABELED_IMAGE_OWNERS = ["purchase", "gardenEntry", "meal"] as const;
type NamedImageOwner = Exclude<
  AttachableImageEntity,
  (typeof LABELED_IMAGE_OWNERS)[number]
>;
const isNamedImageOwner = (
  entity: AttachableImageEntity,
): entity is NamedImageOwner =>
  !LABELED_IMAGE_OWNERS.some((owner) => owner === entity);
const namedImageOwners =
  attachableImageEntity.options.filter(isNamedImageOwner);

type ImageWithRelations = typeof image.$inferSelect & {
  attachments: Array<
    {
      role: "attachment" | "cover" | "logo";
      purchase: {
        orderId: string | null;
        displayLabel: string | null;
        shortcode: string;
        deletedAt: Date | null;
      } | null;
      gardenEntry: {
        kind: string;
        observedOn: string;
        shortcode: string;
        deletedAt: Date | null;
        location: { name: string };
      } | null;
      meal: {
        title: string;
        shortcode: string;
        deletedAt: Date | null;
      } | null;
    } & Record<NamedImageOwner, NamedSubject | null>
  >;
};

// Mirrors `GARDEN_ENTRY_KIND_LABELS` in `~/domains/garden/server/repo` (private
// there).
const GARDEN_ENTRY_ASSOCIATION_KIND_LABELS = {
  note: "Note",
  harvest: "Harvest",
} satisfies Record<string, string>;

function isGardenEntryAssociationKindLabel(
  kind: string,
): kind is keyof typeof GARDEN_ENTRY_ASSOCIATION_KIND_LABELS {
  return kind in GARDEN_ENTRY_ASSOCIATION_KIND_LABELS;
}

/** Batch-resolve `Image.capturedByPartyId` to its live ledger party's
 * shortcode/name, mirroring `loadImageRepresentations`'s shape — one query
 * for a whole page rather than one join per row. */
async function loadCapturedByParties(
  db: Database | DrizzleTransaction,
  imageIds: readonly ImageId[],
): Promise<Map<LedgerPartyId, { shortcode: string; name: string }>> {
  if (!imageIds.length) return new Map();
  const rows = await unwrapDb(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
    })
    .from(image)
    .innerJoin(ledgerParty, eq(ledgerParty.id, image.capturedByPartyId))
    .where(and(inArray(image.id, [...imageIds]), notDeleted(ledgerParty)));
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * The three DB-touching seams `image-capture-derivation.ts`'s
 * `deriveAndStoreImageCapture` calls instead of importing `~/server/db/schema`
 * or `~/server/db/helpers/*` directly — services are not allowed to
 * touch either (see the `no-restricted-imports` lint rule). Kept together
 * here rather than split across `image.ts`/`image-sighting.ts` so the service
 * has one repo module to import from, with no import cycle back to
 * `image-sighting.ts` (which itself calls into the derivation service).
 */
export async function getImageCaptureState(
  db: Database | DrizzleTransaction,
  imageId: ImageId,
): Promise<ImageCaptureStateRow | undefined> {
  const [row] = await unwrapDb(db)
    .select({
      source: image.source,
      captureAttribution: image.captureAttribution,
      capturedAt: image.capturedAt,
      capturedAtOffsetMinutes: image.capturedAtOffsetMinutes,
      captureLocation: image.captureLocation,
      capturePlaceName: image.capturePlaceName,
      captureDeviceLabel: image.captureDeviceLabel,
      capturedByPartyId: image.capturedByPartyId,
      provenanceEvidence: image.provenanceEvidence,
    })
    .from(image)
    .where(eq(image.id, imageId))
    .limit(1);
  return row;
}

export async function setImageCaptureState(
  db: Database | DrizzleTransaction,
  imageId: ImageId,
  result: ImageCaptureStateRow,
): Promise<void> {
  await unwrapDb(db)
    .update(image)
    .set({
      ...result,
      sourceEvidence: sql`CASE WHEN ${image.source} IS DISTINCT FROM ${result.source}
      OR ${result.provenanceEvidence?.basis ?? null} IN (${imageProvenanceEvidence.shape.basis.enum.sighting}, ${imageProvenanceEvidence.shape.basis.enum.exif})
      THEN NULL ELSE ${image.sourceEvidence} END`,
    })
    .where(eq(image.id, imageId));
}

/** The stored EXIF, for `deriveAndStoreImageCapture`'s fallback read —
 * `null` covers both "no row" and "row has no embedded metadata yet", which
 * that caller already treats identically. */
export async function getImageEmbeddedMetadataForCapture(
  db: Database | DrizzleTransaction,
  imageId: ImageId,
): Promise<StoredImageEmbeddedMetadata | null> {
  const [row] = await unwrapDb(db)
    .select({ embeddedMetadata: image.embeddedMetadata })
    .from(image)
    .where(eq(image.id, imageId))
    .limit(1);
  return row?.embeddedMetadata ?? null;
}

/** The live sightings of each image, newest observation first, with the
 * owner and reporting device named. Images with none are absent. */
export async function listImageSightings(
  db: Database | DrizzleTransaction,
  imageIds: readonly ImageId[],
): Promise<Map<string, ImageSightingOut[]>> {
  const grouped = new Map<string, ImageSightingOut[]>();
  if (imageIds.length === 0) return grouped;
  const rows = await unwrapDb(db)
    .select()
    .from(imageSighting)
    .where(inArray(imageSighting.imageId, [...imageIds]))
    .orderBy(desc(imageSighting.observedAt), imageSighting.id);
  const [owners, devices] = await Promise.all([
    lookupEntityReferences(
      db,
      "ledgerParty",
      rows.map((row) => row.ledgerPartyId),
      { includeDeleted: true },
    ),
    lookupEntityReferences(
      db,
      "device",
      rows.map((row) => row.deviceId),
      { includeDeleted: true },
    ),
  ]);
  for (const row of rows) {
    const owner = owners.get(row.ledgerPartyId);
    const reporter = devices.get(row.deviceId);
    const list = grouped.get(row.imageId) ?? [];
    list.push({
      ledgerPartyId: owner?.id ?? null,
      ownerName: owner?.name ?? null,
      deviceId: reporter?.id ?? null,
      deviceName: reporter?.name ?? null,
      assetKey: row.assetKey,
      sourceType: row.sourceType,
      mediaSubtypes: row.mediaSubtypes,
      originalFilename: row.originalFilename,
      pixelWidth: row.pixelWidth,
      pixelHeight: row.pixelHeight,
      hasAdjustments: row.hasAdjustments,
      capturedAt: row.capturedAt,
      capturedAtOffsetMinutes: row.capturedAtOffsetMinutes,
      addedAt: row.addedAt,
      location: row.location,
      placeName: row.placeName,
      camera: row.camera,
      matchKind: row.matchKind,
      hashDistance: row.hashDistance,
      aspectGate: row.aspectGate,
      observedAt: row.observedAt,
    });
    grouped.set(row.imageId, list);
  }
  return grouped;
}

export async function getLiveSightingsForCapture(
  db: Database | DrizzleTransaction,
  imageId: ImageId,
): Promise<SightingCaptureRow[]> {
  return unwrapDb(db)
    .select({
      ledgerPartyId: imageSighting.ledgerPartyId,
      sourceType: imageSighting.sourceType,
      matchKind: imageSighting.matchKind,
      hashDistance: imageSighting.hashDistance,
      aspectGate: imageSighting.aspectGate,
      mediaSubtypes: imageSighting.mediaSubtypes,
      originalFilename: imageSighting.originalFilename,
      location: imageSighting.location,
      placeName: imageSighting.placeName,
      capturedAtOffsetMinutes: imageSighting.capturedAtOffsetMinutes,
      camera: imageSighting.camera,
      capturedAt: imageSighting.capturedAt,
      addedAt: imageSighting.addedAt,
    })
    .from(imageSighting)
    .where(eq(imageSighting.imageId, imageId));
}

/** Only the field `classifyImageProvenance` needs from a `photo-local-analysis` result. */
const localPhotoAnalysisCapturedAt = localPhotoAnalysisSchema.pick({
  capturedAt: true,
});

export interface ImageProvenanceCandidateRow {
  id: ImageId;
  filename: string;
  sourceAssetUrl: string | null;
  sourcePageUrl: string | null;
  sourceName: string | null;
  embeddedMetadata: StoredImageEmbeddedMetadata | null;
  width: number | null;
  height: number | null;
  updatedAt: Date;
  /** Exact DB text token; `Date` loses PostgreSQL sub-millisecond precision. */
  updatedAtToken: string;
  capturedAt: Date | null;
  provenanceEvidence: ImageProvenanceEvidence | null;
  sightingSourceTypes: string[];
}

/** Model-derived source classification never overrides authoritative capture evidence. */
const provenanceClassificationCandidateWhere = and(
  notDeleted(image),
  eq(image.source, "unknown"),
  isNull(image.sourceEvidence),
  not(eq(image.captureAttribution, "confirmed")),
  sql`${image.embeddedMetadata}->>${storedImageEmbeddedMetadataSchema.keyof().enum.capturedAt} IS NULL AND ${image.embeddedMetadata}->>${storedImageEmbeddedMetadataSchema.keyof().enum.camera} IS NULL AND ${image.embeddedMetadata}->>${storedImageEmbeddedMetadataSchema.keyof().enum.location} IS NULL`,
  sql`COALESCE(${image.provenanceEvidence}->>'basis', '') NOT IN (${imageProvenanceEvidence.shape.basis.enum.manual}, ${imageProvenanceEvidence.shape.basis.enum.sighting}, ${imageProvenanceEvidence.shape.basis.enum["import-url"]}, ${imageProvenanceEvidence.shape.basis.enum.exif})`,
  // Keep this authority boundary aligned with isStrongSighting in image-capture-derivation.ts.
  not(
    related(imageSighting, (s) => sql`${s.imageId} = ${outer(image.id)}`)
      .where(
        (
          s,
        ) => sql`${s.mediaSubtypes} @> ARRAY[${imageSourceEvidence.shape.value.enum.screenshot}]::text[]
      OR (${s.sourceType} = ${imageSightingSourceType.enum.userLibrary}
        AND (${s.matchKind} = ${imageSightingMatchKind.enum.import}
          OR (${s.hashDistance} >= 0 AND ${s.hashDistance} <= 2)
          OR (${s.hashDistance} > 2 AND ${s.hashDistance} <= 6 AND ${s.aspectGate} IS TRUE)))`,
      )
      .exists(),
  ),
);

export async function selectImagesForProvenanceClassification(
  db: Database,
  limit: number,
  afterId?: string,
): Promise<ImageProvenanceCandidateRow[]> {
  const rows = await getDb(db)
    .select({
      id: image.id,
      filename: image.filename,
      sourceAssetUrl: image.sourceAssetUrl,
      sourcePageUrl: image.sourcePageUrl,
      sourceName: image.sourceName,
      embeddedMetadata: image.embeddedMetadata,
      width: image.width,
      height: image.height,
      updatedAt: image.updatedAt,
      updatedAtToken: sql<string>`${image.updatedAt}::text`,
      capturedAt: image.capturedAt,
      provenanceEvidence: image.provenanceEvidence,
      sightingSourceTypes: sql<string[]>`ARRAY(${related(
        imageSighting,
        (s) => sql`${s.imageId} = ${outer(image.id)}`,
      ).aggregate((s) => sql`DISTINCT ${s.sourceType}`)} ORDER BY 1)`,
    })
    .from(image)
    .where(
      and(
        provenanceClassificationCandidateWhere,
        afterId ? gt(image.id, parseEntityId("image", afterId)) : undefined,
      ),
    )
    .orderBy(asc(image.id))
    .limit(limit);
  return rows.map((row) => ({
    ...row,
    id: parseEntityId("image", row.id),
  }));
}

export interface ImageSourceClassificationPublication {
  id: ImageId;
  expectedUpdatedAt: string;
  source?: "own" | "catalog" | "screenshot";
  sourceEvidence?: import("@cubby/schemas/image-capture-fields").ImageSourceEvidence;
  analysisCapturedAt?: Date;
}

/** Publish a fully prepared invocation atomically, rechecking each source snapshot. */
export async function publishImageSourceClassifications(
  db: Database,
  rows: readonly ImageSourceClassificationPublication[],
): Promise<{ classified: number; capturedAtSeeded: number }> {
  if (rows.length === 0) return { classified: 0, capturedAtSeeded: 0 };
  return withTransaction(db, async (tx) => {
    let classified = 0;
    let capturedAtSeeded = 0;
    for (const row of rows) {
      const hasSourceClassification = Boolean(row.source && row.sourceEvidence);
      const values = {
        ...(hasSourceClassification
          ? { source: row.source, sourceEvidence: row.sourceEvidence }
          : {}),
        ...(row.analysisCapturedAt
          ? {
              capturedAt: row.analysisCapturedAt,
              provenanceEvidence: { basis: "analysis" as const },
            }
          : {}),
      };
      if (Object.keys(values).length === 0) continue;
      const [updated] = await tx
        .update(image)
        .set(values)
        .where(
          and(
            eq(image.id, row.id),
            sql`${image.updatedAt} = ${row.expectedUpdatedAt}::timestamp`,
            provenanceClassificationCandidateWhere,
          ),
        )
        .returning({ id: image.id });
      if (updated) {
        if (hasSourceClassification) classified += 1;
        if (row.analysisCapturedAt) capturedAtSeeded += 1;
      }
    }
    return { classified, capturedAtSeeded };
  });
}

export async function countImagesForProvenanceClassification(
  db: Database,
): Promise<number> {
  const [row] = await getDb(db)
    .select({ count: count() })
    .from(image)
    .where(provenanceClassificationCandidateWhere);
  return row?.count ?? 0;
}

/**
 * The newest `AiAnalysis(feature="photo-local-analysis")` `capturedAt` for
 * each requested image, batched. Only images with no `capturedAt` of their
 * own are worth seeding, but this reads every requested id regardless — the
 * caller (`classifyImageProvenance`) already scoped its candidate set.
 */
export async function loadAnalysisCapturedAtForImages(
  db: Database,
  imageIds: readonly ImageId[],
): Promise<Map<ImageId, Date>> {
  if (imageIds.length === 0) return new Map();
  const rows = await getDb(db)
    .select({
      entityId: aiAnalysis.entityId,
      result: aiAnalysis.result,
    })
    .from(aiAnalysis)
    .where(
      and(
        eq(aiAnalysis.entityKind, "image"),
        inArray(aiAnalysis.entityId, imageIds),
        eq(aiAnalysis.feature, "photo-local-analysis"),
        notDeleted(aiAnalysis),
      ),
    )
    .orderBy(desc(aiAnalysis.updatedAt));
  const byImage = new Map<ImageId, Date>();
  for (const row of rows) {
    if (!row.entityId) continue;
    const imageId = parseEntityId("image", row.entityId);
    if (byImage.has(imageId)) continue;
    const parsed = localPhotoAnalysisCapturedAt.safeParse(row.result);
    if (parsed.success && parsed.data.capturedAt !== null) {
      byImage.set(imageId, new Date(parsed.data.capturedAt));
    }
  }
  return byImage;
}

/** The live subject an attachment row names, as a public association. */
const attachmentAssociation = (
  attachment: ImageWithRelations["attachments"][number],
): ImageAssociation | null => {
  const role = attachment.role;
  const live = <T extends { deletedAt: Date | null }>(subject: T | null) =>
    subject !== null && isNotDeleted(subject) ? subject : null;
  const named = (
    entityKind: ImageAssociation["entityKind"],
    subject: NamedSubject | null,
  ): ImageAssociation | null => {
    const found = live(subject);
    return found
      ? {
          entityKind,
          entityId: found.shortcode,
          entityName: found.name,
          role,
        }
      : null;
  };
  const purchase = live(attachment.purchase);
  if (purchase) {
    const orderId = purchase.orderId?.trim() || null;
    const displayLabel = purchase.displayLabel?.trim() || null;
    return {
      entityKind: "purchase",
      entityId: purchase.shortcode,
      // Best-effort echo of `displayName` (`purchaseLabel(...)` in
      // `~/lib/purchase-label`): this join carries no vendor name or date,
      // so the "vendor + date" / "vendor alone" rungs of that ladder aren't
      // reproducible here. What IS reproducible — orderId, optionally
      // suffixed with a nonblank displayLabel, else displayLabel alone —
      // is kept as-is, falling back to shortcode when neither is nonblank.
      entityName:
        (orderId
          ? displayLabel
            ? `${orderId} (${displayLabel})`
            : orderId
          : displayLabel) ?? purchase.shortcode,
      role,
    };
  }
  const gardenEntry = live(attachment.gardenEntry);
  if (gardenEntry)
    return {
      entityKind: "gardenEntry",
      entityId: gardenEntry.shortcode,
      // `displayName`'s rule ("<Kind> · <date> · <location>"), computed
      // inline rather than imported: `gardenEntryDisplayName` in
      // `~/domains/garden/server/repo` is private to that module.
      entityName: `${isGardenEntryAssociationKindLabel(gardenEntry.kind) ? GARDEN_ENTRY_ASSOCIATION_KIND_LABELS[gardenEntry.kind] : gardenEntry.kind} · ${gardenEntry.observedOn} · ${gardenEntry.location.name}`,
      role,
    };
  const meal = live(attachment.meal);
  if (meal)
    return {
      entityKind: "meal",
      entityId: meal.shortcode,
      entityName: meal.title,
      role,
    };
  for (const owner of namedImageOwners) {
    const association = named(owner, attachment[owner]);
    if (association) return association;
  }
  return null;
};

/**
 * Transform image with pre-loaded relations to API format.
 * Expects relations to be loaded via `with` clause - no additional queries.
 * Note: Soft-deleted join table records filtered at query time, but we still check entity deletedAt.
 */
const imageAssociations = (
  imageData: Pick<ImageWithRelations, "attachments">,
): ImageAssociation[] => {
  const associations = imageData.attachments.flatMap(
    (attachment): ImageAssociation[] => {
      const association = attachmentAssociation(attachment);
      return association === null ? [] : [association];
    },
  );
  return associations.sort(
    (a, b) =>
      a.entityKind.localeCompare(b.entityKind) ||
      a.entityName.localeCompare(b.entityName) ||
      a.entityId.localeCompare(b.entityId),
  );
};

const namedImageOwnerRead = {
  columns: { name: true, shortcode: true, deletedAt: true },
} as const;

/** Shared relation config for loading entity associations with soft-delete filtering */
const imageEntityRelations = {
  attachments: {
    columns: { role: true },
    // One of these is non-null per row: the attachment's subject.
    with: {
      // SAFETY: built from every named owner, so each key holds the same read.
      ...(Object.fromEntries(
        namedImageOwners.map((owner) => [owner, namedImageOwnerRead]),
      ) as Record<NamedImageOwner, typeof namedImageOwnerRead>),
      purchase: {
        columns: {
          orderId: true,
          displayLabel: true,
          shortcode: true,
          deletedAt: true,
        },
      },
      gardenEntry: {
        columns: {
          kind: true,
          observedOn: true,
          shortcode: true,
          deletedAt: true,
        },
        with: {
          location: { columns: { name: true } },
        },
      },
      meal: {
        columns: { shortcode: true, deletedAt: true },
        extras: {
          title: (table: PgTable) =>
            relationalSql(table, mealTitleSql().as("title")),
        },
      },
    },
  },
} as const;

type ImageReferenceLiveness = "active" | "any-fk";

/**
 * The SQL form of the exhaustive incoming-edge set used by image deletion.
 *
 * `active` answers whether an image still renders through a live join row;
 * direct foreign keys remain references even when their owner is tombstoned.
 * `any-fk` answers the stricter question required before hard-deleting a
 * PENDING image: a tombstoned join row still holds an FK that PostgreSQL will
 * enforce. Keeping the distinction here prevents the maintenance detectors
 * from materializing every edge merely to make the same decision in JavaScript.
 */
const qb = new QueryBuilder();

const imageReferenceCondition = (
  outerImage: typeof image,
  liveness: ImageReferenceLiveness,
): SQL => {
  const joinReferenceWhere = (imageId: PgColumn, activeWhere: SQL) =>
    and(
      eq(imageId, outerImage.id),
      liveness === "active" ? activeWhere : undefined,
    );
  const byEdge = {
    // Processing children are cascade metadata, not user ownership. The hard
    // delete path below clears them after it locks the original image.
    "ImageProcessingJob.imageId": sql`FALSE`,
    "ImageDerivative.imageId": sql`FALSE`,
    // A run worklist row records history, never ownership of the image.
    "PhotoRunImage.imageId": sql`FALSE`,
    // A sighting is reported evidence, not user ownership — same reasoning
    // as the processing children above.
    "ImageSighting.imageId": sql`FALSE`,
    // Curation preferences, root-local hides, and subject tags are cascade metadata, not ownership.
    "EntityImagePreference.coverImageId": sql`FALSE`,
    "EntityHiddenImage.imageId": sql`FALSE`,
    "ImageSubject.imageId": sql`FALSE`,
    "SourceOrderObservation.primaryDocumentImageId": exists(
      qb
        .select({ one: sql`1` })
        .from(sourceOrderObservation)
        .where(
          eq(sourceOrderObservation.primaryDocumentImageId, outerImage.id),
        ),
    ),
    "SourceOrderObservation.screenshotImageId": exists(
      qb
        .select({ one: sql`1` })
        .from(sourceOrderObservation)
        .where(eq(sourceOrderObservation.screenshotImageId, outerImage.id)),
    ),
    "ImportPreparedOrder.primaryDocumentImageId": exists(
      qb
        .select({ one: sql`1` })
        .from(importPreparedOrder)
        .where(eq(importPreparedOrder.primaryDocumentImageId, outerImage.id)),
    ),
    "ImportPreparedOrder.screenshotImageId": exists(
      qb
        .select({ one: sql`1` })
        .from(importPreparedOrder)
        .where(eq(importPreparedOrder.screenshotImageId, outerImage.id)),
    ),
    "OrderMailAttachment.imageId": exists(
      qb
        .select({ one: sql`1` })
        .from(orderMailAttachment)
        .where(eq(orderMailAttachment.imageId, outerImage.id)),
    ),
    // includes-deleted: Restoring a deleted look still needs its shared photo.
    "InventorySet.inspirationImageId": exists(
      qb
        .select({ one: sql`1` })
        .from(inventorySet)
        .where(eq(inventorySet.inspirationImageId, outerImage.id)),
    ),
    // A removed experience can be restored, so its photo is kept too.
    "ProductExperience.imageId": exists(
      qb
        .select({ one: sql`1` })
        .from(productExperience)
        .where(eq(productExperience.imageId, outerImage.id)),
    ),
    "EntityAttachment.imageId": exists(
      qb
        .select({ one: sql`1` })
        .from(entityAttachment)
        .where(
          joinReferenceWhere(
            entityAttachment.imageId,
            notDeleted(entityAttachment),
          ),
        ),
    ),
  } satisfies Record<IncomingEdgeKey<"image">, SQL>;

  return or(...Object.values(byEdge))!;
};

const anyForeignKeyImageReferenceCondition = (outerImage: typeof image) =>
  imageReferenceCondition(outerImage, "any-fk");

const cullablePendingImageWhere = (cutoffDate: Date) =>
  and(
    eq(image.status, "PENDING"),
    lt(image.createdAt, cutoffDate),
    // Any reference, including a tombstoned join-row owner, protects this hard
    // delete. PostgreSQL still enforces that FK even though no page renders it.
    not(anyForeignKeyImageReferenceCondition(image)),
  );

/**
 * The live ids of the requested run codes, resolved inside the query, with
 * their sub-runs unless the generated toggle is off: a run's capture order.
 */
const requestedRunIds = (
  codes: readonly string[],
  includeDescendants: boolean,
) => {
  const selected = shortcodeIdsSql("run", (shortcode) =>
    shortcodeSetCondition(shortcode, codes),
  );
  return includeDescendants
    ? hierarchyDescendantsSql("run", selected)
    : selected;
};

/**
 * Each image's current import-run target row, batched by the public `IMG-`
 * shortcode. `PhotoRunImage_run_image_work_key` keeps a live target unique per
 * (run, image), but a row's own history is never deleted, so this takes the
 * newest by `createdAt` when more than one run has ever targeted the same
 * image.
 */
const loadImportTargets = async (
  db: Database | DrizzleTransaction,
  shortcodes: ImageReadScope,
): Promise<Map<string, ImportTargetSummary>> => {
  if (imageScopeEmpty(shortcodes)) return new Map();
  const rows = await unwrapDb(db)
    .select({
      imageShortcode: image.shortcode,
      state: photoRunImage.state,
      position: photoRunImage.position,
      runShortcode: runTable.shortcode,
    })
    .from(photoRunImage)
    .innerJoin(runTable, eq(runTable.id, photoRunImage.runId))
    .innerJoin(image, eq(image.id, photoRunImage.imageId))
    .where(imageScopeSql(shortcodes))
    .orderBy(desc(photoRunImage.createdAt));
  const byImage = new Map<string, ImportTargetSummary>();
  for (const row of rows) {
    if (byImage.has(row.imageShortcode)) continue;
    byImage.set(row.imageShortcode, {
      runId: parseShortcodeFor("run", row.runShortcode),
      state: runTargetState.parse(row.state),
      position: row.position,
    });
  }
  return byImage;
};

/** Each image's live attachments with their subjects, by image id. */
const loadImageAttachments = async (
  db: Database | DrizzleTransaction,
  ids: readonly ImageId[],
) => {
  const rows = await getRelationalDb(db).query.image.findMany({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(table, inArray(image.id, [...ids])),
    },
    columns: { id: true },
    with: imageEntityRelations,
  });
  return new Map(rows.map((row) => [row.id, row]));
};

/**
 * The Image read, stated once: list pages, selected projections and the
 * single-record read all select through it.
 */
export const imageScaffold = listScaffold("image", image, {
  readSchema: imageRepositoryReadSchema,
  derived: {
    referenced: imageReferenceCondition(image, "active"),
    processingIssue: imageProcessingIssueExpression(image),
    uploadedAgeHours: sql`(extract(epoch from (now() - ${image.createdAt})) / 3600)`,
  },
  read: {
    search: imageSearch,
    media: true,
    // SAFETY: an image read's filters are image list filters.
    orderBy: (filters) => imageRunOrder(filters as Partial<ImageListFilters>),
    bindings: (bind) => {
      const attachments = bind.ids(({ db, ids }) =>
        loadImageAttachments(
          db,
          ids.map((id) => parseEntityId("image", id)),
        ),
      );
      const representations = bind.ids(({ db, ids }) =>
        loadImageRepresentations(db, {
          imageIds: ids.map((id) => parseEntityId("image", id)),
        }),
      );
      // The derived expression qualifies its subqueries by the bare image
      // columns, which a single-table select would bind to the job alias.
      const issues = bind.ids(({ db, ids }) =>
        loadImageProcessingIssues(db, {
          imageIds: ids.map((id) => parseEntityId("image", id)),
        }),
      );
      const targets = bind.ids(({ db, ids }) =>
        loadImportTargets(db, {
          imageIds: ids.map((id) => parseEntityId("image", id)),
        }),
      );
      const analyses = bind.ids(({ db, ids }) =>
        loadImageAnalysisSummaries(db, {
          imageIds: ids.map((id) => parseEntityId("image", id)),
        }),
      );
      const suggestionSnapshots = bind.ids(({ db, ids }) =>
        loadImageSuggestionSnapshots(db, {
          imageIds: ids.map((id) => parseEntityId("image", id)),
        }),
      );
      const parties = bind.ids(({ db, ids }) =>
        loadCapturedByParties(
          db,
          ids.map((id) => parseEntityId("image", id)),
        ),
      );
      const sightings = bind.ids(({ db, ids }) =>
        listImageSightings(
          db,
          ids.map((id) => parseEntityId("image", id)),
        ),
      );
      return [
        bind(
          rawImageDetail.pick({
            url: true,
            provenanceEvidenceLabel: true,
          }),
          (row) => ({
            url: getR2PublicUrl(row.key),
            provenanceEvidenceLabel: provenanceEvidenceLabel(
              row.provenanceEvidence,
            ),
          }),
        ),
        attachments.fields(
          rawImageDetail.pick({ associations: true }),
          (row, loaded) => ({
            associations: imageAssociations(
              loaded.get(row.id) ?? { attachments: [] },
            ),
          }),
        ),
        parties.fields(
          rawImageDetail.pick({
            capturedByPartyId: true,
            capturedByName: true,
          }),
          (row, loaded) => {
            const party = row.capturedByPartyId
              ? loaded.get(row.capturedByPartyId)
              : null;
            return {
              capturedByPartyId: party
                ? parseShortcodeFor("ledgerParty", party.shortcode)
                : null,
              capturedByName: party?.name ?? null,
            };
          },
        ),
        representations.fields(
          rawImageDetail.pick({ representations: true }),
          (row, loaded) => ({ representations: loaded.get(row.shortcode) }),
        ),
        issues.fields(
          rawImageDetail.pick({ processingIssue: true }),
          (row, loaded) => ({
            processingIssue: loaded.get(row.shortcode) ?? null,
          }),
        ),
        targets.fields(
          rawImageDetail.pick({ importTarget: true }),
          (row, loaded) => ({
            importTarget: loaded.get(row.shortcode) ?? null,
          }),
        ),
        analyses.fields(
          rawImageDetail.pick({ analysisSummary: true }),
          (row, loaded) => ({
            analysisSummary: loaded.get(row.shortcode) ?? null,
          }),
        ),
        suggestionSnapshots.fields(
          rawImageDetail.pick({ suggestionSnapshot: true }),
          (row, loaded) => ({
            suggestionSnapshot: loaded.get(row.shortcode) ?? null,
          }),
          { scope: "detail" },
        ),
        sightings.fields(
          rawImageDetail.pick({ sightings: true }),
          (row, loaded) => ({ sightings: loaded.get(row.id) ?? [] }),
          { scope: "detail" },
        ),
      ];
    },
  },
});

/**
 * A photo-inventory run's capture order, which overrides the caller's own
 * sort: an agent working `filters.runId` wants the order the photos were
 * taken, not the generic image list's default or requested sort.
 */
const imageRunOrder = (filters: Partial<ImageListFilters>) => {
  const runCodes = oneOrManyValues(filters.runId);
  if (runCodes === undefined) return undefined;
  const runIds = () =>
    requestedRunIds(runCodes, filters.includeSubRuns !== false);
  return photoRunImageOrder({
    addedAt: sql`(
      SELECT min("createdAt") FROM "PhotoRunImage"
      WHERE "PhotoRunImage"."imageId" = ${outer(image.id)}
        AND "PhotoRunImage"."runId" IN ${runIds()}
    )`,
    position: sql`(
      SELECT min("position") FROM "PhotoRunImage"
      WHERE "PhotoRunImage"."imageId" = ${outer(image.id)}
        AND "PhotoRunImage"."runId" IN ${runIds()}
    )`,
  });
};

const imageReader = createEntityReader<
  never,
  RawImageDetail,
  "image",
  Database | DrizzleTransaction
>({ entity: "image", scaffold: imageScaffold, output: rawImageDetail });

/**
 * One live image's record read by internal id; throws `IMAGE_NOT_FOUND`.
 * Images are hard-deleted, so no caller reads a deleted row.
 */
export const readImageById = (
  db: Database | DrizzleTransaction,
  imageId: ImageId,
): Promise<RawImageDetail> =>
  imageReader.getByID(db, parseEntityId("image", imageId));

/**
 * Read several images with their direct associations from one database
 * snapshot. Photo-import reconciliation calls this only after locking the
 * corresponding rows, so it cannot observe an in-flight commit halfway
 * through its pending-to-uploaded transition.
 */
export const getImagesByShortcodes = async (
  db: Database | DrizzleTransaction,
  shortcodes: readonly string[],
): Promise<RawImageDetail[]> => {
  const read = await imageScaffold.get(db, [...new Set(shortcodes)]);
  return read.data.map((row) => rawImageDetail.parse(row));
};

/**
 * Update reviewed image metadata without replacing upload-derived bytes or
 * identity. Provenance fields follow the declared image update contract.
 * Re-reads via {@link readImageById} so the output matches `getByID`'s shape
 * (including the resolved entity association) rather than a bare row.
 */
export const updateImage = defineMutationWriter({
  entity: "image",
  read: async (
    receipt: MutationReceipt<"image">,
    db: Database,
    _imageId: ImageId,
    _data: ImageUpdateInput,
  ) => readImageById(db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    imageId: ImageId,
    data: ImageUpdateInput,
  ) => {
    // A manual write to either capture field is a confirmation: it always sets
    // `captureAttribution: "confirmed"` (never overwritten by later derivation
    // — see `deriveImageCapture`) and records `provenanceEvidence: { basis:
    // "manual" }`, even when the caller clears `capturedByPartyId` to `null`.
    const manualCapture =
      data.capturedByPartyId !== undefined || data.capturedAt !== undefined;
    await withTransaction(db, async (tx) => {
      const capturedByPartyId =
        data.capturedByPartyId === undefined
          ? undefined
          : data.capturedByPartyId === null
            ? null
            : await resolveOrThrow(tx, "ledgerParty", data.capturedByPartyId);
      const values: PgUpdateSetSource<typeof image> = {
        filename: data.filename,
        useOriginal: data.useOriginal,
        source: data.source,
        ...(data.source !== undefined ? { sourceEvidence: null } : {}),
        sourcePageUrl: data.sourcePageUrl,
        sourceAssetUrl: data.sourceAssetUrl,
        sourceName: data.sourceName,
      };
      if (manualCapture) {
        values.capturedAt = data.capturedAt;
        values.capturedByPartyId = capturedByPartyId;
        values.captureAttribution = "confirmed";
        values.provenanceEvidence = { basis: "manual" };
      }
      await updateAndReturn(
        tx,
        image,
        values,
        and(eq(image.id, imageId), notDeleted(image)),
      );
    });
    return readOutput({ entityId: parseEntityId("image", imageId) });
  },
});

export const getImageByKey = async (
  db: Database,
  key: string,
): Promise<{
  id: ImageId;
  shortcode: string;
  url: string;
  key: string;
} | null> => {
  const [imageRecord] = await getDb(db)
    .select({
      id: image.id,
      // Selected because callers report the PUBLIC id back to a client.
      shortcode: image.shortcode,
      key: image.key,
    })
    .from(image)
    .where(eq(image.key, key))
    .limit(1);

  return imageRecord
    ? { ...imageRecord, url: getR2PublicUrl(imageRecord.key) }
    : null;
};

/**
 * Look up an image row by R2 object key for R2 Event Notification verification.
 * Returns null when the object does not correspond to a tracked Image row.
 */
export const getImageForR2EventByKey = async (
  db: Database,
  key: string,
): Promise<{
  id: ImageId;
  key: string;
  status: ImageStatus;
  contentType: string;
  size: number;
  width: number | null;
  height: number | null;
  detectedContentType: string | null;
  sha256: string | null;
  storageStatus: ImageStorageStatus | null;
  verifiedAt: Date | null;
} | null> => {
  const [row] = await getDb(db)
    .select({
      id: image.id,
      key: image.key,
      status: image.status,
      contentType: image.contentType,
      size: image.size,
      width: image.width,
      height: image.height,
      detectedContentType: image.detectedContentType,
      sha256: image.sha256,
      storageStatus: image.storageStatus,
      verifiedAt: image.verifiedAt,
    })
    .from(image)
    .where(eq(image.key, key))
    .limit(1);
  return row ?? null;
};

/**
 * Unassociated PENDING image rows older than the threshold — the abandoned
 * uploads the cull deletes. Shared by {@link cullPendingImages} and
 * {@link countCullablePendingImages} so the Maintenance card's "N affected"
 * figure can't drift from what the button actually removes.
 */
export const countCullablePendingImages = async (
  db: Database,
  olderThanHours: number,
  /** A maintenance step's frozen cutoff, shared with its cull. */
  createdBefore?: Date,
): Promise<number> => {
  const cutoffDate = createdBefore ?? pendingCullCutoff(olderThanHours);
  const [row] = await getDb(db)
    .select({ count: sql<number>`count(*)::int` })
    .from(image)
    .where(cullablePendingImageWhere(cutoffDate));
  return row?.count ?? 0;
};

export const pendingCullCutoff = (olderThanHours: number) =>
  new Date(Date.now() - olderThanHours * 60 * 60 * 1000);

const PENDING_IMAGE_CULL_LIMIT = 100;

export const cullPendingImages = (
  db: Database,
  olderThanHours: number,
  createdBefore?: Date,
) =>
  // Claim and delete in one transaction. Commit holds the same image-row locks
  // while it creates associations and performs its final activation, so
  // SKIP LOCKED makes this culler leave in-flight imports untouched instead of
  // deleting rows selected by a stale pre-lock snapshot.
  withTransaction(db, async (tx) => {
    const cutoffDate = createdBefore ?? pendingCullCutoff(olderThanHours);
    const pendingImages = await tx
      .select({ id: image.id })
      .from(image)
      .where(cullablePendingImageWhere(cutoffDate))
      .orderBy(asc(image.createdAt), asc(image.id))
      .limit(PENDING_IMAGE_CULL_LIMIT)
      .for("update", { skipLocked: true });

    const deleted = await deleteImagesTx(
      tx,
      pendingImages.map((img) => img.id),
    );
    return {
      count: deleted.deletedIds.length,
      deletedIds: deleted.deletedIds,
      deletedKeys: deleted.deletedKeys,
    };
  });

/**
 * Delete unconsumed PENDING browser-companion uploads belonging to one member
 * and browser grant. Never touches uploaded images, referenced images, consumed
 * reservations, or another member/grant's staged uploads.
 */
export const deleteUnconsumedPendingBrowserImages = async (
  db: Database,
  owner: { userId: UserId; ledgerPartyId: LedgerPartyId; grantId: string },
  shortcodes: readonly ImageShortcode[],
  deleteObject: (key: string) => Promise<boolean>,
): Promise<{ deletedIds: ImageId[]; deletedKeys: string[] }> => {
  if (shortcodes.length === 0) return { deletedIds: [], deletedKeys: [] };
  const candidateIds = await resolveAllPresent(db, "image", shortcodes);
  if (candidateIds.length === 0) return { deletedIds: [], deletedKeys: [] };
  return withTransaction(db, async (tx) => {
    const pendingImages = await tx
      .select({ id: image.id, key: image.key })
      .from(image)
      .innerJoin(
        browserMediaReservation,
        eq(browserMediaReservation.imageId, image.id),
      )
      .where(
        and(
          inArray(image.id, candidateIds),
          eq(image.status, "PENDING"),
          notDeleted(image),
          not(anyForeignKeyImageReferenceCondition(image)),
          eq(browserMediaReservation.userId, owner.userId),
          eq(browserMediaReservation.ledgerPartyId, owner.ledgerPartyId),
          eq(browserMediaReservation.grantId, owner.grantId),
          isNull(browserMediaReservation.consumedAt),
        ),
      )
      .orderBy(asc(image.id))
      .for("update", { skipLocked: true });
    const deleted = await discardLockedPendingImages(
      tx,
      pendingImages,
      deleteObject,
    );
    return {
      deletedIds: deleted.deletedIds,
      deletedKeys: deleted.deletedKeys,
    };
  });
};

/**
 * How to clear each of `image`'s incoming edges (`INCOMING_EDGES.image`)
 * before the hard delete below. `Record` over that literal-union key type
 * requires every declared edge to have an entry, so a new edge on `image` is a
 * compile error here until it's dispositioned — the guard that would have
 * caught `PurchaseImage` shipping with no disposition in the first place.
 *
 * - `hard-delete` (`deleteRow`) — a join table: delete the association row,
 *   detaching the image from whatever product/location/recipe/project/purchase
 *   owned it.
 * - `detach` (`clearFk`) — a direct FK column (import workflow evidence today):
 *   null it so the parent row survives, just without a cover.
 */

type ImageEdgeOperation = {
  key: string;
  clear: (tx: DrizzleTransaction, imageIds: ImageId[]) => Promise<void>;
  findReferenced: (
    dbc: DrizzleClient | DrizzleTransaction,
    imageIds?: ImageId[],
  ) => Promise<string[]>;
  joinColumn?: PgColumn;
  /** Processing metadata must cascade on delete but is never user ownership. */
  countsAsOwnership: boolean;
};

/** Edges that record processing of an image, never who owns it. */
const PROCESSING_EDGES: ReadonlySet<string> = new Set([
  "PhotoRunImage.imageId",
  "ImageProcessingJob.imageId",
  "ImageDerivative.imageId",
  "ImageSighting.imageId",
  "EntityImagePreference.coverImageId",
  "EntityHiddenImage.imageId",
  "ImageSubject.imageId",
]);

/**
 * A removed photo also leaves any proposed group of its import run; settled
 * groups keep their history.
 */
const dropFromProposedGroups = async (
  tx: DrizzleTransaction,
  imageIds: ImageId[],
) => {
  const keep = (column: SQL) =>
    sql`COALESCE((SELECT jsonb_agg(entry) FROM jsonb_array_elements(${column}) entry
      WHERE NOT ((entry->>'imageId')::uuid = ANY(${uuidArrayParam(imageIds)}))), '[]'::jsonb)`;
  await tx
    .update(photoGroupProposal)
    .set({
      images: keep(sql`${photoGroupProposal.images}`),
      skip: keep(sql`${photoGroupProposal.skip}`),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(photoGroupProposal.state, "proposed"),
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${photoGroupProposal.images} || ${photoGroupProposal.skip}) entry
          WHERE (entry->>'imageId')::uuid = ANY(${uuidArrayParam(imageIds)})
        )`,
      ),
    );
};

/**
 * One operation per incoming image edge, generated from the edge and its
 * {@link DECLARED_EDGE_DELETE_POLICIES.image} disposition: `hard-delete` removes the
 * referencing row, `detach` clears the FK. Job rows refer to derivatives as
 * well as originals, so policy order (jobs before derivatives) is kept.
 */
const imageEdgeOperations: ImageEdgeOperation[] = Object.entries(
  DECLARED_EDGE_DELETE_POLICIES.image,
).map(([key, disposition]) => {
  // SAFETY: generation checks every policy key against its physical declaration, and
  // INCOMING_EDGES is built only from Postgres schema columns.
  const edge = (INCOMING_EDGES.image as Record<string, IncomingEdge>)[key]!;
  // SAFETY: every image incoming edge is built from a Postgres schema column.
  const column = edge.column as PgColumn;
  const table = getColumnTable<PgTable>(column);
  const columns = getTableColumns(table);
  const property = Object.entries(columns).find(([, c]) => c === column)?.[0];
  if (!property) throw new Error(`No column property for image edge ${key}`);
  const live =
    disposition.effect !== "block" && "deletedAt" in columns
      ? // SAFETY: the `deletedAt` column was just found on this table.
        notDeleted(table)
      : undefined;
  return {
    key,
    countsAsOwnership: !PROCESSING_EDGES.has(key),
    joinColumn: table === entityAttachment ? column : undefined,
    clear: async (tx, imageIds) => {
      if (disposition.effect === "block") {
        const [reference] = await tx
          .select({ imageId: column })
          .from(table)
          .where(and(inArray(column, imageIds), edgeScopeWhere(edge)))
          .limit(1);
        if (reference)
          throw createAppError("CONSTRAINT_VIOLATION", disposition.description);
        return;
      }
      if (disposition.effect === "hard-delete") {
        const removal = tx
          .delete(table)
          .where(and(inArray(column, imageIds), edgeScopeWhere(edge)));
        const identityTable = Object.values(SHORTCODE_TABLE).find(
          (candidate) => candidate === table,
        );
        if (identityTable) {
          const removed = await removal.returning({ id: identityTable.id });
          await tombstoneEntityIdentities(
            tx,
            removed.map((row) => row.id),
          );
        } else await removal;
      } else
        await tx
          .update(table)
          .set({ [property]: null })
          .where(and(inArray(column, imageIds), edgeScopeWhere(edge)));
      if (table === photoRunImage) await dropFromProposedGroups(tx, imageIds);
    },
    findReferenced: async (dbc, imageIds) => {
      const rows = await dbc
        .select({ imageId: column })
        .from(table)
        .where(
          and(
            isNotNull(column),
            imageIds ? inArray(column, imageIds) : undefined,
            edgeScopeWhere(edge),
            live,
          ),
        );
      return rows.flatMap(({ imageId }) =>
        imageId == null ? [] : [String(imageId)],
      );
    },
  };
});

/**
 * Resolve `imageIds` down to the subset that actually exists — bogus or
 * already-gone ids are silently skipped rather than causing a partial
 * cascade. Used by {@link deleteImages}, which also needs the keys for the R2
 * cleanup.
 */
const fetchExistingImages = async (
  tx: DrizzleTransaction,
  imageIds: ImageId[],
): Promise<Array<{ id: ImageId; shortcode: string; key: string }>> => {
  const rows = await tx
    .select({ id: image.id, shortcode: image.shortcode, key: image.key })
    .from(image)
    .where(inArray(image.id, imageIds))
    // Lock the original before reading derivative keys or clearing edges. A
    // worker claim/adoption takes the same image lock, so it cannot rotate a
    // key between our collection and hard delete.
    .orderBy(asc(image.id))
    .for("update");
  return rows.map((row) => ({
    ...row,
    id: parseEntityId("image", row.id),
  }));
};

type DeletedImages = {
  deletedIds: ImageId[];
  deletedShortcodes: ImageShortcode[];
  deletedKeys: string[];
};

const noDeletedImages = (): DeletedImages => ({
  deletedIds: [],
  deletedShortcodes: [],
  deletedKeys: [],
});

/**
 * Hard-delete image rows and return their R2 keys so the caller can drop the
 * objects too.
 *
 * `Image` DOES carry a `deletedAt` (see `softDeletedAt()` in schema.ts, and the
 * partial unique index on `key` that keys off it) — it's simply never set,
 * because images are the one gallery entity deleted for real rather than
 * tombstoned. An image with no owning entity has no use once removed, and
 * restore was never implemented for any entity, so "delete" here means the row
 * is gone — matching how the pending cull already works. Reads still go through
 * `notDeleted(image)` so the column stays honest if that ever changes.
 * Every incoming edge is cleared first, per {@link DECLARED_EDGE_DELETE_POLICIES.image}'s
 * disposition — they FK the image, so this also detaches it from whatever
 * entity owned it. Missing ids are skipped; the returned keys are only those
 * actually removed.
 */
export const deleteImages = async (
  db: Database,
  imageIds: ImageId[],
): Promise<DeletedImages> => {
  if (imageIds.length === 0) return noDeletedImages();
  return withTransaction(db, (tx) => deleteImagesTx(tx, imageIds));
};

/**
 * The cascade + hard delete itself, on a caller-owned transaction. Extracted so
 * {@link detachImagesFromEntity} can run it inside the very transaction that
 * removed the join rows — splitting the two across transactions would leave
 * exactly the window this whole mechanism exists to close.
 *
 * Private on purpose: `deleteImages` keeps the public "I own a boundary"
 * promise (and its `db.transaction` span) that `withTransactionOn` would blur.
 */
const deleteImagesTx = async (
  tx: DrizzleTransaction,
  imageIds: ImageId[],
): Promise<DeletedImages> => {
  if (imageIds.length === 0) return noDeletedImages();

  const rows = await fetchExistingImages(tx, imageIds);
  if (rows.length === 0) return noDeletedImages();

  const ids = rows.map((row) => row.id);
  await cancelCoverLookupsForDeletedImages(tx, ids);

  const derivatives = await tx
    .select({ id: imageDerivative.id, key: imageDerivative.key })
    .from(imageDerivative)
    .where(inArray(imageDerivative.imageId, ids))
    .orderBy(asc(imageDerivative.id))
    .for("update");
  if (derivatives.length > 0) {
    await tx
      .insert(imageProcessingOrphan)
      .values(
        derivatives.map((derivative) => ({
          key: derivative.key,
          reason: "original_image_deleted",
        })),
      )
      .onConflictDoNothing();
  }
  const receipts = imageExecutionReceiptsForJobs(
    sql`ARRAY(SELECT ${imageProcessingJob.id} FROM ${imageProcessingJob} WHERE ${inArray(imageProcessingJob.imageId, ids)})`,
  );
  const inputs = await tx.select({ key: receipts.inputKey }).from(receipts);
  const inputKeys = inputs.flatMap((input) => (input.key ? [input.key] : []));
  if (inputKeys.length)
    await tx
      .insert(imageProcessingOrphan)
      .values(
        inputKeys.map((key) => ({ key, reason: "original_image_deleted" })),
      )
      .onConflictDoNothing();
  const affectedPurchases = await tx
    .selectDistinct({ purchaseId: purchase.id })
    .from(entityAttachment)
    .innerJoin(purchase, eq(purchase.id, entityAttachment.entityId))
    .where(
      and(inArray(entityAttachment.imageId, ids), notDeleted(entityAttachment)),
    );

  for (const operation of imageEdgeOperations) {
    const handler = Object.entries(
      DECLARED_EDGE_DELETE_HOOKS.image.overrides,
    ).find(([key]) => key === operation.key)?.[1];
    if (!handler) throw new Error(`Unknown image edge ${operation.key}`);
    await handler(tx, ids);
  }

  await softDeleteEntitySearchArtifactsTx(tx, "image", ids);
  await tombstoneEntityIdentities(tx, ids);
  await tx
    .delete(browserMediaReservation)
    .where(inArray(browserMediaReservation.imageId, ids));
  await tx.delete(image).where(inArray(image.id, ids));
  await recordChange(tx, {
    kind: "source",
    categories: ["image", "relatedData"],
  });

  await touchUpdatedAt(
    tx,
    purchase,
    affectedPurchases.map((row) => row.purchaseId),
  );

  return {
    deletedIds: ids,
    deletedShortcodes: rows.map((row) =>
      parseShortcodeFor("image", row.shortcode),
    ),
    deletedKeys: [
      ...rows.map((row) => row.key),
      ...derivatives.map((row) => row.key),
    ],
  };
};

/** Referenced-image detection shares the image edge registry so delete and detach cannot drift. */
const findReferencedImageIds = async (
  dbc: DrizzleClient | DrizzleTransaction,
  imageIds?: ImageId[],
): Promise<Set<string>> => {
  const referenced = new Set<string>();
  // Sequential, not Promise.all: a pg transaction is a single connection, and
  // this runs inside the caller's.
  for (const operation of imageEdgeOperations) {
    if (!operation.countsAsOwnership) continue;
    for (const imageId of await operation.findReferenced(dbc, imageIds)) {
      referenced.add(imageId);
    }
  }
  return referenced;
};

/** Detach joins and reap newly unreferenced uploaded images transactionally; drop R2 keys only after commit. */
export const detachImagesFromEntity = async (
  tx: DrizzleTransaction,
  entity: AttachableImageRef,
  imageIds: ImageId[],
): Promise<{ deletedIds: string[]; deletedKeys: string[] }> => {
  if (imageIds.length === 0) return { deletedIds: [], deletedKeys: [] };

  const attached = and(
    eq(entityAttachment.entityId, entity.id),
    inArray(entityAttachment.imageId, imageIds),
  );
  // Product galleries and singular slots keep a tombstone; other galleries delete the row.
  if (entity.entity === "product" || !isGalleryEntity(entity.entity)) {
    await tx
      .update(entityAttachment)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(attached, notDeleted(entityAttachment)));
  } else {
    await tx.delete(entityAttachment).where(attached);
  }

  return await reapUnreferencedImages(tx, imageIds);
};

/**
 * Of these images, delete the ones nothing points at any more — the shared tail
 * of every removal that drops an association.
 *
 * Call it AFTER the associations are gone (a still-live join row is still a
 * reference), on the same transaction, and drop the returned R2 keys only once
 * that transaction commits. Idempotent and safe on ids that are still
 * referenced: those are simply filtered out.
 *
 * Exported so `removeEntity`'s child cascade can share the reference rules
 * rather than restate them — {@link findReferencedImageIds} is the one place
 * "referenced" is defined, and a second definition is exactly how the detach and
 * delete paths drifted apart in the first place.
 */
export const reapUnreferencedImages = async (
  tx: DrizzleTransaction,
  imageIds: ImageId[],
): Promise<DeletedImages> => {
  if (imageIds.length === 0) return noDeletedImages();
  // Existing-image attaches take this lock before adding ownership. Check
  // references only after waiting, so a newly committed shared owner survives.
  await tx
    .select({ id: image.id })
    .from(image)
    .where(inArray(image.id, imageIds))
    .orderBy(asc(image.id))
    .for("update");
  const referenced = await findReferencedImageIds(tx, imageIds);
  return await deleteImagesTx(
    tx,
    imageIds.filter((id) => !referenced.has(id)),
  );
};

/**
 * The `imageId` column, if this table is one of `image`'s join tables — i.e. an
 * edge {@link DECLARED_EDGE_DELETE_POLICIES.image} disposes of by deleting the row rather than
 * nulling an FK. Read from `INCOMING_EDGES.image` rather than a hand-kept list,
 * so a new gallery entity is picked up here the moment it is declared there.
 *
 * Lets a caller that only knows it is cascading onto some table (`removeEntity`)
 * discover that the rows it is about to remove are image attachments, and read
 * the ids before they stop being findable.
 */
export const imageJoinColumnFor = (table: PgTable): PgColumn | undefined => {
  for (const operation of imageEdgeOperations) {
    if (operation.joinColumn && getColumnTable(operation.joinColumn) === table)
      return operation.joinColumn;
  }
  return undefined;
};

/**
 * Associate an image with a product.
 *
 * @param db Database client
 * @param productId Product ID to associate the image with
 * @param imageIds Public `IMG-` shortcodes to associate — what
 *   `importImageFromUrl` hands back, e.g. from `importImageFromUPC`.
 *   Resolve them to private Image IDs before writing EntityAttachment.imageId.
 */
export const associateImagesWithProduct = async (
  db: Database,
  productId: ProductId,
  imageIds: ImageShortcode[],
): Promise<void> => {
  const resolvedImageIds = await resolveAllPresent(db, "image", imageIds);
  // The Product lock serializes this explicit gallery write with automatic
  // cover publication, which re-checks the gallery under the same lock.
  await withTransaction(db, async (tx) => {
    await lockAttachableEntity(tx, parseEntityRef("product", productId));
    await associateUploadedImages(
      tx,
      galleryBinding("product"),
      productId,
      resolvedImageIds,
    );
  });
  await scheduleAutomaticSubjectLiftIfEligible(db, resolvedImageIds);
};

/**
 * Associate an image with a recipe. The recipe counterpart of
 * {@link associateImagesWithProduct} (server-side scrape import — see
 * `importRecipeImageFromUrl`). `imageIds` are public `IMG-` shortcodes,
 * resolved the same way.
 */
export const associateImagesWithRecipe = async (
  db: Database,
  recipeId: RecipeId,
  imageIds: ImageShortcode[],
): Promise<void> => {
  const resolvedImageIds = await resolveAllPresent(db, "image", imageIds);
  await associateUploadedImages(
    getDb(db),
    galleryBinding("recipe"),
    recipeId,
    resolvedImageIds,
  );
};

/**
 * Does this recipe already have a (non-deleted) image attached? Guards the
 * server-side import from re-fetching a hero photo into R2 on every re-import
 * (`Image` has no source-URL column to dedupe on).
 */
export const recipeHasImages = async (
  db: Database,
  recipeId: RecipeId,
): Promise<boolean> => {
  const rows = await getDb(db)
    .select({ id: entityAttachment.id })
    .from(entityAttachment)
    .innerJoin(
      image,
      and(
        eq(image.id, entityAttachment.imageId),
        notDeleted(image),
        displayableImageWhere,
      ),
    )
    .where(
      and(
        eq(entityAttachment.entityId, recipeId),
        notDeleted(entityAttachment),
      ),
    )
    .limit(1);
  return rows.length > 0;
};

/**
 * Batch version of {@link recipeHasImages}: returns the subset of `recipeIds`
 * that have at least one live, displayable attached image in a single query.
 */
export const recipeIdsWithImages = async (
  db: Database,
  recipeIds: readonly RecipeId[],
): Promise<Set<RecipeId>> => {
  if (recipeIds.length === 0) return new Set();
  const uniqueIds = [...new Set(recipeIds)];
  const rows = await getDb(db)
    .selectDistinct({ entityId: entityAttachment.entityId })
    .from(entityAttachment)
    .innerJoin(
      image,
      and(
        eq(image.id, entityAttachment.imageId),
        notDeleted(image),
        displayableImageWhere,
      ),
    )
    .where(
      and(
        inArray(entityAttachment.entityId, uniqueIds),
        notDeleted(entityAttachment),
      ),
    );
  return new Set(rows.map((row) => parseEntityId("recipe", row.entityId)));
};

export const getImagesAttachedToEntity = async (
  db: Database,
  entity: AttachableImageRef,
): Promise<Array<typeof image.$inferSelect>> => {
  const dbc = getDb(db);
  const rows = await dbc
    .select({ image })
    .from(entityAttachment)
    .innerJoin(image, eq(entityAttachment.imageId, image.id))
    .where(
      and(
        eq(entityAttachment.entityId, entity.id),
        eq(entityAttachment.role, attachmentRoleForEntity(entity.entity)),
        notDeleted(entityAttachment),
        notDeleted(image),
      ),
    );
  return rows.map((row) => row.image);
};

/** Revalidate the exact live edge and image under the publication transaction. */
export async function lockAttachedImageForVerification(
  db: Database,
  entity: AttachableImageRef,
  id: ImageId,
) {
  return withTransaction(db, async (tx) => {
    await lockAttachableEntity(tx, entity);
    const [row] = await tx
      .select()
      .from(image)
      .where(and(eq(image.id, id), notDeleted(image)))
      .for("update");
    if (!row) return null;
    const [attachment] = await tx
      .select({ imageId: entityAttachment.imageId })
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, entity.id),
          eq(entityAttachment.imageId, id),
          eq(entityAttachment.role, attachmentRoleForEntity(entity.entity)),
          notDeleted(entityAttachment),
        ),
      )
      // An out-of-band detach can already hold this edge and be waiting on
      // the image to reap it. Refuse publication instead of waiting in a cycle.
      .for("update", { noWait: true });
    return attachment ? row : null;
  });
}

export async function withImageVerificationScope<T>(
  db: Database,
  work: (database: Database, delegated: boolean) => Promise<T>,
) {
  if (!hasPiWriteScope()) return work(db, false);
  return withTransactionDatabase(db, async (tx) => {
    await checkPiWriteScope(tx);
    return work(tx, true);
  });
}

export const updateImageIntegrity = async (
  db: Database,
  imageId: ImageId,
  values: Pick<
    typeof image.$inferInsert,
    | "width"
    | "height"
    | "detectedContentType"
    | "sha256"
    | "renderStatus"
    | "storageStatus"
    | "verifiedAt"
  >,
): Promise<void> => {
  await withTransaction(db, async (tx) => {
    const changed = await persistVerifiedUpload(tx, (writeTx) =>
      writeTx
        .update(image)
        .set(values)
        .where(and(eq(image.id, imageId), notDeleted(image)))
        .returning(),
    );
    // Displayability is a quality input for every attached entity.
    if (changed.length)
      await recordChange(tx, {
        kind: "source",
        categories: ["image", "relatedData"],
      });
  });
};

const missingDimensionsWhere = and(
  eq(image.status, "UPLOADED"),
  notDeleted(image),
  displayableImageWhere,
  or(isNull(image.width), isNull(image.height)),
);

export const selectImagesMissingDimensions = async (
  db: Database,
  limit: number,
) =>
  getDb(db)
    .select({
      id: image.id,
      key: image.key,
      contentType: image.contentType,
      size: image.size,
      width: image.width,
      height: image.height,
      detectedContentType: image.detectedContentType,
      sha256: image.sha256,
    })
    .from(image)
    .where(missingDimensionsWhere)
    .orderBy(asc(image.createdAt), asc(image.id))
    .limit(limit);

export const countImagesMissingDimensions = async (
  db: Database,
): Promise<number> => {
  const [row] = await getDb(db)
    .select({ count: count() })
    .from(image)
    .where(missingDimensionsWhere);
  return row?.count ?? 0;
};

/** `Image.metadataRevision IS DISTINCT FROM IMAGE_METADATA_REVISION` is the
 * image metadata stale marker: `NULL` (never extracted) and any
 * older revision number are both candidates, and `IS DISTINCT FROM` (not
 * `<>`) is what makes `NULL` compare as distinct rather than unknown. A row
 * with a terminal `metadataOutcome` has left the backlog until a retry clears
 * it, so it can never pin the head of the selection order. */
const metadataExtractionCandidateWhere = and(
  eq(image.status, "UPLOADED"),
  notDeleted(image),
  like(image.contentType, "image/%"),
  sql`${image.metadataRevision} IS DISTINCT FROM ${IMAGE_METADATA_REVISION}`,
  isNull(image.metadataOutcome),
);

export interface ImageMetadataExtractionRow {
  id: ImageId;
  key: string;
  contentType: string;
  sourceRevision: string;
  perceptualHash?: string | null;
}

type ImageMetadataCursor = { createdAt: string; id: string };

/** A maintenance step's frozen cutoff bounds both its COUNT and its pages. */
const metadataExtractionWhere = (createdBefore?: string | null) =>
  and(
    metadataExtractionCandidateWhere,
    createdBefore ? lte(image.createdAt, new Date(createdBefore)) : undefined,
  );

/** One keyset page of the EXIF/GPS backlog, oldest first. */
export async function selectImagesForMetadataExtraction(
  db: Database,
  limit: number,
  after?: ImageMetadataCursor | null,
  createdBefore?: string | null,
): Promise<
  Array<ImageMetadataExtractionRow & { cursor: ImageMetadataCursor }>
> {
  const rows = await getDb(db)
    .select({
      id: image.id,
      key: image.key,
      contentType: image.contentType,
      perceptualHash: image.perceptualHash,
      sourceRevision: sql<string>`to_char(${image.updatedAt},'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      createdAt: sql<string>`${image.createdAt}::text`,
    })
    .from(image)
    .where(
      and(
        metadataExtractionWhere(createdBefore),
        after
          ? sql`(${image.createdAt}, ${image.id}) > (${after.createdAt}::timestamp, ${after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(asc(image.createdAt), asc(image.id))
    .limit(limit);
  return rows.map(({ createdAt, ...row }) => ({
    ...row,
    id: parseEntityId("image", row.id),
    cursor: { createdAt, id: row.id },
  }));
}

export async function countImagesStaleMetadata(
  db: Database,
  createdBefore?: string,
): Promise<number> {
  const [row] = await getDb(db)
    .select({ count: count() })
    .from(image)
    .where(metadataExtractionWhere(createdBefore));
  return row?.count ?? 0;
}

/** Takes a still-stale row out of the backlog, keeping its raw error. */
export async function markImageMetadataOutcome(
  db: Database,
  imageId: ImageId,
  outcome: ImageMetadataOutcome,
  error: string,
): Promise<boolean> {
  const [marked] = await getDb(db)
    .update(image)
    .set({ metadataOutcome: outcome, metadataError: error })
    .where(and(eq(image.id, imageId), metadataExtractionCandidateWhere))
    .returning({ id: image.id });
  return Boolean(marked);
}

/** Re-admits terminal rows to the backlog; returns the ids re-admitted. */
export async function clearImageMetadataOutcomes(
  db: Database,
  imageIds: readonly ImageId[],
): Promise<ImageId[]> {
  if (!imageIds.length) return [];
  const rows = await getDb(db)
    .update(image)
    .set({
      metadataOutcome: null,
      metadataError: null,
      updatedAt: sql`greatest(clock_timestamp(),${image.updatedAt}+interval '1 millisecond')`,
    })
    .where(
      and(inArray(image.id, [...imageIds]), isNotNull(image.metadataOutcome)),
    )
    .returning({ id: image.id });
  return rows.map((row) => parseEntityId("image", row.id));
}

const metadataOutcomeWhere = and(
  eq(image.status, "UPLOADED"),
  notDeleted(image),
  isNotNull(image.metadataOutcome),
);

export async function countImageMetadataOutcomes(
  db: Database,
): Promise<Record<ImageMetadataOutcome, number>> {
  const rows = await getDb(db)
    .select({ outcome: image.metadataOutcome, count: count() })
    .from(image)
    .where(metadataOutcomeWhere)
    .groupBy(image.metadataOutcome);
  const counts = { original_missing: 0, extraction_failed: 0 };
  for (const row of rows) if (row.outcome) counts[row.outcome] = row.count;
  return counts;
}

const missingSearchDocumentWhere = and(
  notDeleted(image),
  sql`NOT EXISTS (
    SELECT 1 FROM "SearchDocument" sd
    WHERE sd."entityKind" = ${searchableEntitySchema.enum.image} AND sd."entityId" = ${outer(image.id)}
      AND ${notDeleted("sd")}
  )`,
);

/** Live images with no live SearchDocument, which the maintenance embeddings step cannot see. */
export async function countImagesMissingSearchDocument(
  db: Database,
): Promise<number> {
  const [row] = await getDb(db)
    .select({ count: count() })
    .from(image)
    .where(missingSearchDocumentWhere);
  return row?.count ?? 0;
}

/** The ids among `imageIds` still awaiting metadata extraction, in one statement. */
export async function selectImagesAwaitingMetadataExtraction(
  db: Database,
  imageIds: readonly ImageId[],
): Promise<Set<ImageId>> {
  if (imageIds.length === 0) return new Set();
  const rows = await getDb(db)
    .select({ id: image.id })
    .from(image)
    .where(
      and(
        inArray(image.id, [...new Set(imageIds)]),
        metadataExtractionCandidateWhere,
      ),
    );
  return new Set(rows.map((row) => parseEntityId("image", row.id)));
}

/** A single row's extraction inputs — the background task's freshness check
 * re-reads this by id rather than trusting the queue message's own age. */
export async function getImageMetadataExtractionRow(
  db: Database,
  imageId: ImageId,
): Promise<ImageMetadataExtractionRow | undefined> {
  const [row] = await getDb(db)
    .select({
      id: image.id,
      key: image.key,
      contentType: image.contentType,
      perceptualHash: image.perceptualHash,
      updatedAt: image.updatedAt,
    })
    .from(image)
    .where(and(eq(image.id, imageId), metadataExtractionCandidateWhere))
    .limit(1);
  if (!row) return undefined;
  const { updatedAt, ...source } = row;
  return {
    ...source,
    id: parseEntityId("image", row.id),
    sourceRevision: updatedAt.toISOString(),
  };
}

/** Writes the extracted EXIF (or `null`, when none was found) and advances
 * the stale marker in one statement, inside the caller's transaction —
 * `deriveAndStoreImageCapture` is always called against the same `tx`
 * immediately after, so the two writes are atomic together. */
export async function setImageEmbeddedMetadata(
  tx: Database | DrizzleTransaction,
  imageId: ImageId,
  embeddedMetadata: StoredImageEmbeddedMetadata | null,
): Promise<void> {
  await unwrapDb(tx)
    .update(image)
    .set({ embeddedMetadata, metadataRevision: IMAGE_METADATA_REVISION })
    .where(eq(image.id, imageId));
}

const groupAttachableEntityIdsByKind = (
  entities: readonly AttachableImageRef[],
): Map<AttachableImageEntity, Set<string>> => {
  const idsByKind = new Map<AttachableImageEntity, Set<string>>();
  for (const entity of entities)
    idsByKind.set(
      entity.entity,
      (idsByKind.get(entity.entity) ?? new Set()).add(entity.id),
    );
  return idsByKind;
};

/** Lock every live target, in id order per table; the result names the live ones. */
const lockAttachableEntities = async (
  tx: DrizzleTransaction,
  entities: readonly AttachableImageRef[],
): Promise<Set<string>> => {
  const idsByKind = groupAttachableEntityIdsByKind(entities);
  const live = new Set<string>();
  for (const kind of [...idsByKind.keys()].sort()) {
    const table: ShortcodeTable = SHORTCODE_TABLE[kind];
    const rows = await tx
      .select({ id: table.id })
      .from(table)
      .where(
        and(inArray(table.id, [...idsByKind.get(kind)!]), notDeleted(table)),
      )
      .orderBy(asc(table.id))
      .for("update");
    for (const row of rows) live.add(String(row.id));
  }
  return live;
};

const lockAttachableEntity = async (
  tx: DrizzleTransaction,
  entity: AttachableImageRef,
): Promise<void> => {
  if (!(await lockAttachableEntities(tx, [entity])).has(entity.id)) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `${entity.entity} ${entity.id} not found`,
    );
  }
};

const touchAttachableEntity = (
  tx: DrizzleTransaction,
  entity: AttachableImageRef,
  updatedAt: Date,
): Promise<void> =>
  touchUpdatedAt(tx, SHORTCODE_TABLE[entity.entity], [entity.id], updatedAt);

/** Attachment precondition counts for each target, one statement per entity kind. */
const countAttachmentPreconditionImagesByTarget = async (
  tx: DrizzleTransaction,
  entities: readonly AttachableImageRef[],
): Promise<Map<string, number>> => {
  const idsByKind = groupAttachableEntityIdsByKind(entities);
  const counts = new Map<string, number>();
  for (const [kind, ids] of idsByKind) {
    const rows = await tx
      .select({ entityId: entityAttachment.entityId, total: count() })
      .from(entityAttachment)
      .innerJoin(image, eq(entityAttachment.imageId, image.id))
      .where(
        and(
          inArray(entityAttachment.entityId, [...ids]),
          eq(entityAttachment.role, attachmentRoleForEntity(kind)),
          notDeleted(entityAttachment),
          notDeleted(image),
          kind === "product" || kind === "vendor" || kind === "cookbook"
            ? undefined
            : displayableImageWhere,
        ),
      )
      .groupBy(entityAttachment.entityId);
    for (const row of rows) counts.set(row.entityId, Number(row.total));
  }
  return counts;
};

export const idempotencyLookupKey = (
  entityId: string,
  idempotencyKey: string,
) => `${entityId}\u0000${idempotencyKey}`;

/**
 * Previous MCP attachment retries for many targets in one statement. The key
 * belongs to the association, not the file (ADR 0006): it names a winner only
 * while that exact attachment is active.
 */
export const findAttachmentsByIdempotencyKeys = async (
  db: Database | DrizzleTransaction,
  lookups: readonly { entity: AttachableImageRef; idempotencyKey: string }[],
): Promise<Map<string, typeof image.$inferSelect>> => {
  const winners = new Map<string, typeof image.$inferSelect>();
  if (lookups.length === 0) return winners;
  const rows = await unwrapDb(db)
    .select({
      entityId: entityAttachment.entityId,
      idempotencyKey: entityAttachment.idempotencyKey,
      image,
    })
    .from(entityAttachment)
    .innerJoin(image, eq(image.id, entityAttachment.imageId))
    .where(
      and(
        inArray(entityAttachment.entityId, [
          ...new Set(lookups.map((lookup) => lookup.entity.id)),
        ]),
        inArray(entityAttachment.idempotencyKey, [
          ...new Set(lookups.map((lookup) => lookup.idempotencyKey)),
        ]),
        notDeleted(entityAttachment),
        notDeleted(image),
      ),
    )
    .orderBy(asc(entityAttachment.createdAt), asc(entityAttachment.id));
  for (const row of rows) {
    if (row.idempotencyKey === null) continue;
    const key = idempotencyLookupKey(row.entityId, row.idempotencyKey);
    if (!winners.has(key)) winners.set(key, row.image);
  }
  return winners;
};

/** One verified file and the target it attaches to. */
export type AttachedImagePublication = {
  params: UploadedImageParams & {
    evidenceRef?: string;
    expectedImageCount?: number;
    pendingImageId?: ImageId;
    purpose?: ProductImagePurpose;
  };
  entity: AttachableImageRef;
  documentKind?: PurchaseDocumentKind;
};

type AttachedImagePublicationOutcome =
  | { ok: true; row: typeof image.$inferSelect; reused: boolean }
  | { ok: false; error: unknown };

/** Covers and logos accept one input per target in an atomic publication. */
export function repeatedSingularAttachmentTargets(
  entities: Iterable<{ entity: AttachableImageEntity; id: string }>,
): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const entity of entities) {
    if (attachmentRoleForEntity(entity.entity) === "attachment") continue;
    if (seen.has(entity.id)) repeated.add(entity.id);
    seen.add(entity.id);
  }
  return repeated;
}

export const repeatedSingularAttachmentError = () =>
  createAppError(
    "IMAGE_ATTACH_FAILED",
    "Attach only one cover or logo per target in a batch.",
  );

/**
 * Transactional half of MCP attachment for any number of files, in request
 * order. Target row locks serialize concurrent attaches, which makes the
 * gallery count precondition and the idempotency lookup authoritative: a
 * racing retry waits, then finds the winner's keyed attachment.
 *
 * Each file keeps its own outcome: a missing target, a replayed key or a
 * failed precondition refuses that file alone. Gallery files land in request
 * order; a singular slot accepts one file. A count precondition is checked against the target
 * before this call's own files, so only a target's first file may carry one.
 */
export const publishAttachedImages = async (
  db: Database,
  publications: readonly AttachedImagePublication[],
  actor?: ActorContext,
): Promise<{
  outcomes: AttachedImagePublicationOutcome[];
  detachedImageKeys: string[];
}> => {
  if (publications.length === 0) return { outcomes: [], detachedImageKeys: [] };
  const repeatedSingular = repeatedSingularAttachmentTargets(
    publications.map(({ entity }) => entity),
  );
  return withTransaction(db, async (tx) => {
    const live = await lockAttachableEntities(
      tx,
      publications.map((publication) => publication.entity),
    );
    const winners = await findAttachmentsByIdempotencyKeys(
      tx,
      publications.flatMap(({ entity, params }) =>
        params.idempotencyKey && live.has(entity.id)
          ? [{ entity, idempotencyKey: params.idempotencyKey }]
          : [],
      ),
    );
    const counts = await countAttachmentPreconditionImagesByTarget(
      tx,
      publications.flatMap(({ entity, params }) =>
        params.expectedImageCount !== undefined && live.has(entity.id)
          ? [entity]
          : [],
      ),
    );

    const outcomes: (AttachedImagePublicationOutcome | undefined)[] =
      publications.map(() => undefined);
    const replayOf = new Map<number, number>();
    const plannedKeys = new Map<string, number>();
    const attachedTargets = new Set<string>();
    const attaching: number[] = [];
    for (const [index, { entity, params }] of publications.entries()) {
      if (repeatedSingular.has(entity.id)) {
        outcomes[index] = {
          ok: false,
          error: repeatedSingularAttachmentError(),
        };
        continue;
      }
      if (!live.has(entity.id)) {
        outcomes[index] = {
          ok: false,
          error: createAppError(
            "IMAGE_ATTACH_FAILED",
            `${entity.entity} ${entity.id} not found`,
          ),
        };
        continue;
      }
      const key = params.idempotencyKey
        ? idempotencyLookupKey(entity.id, params.idempotencyKey)
        : undefined;
      if (key) {
        const winner = winners.get(key);
        if (winner) {
          outcomes[index] = { ok: true, row: winner, reused: true };
          continue;
        }
        const earlier = plannedKeys.get(key);
        if (earlier !== undefined) {
          replayOf.set(index, earlier);
          continue;
        }
      }
      if (params.expectedImageCount !== undefined) {
        if (attachedTargets.has(entity.id))
          throw new Error(
            "A count precondition must lead its target's files in one publication",
          );
        const actual = counts.get(entity.id) ?? 0;
        if (actual !== params.expectedImageCount) {
          outcomes[index] = {
            ok: false,
            error: createAppError(
              "IMAGE_PRECONDITION_FAILED",
              `Expected ${params.expectedImageCount} attached images, found ${actual}`,
            ),
          };
          continue;
        }
      }
      attaching.push(index);
      attachedTargets.add(entity.id);
      if (key) plannedKeys.set(key, index);
    }

    const recordOf = (index: number) => {
      const {
        expectedImageCount: _expectedImageCount,
        idempotencyKey: _idempotencyKey,
        pendingImageId,
        purpose: _purpose,
        evidenceRef: _evidenceRef,
        ...record
      } = publications[index]!.params;
      return { record, pendingImageId };
    };
    const rowsByIndex = new Map<number, typeof image.$inferSelect>();
    if (attaching.length > 0)
      await persistVerifiedUpload(tx, async (writeTx) => {
        const promoted: (typeof image.$inferSelect)[] = [];
        const inserted: number[] = [];
        for (const index of attaching) {
          const { record, pendingImageId } = recordOf(index);
          if (!pendingImageId) {
            inserted.push(index);
            continue;
          }
          const [row] = await writeTx
            .update(image)
            .set({ ...record, status: "UPLOADED" })
            .where(
              and(
                eq(image.id, pendingImageId),
                eq(image.key, record.key),
                eq(image.status, "PENDING"),
                notDeleted(image),
              ),
            )
            .returning();
          if (row) {
            rowsByIndex.set(index, row);
            promoted.push(row);
          }
        }
        const created = await insertManyWithShortcode(
          writeTx,
          "image",
          inserted.map((index) => ({
            ...recordOf(index).record,
            status: "UPLOADED",
          })),
        );
        for (const [position, index] of inserted.entries())
          rowsByIndex.set(index, created[position]!);
        return [...promoted, ...created];
      });

    // Associations, in request order within each target.
    const previousImageIds: ImageId[] = [];
    const keyedSingular: { entityId: string; imageId: ImageId; key: string }[] =
      [];
    const galleryRows: (typeof entityAttachment.$inferInsert)[] = [];
    const galleryTargets = attaching.flatMap((index) => {
      const { entity } = publications[index]!;
      return rowsByIndex.has(index) &&
        attachmentRoleForEntity(entity.entity) === "attachment"
        ? [entity.id]
        : [];
    });
    const nextSortOrder = new Map<string, number>();
    if (galleryTargets.length > 0) {
      const maxima = await tx
        .select({
          entityId: entityAttachment.entityId,
          max: sql<number | null>`max(${entityAttachment.sortOrder})`,
        })
        .from(entityAttachment)
        .where(
          and(
            inArray(entityAttachment.entityId, [...new Set(galleryTargets)]),
            notDeleted(entityAttachment),
          ),
        )
        .groupBy(entityAttachment.entityId);
      for (const row of maxima)
        nextSortOrder.set(row.entityId, (row.max ?? -1) + 1);
    }
    const audit: Parameters<typeof logAuditEntries>[2] = [];
    for (const index of attaching) {
      const { entity, params, documentKind } = publications[index]!;
      const row = rowsByIndex.get(index);
      if (!row) {
        outcomes[index] = {
          ok: false,
          error: new Error("Uploaded image was not persisted"),
        };
        continue;
      }
      const imageId = parseEntityId("image", row.id);
      const role = attachmentRoleForEntity(entity.entity);
      let previousImageId: ImageId | null = null;
      if (role !== "attachment") {
        previousImageId = (
          await replaceSingularAttachment(tx, entity.id, role, imageId)
        ).previousImageId;
        if (previousImageId) previousImageIds.push(previousImageId);
        if (params.idempotencyKey)
          keyedSingular.push({
            entityId: entity.id,
            imageId,
            key: params.idempotencyKey,
          });
      } else {
        const sortOrder = nextSortOrder.get(entity.id) ?? 0;
        nextSortOrder.set(entity.id, sortOrder + 1);
        galleryRows.push({
          ...(galleryBinding(galleryTarget(entity.entity)).insertRow(
            entity.id,
            imageId,
            sortOrder,
          ) as typeof entityAttachment.$inferInsert),
          ...(entity.entity === "product" && {
            purpose: params.purpose ?? "item",
          }),
          ...(entity.entity === "purchase" && {
            documentKind: documentKind ?? "other",
          }),
          idempotencyKey: params.idempotencyKey ?? null,
        });
      }
      if (actor && (entity.entity === "product" || entity.entity === "vendor"))
        audit.push({
          entityKind: entity.entity,
          entityId: entity.id,
          action: "update",
          changes: {
            ...(params.evidenceRef && {
              imageEvidence: { from: null, to: params.evidenceRef },
            }),
            images: {
              from: previousImageId ? [previousImageId] : [],
              to: [imageId],
            },
          },
        });
      outcomes[index] = { ok: true, row, reused: false };
    }
    if (galleryRows.length > 0)
      await tx.insert(entityAttachment).values(galleryRows);
    if (keyedSingular.length > 0)
      await tx.execute(sql`
        UPDATE ${entityAttachment} SET "idempotencyKey" = keyed.key, "updatedAt" = now()
        FROM jsonb_to_recordset(${JSON.stringify(keyedSingular)}::jsonb)
          AS keyed("entityId" uuid, "imageId" uuid, key text)
        WHERE ${entityAttachment.entityId} = keyed."entityId"
          AND ${entityAttachment.imageId} = keyed."imageId"
          AND ${entityAttachment.deletedAt} IS NULL`);
    const detached = await reapUnreferencedImages(tx, previousImageIds);

    const touched = new Map<AttachableImageEntity, string[]>();
    for (const index of attaching) {
      const { entity } = publications[index]!;
      if (outcomes[index]?.ok)
        touched.set(entity.entity, [
          ...(touched.get(entity.entity) ?? []),
          entity.id,
        ]);
    }
    const now = new Date();
    for (const [kind, ids] of touched)
      await touchUpdatedAt(tx, SHORTCODE_TABLE[kind], ids, now);
    if (actor) await logAuditEntries(tx, actor, audit);
    if (touched.size > 0)
      await recordChange(tx, {
        kind: "source",
        categories: ["image", "relatedData"],
      });

    for (const [index, earlier] of replayOf) {
      const first = outcomes[earlier];
      outcomes[index] =
        first?.ok === true
          ? { ok: true, row: first.row, reused: true }
          : (first ?? {
              ok: false,
              error: new Error("Replay lost its winner"),
            });
    }
    return {
      // SAFETY: every index was assigned above — refused, reused, attached or replayed.
      outcomes: outcomes as AttachedImagePublicationOutcome[],
      detachedImageKeys: detached.deletedKeys,
    };
  });
};

/**
 * Transactional half of MCP attachment for one file: the single-file form of
 * {@link publishAttachedImages}, throwing the file's refusal.
 */
export const createOrReuseAttachedImage = async (
  db: Database,
  params: AttachedImagePublication["params"],
  entity: AttachableImageRef,
  documentKind?: PurchaseDocumentKind,
  actor?: ActorContext,
): Promise<{
  row: typeof image.$inferSelect;
  reused: boolean;
  detachedImageKeys: string[];
}> => {
  const { outcomes, detachedImageKeys } = await publishAttachedImages(
    db,
    [{ params, entity, documentKind }],
    actor,
  );
  const [outcome] = outcomes;
  if (!outcome) throw new Error("Attachment publication returned no outcome");
  if (!outcome.ok) throw outcome.error;
  return { row: outcome.row, reused: outcome.reused, detachedImageKeys };
};

/** A staged upload as attachment checks it: identity, bytes, owners, reservation. */
export type StagedUploadRow = {
  wardrobeUploadUserId?: UserId | null;
  id: ImageId;
  key: string;
  filename: string;
  contentType: string;
  status: string;
  /** The first live owner's kind, when the row is already an attachment. */
  attachedEntityKind: string | null;
  reservation: {
    userId: string;
    ledgerPartyId: string;
    grantId: string;
    consumed: boolean;
  } | null;
};

/**
 * Staged uploads by their `IMG-` codes in one statement, keyed by the code as
 * given. Missing, malformed and soft-deleted codes are absent.
 */
export const findStagedUploads = async (
  db: Database,
  uploadIds: readonly string[],
): Promise<Map<string, StagedUploadRow>> => {
  const codesByCanonical = new Map<string, string[]>();
  for (const code of uploadIds) {
    const parsed = parseShortcode(code);
    if (parsed?.type !== "image") continue;
    codesByCanonical.set(parsed.shortcode, [
      ...(codesByCanonical.get(parsed.shortcode) ?? []),
      code,
    ]);
  }
  const staged = new Map<string, StagedUploadRow>();
  if (codesByCanonical.size === 0) return staged;
  const dbc = getDb(db);
  // The first live owner's kind, when the row is already an attachment.
  const attachedEntityKind = dbc
    .select({ entityKind: entityAttachment.entityKind })
    .from(entityAttachment)
    .innerJoin(
      entityIdentity,
      and(
        eq(entityIdentity.id, entityAttachment.entityId),
        notDeleted(entityIdentity),
      ),
    )
    .where(
      and(eq(entityAttachment.imageId, image.id), notDeleted(entityAttachment)),
    )
    .orderBy(asc(entityAttachment.entityKind))
    .limit(1);
  const rows = await dbc
    .select({
      id: image.id,
      shortcode: image.shortcode,
      key: image.key,
      filename: image.filename,
      contentType: image.contentType,
      status: image.status,
      attachedEntityKind: sql<string | null>`(${attachedEntityKind})`,
      wardrobeUploadUserId: image.wardrobeUploadUserId,
      reservationUserId: browserMediaReservation.userId,
      reservationLedgerPartyId: browserMediaReservation.ledgerPartyId,
      reservationGrantId: browserMediaReservation.grantId,
      reservationConsumedAt: browserMediaReservation.consumedAt,
    })
    .from(image)
    .leftJoin(
      browserMediaReservation,
      eq(browserMediaReservation.imageId, image.id),
    )
    .where(
      and(
        inArray(image.shortcode, [...codesByCanonical.keys()]),
        notDeleted(image),
      ),
    );
  for (const row of rows) {
    const value: StagedUploadRow = {
      id: parseEntityId("image", row.id),
      key: row.key,
      filename: row.filename,
      contentType: row.contentType,
      status: row.status,
      attachedEntityKind: row.attachedEntityKind,
      wardrobeUploadUserId: row.wardrobeUploadUserId,
      reservation:
        row.reservationUserId &&
        row.reservationLedgerPartyId &&
        row.reservationGrantId
          ? {
              userId: row.reservationUserId,
              ledgerPartyId: row.reservationLedgerPartyId,
              grantId: row.reservationGrantId,
              consumed: row.reservationConsumedAt !== null,
            }
          : null,
    };
    for (const code of codesByCanonical.get(row.shortcode) ?? [])
      staged.set(code, value);
  }
  return staged;
};

async function discardLockedPendingImages(
  tx: DrizzleTransaction,
  locked: readonly { id: ImageId; key: string }[],
  deleteObject: (key: string) => Promise<boolean>,
): Promise<DeletedImages> {
  if (locked.length === 0) return noDeletedImages();
  // Check ownership in a fresh statement after acquiring the row locks so
  // an FK inserted by a transaction we waited on is already visible.
  const unowned = await tx
    .select({ id: image.id, key: image.key })
    .from(image)
    .where(
      and(
        inArray(
          image.id,
          locked.map(({ id }) => id),
        ),
        not(anyForeignKeyImageReferenceCondition(image)),
      ),
    );
  const removed: ImageId[] = [];
  for (const { id, key } of unowned) {
    if (await deleteObject(key)) removed.push(id);
  }
  if (removed.length === 0) return noDeletedImages();
  try {
    // Ordinary staging rows have no dependent records. A savepoint lets the
    // cascade handle derived children without widening the locked selection.
    return await withTransaction(
      databaseForTransaction(tx),
      async (writeTx) => {
        await writeTx
          .delete(browserMediaReservation)
          .where(inArray(browserMediaReservation.imageId, removed));
        const deleted = await writeTx
          .delete(image)
          .where(inArray(image.id, removed))
          .returning({
            id: image.id,
            key: image.key,
            shortcode: image.shortcode,
          });
        await softDeleteEntitySearchArtifactsTx(writeTx, "image", removed);
        await tombstoneEntityIdentities(writeTx, removed);
        await recordChange(writeTx, {
          kind: "source",
          categories: ["image", "relatedData"],
        });
        return {
          deletedIds: deleted.map(({ id }) => id),
          deletedKeys: deleted.map(({ key }) => key),
          deletedShortcodes: deleted.map(({ shortcode }) =>
            parseShortcodeFor("image", shortcode),
          ),
        };
      },
    );
  } catch (error) {
    if (findPgError(error)?.code !== "23503") throw error;
    return deleteImagesTx(tx, removed);
  }
}

/**
 * Retire only the exact unowned upload originally bound by the caller. Keep
 * the row and reservation if storage cleanup fails so a retry can find them.
 */
export const discardStagedUploads = async (
  db: Database,
  uploads: readonly { id: ImageId; key: string }[],
  deleteObject: (key: string) => Promise<boolean>,
): Promise<Set<ImageId>> => {
  const expectedKeys = new Map(uploads.map(({ id, key }) => [id, key]));
  if (expectedKeys.size === 0) return new Set();
  return withTransaction(db, async (tx) => {
    const rows = await tx
      .select({ id: image.id, key: image.key })
      .from(image)
      .where(
        and(
          inArray(image.id, [...expectedKeys.keys()]),
          eq(image.status, "PENDING"),
          notDeleted(image),
          not(anyForeignKeyImageReferenceCondition(image)),
        ),
      )
      .orderBy(asc(image.id))
      .for("update");
    const deleted = await discardLockedPendingImages(
      tx,
      rows.filter(({ id, key }) => expectedKeys.get(id) === key),
      deleteObject,
    );
    return new Set(deleted.deletedIds);
  });
};

/**
 * Lock an existing Image a writer is about to give another owner (a gallery
 * row, a cover): only a live, uploaded, renderable image qualifies, the same
 * bar {@link attachExistingImageToEntity} applies. A PENDING row is a staged
 * upload whose bytes were never verified and whose presigned PUT may still
 * rewrite them; attaching it by id would skip both.
 */
export const lockLiveImageForNewOwner = async (
  tx: DrizzleTransaction,
  imageId: ImageId,
  label: string = imageId,
): Promise<void> => {
  const [source] = await tx
    .select({
      status: image.status,
      contentType: image.contentType,
      renderStatus: image.renderStatus,
      storageStatus: image.storageStatus,
    })
    .from(image)
    .where(and(eq(image.id, imageId), notDeleted(image)))
    .for("update");
  if (
    !source ||
    source.status !== "UPLOADED" ||
    !source.contentType.startsWith("image/")
  ) {
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      `Image ${label} is not a live uploaded image`,
    );
  }
  refuseUnrenderableImage(source, label);
};

/**
 * Move a staged upload's own row onto its bound, verified copy under the
 * caller's transaction. The row keeps its identity — clients reorder, correct
 * roles and discard by the `IMG-` code they staged — but its key becomes the
 * server-owned copy no presigned PUT can reach, and it turns UPLOADED with the
 * metadata inspection proved. The reservation row that held the copy's key
 * goes in the same transaction, so a rollback leaves both rows untouched and
 * `releaseBoundImageUpload(…, "failed")` drops only the copy.
 */
export const adoptBoundImageUpload = async (
  db: Database,
  bound: BoundImageUpload,
): Promise<typeof image.$inferSelect> =>
  withTransaction(db, async (tx) => {
    const { record } = bound;
    const stagedRow = and(
      eq(image.id, bound.stagedImageId),
      eq(image.key, bound.stagedKey),
      eq(image.status, "PENDING"),
      notDeleted(image),
    );
    const [staged] = await tx
      .select({ width: image.width, height: image.height })
      .from(image)
      .where(stagedRow)
      .for("update");
    // A concurrent writer adopted (or the cull reaped) the same staged row
    // after this request bound it.
    if (!staged)
      throw createAppError(
        "IMAGE_ATTACH_FAILED",
        `Staged upload ${bound.stagedImageId} changed before it could be attached`,
      );
    // Clients report EXIF-oriented dimensions, the inspector raw encoded
    // ones: the same pair in either order is the client's display truth.
    const oriented =
      staged.width === record.height && staged.height === record.width;
    await deleteImagesTx(tx, [record.pendingImageId]);
    const [row] = await persistVerifiedUpload(tx, (writeTx) =>
      writeTx
        .update(image)
        .set({
          key: record.key,
          filename: record.filename,
          contentType: record.contentType,
          size: record.size,
          width: (oriented ? staged.width : record.width) ?? null,
          height: (oriented ? staged.height : record.height) ?? null,
          detectedContentType: record.detectedContentType ?? null,
          sha256: record.sha256 ?? null,
          renderStatus: record.renderStatus ?? null,
          storageStatus: record.storageStatus ?? null,
          verifiedAt: record.verifiedAt ?? null,
          status: "UPLOADED",
        })
        .where(stagedRow)
        .returning(),
    );
    if (!row) throw new Error("Locked staged upload was not adopted");
    return row;
  });

/**
 * Add a shared, already-stored Image to a Product's gallery under the
 * caller's transaction, with the same lock, audit and change capture as an
 * upload. The Image keeps its other owners; nothing here can reap it. Like
 * {@link attachExistingImageToEntity}, only a live uploaded image qualifies,
 * and the association never promotes another owner's PENDING row.
 */
export const attachExistingImageToProduct = async (
  db: Database,
  productId: ProductId,
  imageId: ImageId,
  actor: ActorContext,
): Promise<void> => {
  await withTransaction(db, async (tx) => {
    const entity = parseEntityRef("product", productId);
    await lockAttachableEntity(tx, entity);
    await lockLiveImageForNewOwner(tx, imageId);
    const binding = galleryBinding("product");
    await associateUploadedImages(tx, binding, productId, [imageId]);
    await touchAttachableEntity(tx, entity, new Date());
    await logAuditEntry(tx, actor, {
      entityKind: "product",
      entityId: productId,
      action: "update",
      changes: { images: { from: [], to: [imageId] } },
    });
    await recordChange(tx, {
      kind: "source",
      categories: ["image", "relatedData"],
    });
    await scheduleAutomaticSubjectLiftIfEligible(tx, [imageId]);
  });
};

export const getImagesByProjectIds = async (
  db: Database,
  projectIds: ProjectId[],
): Promise<
  Record<string, Array<{ id: ImageShortcode; url: string; filename: string }>>
> => {
  if (projectIds.length === 0) return {};

  const rows = await getDb(db)
    .select({
      projectId: entityAttachment.entityId,
      shortcode: image.shortcode,
      key: image.key,
      filename: image.filename,
    })
    .from(entityAttachment)
    .innerJoin(image, eq(entityAttachment.imageId, image.id))
    .where(
      and(
        inArray(entityAttachment.entityId, projectIds),
        notDeleted(entityAttachment),
        notDeleted(image),
        displayableImageWhere,
      ),
    )
    .orderBy(asc(entityAttachment.sortOrder), asc(entityAttachment.createdAt));

  const result: Record<
    string,
    Array<{ id: ImageShortcode; url: string; filename: string }>
  > = {};
  for (const row of rows) {
    const list = result[row.projectId] ?? [];
    list.push({
      id: parseShortcodeFor("image", row.shortcode),
      url: getR2PublicUrl(row.key),
      filename: row.filename,
    });
    result[row.projectId] = list;
  }
  return result;
};

/** Reap abandoned pending uploads, then drain their R2 objects after the delete commits. */
export const cullPendingImageStorage = async (
  db: Database,
  olderThanHours: number,
  createdBefore?: Date,
) => {
  const result = await cullPendingImages(db, olderThanHours, createdBefore);
  await deleteStoredObjects(result.deletedKeys);
  return result;
};

export const clearImageEdge = async (
  tx: DrizzleTransaction,
  ids: ImageId[],
  edge: string,
): Promise<void> => {
  const operation = imageEdgeOperations.find(
    (candidate) => candidate.key === edge,
  );
  if (!operation) throw new Error(`Unknown image edge ${edge}`);
  await operation.clear(tx, ids);
};
