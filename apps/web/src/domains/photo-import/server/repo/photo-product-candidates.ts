import type { OptionalAiUnavailable } from "@cubby/schemas/ai";
import type { ActorContext } from "@cubby/schemas/context";
import {
  GTIN_KIND,
  normalizeGtin,
  type ProductIdentityProofTier,
  type ProductIdentityProvenBasis,
} from "@cubby/schemas/external-id";
import {
  parseEntityId,
  parseShortcodeFor,
  type ImageShortcode,
  type ProductCategoryShortcode,
  type ProductId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import { imageSourceEvidence } from "@cubby/schemas/image-capture-fields";
import {
  rawOwnPhotoProductEvidence as photoProductEvidence,
  type RawOwnPhotoProductCandidate as PhotoProductCandidate,
  type RawOwnPhotoProductEvidence as PhotoProductEvidence,
} from "@cubby/schemas/photo-import-raw-read";
import type {
  PhotoGroupProposal,
  PhotoRunImage,
  PhotoAcceptedSourceLine,
} from "@cubby/schemas/photo-import-run";
import { productListInventoryEntryOut } from "@cubby/schemas/product";
import type { ProductVariantComparison } from "@cubby/schemas/product-variant-comparison";
import { extractedPurchaseLine } from "@cubby/schemas/purchase-import";
import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  lte,
  ne,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { z } from "zod";

import { loadImageRepresentations } from "~/domains/image-processing/server/repo/image-processing";
import { photoFieldCrossCheck } from "~/domains/photo-import/server/repo/photo-correctness";
import { loadCategorySummaries } from "~/domains/product-category/server/repo/product-category";
import { getProductCoverImageUrlsByProductIds } from "~/domains/product/server/repo/crud";
import { loadProductInventoryEntries } from "~/domains/product/server/repo/lookup";
import { mapProductExternalIds } from "~/domains/product/server/repo/mappers";
import {
  CONVERGENCE_VISUAL_REVIEW_THRESHOLD,
  evaluateProductIdentityConvergence,
  type ConvergenceTier,
} from "~/domains/product/server/repo/product-identity-convergence";
import {
  productDistinctiveWords,
  productIdentityOverlap,
  productIdentityWords,
} from "~/domains/product/server/repo/product-identity-overlap";
import { unknownProductVariantComparison } from "~/domains/product/server/repo/product-variant-comparison";
import {
  findProvenProducts,
  loadVerifiedIdentifiers,
  productVariantColumns,
  type ProvenIdentityFields,
} from "~/domains/product/server/repo/proven-identity";
import { loadProductQuantitySummaries } from "~/domains/product/server/repo/quantity-ledger";
import { acceptedOrdersBoundTo } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { vendorNamedSql } from "~/domains/vendor/server/repo/vendor-name-match";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import type { AiRunContext } from "~/server/ai/usage";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database } from "~/server/db";
import {
  expenseCostDollarsSql,
  expensePackCount,
} from "~/server/db/computed/expense-aggregate-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import {
  entityAttachment,
  entityExternalId,
  expense,
  image,
  product,
  purchase,
  ledgerParty,
  vendor,
} from "~/server/db/schema";
import { publicFieldEnvelopeRows } from "~/server/generic/derived/repo/public-read";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { liveAliasSqlText } from "~/server/lib/live-row";
import { textArraySomeSql } from "~/server/lib/name-alias-match";

const CANDIDATE_POOL_LIMIT = 240;
const SUGGESTION_LIMIT = 20;
const OWN_PHOTO_LIMIT = 4;
const PURCHASE_LINE_LIMIT = 3;
const READY_EXTRACTION_STATUS = "ready";
const OWN_IMAGE_SOURCE = imageSourceEvidence.shape.value.enum.own;

const sourceOrderLinesSchema = z
  .array(
    extractedPurchaseLine.pick({ title: true, amount: true, lineKind: true }),
  )
  .max(500)
  // Preserve importExtractionOutcome's `ready` refinement: ready extractions
  // reject any unpriced (null-amount) line.
  .refine((lines) => lines.every((line) => line.amount !== null));

type AssociationExpense = Pick<
  typeof expense.$inferSelect,
  "id" | "purchaseId" | "name" | "lineKind"
> & { cost: number | null };

/** Read selectors only; the shared prepare/commit path rechecks ownership and the ledger. */
export async function loadPhotoAcceptedSourceLines(
  db: Database,
  lines: readonly AssociationExpense[],
  actor: Pick<ActorContext, "userId">,
): Promise<Map<AssociationExpense["id"], PhotoAcceptedSourceLine[]>> {
  const result = new Map<AssociationExpense["id"], PhotoAcceptedSourceLine[]>();
  const linesByPurchaseId = new Map<string, AssociationExpense[]>();
  for (const line of lines) {
    if (!line.purchaseId) continue;
    const bucket = linesByPurchaseId.get(line.purchaseId);
    if (bucket) bucket.push(line);
    else linesByPurchaseId.set(line.purchaseId, [line]);
  }
  const purchaseIds = [...linesByPurchaseId.keys()];
  if (!purchaseIds.length) return result;
  const boundOrders = acceptedOrdersBoundTo((id) => inArray(id, purchaseIds));
  const orders = await getDb(db)
    .select({
      id: boundOrders.id,
      purchaseId: boundOrders.purchaseId,
      lines: sql<unknown>`${boundOrders.extraction}->'candidate'->'lines'`,
    })
    .from(boundOrders)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, boundOrders.ledgerPartyId),
        eq(ledgerParty.userId, actor.userId),
        notDeleted(ledgerParty),
      ),
    )
    .innerJoin(
      purchase,
      and(eq(purchase.id, boundOrders.purchaseId), notDeleted(purchase)),
    )
    .where(
      sql`${boundOrders.extraction}->>'status' = ${READY_EXTRACTION_STATUS}`,
    )
    .orderBy(boundOrders.id)
    .limit(1000);
  for (const order of orders) {
    if (!order.purchaseId) continue;
    const purchaseLines = linesByPurchaseId.get(order.purchaseId);
    if (!purchaseLines?.length) continue;
    const parsed = sourceOrderLinesSchema.safeParse(order.lines);
    if (!parsed.success) continue;
    for (const [lineIndex, sourceLine] of parsed.data.entries()) {
      for (const line of purchaseLines) {
        if (
          line.name !== sourceLine.title ||
          line.cost !== sourceLine.amount ||
          line.lineKind !== sourceLine.lineKind
        )
          continue;
        const selectors = result.get(line.id) ?? [];
        selectors.push({ sourceOrderId: order.id, lineIndex });
        result.set(line.id, selectors);
      }
    }
  }
  return result;
}

const hasOwnPhotoSql = (productIdRef: SQLWrapper) => sql<boolean>`EXISTS (
  SELECT 1 FROM "EntityAttachment" pc_ea
  JOIN "Image" pc_i ON pc_i."id" = pc_ea."imageId" AND ${sql.raw(liveAliasSqlText("pc_i"))}
  WHERE pc_ea."entityId" = ${productIdRef}
    AND ${sql.raw(liveAliasSqlText("pc_ea"))} AND pc_i."source" = ${OWN_IMAGE_SOURCE}
)`;
const hasPhotoImportSql = (productIdRef: SQLWrapper) => sql<boolean>`EXISTS (
  SELECT 1 FROM "EntityAttachment" pc_ea
  JOIN "Image" pc_i ON pc_i."id" = pc_ea."imageId" AND ${sql.raw(liveAliasSqlText("pc_i"))}
  JOIN "PhotoRunImage" pc_t ON pc_t."imageId" = pc_i."id"
  JOIN "Run" pc_r ON pc_r."id" = pc_t."runId"
  WHERE pc_ea."entityId" = ${productIdRef}
    AND ${sql.raw(liveAliasSqlText("pc_ea"))} AND ${sql.raw(liveAliasSqlText("pc_r"))}
    AND pc_r."purpose" = 'photo_inventory'
)`;
const hasPurchaseSql = (productIdRef: SQLWrapper) => sql<boolean>`(EXISTS (
  SELECT 1 FROM "EntityLink" pc_pp
  JOIN "Purchase" pc_p ON pc_p."id" = pc_pp."fromEntityId" AND ${sql.raw(liveAliasSqlText("pc_p"))}
  WHERE pc_pp."toEntityId" = ${productIdRef} AND ${sql.raw(liveAliasSqlText("pc_pp"))} AND pc_pp."kind" = 'purchaseProduct'
) OR EXISTS (
  SELECT 1 FROM "Expense" pc_e
  JOIN "Purchase" pc_p ON pc_p."id" = pc_e."purchaseId" AND ${sql.raw(liveAliasSqlText("pc_p"))}
  WHERE pc_e."productId" = ${productIdRef} AND ${sql.raw(liveAliasSqlText("pc_e"))}
))`;
const hasInventorySql = (productIdRef: SQLWrapper) => sql<boolean>`EXISTS (
  SELECT 1 FROM "InventoryEntry" pc_inv
  WHERE pc_inv."productId" = ${productIdRef} AND ${sql.raw(liveAliasSqlText("pc_inv"))}
)`;

type CandidateFact = {
  id: ProductId;
  shortcode: string;
  name: string;
  brandName: string | null;
  brandId?: string | null;
  categoryId?: string | null;
  model?: string | null;
  size?: string | null;
  sizeSystem?: string | null;
  color?: string | null;
  fit?: string | null;
  aliases?: string[];
  /** A shared identifier token (OCR or catalog): ranking signal, never proof. */
  exactIdentifier?: boolean;
  matchedIdentifiers?: string[];
  /** Verified GTIN-14s the candidate owns (proof input). */
  verifiedGtins?: readonly string[];
  /** Proof `findProvenProducts` already established for this candidate. */
  provenBasis?: ProductIdentityProvenBasis | null;
  provenIdentifier?: string | null;
  visualSimilarity?: number;
  hasOwnPhoto: boolean;
  hasPhotoImport: boolean;
  hasPurchase: boolean;
  hasInventory: boolean;
} & Pick<ProvenIdentityFields, "attributes" | "ratingProfile">;

type RankedCandidate = CandidateFact & {
  sharedNameTerms: string[];
  brandMatches: boolean;
  variant: ProductVariantComparison;
  score: number;
  factors: { label: string; points: number }[];
  convergenceTier: ConvergenceTier;
  proofTier: ProductIdentityProofTier;
  provenBasis: ProductIdentityProvenBasis | null;
};

export function rankPhotoProductCandidates(
  wantedIdentity: Parameters<typeof productIdentityOverlap>[0] & {
    categoryId?: string | null;
    model?: string | null;
    size?: string | null;
    sizeSystem?: string | null;
    color?: string | null;
    fit?: string | null;
    /** Verified (never OCR-read) GTIN-14s: the only identifiers that prove. */
    verifiedGtins?: readonly string[];
  },
  candidates: readonly CandidateFact[],
  evidenceTexts: readonly string[] = [],
  comparisons: ReadonlyMap<ProductId, ProductVariantComparison> = new Map(),
  limit = SUGGESTION_LIMIT,
): RankedCandidate[] {
  const { name } = wantedIdentity;
  const wanted = productIdentityWords(name);
  const scored = candidates.flatMap((candidate) => {
    const { shared, sharedIdentity, brandMatch, relevant } =
      productIdentityOverlap(wantedIdentity, candidate);
    const explicitComparison = comparisons.get(candidate.id);
    const convergence = evaluateProductIdentityConvergence(
      {
        name: wantedIdentity.name,
        brandId: wantedIdentity.brandId,
        brandName: wantedIdentity.brandName,
        categoryId: wantedIdentity.categoryId,
        model: wantedIdentity.model,
        size: wantedIdentity.size,
        sizeSystem: wantedIdentity.sizeSystem,
        color: wantedIdentity.color,
        fit: wantedIdentity.fit,
        evidenceTexts,
        verifiedIdentifiers: wantedIdentity.verifiedGtins?.length
          ? { gtins: wantedIdentity.verifiedGtins }
          : undefined,
      },
      {
        id: candidate.id,
        shortcode: candidate.shortcode,
        name: candidate.name,
        aliases: candidate.aliases,
        brandId: candidate.brandId,
        brandName: candidate.brandName,
        categoryId: candidate.categoryId,
        model: candidate.model,
        size: candidate.size,
        sizeSystem: candidate.sizeSystem,
        color: candidate.color,
        fit: candidate.fit,
        attributes: candidate.attributes,
        ratingProfile: candidate.ratingProfile,
        verifiedIdentifiers: candidate.verifiedGtins?.length
          ? { gtins: candidate.verifiedGtins }
          : undefined,
      },
      {
        exactIdentifierMatch: candidate.exactIdentifier,
        visualSimilarity: candidate.visualSimilarity,
        externalVariantComparison: explicitComparison ?? null,
        provenBasis: candidate.provenBasis ?? null,
        provenIdentifier: candidate.provenIdentifier ?? null,
      },
    );
    const strongVisual =
      candidate.visualSimilarity !== undefined &&
      candidate.visualSimilarity >= CONVERGENCE_VISUAL_REVIEW_THRESHOLD;
    if (
      !relevant &&
      !strongVisual &&
      convergence.tier !== "auto_merge" &&
      convergence.tier !== "review_queue"
    )
      return [];
    const firstTitle = [name, ...evidenceTexts].join("\n");
    const secondTitle = [
      candidate.name,
      candidate.model,
      ...(candidate.aliases ?? []),
    ]
      .filter(Boolean)
      .join("\n");
    const structuredColorConflict =
      Boolean(wantedIdentity.color?.trim()) &&
      Boolean(candidate.color?.trim()) &&
      convergence.colorRelation === "different";
    const structuredSizeConflict =
      Boolean(wantedIdentity.size?.trim()) &&
      Boolean(candidate.size?.trim()) &&
      convergence.sizeRelation === "different";
    const variant: ProductVariantComparison = explicitComparison
      ? {
          ...explicitComparison,
          color: structuredColorConflict
            ? { relation: "different" }
            : explicitComparison.color,
          size: structuredSizeConflict
            ? { relation: "different" }
            : explicitComparison.size,
        }
      : {
          ...unknownProductVariantComparison(firstTitle, secondTitle),
          color: { relation: convergence.colorRelation },
          size: { relation: convergence.sizeRelation },
        };
    const effectiveBrandMatch = brandMatch || convergence.brandMatch;
    const sharedTerms =
      sharedIdentity.length > 0
        ? sharedIdentity
        : convergence.sharedDistinctiveTokens;
    // One additional identity word (often the exact color or size) must outrank
    // every provenance preference combined. Provenance breaks ties between
    // plausible variants; it cannot turn a different variant into the match.
    const identityScore =
      shared.length * 30 +
      (shared.length / Math.max(1, wanted.size)) * 35 +
      (effectiveBrandMatch ? 50 : 0);
    const categoryScore = convergence.categoryMatch ? 20 : 0;
    const visualScore =
      candidate.visualSimilarity !== undefined && candidate.visualSimilarity > 0
        ? Math.round(candidate.visualSimilarity * 45)
        : 0;
    const provenanceScore =
      (!candidate.hasOwnPhoto ? 10 : 0) +
      (!candidate.hasPhotoImport ? 8 : 0) +
      (candidate.hasPurchase ? 3 : 0) -
      (candidate.hasInventory ? 6 : 0);
    const variantPenalty =
      (variant.color.relation === "different" ? 80 : 0) +
      (variant.size.relation === "different" ? 80 : 0);
    const identifierScore = candidate.exactIdentifier ? 200 : 0;
    const convergenceTier: ConvergenceTier =
      variant.color.relation === "different" ||
      variant.size.relation === "different"
        ? "distinct_variant"
        : convergence.tier;
    const proofTier: ProductIdentityProofTier =
      convergenceTier === "distinct_variant" ? "none" : convergence.proofTier;
    // A proven identity outranks every fuzzy signal combined.
    const provenScore = proofTier === "proven" ? 400 : 0;
    const score =
      identityScore +
      categoryScore +
      visualScore +
      provenanceScore +
      identifierScore +
      provenScore -
      variantPenalty;
    const factors = [
      {
        label: "Shared identity words",
        points: identityScore - (effectiveBrandMatch ? 50 : 0),
      },
      { label: "Brand match", points: effectiveBrandMatch ? 50 : 0 },
      { label: "Category match", points: categoryScore },
      { label: "Visual photo similarity", points: visualScore },
      { label: "Exact external identifier", points: identifierScore },
      { label: "Proven identity", points: provenScore },
      { label: "Purchase and photo history", points: provenanceScore },
      { label: "Explicit variant conflict", points: -variantPenalty },
    ].filter((factor) => factor.points !== 0);
    return [
      {
        candidate,
        score,
        factors,
        sharedIdentity: sharedTerms,
        brandMatch: effectiveBrandMatch,
        variant,
        convergenceTier,
        proofTier,
        provenBasis: proofTier === "proven" ? convergence.provenBasis : null,
      },
    ];
  });
  return scored
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.candidate.shortcode.localeCompare(b.candidate.shortcode),
    )
    .slice(0, limit)
    .map(
      ({
        candidate,
        score,
        factors,
        sharedIdentity,
        brandMatch,
        variant,
        convergenceTier,
        proofTier,
        provenBasis,
      }) => ({
        ...candidate,
        sharedNameTerms: sharedIdentity,
        brandMatches: brandMatch,
        variant,
        score,
        factors,
        convergenceTier,
        proofTier,
        provenBasis,
      }),
    );
}

/**
 * The color/size variant Decision between a source title and a candidate's;
 * supplied by the caller (`decideProductVariantComparisons`) so this read never
 * calls a model itself.
 */
export type ProductVariantComparator = (args: {
  comparisons: readonly { firstTitle: string; secondTitle: string }[];
  usage: AiRunContext;
}) => Promise<ProductVariantComparison[]>;

/**
 * Optional multimodal visual lookup supplied by the caller so this repo never
 * calls Vectorize directly. `unavailable` reports a failed lookup, which is
 * not evidence that nothing looks alike.
 */
export type VisualProductMatchLookup = (
  imageShortcodes: readonly ImageShortcode[],
) => Promise<{
  matches: ReadonlyMap<ProductId, number>;
  unavailable: OptionalAiUnavailable | null;
}>;

export async function photoProductCandidates(
  db: Database,
  proposal: PhotoGroupProposal,
  images: readonly PhotoRunImage[] = [],
  actor: ActorContext,
  compareVariants: ProductVariantComparator,
  excludedProductIds: readonly string[] = [],
  findVisualMatches?: VisualProductMatchLookup,
): Promise<{
  candidates: PhotoProductCandidate[];
  visualUnavailable: OptionalAiUnavailable | null;
}> {
  const name =
    proposal.review?.observedName ??
    (proposal.product.kind === "create"
      ? proposal.product.create.name
      : (proposal.product.existing?.name ?? proposal.committedProduct?.name));
  if (!name) return { candidates: [], visualUnavailable: null };
  const existingCode =
    proposal.product.kind === "existing"
      ? (proposal.product.existing?.id ?? proposal.committedProduct?.id)
      : null;
  const [existingBrand] = existingCode
    ? await getDb(db)
        .select({ code: vendor.shortcode })
        .from(product)
        .leftJoin(
          vendor,
          and(eq(vendor.id, product.brandId), notDeleted(vendor)),
        )
        .where(and(eq(product.shortcode, existingCode), notDeleted(product)))
    : [];
  const brandId =
    proposal.product.kind === "create"
      ? proposal.product.create.brandId
      : proposal.review?.productChanges &&
          "brandId" in proposal.review.productChanges
        ? proposal.review.productChanges.brandId
        : existingBrand?.code
          ? parseShortcodeFor("vendor", existingBrand.code)
          : null;
  const purposeById = new Map(
    proposal.images.map((entry) => [entry.id, entry.purpose]),
  );
  const evidenceTexts = images.flatMap((image) => {
    const purpose = purposeById.get(image.id);
    if (!purpose) return [];
    return [
      // Packaging hides the item, so its visual description must not steer
      // product matching; legible printed text on a box or tag still counts.
      ...(image.description && purpose !== "packaging"
        ? [{ source: "photo_description" as const, text: image.description }]
        : []),
      ...(image.recognizedText
        ? [{ source: "label_ocr" as const, text: image.recognizedText }]
        : []),
    ];
  });
  const visualImageIds = proposal.images
    .filter((entry) => entry.purpose !== "packaging")
    .map((entry) => entry.id);
  const visual =
    findVisualMatches && visualImageIds.length > 0
      ? await findVisualMatches(visualImageIds)
      : undefined;
  // A pre-bound group's identity is what the photos showed, not only the
  // missing-only changes staged on its target.
  const fields =
    proposal.product.kind === "create"
      ? proposal.product.create
      : {
          ...proposal.review?.observedIdentity,
          ...proposal.review?.productChanges,
        };
  const candidates = await findPhotoProductCandidates(
    db,
    {
      name,
      brandId,
      categoryId: fields?.categoryId ?? null,
      model: fields?.model ?? null,
      size: fields?.size ?? null,
      sizeSystem: fields?.sizeSystem ?? null,
      color: fields?.color ?? null,
      fit: fields?.fit ?? null,
      externalIds:
        fields?.externalIds ?? proposal.review?.observedIdentity?.externalIds,
      excludeId: proposal.committedProduct?.id,
      excludedProductIds,
      evidenceTexts,
      visualMatches: visual?.matches,
    },
    actor,
    compareVariants,
  );
  return { candidates, visualUnavailable: visual?.unavailable ?? null };
}

function photoCandidateIdentifiers(
  evidenceTexts: readonly { source: string; text: string }[],
) {
  return [
    ...new Set(
      evidenceTexts
        .filter((item) => item.source === "label_ocr")
        .flatMap(
          (item) =>
            item.text.match(/\b(?:[A-Z]{1,8}-?\d[A-Z0-9-]{2,}|\d{6,14})\b/gi) ??
            [],
        )
        .filter((identifier) => identifier.length <= 100)
        .map((identifier) => identifier.toUpperCase()),
    ),
  ]
    .sort()
    .slice(0, 30);
}

export async function selectedPhotoProductComparison(
  db: Database,
  proposal: PhotoGroupProposal,
  images: readonly PhotoRunImage[],
  actor: ActorContext,
  compareVariants: ProductVariantComparator,
) {
  if (proposal.product.kind !== "existing" || !proposal.product.existing)
    return null;
  const id = await resolveOrThrow(db, "product", proposal.product.existing.id);
  const selected = (await loadPhotoProductEvidence(db, [id], actor)).get(id);
  if (!selected) return null;
  const groupImages = new Set(proposal.images.map((entry) => entry.id));
  const printed = images
    .filter((entry) => groupImages.has(entry.id))
    .flatMap((entry) =>
      entry.recognizedText
        ? [{ source: "label_ocr", text: entry.recognizedText }]
        : [],
    );
  const name = proposal.review?.observedName ?? proposal.product.existing.name;
  const [variant] = await compareVariants({
    comparisons: [
      {
        firstTitle: [name, ...photoCandidateIdentifiers(printed)].join("\n"),
        secondTitle: [selected.name, selected.model].filter(Boolean).join("\n"),
      },
    ],
    usage: {
      db,
      ...aiCallOwner(actor),
      operation: "photo-import.product-variant-comparison",
    },
  });
  if (!variant)
    throw new Error(
      "Variant comparison returned no result for the selected Product",
    );
  return {
    id: selected.id,
    variant,
    crossCheck: photoFieldCrossCheck(
      selected,
      printed.map((item) => item.text),
      variant,
    ),
  };
}

/**
 * Catalog lookup tokens: OCR-read identifiers plus the canonical GTIN-14 of
 * any OCR-read barcode (a 12-digit UPC-A or 13-digit EAN-13 on a hangtag
 * matches the stored GTIN-14), plus verified GTINs. A token found this way is
 * a ranking signal (`inferred`); only `verifiedGtins` can prove a match.
 */
export function photoLookupIdentifiers(
  ocrIdentifiers: readonly string[],
  verifiedGtins: readonly string[] = [],
): string[] {
  return [
    ...new Set([
      ...ocrIdentifiers,
      ...ocrIdentifiers.flatMap((id) =>
        /^\d+$/u.test(id) ? (normalizeGtin(id) ?? []) : [],
      ),
      ...verifiedGtins,
    ]),
  ];
}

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

async function vendorNamedOnce(db: Database, name: string | null | undefined) {
  const trimmed = name?.trim();
  if (!trimmed) return null;
  const rows = await getDb(db)
    .select({ id: vendor.id })
    .from(vendor)
    .where(and(notDeleted(vendor), vendorNamedSql(trimmed)))
    .limit(2);
  return rows.length === 1 ? rows[0]!.id : null;
}

export async function findPhotoProductCandidates(
  db: Database,
  input: {
    name: string;
    brandId?: VendorShortcode | null;
    brandName?: string | null;
    categoryId?: ProductCategoryShortcode | null;
    model?: string | null;
    size?: string | null;
    sizeSystem?: string | null;
    color?: string | null;
    fit?: string | null;
    /** Verified identifiers stated on the proposal (never OCR-read). */
    externalIds?: readonly { kind: string; externalId: string }[];
    excludeId?: string;
    excludedProductIds?: readonly string[];
    evidenceTexts?: readonly {
      source: "photo_description" | "label_ocr";
      text: string;
    }[];
    visualMatches?: ReadonlyMap<ProductId, number>;
  },
  actor: ActorContext,
  compareVariants: ProductVariantComparator,
): Promise<PhotoProductCandidate[]> {
  const { name } = input;
  // A typed brand that names exactly one live Vendor is that brand: without
  // it, the brand flag stays false and same-brand variants need two shared words.
  const brandId = input.brandId
    ? await resolveOrThrow(db, "vendor", input.brandId)
    : await vendorNamedOnce(db, input.brandName);
  const categoryId = input.categoryId
    ? await resolveOrThrow(db, "productCategory", input.categoryId)
    : null;
  const selectedBrand = brandId
    ? (
        await getDb(db)
          .select({ name: vendor.name })
          .from(vendor)
          .where(eq(vendor.id, brandId))
      )[0]
    : null;
  const brandName = selectedBrand?.name ?? input.brandName;
  const words = [...productIdentityWords(name)];
  const brand = brandName?.trim();
  const descriptors = words
    .filter((word) => word.length > 3 && !brand?.toLowerCase().includes(word))
    .slice(0, 5);
  // Leading generic words ("Men's waterproof …") must not stand in for the
  // distinctive ones; the ranking's relevance gate still decides the match.
  const distinctive = [...productDistinctiveWords(name)]
    .filter((word) => word.length > 3)
    .slice(0, 5);
  const terms = brand
    ? [brand]
    : distinctive.length
      ? distinctive
      : words.slice(0, 2);
  const identifiers = photoCandidateIdentifiers(input.evidenceTexts ?? []);
  const verifiedGtins = verifiedGtinsOf(input.externalIds);
  const lookupIdentifiers = photoLookupIdentifiers(identifiers, verifiedGtins);
  // Zero-LLM proof over the whole catalog, so a proven Product is never
  // truncated out of the bounded candidate pool below.
  const proven = await findProvenProducts(db, {
    name,
    brandId,
    brandName: brandName ?? null,
    categoryId,
    model: input.model ?? null,
    color: input.color ?? null,
    size: input.size ?? null,
    sizeSystem: input.sizeSystem ?? null,
    fit: input.fit ?? null,
    gtins: verifiedGtins,
  });
  const provenById = new Map(
    proven.matches.map((match) => [match.productId, match] as const),
  );
  const provenIds = [...provenById.keys()];
  const excludedProducts = and(
    input.excludeId ? ne(product.shortcode, input.excludeId) : undefined,
    input.excludedProductIds?.length
      ? sql`${product.shortcode} <> ALL(${textArrayParam(input.excludedProductIds)})`
      : undefined,
  );
  const exactRows = lookupIdentifiers.length
    ? await getDb(db)
        .select({
          productId: entityExternalId.entityId,
          externalId: entityExternalId.externalId,
        })
        .from(entityExternalId)
        .innerJoin(
          product,
          and(eq(product.id, entityExternalId.entityId), notDeleted(product)),
        )
        .where(
          and(
            notDeleted(entityExternalId),
            eq(entityExternalId.entityKind, "product"),
            inArray(entityExternalId.externalId, lookupIdentifiers),
            excludedProducts,
          ),
        )
        .orderBy(asc(entityExternalId.externalId), asc(entityExternalId.id))
        .limit(50)
    : [];
  const exactIds = [
    ...new Set([
      ...provenIds,
      ...exactRows.map((row) => parseEntityId("product", row.productId)),
    ]),
  ];
  const visualIds = input.visualMatches ? [...input.visualMatches.keys()] : [];
  if (!terms.length && !exactIds.length && !visualIds.length && !brandId)
    return [];
  const textMatch = (term: string) => {
    const pattern = ilikeContains(term);
    return or(
      ilike(product.name, pattern),
      ilike(vendor.name, pattern),
      ilike(product.model, pattern),
      textArraySomeSql(product.aliases, (value) => ilike(value, pattern)),
    );
  };
  // oxlint-disable-next-line cubby/sql-parameter-shape -- search terms from one photo's text, not requested records.
  const lexical = terms.length ? or(...terms.map(textMatch)) : undefined;
  const descriptorMatch = descriptors.length
    ? // oxlint-disable-next-line cubby/sql-parameter-shape -- descriptors from one photo's text, not requested records.
      or(...descriptors.map(textMatch))
    : undefined;
  const similarityDesc = desc(
    sql<number>`similarity(${product.name}, ${name})`,
  );
  const matched = getDb(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      brandId: product.brandId,
      brandName: sql<string | null>`${vendor.name}`.as("brand_name"),
      categoryId: product.categoryId,
      model: product.model,
      size: product.size,
      sizeSystem: product.sizeSystem,
      color: product.color,
      fit: product.fit,
      aliases: product.aliases,
      attributes: productVariantColumns.attributes,
      ratingProfile: productVariantColumns.ratingProfile.as("rating_profile"),
    })
    .from(product)
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .where(
      and(
        notDeleted(product),
        excludedProducts,
        or(
          exactIds.length ? inArray(product.id, exactIds) : undefined,
          visualIds.length ? inArray(product.id, visualIds) : undefined,
          brandId ? eq(product.brandId, brandId) : undefined,
          lexical
            ? and(
                lexical,
                brand && descriptorMatch ? descriptorMatch : undefined,
              )
            : undefined,
        ),
      ),
    )
    .orderBy(
      ...(exactIds.length
        ? [
            desc(
              sql<number>`CASE WHEN ${inArray(product.id, exactIds)} THEN 1 ELSE 0 END`,
            ),
          ]
        : []),
      ...(provenIds.length
        ? [
            desc(
              sql<number>`CASE WHEN ${inArray(product.id, provenIds)} THEN 1 ELSE 0 END`,
            ),
          ]
        : []),
      ...(visualIds.length
        ? [
            desc(
              sql<number>`CASE WHEN ${inArray(product.id, visualIds)} THEN 1 ELSE 0 END`,
            ),
          ]
        : []),
      ...(brandId && categoryId
        ? [
            desc(
              sql<number>`CASE WHEN ${product.brandId} = ${brandId} AND ${product.categoryId} = ${categoryId} THEN 1 ELSE 0 END`,
            ),
          ]
        : []),
      similarityDesc,
      asc(product.id),
    )
    .limit(CANDIDATE_POOL_LIMIT)
    .as("matched_candidates");
  const rows = await getDb(db)
    .select({
      id: matched.id,
      shortcode: matched.shortcode,
      name: matched.name,
      brandId: matched.brandId,
      brandName: matched.brandName,
      categoryId: matched.categoryId,
      model: matched.model,
      size: matched.size,
      sizeSystem: matched.sizeSystem,
      color: matched.color,
      fit: matched.fit,
      aliases: matched.aliases,
      attributes: matched.attributes,
      ratingProfile: matched.ratingProfile,
      hasOwnPhoto: hasOwnPhotoSql(matched.id),
      hasPhotoImport: hasPhotoImportSql(matched.id),
      hasPurchase: hasPurchaseSql(matched.id),
      hasInventory: hasInventorySql(matched.id),
    })
    .from(matched);
  const candidateIdentifiers = await loadVerifiedIdentifiers(
    getDb(db),
    rows.map((row) => row.id),
  );
  const candidateFacts = rows.map((row) => {
    const matchedIdentifiers = exactRows
      .filter((entry) => entry.productId === row.id)
      .map((entry) => entry.externalId);
    const provenMatch = provenById.get(row.id);
    return {
      ...row,
      exactIdentifier: matchedIdentifiers.length > 0,
      matchedIdentifiers,
      verifiedGtins: candidateIdentifiers.get(row.id)?.gtins ?? [],
      provenBasis: provenMatch?.basis ?? null,
      provenIdentifier: provenMatch?.matchedIdentifier ?? null,
      visualSimilarity: input.visualMatches?.get(row.id),
    };
  });
  const sourceTitle = [
    name,
    input.color ? `Color: ${input.color}` : null,
    input.size
      ? `Size: ${input.sizeSystem ? `${input.sizeSystem} ` : ""}${input.size}`
      : null,
    ...identifiers.sort(),
  ]
    .filter(Boolean)
    .join("\n");
  const wantedIdentity = {
    name,
    brandName: brandName ?? null,
    brandId,
    categoryId,
    model: input.model ?? null,
    size: input.size ?? null,
    sizeSystem: input.sizeSystem ?? null,
    color: input.color ?? null,
    fit: input.fit ?? null,
    verifiedGtins,
  };
  const preliminary = rankPhotoProductCandidates(
    wantedIdentity,
    candidateFacts,
    (input.evidenceTexts ?? []).map((evidence) => evidence.text),
    new Map(),
    candidateFacts.length,
  );
  const variantComparisons = new Map<ProductId, ProductVariantComparison>();
  if (preliminary.length > 0) {
    const usage: AiRunContext = {
      db,
      ...aiCallOwner(actor),
      operation: "photo-import.product-variant-comparison",
    };
    const comparisons = await compareVariants({
      comparisons: preliminary.map((candidate) => ({
        firstTitle: sourceTitle,
        secondTitle: [
          candidate.name,
          candidate.model,
          candidate.color ? `Color: ${candidate.color}` : null,
          candidate.size
            ? `Size: ${candidate.sizeSystem ? `${candidate.sizeSystem} ` : ""}${candidate.size}`
            : null,
        ]
          .filter(Boolean)
          .join("\n"),
      })),
      usage,
    });
    preliminary.forEach((candidate, index) =>
      variantComparisons.set(candidate.id, comparisons[index]!),
    );
  }
  const ranked = rankPhotoProductCandidates(
    wantedIdentity,
    candidateFacts,
    (input.evidenceTexts ?? []).map((evidence) => evidence.text),
    variantComparisons,
  );
  const evidence = await loadPhotoProductEvidence(
    db,
    ranked.map((candidate) => candidate.id),
    actor,
  );
  return ranked.flatMap((candidate) => {
    const productEvidence = evidence.get(candidate.id);
    if (!productEvidence) return [];
    return [
      {
        ...productEvidence,
        id: parseShortcodeFor("product", candidate.shortcode),
        name: candidate.name,
        coverUrl: productEvidence.coverUrl,
        match: {
          source: "catalog_name" as const,
          sharedNameTerms: candidate.sharedNameTerms,
          brandMatches: candidate.brandMatches,
          variant: candidate.variant,
          score: candidate.score,
          factors: candidate.factors,
          matchedIdentifiers: candidate.matchedIdentifiers,
        },
        hasOwnPhoto: candidate.hasOwnPhoto,
        hasPhotoImport: candidate.hasPhotoImport,
        hasPurchase: candidate.hasPurchase,
        hasInventory: candidate.hasInventory,
        duplicateStrength:
          candidate.variant.color.relation === "different" ||
          candidate.variant.size.relation === "different"
            ? ("weak" as const)
            : candidate.proofTier === "proven" ||
                candidate.proofTier === "inferred" ||
                (brandId !== null &&
                  candidate.brandId === brandId &&
                  candidate.sharedNameTerms.length >= 2 &&
                  candidate.sharedNameTerms.length /
                    Math.max(
                      1,
                      productDistinctiveWords(name, brandName).size,
                    ) >=
                    0.8)
              ? ("strong" as const)
              : ("weak" as const),
        proofTier: candidate.proofTier,
        provenBasis: candidate.provenBasis,
        crossCheck: photoFieldCrossCheck(
          productEvidence,
          (input.evidenceTexts ?? [])
            .filter((item) => item.source === "label_ocr")
            .map((item) => item.text),
          candidate.variant,
        ),
        variantEvidence: [
          { source: "proposal_name" as const, text: name },
          ...(input.evidenceTexts ?? []),
          { source: "product_name" as const, text: candidate.name },
        ],
      },
    ];
  });
}

/** Bounded top-N own item photos per Product with representations hydrated only for kept rows. */
async function loadTopProductOwnPhotos(
  db: Database,
  ids: ProductId[],
  limitPerProduct: number,
) {
  const byProduct = new Map<
    ProductId,
    Array<{
      id: ImageShortcode;
      url: string;
      representations: Awaited<
        ReturnType<typeof loadImageRepresentations>
      > extends Map<string, infer R>
        ? R | undefined
        : never;
      capturedAt: string | null;
    }>
  >();
  if (!ids.length) return byProduct;
  const ranked = getDb(db)
    .select({
      productId: entityAttachment.entityId,
      shortcode: image.shortcode,
      key: image.key,
      capturedAt: image.capturedAt,
      rn: sql<number>`row_number() OVER (PARTITION BY ${entityAttachment.entityId} ORDER BY CASE WHEN ${entityAttachment.purpose} = ${"packaging"} THEN 1 ELSE 0 END ASC, ${entityAttachment.sortOrder} ASC, ${entityAttachment.createdAt} ASC, ${entityAttachment.id} ASC)`.as(
        "rn",
      ),
    })
    .from(entityAttachment)
    .innerJoin(image, eq(entityAttachment.imageId, image.id))
    .where(
      and(
        inArray(entityAttachment.entityId, ids),
        notDeleted(entityAttachment),
        sql`${entityAttachment.purpose} IS DISTINCT FROM ${"label"}`,
        notDeleted(image),
        eq(image.source, "own"),
      ),
    )
    .as("ranked_own_photos");
  const rows = await getDb(db)
    .select({
      productId: ranked.productId,
      shortcode: ranked.shortcode,
      key: ranked.key,
      capturedAt: ranked.capturedAt,
    })
    .from(ranked)
    .where(lte(ranked.rn, limitPerProduct))
    .orderBy(asc(ranked.productId), asc(ranked.rn));
  if (!rows.length) return byProduct;
  const representations = await loadImageRepresentations(
    db,
    rows.map((row) => row.shortcode),
  );
  for (const row of rows) {
    const productId = parseEntityId("product", row.productId);
    const list = byProduct.get(productId) ?? [];
    list.push({
      id: parseShortcodeFor("image", row.shortcode),
      url: getR2PublicUrl(row.key),
      representations: representations.get(row.shortcode),
      capturedAt: row.capturedAt?.toISOString() ?? null,
    });
    byProduct.set(productId, list);
  }
  return byProduct;
}

/** Bounded top-N recent purchase lines per Product plus total line count in one SQL query. */
async function loadTopProductPurchaseLines(
  db: Database,
  ids: ProductId[],
  limitPerProduct: number,
) {
  if (!ids.length) return [];
  const ranked = getDb(db)
    .select({
      id: expense.id,
      productId: expense.productId,
      expenseId: sql<string>`${expense.shortcode}`.as("expense_code"),
      purchaseId: expense.purchaseId,
      purchaseCode: sql<string | null>`${purchase.shortcode}`.as(
        "purchase_code",
      ),
      purchaseLabel: purchase.displayLabel,
      name: sql<string>`${expense.name}`.as("expense_name"),
      date: sql<string | null>`${expense.date}`.as("expense_date"),
      orderedDate: sql<string | null>`${purchase.date}`.as("ordered_date"),
      vendor: sql<string | null>`${vendor.name}`.as("vendor_name"),
      vendorCode: sql<string | null>`${vendor.shortcode}`.as("vendor_code"),
      cost: expenseCostDollarsSql().as("cost"),
      productQuantity: expensePackCount().as("productQuantity"),
      lineKind: expense.lineKind,
      rn: sql<number>`row_number() OVER (PARTITION BY ${expense.productId} ORDER BY coalesce(${purchase.date}, ${expense.date}) DESC NULLS LAST, ${expense.createdAt} DESC, ${expense.id} DESC)`.as(
        "rn",
      ),
      totalCount:
        sql<number>`count(*) OVER (PARTITION BY ${expense.productId})::int`.as(
          "total_count",
        ),
    })
    .from(expense)
    .leftJoin(
      purchase,
      and(eq(expense.purchaseId, purchase.id), notDeleted(purchase)),
    )
    .leftJoin(vendor, and(eq(purchase.vendorId, vendor.id), notDeleted(vendor)))
    .where(and(notDeleted(expense), inArray(expense.productId, ids)))
    .as("ranked_expenses");
  return getDb(db)
    .select({
      id: ranked.id,
      productId: ranked.productId,
      expenseId: ranked.expenseId,
      purchaseId: ranked.purchaseId,
      purchaseCode: ranked.purchaseCode,
      purchaseLabel: ranked.purchaseLabel,
      name: ranked.name,
      date: ranked.date,
      orderedDate: ranked.orderedDate,
      vendor: ranked.vendor,
      vendorCode: ranked.vendorCode,
      cost: ranked.cost,
      productQuantity: ranked.productQuantity,
      lineKind: ranked.lineKind,
      totalCount: ranked.totalCount,
    })
    .from(ranked)
    .where(lte(ranked.rn, limitPerProduct))
    .orderBy(asc(ranked.productId), asc(ranked.rn));
}

export async function loadPhotoProductEvidence(
  db: Database,
  ids: ProductId[],
  actor: Pick<ActorContext, "userId">,
): Promise<Map<ProductId, PhotoProductEvidence>> {
  if (!ids.length) return new Map();
  // Pair queries two at a time to match the two-socket Worker request DB pool.
  const [products, externalIds] = await Promise.all([
    getDb(db)
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        brandId: vendor.shortcode,
        brandName: vendor.name,
        model: product.model,
        size: product.size,
        sizeSystem: product.sizeSystem,
        color: product.color,
        fit: product.fit,
        materialComposition: product.materialComposition,
        careInstructions: product.careInstructions,
        expectedQuantity: product.expectedQuantity,
        notes: product.notes,
        tags: product.tags,
        categoryId: product.categoryId,
      })
      .from(product)
      .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
      .where(and(inArray(product.id, ids), notDeleted(product))),
    getDb(db)
      .select({
        id: entityExternalId.id,
        entityId: entityExternalId.entityId,
        entityKind: entityExternalId.entityKind,
        source: entityExternalId.source,
        kind: entityExternalId.kind,
        externalId: entityExternalId.externalId,
        url: entityExternalId.url,
        isPrimary: entityExternalId.isPrimary,
        deletedAt: entityExternalId.deletedAt,
        createdAt: entityExternalId.createdAt,
        updatedAt: entityExternalId.updatedAt,
      })
      .from(entityExternalId)
      .where(
        and(
          inArray(entityExternalId.entityId, ids),
          notDeleted(entityExternalId),
        ),
      ),
  ]);
  const [covers, quantities] = await Promise.all([
    getProductCoverImageUrlsByProductIds(db, ids),
    loadProductQuantitySummaries(db, ids),
  ]);
  const [inventoryEntries, ownPhotosByProduct] = await Promise.all([
    loadProductInventoryEntries(db, ids),
    loadTopProductOwnPhotos(db, ids, OWN_PHOTO_LIMIT),
  ]);
  const [categories, expenseRows] = await Promise.all([
    loadCategorySummaries(
      db,
      products.flatMap((item) => (item.categoryId ? [item.categoryId] : [])),
    ),
    loadTopProductPurchaseLines(db, ids, PURCHASE_LINE_LIMIT),
  ]);
  const inventoryGroups = products.map(
    (item) => inventoryEntries.get(item.id) ?? [],
  );
  const [publicInventory, acceptedSourceLines] = await Promise.all([
    publicFieldEnvelopeRows({
      db,
      entity: "inventory",
      schema: productListInventoryEntryOut,
      rows: inventoryGroups.flat(),
    }),
    loadPhotoAcceptedSourceLines(db, expenseRows, actor),
  ]);
  let inventoryOffset = 0;
  const publicInventoryByProduct = new Map(
    products.map((item, index) => {
      const count = inventoryGroups[index]?.length ?? 0;
      const entries = publicInventory.slice(
        inventoryOffset,
        inventoryOffset + count,
      );
      inventoryOffset += count;
      return [item.id, entries];
    }),
  );
  const expenseCountByProduct = new Map<string, number>();
  const expensesByProduct = new Map<string, typeof expenseRows>();
  for (const row of expenseRows) {
    if (!row.productId) continue;
    if (!expenseCountByProduct.has(row.productId))
      expenseCountByProduct.set(row.productId, row.totalCount);
    const list = expensesByProduct.get(row.productId);
    if (list) list.push(row);
    else expensesByProduct.set(row.productId, [row]);
  }
  const externalIdsByProduct = new Map<string, typeof externalIds>();
  for (const entry of externalIds) {
    const list = externalIdsByProduct.get(entry.entityId);
    if (list) list.push(entry);
    else externalIdsByProduct.set(entry.entityId, [entry]);
  }
  const rows = products.map((item) => {
    const itemExternalIds = externalIdsByProduct.get(item.id) ?? [];
    return {
      id: parseShortcodeFor("product", item.shortcode),
      name: item.name,
      coverUrl: covers.get(item.id) ?? null,
      brandId: item.brandId,
      brandName: item.brandName,
      model: item.model,
      size: item.size,
      sizeSystem: item.sizeSystem,
      color: item.color,
      fit: item.fit,
      materialComposition: item.materialComposition,
      careInstructions: item.careInstructions,
      notes: item.notes,
      tags: item.tags,
      category: item.categoryId
        ? (categories.get(item.categoryId) ?? null)
        : null,
      externalIds: mapProductExternalIds(itemExternalIds),
      identifiers: itemExternalIds.map((entry) => entry.externalId),
      purchaseLineCount: expenseCountByProduct.get(item.id) ?? 0,
      stockReceiptAllowed:
        item.expectedQuantity !== 1 ||
        !publicInventoryByProduct
          .get(item.id)
          ?.some((entry) => entry.placement === "stock"),
      quantity: quantities.get(item.id),
      inventoryEntries: publicInventoryByProduct.get(item.id) ?? [],
      ownPhotos: ownPhotosByProduct.get(item.id) ?? [],
      purchaseLines: (expensesByProduct.get(item.id) ?? []).map((row) => ({
        expenseId: parseShortcodeFor("expense", row.expenseId),
        purchaseId: row.purchaseCode
          ? parseShortcodeFor("purchase", row.purchaseCode)
          : null,
        acceptedSourceLines: acceptedSourceLines.get(row.id) ?? [],
        purchaseLabel: row.purchaseLabel,
        name: row.name,
        date: row.orderedDate ?? row.date,
        dateLabel: row.orderedDate ? ("Ordered" as const) : ("Paid" as const),
        vendor: row.vendor,
        vendorId: row.vendorCode
          ? parseShortcodeFor("vendor", row.vendorCode)
          : null,
        cost: row.cost,
        productQuantity: row.productQuantity,
        movement:
          row.productQuantity == null
            ? ("unknown" as const)
            : row.cost != null && row.cost < 0
              ? row.productQuantity === 0
                ? ("adjusted" as const)
                : ("exited" as const)
              : row.productQuantity < 0
                ? ("exited" as const)
                : ("acquired" as const),
      })),
    };
  });
  const publicRows = await publicFieldEnvelopeRows({
    db,
    entity: "product",
    schema: photoProductEvidence,
    rows,
  });
  return new Map(
    products.map((item, index) => {
      const row = publicRows[index];
      if (!row)
        throw new Error(
          "Photo Product evidence batch changed result cardinality",
        );
      return [item.id, row];
    }),
  );
}
