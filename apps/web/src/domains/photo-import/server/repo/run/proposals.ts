import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { normalizeGtin } from "@cubby/schemas/external-id";
import {
  parseShortcodeFor,
  type ImageId,
  type RunId,
  type ImageShortcode,
  type LedgerPartyId,
  type LocationId,
  type ProductCategoryId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import { inventoryShortcode } from "@cubby/schemas/identifiers";
import { selectImageDescriptionEvidence } from "@cubby/schemas/image-processing";
import type { ProductImagePurpose } from "@cubby/schemas/image-summary";
import { inventoryOwnershipMode } from "@cubby/schemas/inventory-ownership";
import {
  storedPhotoRunInput,
  type PhotoRunDefaults,
  photoRunImageState,
  photoGroupReview,
  photoRunImageCommitReceipt,
  commitPhotoGroupInput,
  commitPhotoGroupProduct,
  photoGroupProposalList,
  type listPhotoGroupProposalsInput,
  proposePhotoGroupsInput,
  type CommitPhotoGroupInput,
  type PhotoGroupApprovalResult,
  type PhotoGroupReview,
  type PhotoGroupRevisions,
  type PhotoGroupSaveConflict,
  type PhotoExtraViewMerge,
  type PhotoGroupProposal,
  type PhotoGroupProposalGroup,
  type PhotoGroupProposalList,
  type PhotoGroupProposalProductSummary,
  type PhotoRunImage,
  type PhotoGroupProposalOrigin,
  type ProposePhotoGroupsOutput,
} from "@cubby/schemas/photo-import-run";
import { runStatus } from "@cubby/schemas/purchase-import";
/**
 * Review queue in front of the photo-inventory writer: an agent proposes item
 * groups for a run, a household member edits and approves them on the run
 * page, and approval commits each group through `commitPhotoGroup` with the
 * stored payload. See `packages/schemas/src/photo-import-run.ts` for the wire
 * contract.
 *
 * Invariants:
 *  - every image a `proposed` row mentions is a reviewable target of its run
 *    when saved (`pending`, or `unresolved` after a stopped photo run), and
 *    appears in exactly one `proposed` row (attached or
 *    skipped); deleting an image later hard-deletes its target but leaves its
 *    id in the row's JSON, so every reader drops ids with no run target
 *    (`liveRoster`) instead of failing;
 *  - `committed` and `discarded` rows are frozen: a save naming their
 *    groupKey leaves them untouched and reports it as frozen;
 *  - a discard commits the group's images as `skip` so the run can complete.
 */
import { countLabel } from "@cubby/schemas/values/pluralize";
import { brandNameKey } from "@cubby/schemas/vendor";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { imageExecutionReceiptsForJobs } from "~/domains/image-processing/server/repo/execution-receipts";
import { imageJobDisplayStateSql } from "~/domains/image-processing/server/repo/image-job-state";
import { loadImageRepresentations } from "~/domains/image-processing/server/repo/image-processing";
import { IMAGE_DESCRIPTION_PROCESSOR_REVISION } from "~/domains/image-processing/server/repo/processor-policy";
import {
  loadImageAnalysisEvidence,
  loadImageTextEvidence,
} from "~/domains/image/server/repo/image-analysis-summary";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { loadLocationAncestors } from "~/domains/location/server/repo/tree";
import {
  photoFieldCrossCheck,
  effectivePhotoGroupConcern,
  photoGroupSteps,
  photoSizeConflict,
  photoStockBlock,
  printedPhotoText,
  sizeConflictSettled,
  type SavedSize,
} from "~/domains/photo-import/server/repo/photo-correctness";
import {
  loadPhotoProductVetoes,
  preBindProvenPhotoGroup,
  recordPhotoProductVetoes,
  reproveBoundPhotoGroup,
  stageExistingProductReview,
  storedPhotoGroupReview,
  vetoedProductIdsFor,
  type PhotoProductChanges,
  withoutStockChoice,
} from "~/domains/photo-import/server/repo/run/converge-open-proposals";
import {
  joinedBarcodes,
  memberFactRecord,
  photoDeparture,
  recheckPhotoFacts,
  type PhotoEvidenceText,
  type PhotoFactSource,
} from "~/domains/photo-import/server/repo/run/photo-evidence-recheck";
import { photoBrandEvidence } from "~/domains/photo-import/server/repo/run/photo-review-evidence";
import { handOffPausedPhotoRun } from "~/domains/photo-import/server/repo/run/photo-run-handoff";
import {
  loadPhotoRun as loadRun,
  loadRunImages,
  PhotoRunNotFoundError,
  photoReviewDescriptionBlocked,
  type LoadedRun,
  type PhotoRunImageRoster,
  type RunImage,
} from "~/domains/photo-import/server/repo/run/run-state";
import {
  assertPhotoGroupReviewIntent,
  commitPhotoGroup,
  loadCountedStock,
  photoGroupBusinessFingerprint,
} from "~/domains/photo-import/server/repo/run/writer";
import { assertAssignableProductCategory } from "~/domains/product-category/server/repo/category-feature-read";
import { getProductCoverImageUrlsByProductIds } from "~/domains/product/server/repo/crud";
import { loadVerifiedIdentifiers } from "~/domains/product/server/repo/proven-identity";
import { appendDecisions } from "~/server/ai/fields/repo/append-decisions";
import type { Database } from "~/server/db";
import {
  productBrandNameSql,
  productBrandCodeSql,
} from "~/server/db/computed/product-brand-sql";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { checkPiWriteScope } from "~/server/db/pi-write-context";
import {
  vendor,
  aiAnalysis,
  imageProcessingJob,
  run as runTable,
  ledgerParty,
  location,
  photoGroupProposal,
  product,
  productCategory,
  entityExternalId,
} from "~/server/db/schema";
import type { KernelServicesFor } from "~/server/entity-kernel/adapter";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  resolveLiveShortcode,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

import { photoReviewFailure } from "../photo-review-failure";

function normalizeReview(review: PhotoGroupReview | null | undefined) {
  if (!review) return undefined;
  return {
    ...review,
    unresolvedReason: effectivePhotoGroupConcern(review.unresolvedReason),
    productChanges:
      review.productChanges && Object.keys(review.productChanges).length
        ? review.productChanges
        : undefined,
  };
}

const DISCARD_REASON = "Discarded in review";

type ProposalRow = typeof photoGroupProposal.$inferSelect;
const storedCreate = commitPhotoGroupProduct.options[1].shape.create;
const storedInventory = z.object({
  ownershipMode: inventoryOwnershipMode.optional(),
  quantity: z.number().int().positive(),
  mode: z.enum(["create", "add", "move"]).optional(),
  existingEntryId: inventoryShortcode.optional(),
  anotherCopy: z.boolean().optional(),
  /** An explicit `ownerPartyId: null`: household stock, not a missing owner. */
  household: z.literal(true).optional(),
});

/**
 * The browser surface's household-member gate, matching
 * the run operations: the actor must have a live `member` LedgerParty.
 */
export async function assertPhotoRunReviewer(
  db: Database,
  actor: ActorContext,
  runShortcode: string,
): Promise<void> {
  const member = await currentMemberLedgerParty(db, actor);
  if (!member) throw new PhotoRunNotFoundError(runShortcode);
  await loadRun(db, runShortcode);
}

export const loadProposalRows = (db: Database, runId: RunId) =>
  getDb(db)
    .select()
    .from(photoGroupProposal)
    .where(eq(photoGroupProposal.runId, runId))
    .orderBy(photoGroupProposal.createdAt, photoGroupProposal.groupKey);

type LiveRoster = {
  /** Stored entries whose image is still a target of the run. */
  images: ProposalRow["images"];
  skip: ProposalRow["skip"];
  /** Shortcodes, parallel to `images` / `skip`. */
  imageCodes: ImageShortcode[];
  skipCodes: ImageShortcode[];
  missing: number;
};

/**
 * A row's roster minus images that left the run: deleting an image
 * hard-deletes its `PhotoRunImage` but not the id stored in this row's
 * JSON, and a missing id must not break listing, approval, or discard.
 */
function liveRoster(
  row: ProposalRow,
  imagesById: Map<ImageId, RunImage>,
): LiveRoster {
  const live = <T extends { imageId: ImageId }>(entries: T[]) =>
    entries.flatMap((entry) => {
      const image = imagesById.get(entry.imageId);
      return image
        ? [{ entry, code: parseShortcodeFor("image", image.shortcode) }]
        : [];
    });
  const images = live(row.images);
  const skip = live(row.skip);
  return {
    images: images.map((item) => item.entry),
    skip: skip.map((item) => item.entry),
    imageCodes: images.map((item) => item.code),
    skipCodes: skip.map((item) => item.code),
    missing: row.images.length + row.skip.length - images.length - skip.length,
  };
}

async function productSummaries(
  db: Database,
  where: { ids?: ProductId[]; shortcodes?: string[] },
): Promise<
  (PhotoGroupProposalProductSummary & {
    uuid: ProductId;
    brandName: string | null;
    model: string | null;
    size: string | null;
    sizeSystem: string | null;
    color: string | null;
  })[]
> {
  const ids = where.ids ?? [];
  const codes = where.shortcodes ?? [];
  if (!ids.length && !codes.length) return [];
  const rows = await getDb(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      brandCode: productBrandCodeSql(product.brandId),
      brandName: productBrandNameSql(product.brandId),
      model: product.model,
      size: product.size,
      sizeSystem: product.sizeSystem,
      color: product.color,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        ids.length
          ? inArray(product.id, ids)
          : inArray(product.shortcode, codes),
      ),
    );
  const covers = await getProductCoverImageUrlsByProductIds(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    id: parseShortcodeFor("product", row.shortcode),
    name: row.name,
    coverUrl: covers.get(row.id) ?? null,
    uuid: row.id,
    brandId: row.brandCode,
    brandName: row.brandName,
    model: row.model,
    size: row.size,
    sizeSystem: row.sizeSystem,
    color: row.color,
  }));
}

/** Live codes for the category and owner FK columns of these rows. */
async function linkedCodes(db: Database, rows: readonly ProposalRow[]) {
  const categoryIds = [
    ...new Set(rows.flatMap((row) => row.productCreateCategoryId ?? [])),
  ];
  const ownerIds = [
    ...new Set(rows.flatMap((row) => row.inventoryOwnerPartyId ?? [])),
  ];
  const brandIds = [
    ...new Set(rows.flatMap((row) => row.productCreateBrandId ?? [])),
  ];
  const brands = brandIds.length
    ? await getDb(db)
        .select({
          id: vendor.id,
          shortcode: vendor.shortcode,
          name: vendor.name,
        })
        .from(vendor)
        .where(and(inArray(vendor.id, brandIds), notDeleted(vendor)))
    : [];
  const brandById = new Map(
    brands.map((row) => [
      row.id,
      { code: parseShortcodeFor("vendor", row.shortcode), name: row.name },
    ]),
  );
  const brandCodeOf = (row: ProposalRow) => {
    if (!row.productCreateBrandId) return null;
    const brand = brandById.get(row.productCreateBrandId);
    if (!brand)
      throw new Error(
        `Photo proposal ${row.groupKey} refers to a Brand that is no longer available.`,
      );
    return brand.code;
  };
  const [categories, owners] = await Promise.all([
    categoryIds.length
      ? getDb(db)
          .select({
            id: productCategory.id,
            shortcode: productCategory.shortcode,
          })
          .from(productCategory)
          .where(
            and(
              inArray(productCategory.id, categoryIds),
              notDeleted(productCategory),
            ),
          )
      : Promise.resolve([]),
    ownerIds.length
      ? getDb(db)
          .select({ id: ledgerParty.id, shortcode: ledgerParty.shortcode })
          .from(ledgerParty)
          .where(
            and(inArray(ledgerParty.id, ownerIds), notDeleted(ledgerParty)),
          )
      : Promise.resolve([]),
  ]);
  const categoryById = new Map(
    categories.map((row) => [
      row.id,
      parseShortcodeFor("productCategory", row.shortcode),
    ]),
  );
  const ownerById = new Map(
    owners.map((row) => [
      row.id,
      parseShortcodeFor("ledgerParty", row.shortcode),
    ]),
  );
  const categoryCodeOf = (row: ProposalRow) =>
    row.productCreateCategoryId
      ? (categoryById.get(row.productCreateCategoryId) ?? null)
      : null;
  return {
    brandName: (row: ProposalRow) =>
      row.productCreateBrandId
        ? (brandById.get(row.productCreateBrandId)?.name ?? null)
        : null,
    /**
     * Every fact a row states, for comparison with a later save; null is an
     * explicit clear. A deleted Brand reads as absent here instead of refusing
     * the save that replaces it.
     */
    facts: (row: ProposalRow, observed: boolean): PhotoProductChanges => {
      const stated = row.productCreate ?? row.review?.productChanges ?? {};
      const brandId = row.productCreateBrandId
        ? brandById.get(row.productCreateBrandId)?.code
        : null;
      const categoryId = categoryCodeOf(row);
      return {
        ...(observed ? row.review?.observedIdentity : {}),
        ...stated,
        ...("brandId" in stated || brandId ? { brandId } : {}),
        ...("categoryId" in stated || categoryId ? { categoryId } : {}),
      };
    },
    create: (row: ProposalRow) => ({
      ...storedCreate.parse(row.productCreate),
      brandId: brandCodeOf(row),
      categoryId: categoryCodeOf(row),
    }),
    review: (row: ProposalRow) => {
      if (!row.review) return undefined;
      const changes = row.review.productChanges;
      return {
        ...row.review,
        productChanges: changes
          ? {
              ...changes,
              ...("brandId" in changes ? { brandId: brandCodeOf(row) } : {}),
              ...("categoryId" in changes
                ? { categoryId: categoryCodeOf(row) }
                : {}),
            }
          : changes,
      };
    },
    ownerPartyId: (row: ProposalRow) =>
      row.inventoryOwnerPartyId
        ? ownerById.get(row.inventoryOwnerPartyId)
        : storedInventory.safeParse(row.inventory).data?.household
          ? null
          : undefined,
  };
}

/** The identity approval would save: the draft, or the Product with its staged changes. */
function comparisonIdentityFields(
  row: ProposalRow,
  selected: Awaited<ReturnType<typeof productSummaries>>[number] | undefined,
  identifiers: string[],
  stagedBrandName: string | null,
) {
  const draft = row.productKind === "create" ? row.productCreate : null;
  const changes = row.review?.productChanges;
  const saved = <K extends "model" | "size" | "sizeSystem" | "color">(
    field: K,
  ) => {
    if (draft) return draft[field];
    return changes?.[field] === undefined ? selected?.[field] : changes[field];
  };
  return {
    name: draft?.name ?? changes?.name ?? selected?.name ?? "",
    brandName:
      draft || changes?.brandCreate || changes?.brandId !== undefined
        ? ((draft ?? changes)?.brandCreate?.name ?? stagedBrandName)
        : selected?.brandName,
    model: saved("model"),
    size: saved("size"),
    sizeSystem: saved("sizeSystem"),
    color: saved("color"),
    identifiers: [
      ...identifiers,
      ...((draft ?? changes)?.externalIds ?? []).map((id) => id.externalId),
    ],
  };
}

async function toViews(
  db: Database,
  rows: ProposalRow[],
  imagesById: Map<ImageId, RunImage>,
  runStatus: string,
  processing: readonly Pick<
    PhotoRunImage,
    "id" | "recognizedText" | "descriptionEvidence"
  >[],
): Promise<PhotoGroupProposal[]> {
  if (!rows.length) return [];
  const productIds = [
    ...new Set(rows.flatMap((row) => (row.productId ? [row.productId] : []))),
  ];
  const conflictCodes = [
    ...new Set(rows.flatMap((row) => row.conflictProductIds ?? [])),
  ];
  const locationIds = [
    ...new Set(
      rows.flatMap((row) =>
        row.inventoryLocationId ? [row.inventoryLocationId] : [],
      ),
    ),
  ];
  // Pair queries two at a time to match the two-socket Worker request DB pool.
  const [chosen, conflicts] = await Promise.all([
    productSummaries(db, { ids: productIds }),
    productSummaries(db, { shortcodes: conflictCodes }),
  ]);
  const [locations, linked] = await Promise.all([
    locationIds.length
      ? getDb(db)
          .select({
            id: location.id,
            shortcode: location.shortcode,
            name: location.name,
          })
          .from(location)
          .where(and(inArray(location.id, locationIds), notDeleted(location)))
      : Promise.resolve([]),
    linkedCodes(db, rows),
  ]);
  const summaryById = new Map(chosen.map((entry) => [entry.uuid, entry]));
  const summaryByCode = new Map(conflicts.map((entry) => [entry.id, entry]));
  const [identifiers, ancestorsById] = await Promise.all([
    productIds.length
      ? getDb(db)
          .select({
            id: entityExternalId.entityId,
            value: entityExternalId.externalId,
          })
          .from(entityExternalId)
          .where(
            and(
              eq(entityExternalId.entityKind, "product"),
              inArray(entityExternalId.entityId, productIds),
              notDeleted(entityExternalId),
            ),
          )
      : Promise.resolve([]),
    loadLocationAncestors(
      db,
      locations.map((entry) => entry.id),
    ),
  ]);
  // A leaf name alone ("Closet") is ambiguous between rooms; the reviewer
  // sees the same breadcrumb the Location picker lists.
  const locationById = new Map(
    locations.map((entry) => [
      entry.id,
      {
        ...entry,
        name: [
          ...(ancestorsById.get(entry.id) ?? []).map((rung) => rung.name),
          entry.name,
        ].join(" › "),
      },
    ]),
  );
  const stock = await loadCountedStock(db, [
    ...new Set(
      rows.flatMap((row) =>
        row.state === "proposed" && row.inventory && row.productId
          ? [row.productId]
          : [],
      ),
    ),
  ]);
  const photoById = new Map(processing.map((photo) => [photo.id, photo]));
  const identifiersByProduct = new Map<string, string[]>();
  for (const { id, value } of identifiers) {
    const entries = identifiersByProduct.get(id) ?? [];
    entries.push(value);
    identifiersByProduct.set(id, entries);
  }
  const strip = (
    entry: (typeof chosen)[number] | undefined,
  ): PhotoGroupProposalProductSummary | null =>
    entry ? { id: entry.id, name: entry.name, coverUrl: entry.coverUrl } : null;
  const brands = await photoBrandEvidence(
    db,
    processing,
    new Set(
      rows.flatMap((row) =>
        row.images.flatMap((image) =>
          image.purpose === "label"
            ? [imagesById.get(image.imageId)?.shortcode ?? ""]
            : [],
        ),
      ),
    ),
  );
  return rows.map((storedRow) => {
    const row = {
      ...storedRow,
      review:
        normalizeReview(
          storedRow.review ? photoGroupReview.parse(storedRow.review) : null,
        ) ?? null,
    };
    const roster = liveRoster(row, imagesById);
    // Preview older skip-only proposals exactly as approval will apply them.
    if (row.state === "proposed" && !roster.images.length) {
      row.inventory = null;
      if (row.review) row.review.stockIntent = "evidence";
    }
    const productSummary = row.productId
      ? strip(summaryById.get(row.productId))
      : null;
    const inventory = row.inventory
      ? storedInventory.parse(row.inventory)
      : null;
    const place = row.inventoryLocationId
      ? locationById.get(row.inventoryLocationId)
      : undefined;
    const identity = comparisonIdentityFields(
      row,
      row.productId ? summaryById.get(row.productId) : undefined,
      row.productId ? (identifiersByProduct.get(row.productId) ?? []) : [],
      linked.brandName(row),
    );
    const conflict =
      row.state === "proposed"
        ? photoSizeConflict(
            identity,
            roster.images.flatMap(({ purpose }, index) => {
              const photo = photoById.get(roster.imageCodes[index]!);
              return photo ? [{ purpose, text: printedPhotoText(photo) }] : [];
            }),
          )
        : null;
    const sizeConflict =
      conflict &&
      !sizeConflictSettled(conflict, row.groupKey, row.review?.resolvedConcerns)
        ? conflict
        : null;
    return {
      groupKey: row.groupKey,
      sizeConflict,
      brandEvidence: brands.flatMap((entry) => {
        const imageIds = entry.imageIds.filter((id) =>
          roster.imageCodes.includes(id),
        );
        return imageIds.length
          ? [
              {
                ...entry,
                imageIds,
                prefillImageIds: entry.prefillImageIds?.filter((id) =>
                  roster.imageCodes.includes(id),
                ),
              },
            ]
          : [];
      }),
      crossCheck: photoFieldCrossCheck(
        identity,
        roster.imageCodes.flatMap(
          (id) => photoById.get(id)?.recognizedText ?? [],
        ),
      ),
      ...photoGroupSteps({
        state: row.state,
        runStatus,
        kind: row.productKind,
        productName:
          row.productKind === "create"
            ? (row.productCreate?.name ?? null)
            : (productSummary?.name ?? null),
        productMissing: row.productKind === "existing" && !productSummary,
        imageCount: roster.images.length,
        skipCount: roster.skip.length,
        concern: row.review?.unresolvedReason ?? null,
        sizeConflict,
        labelOnly:
          roster.images.length > 0 &&
          roster.images.every((entry) => entry.purpose === "label"),
        stockBlock:
          inventory && place && row.productId
            ? photoStockBlock(
                {
                  ...inventory,
                  locationId: place.id,
                  owner:
                    inventory.ownershipMode !== undefined ||
                    linked.ownerPartyId(row) !== undefined
                      ? {
                          ownershipMode: inventory.ownershipMode ?? "explicit",
                          ownerLedgerPartyId: row.inventoryOwnerPartyId,
                        }
                      : null,
                },
                stock.get(row.productId) ?? [],
              )
            : null,
        stockIntent:
          row.review?.stockIntent ?? (inventory ? "receive" : "evidence"),
        inventoryMissing: !inventory || !place,
        destination:
          inventory && place
            ? {
                locationName: place.name,
                quantity: inventory.quantity,
                mode: inventory.mode,
              }
            : null,
        descriptionBlocked: roster.images.some(({ imageId }) =>
          photoReviewDescriptionBlocked(imagesById.get(imageId)!),
        ),
      }),
      review: linked.review(row),
      state: row.state,
      images: roster.images.map((entry, index) => ({
        id: roster.imageCodes[index]!,
        purpose: entry.purpose,
      })),
      skip: roster.skip.map((entry, index) => ({
        id: roster.skipCodes[index]!,
        reason: entry.reason,
      })),
      product:
        row.productKind === "existing"
          ? {
              kind: "existing" as const,
              existing: productSummary,
            }
          : {
              kind: "create" as const,
              create: linked.create(row),
            },
      committedProduct: row.state === "committed" ? productSummary : null,
      committedInventoryId:
        row.state === "committed"
          ? (() => {
              const stored = row.images.flatMap((entry) => {
                const parsed = z
                  .object({ groupKey: z.string(), inventoryId: z.string() })
                  .safeParse(imagesById.get(entry.imageId)?.diff);
                if (!parsed.success || parsed.data.groupKey !== row.groupKey)
                  return [];
                return [
                  parseShortcodeFor("inventory", parsed.data.inventoryId),
                ];
              });
              return stored[0] ?? null;
            })()
          : null,
      inventory: inventory
        ? {
            locationId: place
              ? parseShortcodeFor("location", place.shortcode)
              : null,
            locationName: place?.name ?? null,
            ownershipMode: inventory.ownershipMode,
            ownerPartyId: linked.ownerPartyId(row),
            quantity: inventory.quantity,
            mode: inventory.mode,
            existingEntryId: inventory.existingEntryId,
            anotherCopy: inventory.anotherCopy,
          }
        : null,
      evidence: row.evidence,
      origin: row.origin ?? null,
      conflict: row.conflictProductIds?.length
        ? row.conflictProductIds.flatMap((conflictCode) => {
            const entry = summaryByCode.get(
              parseShortcodeFor("product", conflictCode),
            );
            return entry ? [strip(entry)!] : [];
          })
        : null,
      lastError: row.lastError,
      missingImageCount: roster.missing,
      committedAt: row.committedAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

function loadPhotoProposalRoster(db: Database, run: LoadedRun) {
  return Promise.all([loadRunImages(db, run.id), loadProposalRows(db, run.id)]);
}

function unassignedPhotoIds(
  run: LoadedRun,
  roster: PhotoRunImageRoster,
  proposals: ProposalRow[],
) {
  const assigned = new Set(
    proposals
      .filter((row) => row.state === "proposed")
      .flatMap((row) => [...row.images, ...row.skip].map((e) => e.imageId)),
  );
  return roster.ordered
    .filter(
      (entry) =>
        (entry.state === "pending" ||
          (run.status === "needs_review" && entry.state === "unresolved")) &&
        !assigned.has(entry.imageId),
    )
    .map((entry) => entry.shortcode);
}

async function loadPhotoRunReview(db: Database, run: LoadedRun) {
  const [roster, proposals] = await loadPhotoProposalRoster(db, run);
  const images = await loadPhotoRunImages(db, roster.ordered);
  const review = photoGroupProposalList.parse({
    runId: run.shortcode,
    runStatus: run.status,
    proposals: await toViews(db, proposals, roster.byId, run.status, images),
    unassignedImageIds: unassignedPhotoIds(run, roster, proposals),
  });
  return {
    run,
    roster,
    proposals,
    images,
    review,
    defaults: run.input?.defaults ?? null,
  };
}

type PhotoProposalReadOptions = Pick<
  z.input<typeof listPhotoGroupProposalsInput>,
  "groupKeys" | "cursor" | "pageSize"
>;

async function buildList(
  db: Database,
  run: LoadedRun,
  { groupKeys, cursor, pageSize }: PhotoProposalReadOptions = {},
) {
  const [roster, proposals] = await loadPhotoProposalRoster(db, run);
  let rows = proposals;
  let nextCursor: number | null | undefined;
  if (groupKeys) {
    const byKey = new Map(proposals.map((row) => [row.groupKey, row]));
    rows = [...new Set(groupKeys)].flatMap((key) => byKey.get(key) ?? []);
  } else if (cursor !== undefined || pageSize !== undefined) {
    const start = cursor ?? 0;
    const end = start + (pageSize ?? 50);
    rows = proposals.slice(start, end);
    nextCursor = end < proposals.length ? end : null;
  }
  const imageIds = new Set(
    rows.flatMap((row) => row.images.map(({ imageId }) => imageId)),
  );
  const evidence = await loadPhotoRunContextImages(
    db,
    roster.ordered.filter(({ imageId }) => imageIds.has(imageId)),
    { withImageUrls: false },
  );
  return photoGroupProposalList.parse({
    runId: run.shortcode,
    runStatus: run.status,
    proposals: await toViews(db, rows, roster.byId, run.status, evidence),
    unassignedImageIds: unassignedPhotoIds(run, roster, proposals),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  });
}

export async function listPhotoGroupProposals(
  db: Database,
  runShortcode: string,
  options?: PhotoProposalReadOptions,
): Promise<PhotoGroupProposalList> {
  return buildList(db, await loadRun(db, runShortcode, "proposals"), options);
}

export type PhotoRunContextImageRow = Pick<
  PhotoRunImage,
  | "id"
  | "position"
  | "capturedAt"
  | "capturedAtOffsetMinutes"
  | "targetState"
  | "describe"
  | "description"
  | "descriptionEvidence"
  | "recognizedText"
> & {
  originalUrl: string | null;
  cutoutUrl: string | null;
};

/**
 * Bounded context-page hydration: loads only OCR + cloud descriptions (and
 * representations only when `withImageUrls` is requested) for the sliced rows,
 * skipping identification lookups, job timing receipts, and unpaged images.
 */
async function loadPhotoRunContextImages(
  db: Database,
  rows: readonly RunImage[],
  { withImageUrls }: { withImageUrls: boolean },
): Promise<PhotoRunContextImageRow[]> {
  const liveRows = rows.filter((row) => row.imageDeletedAt === null);
  if (!liveRows.length) return [];
  const shortcodes = liveRows.map((row) => row.shortcode);
  const { recognizedTextByImage, descriptionEvidence } =
    await loadImageTextEvidence(db, shortcodes);
  const representations = withImageUrls
    ? await loadImageRepresentations(db, shortcodes)
    : null;
  return liveRows.flatMap((row) => {
    const rendition = representations?.get(row.shortcode);
    if (withImageUrls && !rendition) return [];
    const selectedDescription =
      descriptionEvidence.get(row.shortcode) ??
      selectImageDescriptionEvidence([], null, null);
    return [
      {
        id: parseShortcodeFor("image", row.shortcode),
        position: row.position,
        capturedAt: row.capturedAt?.toISOString() ?? null,
        capturedAtOffsetMinutes: row.capturedAtOffsetMinutes,
        targetState: photoRunImageState.parse(row.state),
        describe: row.cloudDescribe,
        description: selectedDescription.description,
        descriptionEvidence: selectedDescription,
        recognizedText: recognizedTextByImage.get(row.shortcode) ?? null,
        originalUrl: rendition?.original ?? null,
        cutoutUrl: rendition?.transparent ?? null,
      },
    ];
  });
}

function assertPhotoContextRun(run: LoadedRun) {
  if (!run.ledgerPartyId)
    throw createAppError(
      "RUN_CONTROL_UNSUPPORTED",
      "Photo-inventory run owner is unavailable",
    );
  return { ledgerPartyId: run.ledgerPartyId, notes: run.notes };
}

/** One bounded page of a photo-inventory run's photos, hydrated after slicing. */
export async function listPhotoRunContextPage(
  db: Database,
  publicId: string,
  options: { cursor: number; limit: number; withImageUrls: boolean },
) {
  const run = await loadRun(db, publicId, "run_context");
  const owner = assertPhotoContextRun(run);
  const roster = await loadRunImages(db, run.id);
  const live = roster.ordered.filter((row) => row.imageDeletedAt === null);
  let scan = options.cursor;
  let dropped = 0;
  const images: PhotoRunContextImageRow[] = [];
  while (images.length < options.limit && scan < live.length) {
    const batch = live.slice(scan, scan + (options.limit - images.length));
    scan += batch.length;
    const hydrated = await loadPhotoRunContextImages(db, batch, {
      withImageUrls: options.withImageUrls,
    });
    dropped += batch.length - hydrated.length;
    images.push(...hydrated);
  }
  return {
    ...owner,
    defaults: run.input?.defaults ?? null,
    totalImages: Math.max(0, live.length - dropped),
    totalAvailable: Math.max(0, live.length - dropped),
    images,
  };
}

/** One bounded page of uncovered photos plus the mutable boundary, hydrated after slicing. */
export async function readRemainingPhotoRunContextPage(
  db: Database,
  publicId: string,
  options: { cursor: number; limit: number; withImageUrls: boolean },
): Promise<{
  ledgerPartyId: NonNullable<LoadedRun["ledgerPartyId"]>;
  notes: string | null;
  images: PhotoRunContextImageRow[];
  totalImages: number;
  totalAvailable: number;
  defaults: PhotoRunDefaults | null;
  boundaryGroup: PhotoGroupProposal | null;
}> {
  return withTransactionDatabase(db, async (txDb) => {
    const run = await loadRun(txDb, publicId, "run_context");
    const owner = assertPhotoContextRun(run);
    const [locked] = await getDb(txDb)
      .select({ input: runTable.input, status: runTable.status })
      .from(runTable)
      .where(and(eq(runTable.id, run.id), notDeleted(runTable)))
      .for("update");
    if (!locked) throw new PhotoRunNotFoundError(run.shortcode);
    run.input = storedPhotoRunInput.parse(locked.input);
    run.status = runStatus.parse(locked.status);
    const [roster, rows] = await Promise.all([
      loadRunImages(txDb, run.id),
      loadProposalRows(txDb, run.id),
    ]);
    const assigned = new Set(
      rows.flatMap((row) =>
        [...row.images, ...row.skip].map((entry) => entry.imageId),
      ),
    );
    const pendingRows = roster.ordered.filter(
      (entry) =>
        entry.imageDeletedAt === null &&
        (entry.state === "pending" ||
          (run.status === "needs_review" && entry.state === "unresolved")) &&
        !assigned.has(entry.imageId),
    );
    const pageRows = pendingRows.slice(
      options.cursor,
      options.cursor + options.limit,
    );
    const boundary = rows.find(
      (row) =>
        row.groupKey === run.input?.groupingBoundaryGroupKey &&
        row.state === "proposed" &&
        (row.origin === "coordinator" || row.origin === "external_agent"),
    );
    const boundaryRowIds = boundary
      ? new Set(
          [...boundary.images, ...boundary.skip].map((entry) => entry.imageId),
        )
      : null;
    const boundaryRows = boundaryRowIds
      ? [...boundaryRowIds].flatMap((id) => {
          const entry = roster.byId.get(id);
          return entry ? [entry] : [];
        })
      : [];
    const seen = new Set<string>();
    const hydrateRows = [...pageRows, ...boundaryRows].filter((entry) => {
      if (seen.has(entry.imageId)) return false;
      seen.add(entry.imageId);
      return true;
    });
    const hydrated = await loadPhotoRunContextImages(txDb, hydrateRows, {
      withImageUrls: options.withImageUrls,
    });
    const hydratedByCode = new Map(hydrated.map((entry) => [entry.id, entry]));
    const pageImages = pageRows.flatMap((row) => {
      const entry = hydratedByCode.get(
        parseShortcodeFor("image", row.shortcode),
      );
      return entry ? [entry] : [];
    });
    const boundaryImages = boundaryRows.flatMap((row) => {
      const entry = hydratedByCode.get(
        parseShortcodeFor("image", row.shortcode),
      );
      return entry ? [entry] : [];
    });
    let scan = options.cursor + pageRows.length;
    let dropped = pageRows.length - pageImages.length;
    while (
      options.withImageUrls &&
      pageImages.length < options.limit &&
      scan < pendingRows.length
    ) {
      const batch = pendingRows.slice(
        scan,
        scan + (options.limit - pageImages.length),
      );
      scan += batch.length;
      const extra = await loadPhotoRunContextImages(txDb, batch, {
        withImageUrls: true,
      });
      dropped += batch.length - extra.length;
      pageImages.push(...extra);
    }
    return {
      ...owner,
      images: pageImages,
      totalImages: roster.ordered.length,
      totalAvailable: Math.max(0, pendingRows.length - dropped),
      defaults: run.input?.defaults ?? null,
      boundaryGroup: boundary
        ? ((
            await toViews(
              txDb,
              [boundary],
              roster.byId,
              run.status,
              boundaryImages,
            )
          )[0] ?? null)
        : null,
    };
  });
}

/** A page and its mutable boundary share the proposal writer's Run lock. */
export async function readRemainingPhotoRunContext(
  db: Database,
  publicId: string,
): Promise<{
  images: PhotoRunImage[];
  totalImages: number;
  defaults: PhotoRunDefaults | null;
  boundaryGroup: PhotoGroupProposal | null;
}> {
  return withTransactionDatabase(db, async (txDb) => {
    const run = await loadRun(txDb, publicId);
    const [locked] = await getDb(txDb)
      .select({ input: runTable.input, status: runTable.status })
      .from(runTable)
      .where(and(eq(runTable.id, run.id), notDeleted(runTable)))
      .for("update");
    if (!locked) throw new PhotoRunNotFoundError(run.shortcode);
    run.input = storedPhotoRunInput.parse(locked.input);
    run.status = runStatus.parse(locked.status);
    const [images, rows] = await Promise.all([
      loadRunImages(txDb, run.id),
      loadProposalRows(txDb, run.id),
    ]);
    const processing = await loadPhotoRunImages(txDb, images.ordered);
    const assigned = new Set(
      rows.flatMap((row) =>
        [...row.images, ...row.skip].map((entry) => entry.imageId),
      ),
    );
    const pending = new Set(
      images.ordered
        .filter(
          (entry) =>
            (entry.state === "pending" ||
              (run.status === "needs_review" &&
                entry.state === "unresolved")) &&
            !assigned.has(entry.imageId),
        )
        .map((entry) => entry.shortcode),
    );
    // Member edits and settlement close the boundary. Their photos remain
    // assigned, so a resumed coordinator cannot reconsider that decision.
    const boundary = rows.find(
      (row) =>
        row.groupKey === run.input?.groupingBoundaryGroupKey &&
        row.state === "proposed" &&
        (row.origin === "coordinator" || row.origin === "external_agent"),
    );
    return {
      images: processing.filter((entry) => pending.has(entry.id)),
      totalImages: images.ordered.length,
      defaults: run.input?.defaults ?? null,
      boundaryGroup: boundary
        ? ((
            await toViews(txDb, [boundary], images.byId, run.status, processing)
          )[0] ?? null)
        : null,
    };
  });
}

/** A batch destination fills missing receive decisions; member exceptions stay intact. */
export async function setPhotoRunDefaults(
  db: Database,
  publicId: string,
  defaults: PhotoRunDefaults,
) {
  return withTransactionDatabase(db, async (txDb) => {
    const run = await loadRun(txDb, publicId);
    const [locked] = await getDb(txDb)
      .select({ input: runTable.input, status: runTable.status })
      .from(runTable)
      .where(eq(runTable.id, run.id))
      .for("update");
    if (!locked || !["running", "needs_review"].includes(locked.status))
      throw new Error("This photo run is no longer open for review");
    const locationId = defaults.locationId
      ? await resolveOrThrow(txDb, "location", defaults.locationId)
      : null;
    const input = storedPhotoRunInput.parse(locked?.input ?? null) ?? {
      kind: "photo_inventory" as const,
      processor: null,
      batches: [],
    };
    await getDb(txDb)
      .update(runTable)
      .set({ input: { ...input, defaults }, updatedAt: new Date() })
      .where(eq(runTable.id, run.id));
    if (locationId) {
      const rows = await loadProposalRows(txDb, run.id);
      for (const row of rows) {
        // An explicit evidence-only choice or destination is never overwritten.
        if (
          row.state !== "proposed" ||
          row.images.length === 0 ||
          row.inventory ||
          row.review?.stockIntent !== "receive"
        )
          continue;
        await getDb(txDb)
          .update(photoGroupProposal)
          .set({
            inventoryLocationId: locationId,
            inventory: { quantity: 1, mode: "create" },
            review: { ...row.review, memberFields: carriedMemberFields(row) },
            origin: "member",
            updatedAt: new Date(),
          })
          .where(eq(photoGroupProposal.id, row.id));
      }
    }
    await recordChange(txDb, { kind: "source", categories: ["run"] });
  });
}

/** Review and lifecycle use the same current image evidence within one read. */
export async function readPhotoRunReview(db: Database, runShortcode: string) {
  return loadPhotoRunReview(db, await loadRun(db, runShortcode));
}

type ResolvedGroup = {
  group: PhotoGroupProposalGroup;
  images: { imageId: ImageId; purpose: ProductImagePurpose }[];
  skip: { imageId: ImageId; reason: string }[];
  productId: ProductId | null;
  locationId: LocationId | null;
  brandId: import("@cubby/schemas/identifiers").VendorId | null;
  categoryId: ProductCategoryId | null;
  ownerPartyId: LedgerPartyId | null;
};

/** Resolve one group's codes against targets still available for human review. */
async function resolveGroup(
  db: Database,
  run: LoadedRun,
  group: PhotoGroupProposalGroup,
  runImages: Map<string, RunImage>,
): Promise<ResolvedGroup> {
  const pendingImage = (code: string) => {
    const entry = runImages.get(code);
    if (!entry)
      throw new Error(
        `Image ${code} is not part of photo-inventory run ${run.shortcode}`,
      );
    if (
      entry.state !== "pending" &&
      !(run.status === "needs_review" && entry.state === "unresolved")
    )
      throw new Error(
        `Image ${code} is already ${entry.state} in run ${run.shortcode}; only reviewable images can be proposed`,
      );
    return entry.imageId;
  };
  const images = group.images.map((entry) => ({
    imageId: pendingImage(entry.id),
    purpose: entry.purpose,
  }));
  const skip = (group.skip ?? []).map((entry) => ({
    imageId: pendingImage(entry.id),
    reason: entry.reason,
  }));
  // Resolve every other code now so a bad reference fails the proposal, not
  // the approval a reviewer clicks later.
  const productId =
    group.product.kind === "existing"
      ? await resolveOrThrow(db, "product", group.product.existingId)
      : null;
  const brandCode =
    group.product.kind === "create"
      ? group.product.create.brandId
      : group.review?.productChanges?.brandId;
  const brandId = brandCode
    ? await resolveOrThrow(db, "vendor", brandCode)
    : null;
  const categoryCode =
    group.product.kind === "create"
      ? group.product.create.categoryId
      : group.review?.productChanges?.categoryId;
  const categoryId = categoryCode
    ? await resolveOrThrow(db, "productCategory", categoryCode)
    : null;
  await assertAssignableProductCategory(db, categoryId);
  assertPhotoGroupReviewIntent(group, "draft");
  const locationId = group.inventory
    ? await resolveOrThrow(db, "location", group.inventory.locationId)
    : null;
  const ownerPartyId = group.inventory?.ownerPartyId
    ? await resolveOrThrow(db, "ledgerParty", group.inventory.ownerPartyId)
    : null;
  return {
    group,
    images,
    skip,
    productId,
    locationId,
    categoryId,
    brandId,
    ownerPartyId,
  };
}

/** Exclusivity is checked against the post-write set of proposed rows. */
function assertOneGroupPerImage(
  existing: readonly ProposalRow[],
  resolved: readonly ResolvedGroup[],
  replacedKeys: ReadonlySet<string>,
  imagesById: Map<ImageId, RunImage>,
) {
  const owner = new Map<ImageId, string>();
  const claim = (imageId: ImageId, groupKey: string) => {
    const previous = owner.get(imageId);
    if (previous !== undefined) {
      const code = imagesById.get(imageId)?.shortcode ?? imageId;
      throw new Error(
        `Image ${code} appears in both group ${previous} and group ${groupKey}; each image belongs to exactly one group`,
      );
    }
    owner.set(imageId, groupKey);
  };
  for (const row of existing) {
    if (row.state !== "proposed" || replacedKeys.has(row.groupKey)) continue;
    for (const entry of [...row.images, ...row.skip])
      claim(entry.imageId, row.groupKey);
  }
  for (const entry of resolved) {
    for (const item of [...entry.images, ...entry.skip])
      claim(item.imageId, entry.group.groupKey);
  }
}

async function upsertProposal(
  txDb: Database,
  runId: RunId,
  entry: ResolvedGroup,
  origin: PhotoGroupProposalOrigin | null,
) {
  const { group } = entry;
  if (group.product.kind === "existing" && group.review) {
    const [previous] = await getDb(txDb)
      .select()
      .from(photoGroupProposal)
      .where(
        and(
          eq(photoGroupProposal.runId, runId),
          eq(photoGroupProposal.groupKey, group.groupKey),
        ),
      );
    await stageExistingProductReview(txDb, {
      runId,
      groupKey: group.groupKey,
      productCode: group.product.existingId,
      review: group.review,
      imageCodes: group.images.map((image) => image.id),
      retained:
        previous?.productId === entry.productId ? previous.review : null,
      origin,
    });
  }
  const values = {
    images: entry.images,
    skip: entry.skip,
    productKind: group.product.kind,
    productId: entry.productId,
    // Category and owner are FK columns, not codes in the JSON, so a merge
    // or delete before approval is followed rather than breaking it.
    productCreate:
      group.product.kind === "create"
        ? { ...group.product.create, categoryId: undefined, brandId: undefined }
        : null,
    productCreateCategoryId: entry.categoryId,
    productCreateBrandId: entry.brandId,
    inventoryLocationId: entry.locationId,
    inventory: group.inventory
      ? {
          quantity: group.inventory.quantity,
          ownershipMode: group.inventory.ownershipMode,
          mode: group.inventory.mode,
          existingEntryId: group.inventory.existingEntryId,
          anotherCopy: group.inventory.anotherCopy,
          household:
            group.inventory.ownerPartyId === null ? (true as const) : undefined,
        }
      : null,
    inventoryOwnerPartyId: entry.ownerPartyId,
    review: group.review ? storedPhotoGroupReview(group.review) : null,
    evidence: group.evidence ?? null,
    origin,
    conflictProductIds: null,
    lastError: null,
    updatedAt: new Date(),
  };
  await getDb(txDb)
    .insert(photoGroupProposal)
    .values({ runId, groupKey: group.groupKey, ...values })
    .onConflictDoUpdate({
      target: [photoGroupProposal.runId, photoGroupProposal.groupKey],
      set: values,
      // Belt and braces for the frozen filter: never rewrite history.
      setWhere: eq(photoGroupProposal.state, "proposed"),
    });
}

async function recordPhotoBrandRejection(
  txDb: Database,
  run: LoadedRun,
  entry: ResolvedGroup,
  previous: ProposalRow | undefined,
  origin: PhotoGroupProposalOrigin | null,
  actor: ActorContext | undefined,
  brandEvidence: NonNullable<PhotoGroupProposal["brandEvidence"]>,
) {
  if (
    origin === "member" &&
    actor &&
    entry.group.review?.rejectedBrandNames?.length
  ) {
    const newlyRejected = entry.group.review.rejectedBrandNames.filter(
      (name) =>
        !previous?.review?.rejectedBrandNames?.some(
          (old) => brandNameKey(old) === brandNameKey(name),
        ),
    );
    const imageIds = new Set(entry.group.images.map((image) => image.id));
    const rejectedVendors = new Set(
      brandEvidence
        .filter(
          (evidence) =>
            evidence.imageIds.some((id) => imageIds.has(id)) &&
            newlyRejected.some(
              (name) => brandNameKey(name) === brandNameKey(evidence.name),
            ),
        )
        .flatMap((evidence) => evidence.matches.map((match) => match.id)),
    );
    const changes = entry.group.review.productChanges;
    if (changes?.brandId && rejectedVendors.has(changes.brandId)) {
      delete changes.brandId;
      entry.brandId = null;
    }
    if (rejectedVendors.size) {
      for (const suggestion of previous?.review?.fieldSuggestions ?? []) {
        if (
          suggestion.field !== "brandId" ||
          typeof suggestion.value !== "string" ||
          ![...rejectedVendors].some((id) => id === suggestion.value)
        )
          continue;
        if (entry.productId) {
          const vendorId = await resolveOrThrow(
            txDb,
            "vendor",
            suggestion.value,
          );
          await appendDecisions(txDb, actor, [
            {
              channel: "veto",
              kind: "veto",
              subject: `product:${entry.productId}`,
              field: "brandId",
              value: vendorId,
              proposalHash: `photo-brand-rejection:${run.id}:${entry.group.groupKey}:${suggestion.id}`,
            },
          ]);
        }
      }
    }
  }
}

function writablePhotoGroups(
  input: z.output<typeof proposePhotoGroupsInput>,
  existing: ProposalRow[],
  frozen: string[],
  origin: PhotoGroupProposalOrigin | null,
  runImages: Awaited<ReturnType<typeof loadRunImages>>,
) {
  const isAgent = origin === "coordinator" || origin === "external_agent";
  const protectedRows = isAgent
    ? existing.filter(
        (row) => row.state === "proposed" && row.origin === "member",
      )
    : [];
  const protectedImageIds = new Set(
    protectedRows.flatMap((row) =>
      [...row.images, ...row.skip].map((entry) => entry.imageId),
    ),
  );
  const writable = input.groups.filter(
    (group) => !frozen.includes(group.groupKey),
  );
  for (const group of writable) {
    if (
      protectedRows.some((row) => row.groupKey === group.groupKey) ||
      [...group.images, ...(group.skip ?? [])].some((entry) => {
        const id = runImages.byCode.get(entry.id)?.imageId;
        return id !== undefined && protectedImageIds.has(id);
      })
    )
      throw new Error(
        `Photo group ${group.groupKey} conflicts with a member-reviewed group; reload and leave its images unchanged`,
      );
  }
  if (
    isAgent &&
    input.removeGroupKeys?.some((key) =>
      protectedRows.some((row) => row.groupKey === key),
    )
  )
    throw new Error("An agent cannot remove a member-reviewed photo group");
  return writable;
}

async function prefillPhotoGroupBrand(
  db: Database,
  group: PhotoGroupProposalGroup,
  evidence: NonNullable<PhotoGroupProposal["brandEvidence"]>,
) {
  const selection =
    group.product.kind === "create"
      ? group.product.create
      : group.review?.productChanges;
  if (selection?.brandId !== undefined || selection?.brandCreate) return;
  const roster = new Set(group.images.map((image) => image.id));
  const candidates = evidence.filter(
    (entry) =>
      entry.prefillImageIds?.some((id) => roster.has(id)) &&
      !group.review?.rejectedBrandNames?.some(
        (name) => brandNameKey(name) === brandNameKey(entry.name),
      ),
  );
  const ids = [
    ...new Set(
      candidates.flatMap((entry) => entry.matches.map((match) => match.id)),
    ),
  ];
  const brand =
    ids.length === 1 && candidates.every((entry) => entry.matches.length === 1)
      ? ids[0]
      : undefined;
  if (!brand) return;
  if (group.product.kind === "create") {
    group.product.create.brandId = brand;
  } else if (group.review) {
    const id = await resolveOrThrow(db, "product", group.product.existingId);
    const [current] = await getDb(db)
      .select({ brandId: product.brandId })
      .from(product)
      .where(eq(product.id, id));
    if (current?.brandId === (await resolveOrThrow(db, "vendor", brand)))
      return;
    group.review.productChanges = {
      ...group.review.productChanges,
      brandId: brand,
    };
  }
}

/**
 * A member moving a server pre-bound group off its proven Product vetoes that
 * Product for the group's photo lineage (the same Decision shape as
 * `rejectPhotoProductCandidate`), so convergence never re-binds it.
 */
async function releaseProvenMatch(
  txDb: Database,
  run: LoadedRun,
  group: PhotoGroupProposalGroup,
  previous: ProposalRow | undefined,
  lineageImageIds: readonly ImageId[],
  actor: ActorContext | undefined,
) {
  const chosen =
    group.product.kind === "existing" ? group.product.existingId : null;
  const previousProven =
    previous?.state === "proposed" ? previous.review?.provenMatch : null;
  if (previousProven && chosen !== previousProven.productId) {
    const productId =
      previous?.productKind === "existing" && previous.productId
        ? previous.productId
        : await resolveLiveShortcode(txDb, previousProven.productId, "product");
    if (productId && lineageImageIds.length)
      await recordPhotoProductVetoes(txDb, actor ?? systemActor(), {
        runId: run.id,
        imageIds: lineageImageIds,
        productId,
        proposalHash: `photo-proven-release:${run.id}:${group.groupKey}:${previousProven.matchedAt}`,
      });
  }
  if (!group.review) return;
  if (group.review.provenMatch && chosen !== group.review.provenMatch.productId)
    group.review.provenMatch = null;
  if (group.product.kind === "create")
    group.review.observedIdentity = undefined;
}

/** Called inside the proposal transaction while its Run row is locked. */
async function publishPhotoGroupingBoundary(
  db: Database,
  run: LoadedRun,
  groupKey: string | null,
  origin: PhotoGroupProposalOrigin | null,
): Promise<void> {
  if (origin !== "coordinator" && origin !== "external_agent")
    throw new Error("Only an agent can publish a grouping boundary");
  if (groupKey !== null) {
    const boundary = (await loadProposalRows(db, run.id)).find(
      (row) => row.groupKey === groupKey,
    );
    if (
      !boundary ||
      boundary.state !== "proposed" ||
      (boundary.origin !== "coordinator" &&
        boundary.origin !== "external_agent")
    )
      throw new Error(
        "The grouping boundary must name a mutable agent proposal",
      );
  }
  const stored = run.input ?? {
    kind: "photo_inventory" as const,
    processor: null,
    batches: [],
  };
  await getDb(db)
    .update(runTable)
    .set({
      input: {
        ...stored,
        groupingBoundaryGroupKey: groupKey,
      },
      updatedAt: new Date(),
    })
    .where(eq(runTable.id, run.id));
}

function checkMutableGroups(
  existingByKey: Map<string, ProposalRow>,
  boundary: string | null | undefined,
  input: z.output<typeof proposePhotoGroupsInput>,
) {
  const mutable = (key: string) =>
    !existingByKey.has(key) ||
    (key === boundary &&
      existingByKey.get(key)?.state === "proposed" &&
      existingByKey.get(key)?.origin === "coordinator");
  if (
    [
      ...input.groups.map((group) => group.groupKey),
      ...(input.removeGroupKeys ?? []),
      ...(input.boundaryGroupKey ? [input.boundaryGroupKey] : []),
    ].some((key) => !mutable(key))
  )
    throw new Error("The proposal is outside this coordinator's mutable page.");
}

/**
 * Sanitize incoming group review: `provenMatch`, `observedIdentity` and
 * `memberFields` are server-owned so callers cannot forge a Proven badge,
 * spoof the observed draft or shield a stale fact. Member edits inherit the stored server values (and
 * `releaseProvenMatch` clears them + vetoes the Product on move-off).
 */
function buildSanitizedGroupReview(
  run: LoadedRun,
  group: PhotoGroupProposalGroup,
  previous: ProposalRow | undefined,
  predecessors: readonly ProposalRow[],
  lineage: ReadonlySet<ImageShortcode>,
  concerns: readonly string[],
  resolvedConcerns: PhotoGroupReview["resolvedConcerns"],
  origin: PhotoGroupProposalOrigin | null,
): PhotoGroupReview {
  const {
    provenMatch: _incomingProvenMatch,
    observedIdentity: _incomingObservedIdentity,
    memberFields: _incomingMemberFields,
    ...sanitizedIncomingReview
  } = group.review ?? {
    observedName:
      group.product.kind === "create"
        ? group.product.create.name
        : group.groupKey,
    stockIntent: group.inventory
      ? "receive"
      : (run.input?.defaults?.stockIntent ?? "evidence"),
  };
  const serverOwned =
    origin === "member" && previous?.state === "proposed"
      ? {
          provenMatch: previous.review?.provenMatch ?? null,
          observedIdentity: previous.review?.observedIdentity,
        }
      : {
          provenMatch: null,
          observedIdentity: undefined,
        };
  return {
    ...sanitizedIncomingReview,
    ...serverOwned,
    rejectedBrandNames: [
      ...new Set([
        ...predecessors.flatMap((row) => row.review?.rejectedBrandNames ?? []),
        ...(group.review?.rejectedBrandNames ?? []),
      ]),
    ],
    unresolvedReason: concerns.join("\n") || null,
    candidateScopeImageIds: [...lineage],
    resolvedConcerns,
    confirmation: null,
  };
}

type LinkedCodes = Awaited<ReturnType<typeof linkedCodes>>;

/** Recorded member fields; undefined on a member row saved before they were kept. */
const carriedMemberFields = (row: ProposalRow) =>
  row.review?.memberFields ?? (row.origin === "member" ? undefined : []);

function photoFactSource(
  row: ProposalRow,
  linked: LinkedCodes,
  runImages: Awaited<ReturnType<typeof loadRunImages>>,
): PhotoFactSource {
  const facts = linked.facts(row, true);
  return {
    groupKey: row.groupKey,
    facts,
    existing: row.productKind === "existing",
    // Without a record, any fact may be the member's: flag it, never clear it.
    memberFields: new Set(
      carriedMemberFields(row) ?? [
        ...Object.keys(facts),
        ...(facts.externalIds ?? []).map(
          (id) => `externalIds:${id.externalId}`,
        ),
      ],
    ),
    images: new Map(
      row.images.map((entry) => [
        // A deleted photo still counts as evidence that left.
        runImages.byId.get(entry.imageId)?.shortcode ?? entry.imageId,
        entry.purpose,
      ]),
    ),
  };
}

const sameDestination = (
  group: PhotoGroupProposalGroup,
  productId: ProductId | null,
  row: ProposalRow | undefined,
) =>
  row !== undefined &&
  row.productKind === group.product.kind &&
  row.productId === productId;

/**
 * Item photos are read more cautiously than labels, so relabelling one can
 * hide an open size contradiction. Returns it as a concern for the member.
 * Only photos that were labels count, so item graphics never do.
 */
async function conflictLostToRelabel(
  txDb: Database,
  input: {
    group: PhotoGroupProposalGroup;
    productId: ProductId | null;
    sources: readonly PhotoFactSource[];
    photos: ReadonlyMap<string, PhotoEvidenceText>;
  },
): Promise<string | null> {
  const { group, productId } = input;
  const relabelled = new Set(
    group.images
      .filter(
        (image) =>
          image.purpose !== "label" &&
          input.sources.some(
            (source) => source.images.get(image.id) === "label",
          ),
      )
      .map((image) => image.id),
  );
  if (!relabelled.size) return null;
  let identity: SavedSize;
  if (group.product.kind === "create") identity = group.product.create;
  else {
    const [saved] = await getDb(txDb)
      .select({
        name: product.name,
        size: product.size,
        sizeSystem: product.sizeSystem,
      })
      .from(product)
      .where(eq(product.id, productId!));
    const changes = group.review?.productChanges;
    identity = {
      name: changes?.name ?? saved?.name ?? "",
      size: changes?.size === undefined ? saved?.size : changes.size,
      sizeSystem:
        changes?.sizeSystem === undefined
          ? saved?.sizeSystem
          : changes.sizeSystem,
    };
  }
  const conflictWith = (asLabel: ReadonlySet<string>) =>
    photoSizeConflict(
      identity,
      group.images.map((image) => ({
        purpose: asLabel.has(image.id) ? "label" : image.purpose,
        text: input.photos.get(image.id)?.printed ?? "",
      })),
    );
  const before = conflictWith(relabelled);
  // The same conflict still standing on current evidence blocks by itself.
  if (
    !before ||
    before === conflictWith(new Set()) ||
    sizeConflictSettled(before, group.groupKey, group.review?.resolvedConcerns)
  )
    return null;
  const movedPurpose =
    relabelled.size === 1
      ? group.images.find((image) => relabelled.has(image.id))?.purpose
      : null;
  return `${before}; check the photo moved from label to ${movedPurpose ?? "non-label"}`;
}

/** Whether labels that joined the group print a barcode its Product lacks. */
async function joinedBarcodeConflicts(
  txDb: Database,
  productId: ProductId | null,
  facts: PhotoProductChanges,
  joined: readonly string[],
): Promise<boolean> {
  if (!joined.length) return false;
  const saved = productId
    ? (await loadVerifiedIdentifiers(getDb(txDb), [productId])).get(productId)
    : undefined;
  const known = new Set(saved?.gtins.flatMap((id) => normalizeGtin(id) ?? []));
  return (
    (known.size > 0 || Boolean(facts.externalIds?.length)) &&
    joined.some((code) => !known.has(code))
  );
}

type StagedInventory = NonNullable<PhotoGroupProposalGroup["inventory"]>;

/** Drop a stock choice made about the previous Product's entries. */
function stockForNewProduct(
  previous: NonNullable<ProposalRow["inventory"]>,
  next: StagedInventory,
): StagedInventory {
  if (
    previous.existingEntryId &&
    previous.existingEntryId === next.existingEntryId
  )
    return withoutStockChoice(next);
  // Naming a different entry is a new choice, so another copy there stands.
  return previous.anotherCopy && !next.existingEntryId
    ? { ...next, anotherCopy: undefined }
    : next;
}

/**
 * Settle what a regroup leaves true: member edits are recorded first, then
 * facts, match proof and stock choices that the group's photos no longer
 * support are cleared, and anything undecidable becomes a concern.
 */
async function recheckRegroupedPhotos(
  txDb: Database,
  input: {
    group: PhotoGroupProposalGroup;
    own: ProposalRow | undefined;
    predecessors: readonly ProposalRow[];
    removedKeys: ReadonlySet<string>;
    /** Removed groups the member said show this same item. */
    extraViewKeys: ReadonlySet<string>;
    linked: LinkedCodes;
    runImages: Awaited<ReturnType<typeof loadRunImages>>;
    photos: ReadonlyMap<string, PhotoEvidenceText>;
    brands: NonNullable<PhotoGroupProposal["brandEvidence"]>;
    vetoedProductIds: () => Promise<readonly string[]>;
    origin: PhotoGroupProposalOrigin | null;
  },
): Promise<void> {
  const { group, own, linked, runImages, origin } = input;
  const review = group.review!;
  const productId =
    group.product.kind === "existing"
      ? await resolveOrThrow(txDb, "product", group.product.existingId)
      : null;
  const keptProduct = sameDestination(group, productId, own);
  if (group.product.kind === "existing" && review.productChanges)
    review.productChanges = { ...review.productChanges };
  const facts: PhotoProductChanges =
    group.product.kind === "create"
      ? group.product.create
      : (review.productChanges ?? {});
  const sources = input.predecessors.map((row) =>
    photoFactSource(row, linked, runImages),
  );
  const ownSource = sources.find(
    (source) => source.groupKey === group.groupKey,
  );
  let memberFields = new Set(review.memberFields);
  // A row saved before edits were recorded stays that way, so its facts keep
  // being flagged rather than cleared; so does a group split from one.
  const unrecorded =
    origin === "member" &&
    (own ? [own] : input.predecessors).some((row) => !carriedMemberFields(row));
  if (origin === "member") {
    const { edited, carried } = memberFactRecord(
      { facts, existing: group.product.kind === "existing" },
      own &&
        ownSource && {
          ...ownSource,
          facts: linked.facts(own, own.productKind !== group.product.kind),
        },
      sources,
    );
    const choseProduct = own
      ? !keptProduct || own.review?.memberFields?.includes("product")
      : group.product.kind === "existing" &&
        !input.predecessors.some((row) =>
          sameDestination(group, productId, row),
        );
    if (choseProduct) edited.add("product");
    review.memberFields = [...edited, ...carried];
    // What another group's member held is still rechecked against these photos.
    memberFields =
      own && !unrecorded ? new Set(review.memberFields) : new Set(edited);
  }
  const recheck = (target: PhotoProductChanges) =>
    recheckPhotoFacts({
      groupKey: group.groupKey,
      facts: target,
      images: group.images,
      memberFields,
      sources,
      photos: input.photos,
      brands: input.brands,
    });
  const uncertain = recheck(facts);
  if (
    await joinedBarcodeConflicts(
      txDb,
      productId,
      facts,
      joinedBarcodes(ownSource, facts, group.images, input.photos),
    )
  )
    uncertain.push("barcode");
  const concerns: string[] = [];

  const current = new Map(
    group.images.map((image) => [String(image.id), image.purpose]),
  );
  const ownImages = ownSource?.images;
  const rosterChanged =
    ownImages !== undefined &&
    (ownImages.size !== current.size ||
      [...ownImages].some(([id, purpose]) => current.get(id) !== purpose));
  if (review.provenMatch && review.observedIdentity && rosterChanged) {
    review.observedIdentity = { ...review.observedIdentity };
    uncertain.push(...recheck(review.observedIdentity));
    if (
      !(await reproveBoundPhotoGroup(
        txDb,
        group,
        await input.vetoedProductIds(),
      ))
    )
      concerns.push(
        "These photos no longer prove the matched Product; choose it or confirm this is new",
      );
  } else if (
    group.product.kind === "existing" &&
    !memberFields.has("product") &&
    input.predecessors.some(
      (row, index) =>
        sameDestination(group, productId, row) &&
        photoDeparture(sources[index]!.images, current).doubtful,
    )
  )
    concerns.push("A label photo moved; check this is still the right Product");
  if (uncertain.length)
    concerns.unshift(
      `Photos changed; check ${[...new Set(uncertain)].join(", ")}`,
    );

  if (group.inventory) {
    // A stock choice was about the previous Product's entries.
    if (own?.inventory && !sameDestination(group, productId, own))
      group.inventory = stockForNewProduct(own.inventory, group.inventory);
    // Counting copies is the member's decision, not the unattended grouper's.
    if (origin === "coordinator" && group.inventory.anotherCopy)
      group.inventory = { ...group.inventory, anotherCopy: undefined };
    // The merged count looks untouched, so nobody decided about the other one.
    if (
      origin === "member" &&
      own?.inventory?.quantity === group.inventory.quantity &&
      input.predecessors.some(
        (row, index) =>
          input.removedKeys.has(row.groupKey) &&
          !input.extraViewKeys.has(row.groupKey) &&
          row.review?.stockIntent === "receive" &&
          row.inventory &&
          [...sources[index]!.images.keys()].every((id) => current.has(id)),
      )
    )
      concerns.push(
        `Groups merged with a count of ${group.inventory.quantity}; confirm the added photos are extra views, or raise the count for another copy`,
      );
  }
  const dropped = await conflictLostToRelabel(txDb, {
    group,
    productId,
    sources,
    photos: input.photos,
  });
  if (dropped) concerns.push(dropped);

  if (concerns.length)
    review.unresolvedReason = [
      ...new Set([
        ...(review.unresolvedReason?.split("\n") ?? []),
        ...concerns,
      ]),
    ].join("\n");
  if (unrecorded) review.memberFields = undefined;
}

/**
 * A label-only or skip-only group carries no stock change, so its first
 * non-label photo in a receive Run would otherwise be ready to approve with no stock.
 */
function flagStockOnFirstItemPhoto(
  run: LoadedRun,
  group: PhotoGroupProposalGroup,
  previous: ProposalRow | undefined,
): void {
  const review = group.review!;
  const hasDisplayPhoto = (
    images: readonly { purpose: ProductImagePurpose }[],
  ) => images.some((entry) => entry.purpose !== "label");
  if (
    run.input?.defaults?.stockIntent !== "receive" ||
    previous?.state !== "proposed" ||
    hasDisplayPhoto(previous.images) ||
    !hasDisplayPhoto(group.images) ||
    review.stockIntent !== "evidence" ||
    group.inventory
  )
    return;
  review.unresolvedReason = [
    ...new Set([
      ...(review.unresolvedReason?.split("\n") ?? []),
      "This group has an item photo but no stock; set its stock, or confirm no stock change",
    ]),
  ].join("\n");
}

export class PhotoGroupSaveConflictError extends Error {
  constructor(readonly conflicts: PhotoGroupSaveConflict[]) {
    super("Photo group review changed; reload before saving these edits");
    this.name = "PhotoGroupSaveConflictError";
  }
}

/** A reviewer's whole save applies only to the groups exactly as they saw them. */
function assertSaveRevisions(
  existingByKey: ReadonlyMap<string, ProposalRow>,
  touchedKeys: readonly string[],
  expectedRevisions: PhotoGroupRevisions,
) {
  const expected = new Map(
    expectedRevisions.map((entry) => [entry.groupKey, entry.updatedAt]),
  );
  const conflicts: PhotoGroupSaveConflict[] = [];
  for (const key of new Set([...touchedKeys, ...expected.keys()])) {
    const row = existingByKey.get(key);
    const expectedRevision = expected.get(key) ?? null;
    const currentRevision = row?.updatedAt.toISOString() ?? null;
    if (row?.state === "proposed" && currentRevision === expectedRevision)
      continue;
    if (!row && !expectedRevision) continue;
    conflicts.push({
      groupKey: key,
      outcome: !row
        ? "missing"
        : row.state === "proposed"
          ? "stale"
          : "settled",
      expectedRevision,
      currentRevision,
    });
  }
  if (conflicts.length) throw new PhotoGroupSaveConflictError(conflicts);
}

/** Refuse a one-group action whose caller saw another revision. */
function assertSeenRevision(updatedAt: string, expected: string | undefined) {
  if (expected && updatedAt !== expected)
    throw new Error("Photo group review changed; reload and try again");
}

/**
 * An extra-views answer covers only a merge this save performs, between the
 * two groups exactly as the member reviewed them.
 */
function assertExtraViewMerges(
  existingByKey: ReadonlyMap<string, ProposalRow>,
  input: { groups: { groupKey: string }[]; removeGroupKeys?: string[] },
  merges: readonly PhotoExtraViewMerge[],
) {
  const saved = new Set(input.groups.map((group) => group.groupKey));
  const removed = new Set(input.removeGroupKeys);
  for (const { from, into } of merges) {
    if (!removed.has(from.groupKey) || !saved.has(into.groupKey))
      throw new Error(
        `Extra views of ${into.groupKey} must be merged from ${from.groupKey} in the same save`,
      );
    assertSaveRevisions(existingByKey, [], [from, into]);
  }
}

/**
 * Create or replace `proposed` groups by groupKey and drop `removeGroupKeys`,
 * atomically, then re-check that every image sits in at most one live
 * proposed group. Serialized per run by locking the run row.
 */
export async function proposePhotoGroups(
  db: Database,
  _servicesFor: KernelServicesFor,
  rawInput: z.input<typeof proposePhotoGroupsInput>,
  /** Recorded as each written row's last writer; null = not known. */
  origin: PhotoGroupProposalOrigin | null = null,
  /** A coordinator's signed dispatch generation (`_runExecution.generation`). */
  coordinatorGeneration?: string,
  actor?: ActorContext,
  /** The reviewer's last-seen revisions; omitted by agents, which are fenced separately. */
  expectedRevisions?: PhotoGroupRevisions,
  /** Merges the reviewer explicitly answered as extra views of one item. */
  extraViewMerges: readonly PhotoExtraViewMerge[] = [],
): Promise<ProposePhotoGroupsOutput> {
  const input = proposePhotoGroupsInput.parse(rawInput);
  const run = await loadRun(db, input.runId);
  const saved = await withTransactionDatabase(db, async (txDb) => {
    await checkPiWriteScope(txDb);
    // Vendor merge/delete locks the same rows exclusively. Take shared locks
    // in its canonical order before touching proposal rows, through persistence.
    const brandCodes = [
      ...new Set(
        input.groups.flatMap((group) => {
          const code =
            group.product.kind === "create"
              ? group.product.create.brandId
              : group.review?.productChanges?.brandId;
          return code ? [code] : [];
        }),
      ),
    ];
    if (brandCodes.length) {
      const brands = await getDb(txDb)
        .select({ id: vendor.id })
        .from(vendor)
        .where(and(inArray(vendor.shortcode, brandCodes), notDeleted(vendor)))
        .orderBy(vendor.id)
        .for("share");
      if (brands.length !== brandCodes.length)
        throw new Error(
          "A selected photo Brand is no longer available. Reload the proposal before saving.",
        );
    }
    const [locked] = await getDb(txDb)
      .select({
        dispatchEventId: runTable.dispatchEventId,
        input: runTable.input,
        status: runTable.status,
      })
      .from(runTable)
      .where(eq(runTable.id, run.id))
      .for("update");
    run.input = storedPhotoRunInput.parse(locked?.input ?? null);
    // Generation fence: a coordinator writes only for the dispatch generation
    // its delegation was signed with. Admitting a new upload batch replaces
    // that generation, so a superseded coordinator — even one still running
    // after the new generation started — cannot overwrite the regrouped Run.
    if (
      origin === "coordinator" &&
      (!coordinatorGeneration ||
        locked?.dispatchEventId !== coordinatorGeneration)
    )
      throw new Error(
        `Photo run ${run.shortcode} was regrouped or handed off; this coordinator generation is no longer active`,
      );
    // A pause or handoff can commit while this write waits for the lock.
    if (locked) run.status = runStatus.parse(locked.status);
    if (input.takeOverPausedRun)
      await handOffPausedPhotoRun(txDb, run, origin, actor);
    const [runImages, existing] = await Promise.all([
      loadRunImages(txDb, run.id),
      loadProposalRows(txDb, run.id),
    ]);
    const receipts = receiptsByPhotoGroup(runImages.byId);
    for (const row of existing) {
      if (row.state !== "proposed") continue;
      const receipt = await reconcileCommittedProposal(
        txDb,
        run,
        row,
        runImages.byId,
        receipts.get(row.groupKey),
      );
      if (receipt) {
        row.state = "committed";
        row.productId = receipt.productId;
      }
    }
    const existingByKey = new Map(existing.map((row) => [row.groupKey, row]));
    if (expectedRevisions)
      assertSaveRevisions(
        existingByKey,
        [
          ...input.groups.map((group) => group.groupKey),
          ...(input.removeGroupKeys ?? []),
        ],
        expectedRevisions,
      );
    assertExtraViewMerges(existingByKey, input, extraViewMerges);
    if (origin === "coordinator")
      checkMutableGroups(
        existingByKey,
        run.input?.groupingBoundaryGroupKey,
        input,
      );
    const frozen = input.groups
      .map((group) => group.groupKey)
      .filter((key) => {
        const row = existingByKey.get(key);
        return row !== undefined && row.state !== "proposed";
      });
    const writable = writablePhotoGroups(
      input,
      existing,
      frozen,
      origin,
      runImages,
    );
    if (
      run.status !== "running" &&
      run.status !== "needs_review" &&
      writable.length
    )
      throw new Error(
        `Photo-inventory run ${run.shortcode} is not open for review (status: ${run.status})`,
      );
    for (const key of input.removeGroupKeys ?? []) {
      const row = existingByKey.get(key);
      if (!row) throw new Error(`Group ${key} does not exist in this run`);
      if (row.state !== "proposed")
        throw new Error(`Group ${key} is ${row.state} and cannot be removed`);
    }

    const processingForBrands = writable.length
      ? await loadPhotoRunImages(txDb, runImages.ordered)
      : [];
    const brandEvidence = await photoBrandEvidence(
      txDb,
      processingForBrands,
      new Set(
        writable.flatMap((group) =>
          group.images
            .filter((image) => image.purpose === "label")
            .map((image) => image.id),
        ),
      ),
    );
    const photos = new Map(
      processingForBrands.map((photo) => [
        String(photo.id),
        {
          printed: printedPhotoText(photo),
          description: photo.description ?? "",
        },
      ]),
    );
    const linked = await linkedCodes(
      txDb,
      writable.length ? existing.filter((row) => row.state === "proposed") : [],
    );
    // A group that still holds one of its attached photos keeps its own concerns.
    const keepsConcerns = new Set(
      writable.flatMap((group) =>
        existingByKey
          .get(group.groupKey)
          ?.images.some((entry) =>
            group.images.some(
              ({ id }) => id === runImages.byId.get(entry.imageId)?.shortcode,
            ),
          )
          ? [group.groupKey]
          : [],
      ),
    );
    const resolved: ResolvedGroup[] = [];
    let vetoes: Awaited<ReturnType<typeof loadPhotoProductVetoes>> | undefined;
    for (const group of writable) {
      const rosterCodes = new Set(
        [...group.images, ...(group.skip ?? [])].map((entry) => entry.id),
      );
      const predecessors = existing.filter(
        (row) =>
          row.groupKey === group.groupKey ||
          [...row.images, ...row.skip].some(
            (entry) =>
              runImages.byId.has(entry.imageId) &&
              rosterCodes.has(
                parseShortcodeFor(
                  "image",
                  runImages.byId.get(entry.imageId)!.shortcode,
                ),
              ),
          ),
      );
      const lineage = new Set([
        ...rosterCodes,
        ...predecessors.flatMap((row) => [
          ...(row.review?.candidateScopeImageIds ?? []),
          ...liveRoster(row, runImages.byId).imageCodes,
          ...liveRoster(row, runImages.byId).skipCodes,
        ]),
      ]);
      // Concerns and their history follow photos just like rejection scope.
      // Only resolvePhotoGroupConcern may clear a predecessor's concern.
      const concerns = [
        ...new Set([
          ...predecessors
            .filter(
              (row) =>
                row.groupKey === group.groupKey ||
                !keepsConcerns.has(row.groupKey),
            )
            .flatMap(
              (row) =>
                normalizeReview(row.review)?.unresolvedReason?.split("\n") ??
                [],
            ),
          ...(normalizeReview(group.review)?.unresolvedReason?.split("\n") ??
            []),
        ]),
      ];
      const resolvedConcerns = [
        ...new Map(
          predecessors
            .flatMap((row) => row.review?.resolvedConcerns ?? [])
            .map((concern) => [JSON.stringify(concern), concern]),
        ).values(),
      ];
      group.review = buildSanitizedGroupReview(
        run,
        group,
        existingByKey.get(group.groupKey),
        predecessors,
        lineage,
        concerns,
        resolvedConcerns,
        origin,
      );
      if (
        group.review.stockIntent === "receive" &&
        group.images.length > 0 &&
        !group.inventory &&
        run.input?.defaults?.locationId
      )
        group.inventory = {
          locationId: run.input.defaults.locationId,
          quantity: 1,
          mode: "create",
        };
      // No attached photo, nothing to receive: drop a choice left behind when
      // the last item was split off or set aside.
      if (!group.images.length) {
        group.inventory = undefined;
        group.review.stockIntent = "evidence";
      }
      const lineageImageIds = [...lineage].flatMap(
        (code) => runImages.byCode.get(code)?.imageId ?? [],
      );
      const vetoedProductIds = async () => {
        vetoes ??= await loadPhotoProductVetoes(txDb, run.id);
        return vetoedProductIdsFor(vetoes, lineageImageIds);
      };
      await recheckRegroupedPhotos(txDb, {
        group,
        own: predecessors.find(
          (row) => row.groupKey === group.groupKey && row.state === "proposed",
        ),
        predecessors: predecessors.filter((row) => row.state === "proposed"),
        removedKeys: new Set(input.removeGroupKeys),
        extraViewKeys: new Set(
          extraViewMerges
            .filter((merge) => merge.into.groupKey === group.groupKey)
            .map((merge) => merge.from.groupKey),
        ),
        linked,
        runImages,
        photos,
        brands: brandEvidence,
        vetoedProductIds,
        origin,
      });
      flagStockOnFirstItemPhoto(run, group, existingByKey.get(group.groupKey));
      if (origin === "member") {
        await releaseProvenMatch(
          txDb,
          run,
          group,
          existingByKey.get(group.groupKey),
          lineageImageIds,
          actor,
        );
      } else {
        await prefillPhotoGroupBrand(txDb, group, brandEvidence);
        // Zero-LLM: only a unique proven catalog match pre-binds a new group.
        if (group.product.kind === "create") {
          await preBindProvenPhotoGroup(txDb, group, await vetoedProductIds());
        }
      }
      resolved.push(await resolveGroup(txDb, run, group, runImages.byCode));
    }

    assertOneGroupPerImage(
      existing,
      resolved,
      new Set([
        ...writable.map((group) => group.groupKey),
        ...(input.removeGroupKeys ?? []),
      ]),
      runImages.byId,
    );

    if (input.removeGroupKeys?.length) {
      await getDb(txDb)
        .delete(photoGroupProposal)
        .where(
          and(
            eq(photoGroupProposal.runId, run.id),
            inArray(photoGroupProposal.groupKey, input.removeGroupKeys),
            eq(photoGroupProposal.state, "proposed"),
          ),
        );
    }
    for (const entry of resolved) {
      await recordPhotoBrandRejection(
        txDb,
        run,
        entry,
        existingByKey.get(entry.group.groupKey),
        origin,
        actor,
        brandEvidence,
      );
      await upsertProposal(txDb, run.id, entry, origin);
    }
    if (input.boundaryGroupKey !== undefined)
      await publishPhotoGroupingBoundary(
        txDb,
        run,
        input.boundaryGroupKey,
        origin,
      );
    return {
      frozenGroupKeys: frozen,
      // A reviewer's next save trusts these revisions, so read them before
      // another writer can land; agent batches release the Run lock first.
      list: origin === "member" ? await buildList(txDb, run) : null,
    };
  });
  return {
    ...(saved.list ?? (await buildList(db, run))),
    frozenGroupKeys: saved.frozenGroupKeys,
  };
}

/** Resolution is explicit; ordinary edits preserve the original concern. */
export async function resolvePhotoGroupConcern(
  db: Database,
  input: {
    runId: string;
    groupKey: string;
    reply?: string;
    expectedRevision?: string;
  },
  actor: ActorContext,
): Promise<PhotoGroupProposalList> {
  const run = await loadRun(db, input.runId);
  return withTransactionDatabase(db, async (txDb) => {
    const [locked] = await getDb(txDb)
      .select({ input: runTable.input, status: runTable.status })
      .from(runTable)
      .where(and(eq(runTable.id, run.id), notDeleted(runTable)))
      .for("update");
    if (!locked) throw new PhotoRunNotFoundError(run.shortcode);
    run.input = storedPhotoRunInput.parse(locked.input);
    run.status = runStatus.parse(locked.status);
    const row = (await loadProposalRows(txDb, run.id)).find(
      (entry) => entry.groupKey === input.groupKey,
    );
    const roster = await loadRunImages(txDb, run.id);
    if (!row || row.state !== "proposed")
      throw new Error("Proposed photo group was not found");
    assertSeenRevision(row.updatedAt.toISOString(), input.expectedRevision);
    const review = normalizeReview(row.review);
    const members = new Set(row.images.map((entry) => entry.imageId));
    const [view] = await toViews(
      txDb,
      [row],
      roster.byId,
      run.status,
      await loadPhotoRunImages(
        txDb,
        roster.ordered.filter((entry) => members.has(entry.imageId)),
      ),
    );
    const sizeConflict = view?.sizeConflict;
    if (!review || (!review.unresolvedReason && !sizeConflict))
      return buildList(txDb, run);
    const resolution = {
      reply: input.reply?.trim() || null,
      by: actor.userId,
      at: new Date().toISOString(),
    };
    await getDb(txDb)
      .update(photoGroupProposal)
      .set({
        review: {
          ...review,
          memberFields: carriedMemberFields(row),
          unresolvedReason: null,
          confirmation: null,
          resolvedConcerns: [
            ...(review.resolvedConcerns ?? []),
            ...(review.unresolvedReason
              ? [{ reason: review.unresolvedReason, ...resolution }]
              : []),
            // A size contradiction is settled for this group only.
            ...(sizeConflict
              ? [
                  {
                    reason: sizeConflict,
                    ...resolution,
                    groupKey: row.groupKey,
                  },
                ]
              : []),
          ],
        },
        origin: "member",
        updatedAt: new Date(),
      })
      .where(eq(photoGroupProposal.id, row.id));
    // Read under the lock, so the revisions returned are this save's own.
    return buildList(txDb, run);
  });
}

/** A reviewer changes only the destination Product; the photo roster and other evidence stay put. */
export async function chooseExistingProductForPhotoGroup(
  db: Database,
  servicesFor: KernelServicesFor,
  input: {
    runId: string;
    groupKey: string;
    productId: string;
    expectedRevision?: string;
  },
  /** The member; moving off a proven Product records their veto. */
  actor?: ActorContext,
) {
  const review = await listPhotoGroupProposals(db, input.runId);
  const group = review.proposals.find(
    (item) => item.groupKey === input.groupKey,
  );
  if (!group || group.state !== "proposed")
    throw new Error("Proposed photo group was not found");
  assertSeenRevision(group.updatedAt, input.expectedRevision);
  if (
    !group.review &&
    group.product.kind === "existing" &&
    !group.product.existing
  )
    throw new Error(
      "Confirm the missing observed identity on web before choosing a Product",
    );
  const sameProduct =
    group.product.kind === "existing" &&
    group.product.existing?.id === input.productId;
  const staged = group.inventory?.locationId
    ? { ...group.inventory, locationId: group.inventory.locationId }
    : undefined;
  const inventory =
    staged && !sameProduct ? withoutStockChoice(staged) : staged;
  return proposePhotoGroups(
    db,
    servicesFor,
    {
      runId: input.runId,
      groups: [
        {
          groupKey: group.groupKey,
          images: group.images,
          skip: group.skip,
          product: { kind: "existing", existingId: input.productId },
          review: {
            ...(group.review ?? {
              observedName:
                group.product.kind === "create"
                  ? group.product.create.name
                  : (group.product.existing?.name ?? group.groupKey),
              stockIntent: inventory ? "receive" : "evidence",
            }),
            unresolvedReason: group.review?.unresolvedReason ?? null,
            productChanges: sameProduct
              ? group.review?.productChanges
              : undefined,
          },
          inventory,
          evidence: group.evidence,
        },
      ],
    },
    "member",
    undefined,
    actor,
    [{ groupKey: group.groupKey, updatedAt: group.updatedAt }],
  );
}

/**
 * Keep the reviewed photo grouping intact while correcting a new Product's
 * identity: an omitted field stays as drafted, null clears it.
 */
export async function updatePhotoGroupProductDraft(
  db: Database,
  servicesFor: KernelServicesFor,
  input: {
    runId: string;
    groupKey: string;
    name: string;
    categoryId?: string | null;
    brandId?: import("@cubby/schemas/identifiers").VendorShortcode | null;
    model?: string | null;
    size?: string | null;
    sizeSystem?: string | null;
    color?: string | null;
    fit?: string | null;
    materialComposition?: string | null;
    careInstructions?: string | null;
    notes?: string | null;
    expectedRevision?: string;
  },
  /** The member; moving off a proven Product records their veto. */
  actor?: ActorContext,
) {
  const review = await listPhotoGroupProposals(db, input.runId);
  const group = review.proposals.find(
    (item) => item.groupKey === input.groupKey,
  );
  if (!group || group.state !== "proposed" || group.product.kind !== "create")
    throw new Error("Proposed new-product group was not found");
  const { runId: _runId, groupKey: _key, expectedRevision, ...edits } = input;
  assertSeenRevision(group.updatedAt, expectedRevision);
  const inventory = group.inventory?.locationId
    ? {
        locationId: group.inventory.locationId,
        ownershipMode: group.inventory.ownershipMode,
        ownerPartyId: group.inventory.ownerPartyId,
        quantity: group.inventory.quantity,
        mode: group.inventory.mode,
        existingEntryId: group.inventory.existingEntryId,
        anotherCopy: group.inventory.anotherCopy,
      }
    : undefined;
  return proposePhotoGroups(
    db,
    servicesFor,
    {
      runId: input.runId,
      groups: [
        {
          groupKey: group.groupKey,
          images: group.images,
          skip: group.skip,
          product: {
            kind: "create",
            create: {
              ...group.product.create,
              ...(input.brandId === undefined
                ? {}
                : { brandCreate: undefined }),
              ...Object.fromEntries(
                Object.entries(edits).filter(
                  ([, value]) => value !== undefined,
                ),
              ),
            },
          },
          review: {
            ...(group.review ?? {
              observedName: group.product.create.name,
              stockIntent: inventory ? "receive" : "evidence",
            }),
            unresolvedReason: group.review?.unresolvedReason ?? null,
          },
          inventory,
          evidence: group.evidence,
        },
      ],
    },
    "member",
    undefined,
    actor,
    [{ groupKey: group.groupKey, updatedAt: group.updatedAt }],
  );
}

/** Rebuild the writer's input from a stored row, refusing a row whose chosen Product or Location was deleted. */
async function commitInputFor(
  db: Database,
  run: LoadedRun,
  row: ProposalRow,
  roster: LiveRoster,
): Promise<CommitPhotoGroupInput> {
  if (!roster.images.length && !roster.skip.length)
    throw new Error(
      `Every photo in group ${row.groupKey} was deleted; remove the group instead of approving it`,
    );
  const linked = await linkedCodes(db, [row]);
  let productChoice: CommitPhotoGroupInput["product"];
  if (row.productKind === "existing") {
    const [chosen] = row.productId
      ? await getDb(db)
          .select({ shortcode: product.shortcode })
          .from(product)
          .where(
            and(
              eq(product.id, row.productId),
              roster.images.length ? notDeleted(product) : undefined,
            ),
          )
      : [];
    if (!chosen && roster.images.length)
      throw new Error(
        `Group ${row.groupKey}'s chosen Product was deleted; pick another Product before approving`,
      );
    // Retain the original shortcode when available for old skip receipts.
    // A detached Product is irrelevant to a fresh skip-only settlement.
    productChoice = chosen
      ? {
          kind: "existing",
          existingId: parseShortcodeFor("product", chosen.shortcode),
        }
      : { kind: "create", create: { name: row.groupKey } };
  } else {
    productChoice = {
      kind: "create",
      create: linked.create(row),
    };
  }
  let inventory: CommitPhotoGroupInput["inventory"];
  // Rows saved before skip-only groups dropped stock can still hold a choice.
  if (row.inventory && roster.images.length) {
    if (!row.inventoryLocationId)
      throw new Error(
        `Group ${row.groupKey}'s inventory Location was deleted; pick another Location before approving`,
      );
    const [place] = await getDb(db)
      .select({ shortcode: location.shortcode })
      .from(location)
      .where(
        and(eq(location.id, row.inventoryLocationId), notDeleted(location)),
      );
    if (!place)
      throw new Error(`Group ${row.groupKey}'s inventory Location was deleted`);
    const stored = storedInventory.parse(row.inventory);
    inventory = {
      locationId: parseShortcodeFor("location", place.shortcode),
      quantity: stored.quantity,
      ownershipMode: stored.ownershipMode,
      mode: stored.mode,
      existingEntryId: stored.existingEntryId,
      anotherCopy: stored.anotherCopy,
      ownerPartyId: linked.ownerPartyId(row),
    };
  }
  return {
    runId: run.shortcode,
    groupKey: row.groupKey,
    images: roster.images.map((entry, index) => ({
      id: roster.imageCodes[index]!,
      purpose: entry.purpose,
    })),
    product: productChoice,
    review:
      row.productKind === "existing" && productChoice.kind === "create"
        ? undefined
        : linked.review(row),
    inventory,
    skip: roster.skip.map((entry, index) => ({
      id: roster.skipCodes[index]!,
      reason: entry.reason,
    })),
  };
}

/**
 * Freeze a group as committed or discarded with the roster and choices the
 * writer actually committed — `row` as read before the commit, not whatever a
 * concurrent save wrote since. Upserting also restores a row a concurrent
 * save removed, so a committed group is never left without its record.
 */
async function persistSettled(
  db: Database,
  run: LoadedRun,
  row: ProposalRow,
  roster: LiveRoster,
  state: "committed" | "discarded",
  productId: ProductId | null,
  requireRevision = false,
) {
  const now = new Date();
  // A group committed with no attached photo received nothing.
  const received = roster.images.length > 0;
  const values = {
    state,
    images: roster.images,
    skip: roster.skip,
    productKind: row.productKind,
    productId,
    productCreate: row.productCreate,
    productCreateCategoryId: row.productCreateCategoryId,
    productCreateBrandId: row.productCreateBrandId,
    inventoryLocationId: received ? row.inventoryLocationId : null,
    inventory: received ? row.inventory : null,
    inventoryOwnerPartyId: received ? row.inventoryOwnerPartyId : null,
    evidence: row.evidence,
    review:
      received || !row.review
        ? row.review
        : { ...row.review, stockIntent: "evidence" as const },
    conflictProductIds: null,
    lastError: null,
    committedAt: now,
    updatedAt: now,
  };
  const [settled] = await getDb(db)
    .insert(photoGroupProposal)
    .values({ runId: run.id, groupKey: row.groupKey, ...values })
    .onConflictDoUpdate({
      target: [photoGroupProposal.runId, photoGroupProposal.groupKey],
      set: values,
      setWhere: and(
        eq(photoGroupProposal.state, "proposed"),
        requireRevision
          ? eq(photoGroupProposal.updatedAt, row.updatedAt)
          : undefined,
      ),
    })
    .returning({ id: photoGroupProposal.id });
  return Boolean(settled);
}

type PhotoGroupReceipts = Map<
  ImageId,
  z.infer<typeof photoRunImageCommitReceipt>
>;

function receiptsByPhotoGroup(imagesById: Map<ImageId, RunImage>) {
  const byGroup = new Map<string, PhotoGroupReceipts>();
  for (const [imageId, target] of imagesById) {
    if (target.state !== "completed" && target.state !== "skipped") continue;
    const receipt = photoRunImageCommitReceipt.safeParse(target.diff);
    if (!receipt.success) continue;
    const receipts = byGroup.get(receipt.data.groupKey) ?? new Map();
    receipts.set(imageId, receipt.data);
    byGroup.set(receipt.data.groupKey, receipts);
  }
  return byGroup;
}

/** Target receipts survive a failure after the domain transaction committed. */
async function reconcileCommittedProposal(
  db: Database,
  run: LoadedRun,
  row: ProposalRow,
  imagesById: Map<ImageId, RunImage>,
  groupReceipts: PhotoGroupReceipts | undefined,
): Promise<{ productId: ProductId | null } | null> {
  if (!groupReceipts) return null;
  const roster = liveRoster(row, imagesById);
  if (groupReceipts.size !== roster.images.length + roster.skip.length)
    return null;
  const attached = roster.images.map((entry) => {
    const receipt = groupReceipts.get(entry.imageId);
    return imagesById.get(entry.imageId)?.state === "completed" &&
      receipt?.purpose === entry.purpose &&
      receipt.productId
      ? receipt
      : null;
  });
  if (attached.some((receipt) => !receipt)) return null;
  if (
    roster.skip.some((entry) => {
      return (
        imagesById.get(entry.imageId)?.state !== "skipped" ||
        !groupReceipts.has(entry.imageId)
      );
    })
  )
    return null;
  const receipts = [...groupReceipts.values()];
  const modern = receipts.some(
    (receipt) => receipt.inputFingerprint !== undefined,
  );
  if (modern) {
    const fingerprint = await photoGroupBusinessFingerprint(
      commitPhotoGroupInput.parse(await commitInputFor(db, run, row, roster)),
    );
    if (receipts.some((receipt) => receipt.inputFingerprint !== fingerprint))
      return null;
  } else if (
    row.productCreate?.externalIds?.length ||
    row.review?.productChanges?.externalIds?.length
  ) {
    return null;
  }
  const productCodes = new Set(
    attached.flatMap((receipt) => receipt?.productId ?? []),
  );
  if (productCodes.size > 1)
    throw new Error(
      `Group ${row.groupKey} has inconsistent committed Product receipts`,
    );
  const productCode = attached[0]?.productId;
  const productId = productCode
    ? await resolveOrThrow(db, "product", productCode)
    : row.productId;
  if (row.productKind === "existing" && productId !== row.productId)
    return null;
  const fieldSuggestions = attached.find(
    (receipt) => receipt?.fieldSuggestions,
  )?.fieldSuggestions;
  const settled = await persistSettled(
    db,
    run,
    {
      ...row,
      review: row.review
        ? {
            ...row.review,
            fieldSuggestions: fieldSuggestions ?? row.review.fieldSuggestions,
          }
        : row.review,
    },
    roster,
    "committed",
    productId,
    true,
  );
  return settled ? { productId } : null;
}

function unavailableApproval(
  groupKey: string,
  row: ProposalRow | undefined,
  expected: ReadonlyMap<string, string> | undefined,
): PhotoGroupApprovalResult | undefined {
  if (!row)
    return { groupKey, outcome: "missing", error: "This group was removed." };
  if (row.state === "committed") return { groupKey, outcome: "replayed" };
  if (row.state === "discarded")
    return { groupKey, outcome: "failed", error: "This group was discarded." };
  if (expected && row.updatedAt.toISOString() !== expected.get(groupKey))
    return {
      groupKey,
      outcome: "stale",
      error:
        "Photo group review changed; review the latest draft before approving.",
    };
}

/** Store a diagnostic only on the exact proposal the writer tried. */
async function recordApprovalIssue(
  db: Database,
  row: ProposalRow,
  values: Pick<Partial<ProposalRow>, "conflictProductIds" | "lastError">,
): Promise<PhotoGroupApprovalResult | undefined> {
  const [updated] = await getDb(db)
    .update(photoGroupProposal)
    .set({ ...values, updatedAt: new Date() })
    .where(
      and(
        eq(photoGroupProposal.id, row.id),
        eq(photoGroupProposal.state, "proposed"),
        eq(photoGroupProposal.updatedAt, row.updatedAt),
      ),
    )
    .returning({ id: photoGroupProposal.id });
  if (updated) return;

  const [current] = await getDb(db)
    .select()
    .from(photoGroupProposal)
    .where(
      and(
        eq(photoGroupProposal.runId, row.runId),
        eq(photoGroupProposal.groupKey, row.groupKey),
      ),
    );
  return unavailableApproval(
    row.groupKey,
    current,
    new Map([[row.groupKey, row.updatedAt.toISOString()]]),
  );
}

async function approveRow(
  db: Database,
  servicesFor: KernelServicesFor,
  run: LoadedRun,
  row: ProposalRow,
  imagesById: Map<ImageId, RunImage>,
  receipts: PhotoGroupReceipts | undefined,
  actor: ActorContext,
): Promise<PhotoGroupApprovalResult> {
  const roster = liveRoster(row, imagesById);
  try {
    if (await reconcileCommittedProposal(db, run, row, imagesById, receipts))
      return { groupKey: row.groupKey, outcome: "replayed" };
    row.review = normalizeReview(row.review) ?? {
      observedName: row.productCreate?.name ?? row.groupKey,
      unresolvedReason: null,
      stockIntent: row.inventory ? "receive" : "evidence",
    };
    if (roster.images.length && row.review.unresolvedReason)
      throw new Error(row.review.unresolvedReason);
    const unfinished = roster.images.filter(({ imageId }) =>
      photoReviewDescriptionBlocked(imagesById.get(imageId)!),
    );
    if (unfinished.length)
      throw new Error(
        `AI description is still processing or needs retry for ${countLabel(unfinished.length, "photo")}`,
      );
    const input = await commitInputFor(db, run, row, roster);
    const result = await commitPhotoGroup(
      db,
      servicesFor,
      input,
      actor,
      {
        id: row.id,
        updatedAt: row.updatedAt,
      },
      async (txDb, committed) => {
        const committedProductId = committed.productId
          ? await resolveOrThrow(txDb, "product", committed.productId)
          : row.productId;
        await persistSettled(
          txDb,
          run,
          {
            ...row,
            review: {
              ...row.review!,
              fieldSuggestions:
                committed.fieldSuggestions ?? row.review?.fieldSuggestions,
              confirmation: { by: actor.userId, at: new Date().toISOString() },
            },
          },
          roster,
          "committed",
          committedProductId,
        );
      },
    );
    if (result.outcome === "conflict") {
      return (
        (await recordApprovalIssue(db, row, {
          conflictProductIds: result.conflict?.existingProductIds ?? [],
          lastError: null,
        })) ?? { groupKey: row.groupKey, outcome: "conflict" }
      );
    }

    return { groupKey: row.groupKey, outcome: result.outcome };
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "Import operation is already in progress"
    )
      return {
        groupKey: row.groupKey,
        outcome: "deferred",
        error: error.message,
        expectedRevision: row.updatedAt.toISOString(),
      };
    const message = photoReviewFailure(
      error,
      "photoImport.approveGroups",
    ).slice(0, 2_000);
    return (
      (await recordApprovalIssue(db, row, { lastError: message })) ?? {
        groupKey: row.groupKey,
        outcome: "failed",
        error: message,
      }
    );
  }
}

const APPROVAL_GROUPS_PER_REQUEST = 8;
const APPROVAL_REQUEST_BUDGET_MS = 8_000;
const APPROVAL_RESPONSE_RESERVE_MS = 2_000;

/**
 * Commit a bounded slice in request order through the existing writer. Hand
 * back every selected key, including work the caller can resume at the
 * original revision. Await each admitted write through its durable receipt.
 */
export async function approvePhotoGroupProposals(
  db: Database,
  servicesFor: KernelServicesFor,
  input: {
    runId: string;
    groupKeys?: string[] | undefined;
    expectedRevisions?: { groupKey: string; updatedAt: string }[] | undefined;
  },
  actor: ActorContext,
): Promise<PhotoGroupProposalList & { results: PhotoGroupApprovalResult[] }> {
  const writeDeadline =
    performance.now() +
    APPROVAL_REQUEST_BUDGET_MS -
    APPROVAL_RESPONSE_RESERVE_MS;
  const run = await loadRun(db, input.runId);
  const [images, rows] = await loadPhotoProposalRoster(db, run);
  const receipts = receiptsByPhotoGroup(images.byId);
  const byKey = new Map(rows.map((row) => [row.groupKey, row]));
  const expected = input.expectedRevisions
    ? new Map(
        input.expectedRevisions.map(({ groupKey, updatedAt }) => [
          groupKey,
          updatedAt,
        ]),
      )
    : undefined;
  const keys = new Set(
    input.groupKeys ??
      expected?.keys() ??
      rows.filter((row) => row.state === "proposed").map((row) => row.groupKey),
  );
  const results: PhotoGroupApprovalResult[] = [];
  let attempted = 0;
  let longestAttemptMs = 0;
  for (const key of keys) {
    const row = byKey.get(key);
    const unavailable = unavailableApproval(key, row, expected);
    if (unavailable) {
      results.push(unavailable);
      continue;
    }
    const start = performance.now();
    if (
      attempted >= APPROVAL_GROUPS_PER_REQUEST ||
      start + longestAttemptMs >= writeDeadline
    ) {
      results.push({
        groupKey: key,
        outcome: "deferred",
        expectedRevision: row!.updatedAt.toISOString(),
      });
      continue;
    }
    attempted++;
    results.push(
      await approveRow(
        db,
        servicesFor,
        run,
        row!,
        images.byId,
        receipts.get(key),
        actor,
      ),
    );
    longestAttemptMs = Math.max(longestAttemptMs, performance.now() - start);
  }
  return { ...(await buildList(db, await loadRun(db, input.runId))), results };
}

/**
 * Reject a proposed group: every image it mentions is committed as `skip`
 * through the writer (so the run can still complete), and the row freezes as
 * `discarded`.
 */
export async function discardPhotoGroupProposal(
  db: Database,
  servicesFor: KernelServicesFor,
  input: { runId: string; groupKey: string; expectedRevision?: string },
  actor: ActorContext,
): Promise<PhotoGroupProposalList> {
  const run = await loadRun(db, input.runId);
  const [images, rows] = await Promise.all([
    loadRunImages(db, run.id),
    loadProposalRows(db, run.id),
  ]);
  const row = rows.find((entry) => entry.groupKey === input.groupKey);
  if (!row) throw new Error(`Group ${input.groupKey} does not exist`);
  if (row.state !== "proposed")
    throw new Error(`Group ${input.groupKey} is already ${row.state}`);
  assertSeenRevision(row.updatedAt.toISOString(), input.expectedRevision);
  const roster = liveRoster(row, images.byId);
  const settle = async (txDb: Database) => {
    await persistSettled(txDb, run, row, roster, "discarded", row.productId);
  };
  // A group whose photos were all deleted has nothing left to skip.
  if (roster.images.length || roster.skip.length) {
    await commitPhotoGroup(
      db,
      servicesFor,
      {
        runId: run.shortcode,
        groupKey: row.groupKey,
        images: [],
        skip: [
          ...roster.imageCodes.map((id) => ({ id, reason: DISCARD_REASON })),
          ...roster.skip.map((entry, index) => ({
            id: roster.skipCodes[index]!,
            reason: entry.reason,
          })),
        ],
        // A skip-only group never touches its product (see the writer), but
        // the contract still requires one; the group name is a placeholder.
        product: { kind: "create", create: { name: row.groupKey } },
      },
      actor,
      // The writer refuses a row that changed since this read, under its lock.
      { id: row.id, updatedAt: row.updatedAt },
      settle,
    );
  } else
    await withTransactionDatabase(db, async (txDb) => {
      await getDb(txDb)
        .select({ id: runTable.id })
        .from(runTable)
        .where(eq(runTable.id, run.id))
        .for("update");
      const current = (await loadProposalRows(txDb, run.id)).find(
        (entry) => entry.id === row.id && entry.state === "proposed",
      );
      assertSeenRevision(
        current?.updatedAt.toISOString() ?? "",
        row.updatedAt.toISOString(),
      );
      await settle(txDb);
    });
  return buildList(db, await loadRun(db, input.runId));
}

function descriptionJobTiming(
  job:
    | { id: string; dispatchedAt: Date | null; completedAt: Date | null }
    | undefined,
  attempts: readonly {
    jobId: string;
    startedAt: Date;
    completedAt: Date | null;
  }[],
) {
  const completedAttempts = attempts.filter(
    (attempt) => attempt.jobId === job?.id && attempt.completedAt,
  );
  const attemptMs = completedAttempts.reduce(
    (total, attempt) =>
      total +
      Math.max(0, attempt.completedAt!.getTime() - attempt.startedAt.getTime()),
    0,
  );
  const elapsedMs =
    job?.dispatchedAt && job.completedAt
      ? Math.max(0, job.completedAt.getTime() - job.dispatchedAt.getTime())
      : null;
  return {
    describeStartedAt: job?.dispatchedAt?.toISOString() ?? null,
    describeCompletedAt: job?.completedAt?.toISOString() ?? null,
    describeAttemptMs: completedAttempts.length ? attemptMs : null,
    describeWaitingMs:
      elapsedMs !== null && completedAttempts.length
        ? Math.max(0, elapsedMs - attemptMs)
        : null,
  };
}

/** Every run photo with both renditions, processing state and analysis snippets, for the review table. */
export async function listPhotoRunImages(
  db: Database,
  runShortcode: string,
): Promise<PhotoRunImage[]> {
  const run = await loadRun(db, runShortcode);
  const roster = await loadRunImages(db, run.id);
  return loadPhotoRunImages(db, roster.ordered);
}

async function loadPhotoRunImages(
  db: Database,
  rows: PhotoRunImageRoster["ordered"],
): Promise<PhotoRunImage[]> {
  if (!rows.length) return [];
  const shortcodes = rows.map((row) => row.shortcode);
  const imageIds = rows.map((row) => row.imageId);
  // Keep DB fan-out within the two-socket Worker pool (`loadImageAnalysisEvidence`
  // already issues paired queries internally).
  const representations = await loadImageRepresentations(db, shortcodes);
  const { summaries, descriptionEvidence } = await loadImageAnalysisEvidence(
    db,
    shortcodes,
  );
  const [jobs, localAnalyses] = await Promise.all([
    getDb(db)
      .select({
        id: imageProcessingJob.id,
        imageId: imageProcessingJob.imageId,
        kind: imageProcessingJob.kind,
        processorRevision: imageProcessingJob.processorRevision,
        state: imageJobDisplayStateSql(),
        lastError: sql<
          string | null
        >`coalesce(${imageProcessingJob.lastError}, nullif(${imageProcessingJob.result}->>'reason', ''))`,
        dispatchedAt: imageProcessingJob.dispatchedAt,
        completedAt: imageProcessingJob.completedAt,
        sourceContentHash: imageProcessingJob.sourceContentHash,
      })
      .from(imageProcessingJob)
      .where(
        and(
          inArray(imageProcessingJob.imageId, imageIds),
          isNull(imageProcessingJob.supersededAt),
          notDeleted(imageProcessingJob),
        ),
      ),
    getDb(db)
      .select({ imageId: aiAnalysis.entityId })
      .from(aiAnalysis)
      .where(
        and(
          eq(aiAnalysis.entityKind, "image"),
          eq(aiAnalysis.feature, "photo-local-analysis"),
          inArray(aiAnalysis.entityId, imageIds),
          notDeleted(aiAnalysis),
        ),
      ),
  ]);
  const descriptionJobIds = jobs
    .filter(
      (job) =>
        job.kind === "describe_image" &&
        job.processorRevision === IMAGE_DESCRIPTION_PROCESSOR_REVISION,
    )
    .map((job) => job.id);
  const receipts = imageExecutionReceiptsForJobs(descriptionJobIds);
  const descriptionAttempts = descriptionJobIds.length
    ? await getDb(db)
        .select({
          jobId: receipts.jobId,
          startedAt: receipts.startedAt,
          completedAt: receipts.completedAt,
        })
        .from(receipts)
    : [];
  const locallyAnalyzed = new Set(localAnalyses.map((entry) => entry.imageId));
  const hashById = new Map(rows.map((row) => [row.imageId, row.sha256]));
  const jobByKey = new Map<string, (typeof jobs)[number]>();
  for (const job of jobs)
    if (job.sourceContentHash === hashById.get(job.imageId))
      jobByKey.set(`${job.imageId}:${job.kind}`, job);
  return rows.flatMap((row) => {
    const rendition = representations.get(row.shortcode);
    if (!rendition) return [];
    const summary = summaries.get(row.shortcode);
    const selectedDescription =
      descriptionEvidence.get(row.shortcode) ??
      selectImageDescriptionEvidence([], null, null);
    const cutout = jobByKey.get(`${row.imageId}:subject_lift`);
    const describe = jobByKey.get(`${row.imageId}:describe_image`);
    return {
      id: parseShortcodeFor("image", row.shortcode),
      position: row.position,
      capturedAt: row.capturedAt?.toISOString() ?? null,
      capturedAtOffsetMinutes: row.capturedAtOffsetMinutes,
      targetState: photoRunImageState.parse(row.state),
      skipReason: row.skipReason,
      originalUrl: rendition.original,
      cutoutUrl: rendition.transparent,
      cutout: cutout?.state ?? null,
      describe: describe?.state ?? null,
      ...descriptionJobTiming(describe, descriptionAttempts),
      // Device-reported completion is the source of truth going forward;
      // an AiAnalysis row from before this column existed still counts, so
      // an in-flight run's older photos do not regress to "not ready".
      localAnalysisReady:
        row.deviceWorkState === "completed" || locallyAnalyzed.has(row.imageId),
      deviceWorkState: row.deviceWorkState,
      deviceWorkError: row.deviceWorkError,
      deviceWorkAttempts: row.deviceWorkAttempts,
      cutoutReason:
        cutout && (cutout.state === "skipped" || cutout.state === "failed")
          ? cutout.lastError
          : null,
      describeReason:
        describe?.state === "failed" || describe?.state === "skipped"
          ? (describe?.lastError ?? null)
          : null,
      description: selectedDescription.description,
      descriptionEvidence: selectedDescription,
      recognizedText: summary?.recognizedText ?? null,
    };
  });
}
