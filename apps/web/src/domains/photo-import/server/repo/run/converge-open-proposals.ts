/**
 * Zero-LLM convergence of open photo-inventory proposals onto proven catalog
 * Products.
 *
 * A `create` proposal whose observed identity is *proven* (shared verified
 * GTIN, exact variant identifier, or the same Brand + model + color + size)
 * to be exactly one live Product is pre-bound to it: the original `create`
 * payload is kept as `review.observedIdentity`, `review.provenMatch` records
 * the proof, and only fields the target lacks are staged as optional
 * `productChanges`. A pre-bound proposal whose target later changes is
 * re-verified: still proven → its staged changes are refreshed; no longer
 * proven → it returns to `create` with nothing lost.
 *
 * Never calls a model, title similarity or visual similarity, never touches a
 * member-edited proposal (`origin = 'member'`), and honors photo-lineage
 * candidate vetoes. Each proposal is written in its own short transaction
 * that locks the Run row before reading Products (Run → Product), and the
 * post-commit hook keeps this out of any Product or money transaction.
 */
import type { ActorContext } from "@cubby/schemas/context";
import {
  GTIN_KIND,
  GTIN_SOURCE,
  normalizeGtin,
} from "@cubby/schemas/external-id";
import {
  parseShortcodeFor,
  type ImageId,
  type ProductCategoryId,
  type ProductId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  commitPhotoGroupProduct,
  photoGroupReview,
  type PhotoGroupProposalGroup,
  type PhotoGroupProposalOrigin,
  type PhotoGroupReview,
  type PhotoGroupStoredInventory,
} from "@cubby/schemas/photo-import-run";
import { combineLegacySize } from "@cubby/schemas/size";
import { and, asc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  photoBrandCreateInputFingerprint,
  photoProductSuggestions,
} from "~/domains/photo-import/server/repo/run/photo-review-evidence";
import {
  evaluateProvenIdentityMatch,
  findProvenProducts,
  loadVerifiedIdentifiers,
  productVariantColumns,
  type ProvenIdentityFields,
  type ProvenProductMatch,
} from "~/domains/product/server/repo/proven-identity";
import { appendDecisions } from "~/server/ai/fields/repo/append-decisions";
import { assignmentsInForce } from "~/server/ai/fields/repo/field-decisions";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  getDb,
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityExternalId,
  image,
  photoGroupProposal,
  photoRunImage,
  product,
  productCategory,
  run as runTable,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { canonicalJson } from "~/server/lib/canonical-json";
import { createLogger } from "~/server/observability/log";

const log = createLogger("photo-proposal-convergence");

const OPEN_RUN_STATUSES = ["running", "needs_review"] as const;
const DEFAULT_BATCH_SIZE = 100;

type ProposalRow = typeof photoGroupProposal.$inferSelect;
type PhotoObservedIdentity = NonNullable<PhotoGroupReview["observedIdentity"]>;
export type PhotoProductChanges = NonNullable<
  PhotoGroupReview["productChanges"]
>;
type ProvenMatch = NonNullable<PhotoGroupReview["provenMatch"]>;
type PhotoCreateFields = Extract<
  PhotoGroupProposalGroup["product"],
  { kind: "create" }
>["create"];

const storedCreate = commitPhotoGroupProduct.options[1].shape.create;

// ---------------------------------------------------------------------------
// Shared proposal staging (also used by `upsertProposal`)
// ---------------------------------------------------------------------------

/**
 * Stage an `existing` proposal's review exactly as approval re-checks it
 * (`assertPhotoProductReviewCurrent`): Brand-create fingerprint, explicit
 * field revisions, and field Suggestion keys. Mutates `input.review`.
 * `refreshSuggestions` recomputes every key instead of reusing retained ones.
 */
export async function stageExistingProductReview(
  txDb: Database,
  input: {
    productCode: string;
    review: PhotoGroupReview;
    imageCodes: string[];
    retained: PhotoGroupReview | null | undefined;
    origin: PhotoGroupProposalOrigin | null;
    refreshSuggestions?: boolean;
  },
): Promise<void> {
  const { review, retained } = input;
  review.brandCreateInputFingerprint = review.productChanges?.brandCreate
    ? retained?.brandCreateInputFingerprint &&
      retained.productChanges?.brandCreate &&
      canonicalJson(retained.productChanges.brandCreate) ===
        canonicalJson(review.productChanges.brandCreate)
      ? retained.brandCreateInputFingerprint
      : await photoBrandCreateInputFingerprint(
          txDb,
          input.productCode,
          input.imageCodes,
        )
    : undefined;
  review.fieldDecisionRevisions = Object.fromEntries(
    Object.entries(review.productChanges ?? {}).flatMap(([field, value]) => {
      if (
        value === undefined ||
        field === "brandCreate" ||
        field === "externalIds"
      )
        return [];
      const same = retained?.fieldSuggestions?.some(
        (candidate) =>
          candidate.field === field &&
          canonicalJson(candidate.value) === canonicalJson(value),
      );
      const revision = same
        ? retained?.fieldDecisionRevisions?.[field]
        : input.origin === "member"
          ? crypto.randomUUID()
          : undefined;
      return revision ? [[field, revision]] : [];
    }),
  );
  review.fieldSuggestions = await photoProductSuggestions(txDb, {
    productId: input.productCode,
    review,
    imageIds: input.imageCodes,
    retained: input.refreshSuggestions ? undefined : retained?.fieldSuggestions,
  });
}

/**
 * The stored form of a proposal review: Brand and category live in FK
 * columns, so their codes are nulled in `productChanges`.
 */
export function storedPhotoGroupReview(
  review: PhotoGroupReview,
): PhotoGroupReview {
  const changes =
    review.productChanges && Object.keys(review.productChanges).length
      ? { ...review.productChanges }
      : undefined;
  if (changes && "brandId" in changes) changes.brandId = null;
  if (changes && "categoryId" in changes) changes.categoryId = null;
  return { ...review, confirmation: null, productChanges: changes };
}

// ---------------------------------------------------------------------------
// Photo-lineage candidate vetoes
// ---------------------------------------------------------------------------

export function photoProductVetoCte(
  runId: RunId,
  imageIds?: readonly ImageId[],
) {
  const subjects = imageIds?.map((id) => `photo-candidate/${runId}/${id}`);
  return sql`
    WITH RECURSIVE latest AS (
      SELECT DISTINCT ON (subject, slot) subject, kind, value FROM "Decision"
      WHERE ${
        subjects
          ? sql`subject = ANY(${textArrayParam(subjects)})`
          : sql`subject LIKE ${`photo-candidate/${runId}/%`}`
      }
        AND channel = ${"veto"} AND field = ${"product"}
      ORDER BY subject, slot, at DESC, id DESC
    ), resolved(image_id, product_id) AS (
      SELECT split_part(subject, '/', 3), (value #>> '{}')::uuid
      FROM latest WHERE kind = ${"veto"}
      UNION
      SELECT r.image_id, e."mergedIntoId"
      FROM resolved r
      JOIN "Entity" e ON e.id = r.product_id
      WHERE e."mergedIntoId" IS NOT NULL
    )`;
}

/**
 * Live member vetoes of a Product for a run's photos, newest per slot:
 * image UUID → live vetoed Products. A veto follows the photo through
 * regrouping and follows the Product through merges.
 */
export async function loadPhotoProductVetoes(
  db: Database,
  runId: RunId,
  imageIds?: readonly ImageId[],
): Promise<Map<ImageId, Set<ProductId>>> {
  const out = new Map<ImageId, Set<ProductId>>();
  if (imageIds && imageIds.length === 0) return out;
  const rows = await getDb(db).execute<{
    imageId: ImageId;
    productId: ProductId;
  }>(sql`
    ${photoProductVetoCte(runId, imageIds)}
    SELECT r.image_id AS "imageId", p.id AS "productId"
    FROM resolved r
    JOIN "Product" p ON p.id = r.product_id
    WHERE ${notDeleted("p")}`);
  for (const { imageId, productId } of rows.rows) {
    const set = out.get(imageId) ?? new Set<ProductId>();
    set.add(productId);
    out.set(imageId, set);
  }
  return out;
}

export function vetoedProductIdsFor(
  vetoes: ReadonlyMap<ImageId, ReadonlySet<ProductId>>,
  imageIds: Iterable<ImageId>,
): ProductId[] {
  const out = new Set<ProductId>();
  for (const id of imageIds) for (const p of vetoes.get(id) ?? []) out.add(p);
  return [...out];
}

/** Record a member's veto of a pre-bound Product across a group's photo lineage. */
export async function recordPhotoProductVetoes(
  txDb: Database,
  actor: ActorContext,
  input: {
    runId: RunId;
    imageIds: readonly ImageId[];
    productId: ProductId;
    proposalHash: string;
  },
): Promise<void> {
  await appendDecisions(
    txDb,
    actor,
    [...new Set(input.imageIds)].map((imageId) => ({
      channel: "veto" as const,
      kind: "veto" as const,
      subject: `photo-candidate/${input.runId}/${imageId}`,
      field: "product",
      value: input.productId,
      proposalHash: `${input.proposalHash}:${imageId}`,
    })),
  );
}

/**
 * Canonical identity "distinct" Decisions between a committed Product and
 * each Product the member vetoed for these photos, so duplicate convergence
 * never merges them back together. Idempotent per pair.
 */
export async function recordDistinctFromVetoedProducts(
  txDb: Database,
  actor: ActorContext,
  input: {
    productId: ProductId;
    vetoedProductIds: readonly ProductId[];
  },
): Promise<number> {
  const q = repositoryQueries(txDb);
  let written = 0;
  for (const id of input.vetoedProductIds) {
    if (id === input.productId) continue;
    const mine = `product:${input.productId}`;
    const theirs = `product:${id}`;
    const [subject, other] = mine < theirs ? [mine, theirs] : [theirs, mine];
    const [existing] = await q
      .select({ kind: decision.kind })
      .from(decision)
      .where(
        and(
          eq(decision.channel, "identity"),
          eq(decision.subject, subject),
          eq(decision.slot, other),
        ),
      )
      .orderBy(sql`${decision.at} DESC, ${decision.id} DESC`)
      .limit(1);
    if (existing?.kind === "distinct") continue;
    await q.insert(decision).values({
      channel: "identity",
      subject,
      slot: other,
      field: other,
      kind: "distinct",
      value: other,
      other,
      actorKind:
        actor.channel === "system"
          ? "system"
          : actor.agentId
            ? "agent"
            : "member",
      actorId: actor.agentId ?? actor.userId,
    });
    written += 1;
  }
  return written;
}

// ---------------------------------------------------------------------------
// Proven binding (pure helpers + one zero-LLM lookup)
// ---------------------------------------------------------------------------

const OBSERVED_FIELDS = [
  "name",
  "brandId",
  "brandCreate",
  "categoryId",
  "model",
  "size",
  "sizeSystem",
  "color",
  "fit",
  "materialComposition",
  "careInstructions",
  "notes",
  "tags",
  "externalIds",
] as const satisfies readonly (keyof PhotoObservedIdentity)[];

/** Snapshot a `create` payload so switching back to `create` loses nothing. */
export function observedIdentityFromCreate(
  create: Partial<PhotoCreateFields>,
): PhotoObservedIdentity {
  const out: Record<string, unknown> = {};
  for (const field of OBSERVED_FIELDS) {
    const value = create[field];
    if (value !== undefined) out[field] = value;
  }
  // SAFETY: every key is copied from the same schema's fields.
  return out;
}

/** Canonical GTIN-14s from verified `gtin_14` external ids. */
function verifiedObservedGtins(
  externalIds: PhotoObservedIdentity["externalIds"],
): string[] {
  return [
    ...new Set(
      (externalIds ?? []).flatMap((id) =>
        id.kind === GTIN_KIND ? (normalizeGtin(id.externalId) ?? []) : [],
      ),
    ),
  ];
}

export type LiveProductIdentity = {
  id: ProductId;
  shortcode: string;
  brandId: string | null;
  model: string | null;
  size: string | null;
  color: string | null;
  fit: string | null;
  materialComposition: string | null;
  careInstructions: string | null;
  gtins: readonly string[];
};

const blank = (value: unknown) =>
  value === null ||
  value === undefined ||
  (typeof value === "string" && value.trim() === "");

const MISSING_ONLY_FIELDS = [
  "model",
  "size",
  "color",
  "fit",
  "materialComposition",
  "careInstructions",
] as const;

/**
 * Optional corrections a proven target lacks: never overwrites a value the
 * target holds, never proposes a field a person holds, and never adds a
 * barcode another Product owns.
 */
export function missingOnlyProductChanges(
  observed: PhotoObservedIdentity,
  target: LiveProductIdentity,
  options: {
    heldFields?: ReadonlySet<string>;
    foreignGtins?: ReadonlySet<string>;
  } = {},
): PhotoProductChanges {
  const held = options.heldFields ?? new Set<string>();
  const changes: PhotoProductChanges = {};
  if (observed.brandId && blank(target.brandId) && !held.has("brandId"))
    changes.brandId = observed.brandId;
  for (const field of MISSING_ONLY_FIELDS) {
    const value =
      field === "size"
        ? combineLegacySize(observed.size, observed.sizeSystem)
        : observed[field];
    if (!blank(value) && blank(target[field]) && !held.has(field))
      changes[field] = value;
  }
  if (!held.has("externalIds")) {
    const owned = new Set(
      target.gtins.flatMap((id) => normalizeGtin(id) ?? []),
    );
    const added = verifiedObservedGtins(observed.externalIds).filter(
      (id) => !owned.has(id) && !options.foreignGtins?.has(id),
    );
    if (added.length)
      changes.externalIds = added.map((externalId) => ({
        source: GTIN_SOURCE,
        kind: GTIN_KIND,
        externalId,
      }));
  }
  return changes;
}

/** Zero-LLM proof fields for an observed identity with resolved FK ids. */
export function provenFieldsForObserved(
  observed: PhotoObservedIdentity,
  resolved: {
    brandId: VendorId | null;
    categoryId: ProductCategoryId | null;
  },
): ProvenIdentityFields {
  return {
    name: observed.name ?? null,
    brandId: resolved.brandId,
    categoryId: resolved.categoryId,
    model: observed.model ?? null,
    color: observed.color ?? null,
    size: observed.size ?? null,
    sizeSystem: observed.sizeSystem ?? null,
    fit: observed.fit ?? null,
    gtins: verifiedObservedGtins(observed.externalIds),
  };
}

type ProvenPhotoBinding = {
  winner: ProvenProductMatch;
  observedIdentity: PhotoObservedIdentity;
  provenMatch: ProvenMatch;
  productChanges: PhotoProductChanges;
  /** FK for `productChanges.brandId`, when one is staged. */
  changeBrandId: VendorId | null;
};

async function loadLiveProductIdentity(
  db: Database,
  id: ProductId,
): Promise<LiveProductIdentity | null> {
  const [row] = await getDb(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      brandId: product.brandId,
      model: product.model,
      size: product.size,
      color: product.color,
      fit: product.fit,
      materialComposition: product.materialComposition,
      careInstructions: product.careInstructions,
    })
    .from(product)
    .where(and(eq(product.id, id), notDeleted(product)));
  if (!row) return null;
  const identifiers = await loadVerifiedIdentifiers(getDb(db), [row.id]);
  return { ...row, gtins: identifiers.get(row.id)?.gtins ?? [] };
}

const STAGED_PRODUCT_FIELDS = [
  "brandId",
  "model",
  "size",
  "color",
  "fit",
  "materialComposition",
  "careInstructions",
  "externalIds",
] as const;

/** Fields a person holds on this Product (newest assignment is not a release). */
async function heldProductFields(
  db: Database,
  id: ProductId,
): Promise<Set<string>> {
  const held = await assignmentsInForce(
    db,
    "product",
    id,
    STAGED_PRODUCT_FIELDS,
  );
  return new Set(held.keys());
}

async function foreignOwnedGtins(
  db: Database,
  gtins: readonly string[],
  target: ProductId,
): Promise<Set<string>> {
  if (!gtins.length) return new Set();
  const rows = await getDb(db)
    .select({
      entityId: entityExternalId.entityId,
      externalId: entityExternalId.externalId,
    })
    .from(entityExternalId)
    .innerJoin(
      product,
      and(eq(product.id, entityExternalId.entityId), notDeleted(product)),
    )
    .where(
      and(
        eq(entityExternalId.entityKind, "product"),
        eq(entityExternalId.kind, GTIN_KIND),
        inArray(entityExternalId.externalId, [...gtins]),
        notDeleted(entityExternalId),
      ),
    );
  return new Set(
    rows.flatMap((row) => (row.entityId === target ? [] : [row.externalId])),
  );
}

/**
 * The unique live Product proven to be `observed`, with the missing-only
 * changes to stage on it; null when none or several are proven.
 */
async function findProvenPhotoBinding(
  db: Database,
  input: {
    observed: PhotoObservedIdentity;
    brandId: VendorId | null;
    categoryId: ProductCategoryId | null;
    vetoedProductIds: readonly string[];
    previous?: ProvenMatch | null;
  },
): Promise<ProvenPhotoBinding | null> {
  const fields = provenFieldsForObserved(input.observed, input);
  const result = await findProvenProducts(db, {
    ...fields,
    excludeProductIds: input.vetoedProductIds,
  });
  if (result.status !== "unique" || !result.winner) return null;
  const winner = result.winner;
  const target = await loadLiveProductIdentity(db, winner.productId);
  if (!target) return null;
  const heldFields = await heldProductFields(db, winner.productId);
  const foreignGtins = await foreignOwnedGtins(
    db,
    fields.gtins ?? [],
    winner.productId,
  );
  const productChanges = missingOnlyProductChanges(input.observed, target, {
    heldFields,
    foreignGtins,
  });
  const productId = parseShortcodeFor("product", winner.shortcode);
  const keepPrevious =
    input.previous?.productId === productId &&
    input.previous.basis === winner.basis &&
    input.previous.matchedIdentifier ===
      (winner.matchedIdentifier?.slice(0, 200) ?? null);
  return {
    winner,
    observedIdentity: input.observed,
    provenMatch: {
      productId,
      basis: winner.basis,
      matchedAt: keepPrevious
        ? input.previous!.matchedAt
        : new Date().toISOString(),
      matchedIdentifier: winner.matchedIdentifier?.slice(0, 200) ?? null,
    },
    productChanges,
    changeBrandId: productChanges.brandId ? input.brandId : null,
  };
}

/**
 * Inline pre-binding for a freshly proposed agent `create` group (runs inside
 * the proposal transaction, after the Run row is locked). Mutates `group`
 * into an `existing` choice when exactly one live Product is proven.
 */
export async function preBindProvenPhotoGroup(
  txDb: Database,
  group: PhotoGroupProposalGroup,
  vetoedProductIds: readonly string[],
): Promise<boolean> {
  if (group.product.kind !== "create" || !group.review) return false;
  const create = group.product.create;
  const brandId = create.brandId
    ? await resolveLiveShortcode(txDb, create.brandId, "vendor")
    : null;
  const categoryId = create.categoryId
    ? await resolveLiveShortcode(txDb, create.categoryId, "productCategory")
    : null;
  const binding = await findProvenPhotoBinding(txDb, {
    observed: observedIdentityFromCreate(create),
    brandId,
    categoryId,
    vetoedProductIds,
  });
  if (!binding) return false;
  group.product = {
    kind: "existing",
    existingId: binding.provenMatch.productId,
  };
  group.review = {
    ...group.review,
    observedIdentity: binding.observedIdentity,
    provenMatch: binding.provenMatch,
    productChanges: Object.keys(binding.productChanges).length
      ? binding.productChanges
      : undefined,
  };
  if (group.inventory) group.inventory = withoutStockChoice(group.inventory);
  return true;
}

/** Stock decisions name one Product's entries, so they end when it changes. */
export function withoutStockChoice<T extends PhotoGroupStoredInventory>(
  inventory: T,
): T {
  return inventory.existingEntryId || inventory.anotherCopy
    ? {
        ...inventory,
        // A move's quantity is the old entry's whole count, not copies seen here.
        quantity: inventory.mode === "move" ? 1 : inventory.quantity,
        mode: "create" as const,
        existingEntryId: undefined,
        anotherCopy: undefined,
      }
    : inventory;
}

/**
 * Re-proves a pre-bound group after its photos changed, from the observed
 * facts that still have support. False when the proof is gone: the group is
 * then a new-Product draft again, keeping the member's own corrections.
 */
export async function reproveBoundPhotoGroup(
  txDb: Database,
  group: PhotoGroupProposalGroup,
  vetoedProductIds: readonly string[],
): Promise<boolean> {
  const review = group.review;
  if (group.product.kind !== "existing" || !review?.provenMatch) return true;
  const observed = review.observedIdentity ?? {};
  const binding = await findProvenPhotoBinding(txDb, {
    observed,
    brandId: observed.brandId
      ? await resolveLiveShortcode(txDb, observed.brandId, "vendor")
      : null,
    categoryId: observed.categoryId
      ? await resolveLiveShortcode(txDb, observed.categoryId, "productCategory")
      : null,
    vetoedProductIds,
    previous: review.provenMatch,
  });
  if (binding?.provenMatch.productId === group.product.existingId) {
    review.provenMatch = binding.provenMatch;
    return true;
  }
  const held = new Set(review.memberFields);
  const corrections = Object.fromEntries(
    Object.entries(review.productChanges ?? {}).filter(([field]) =>
      field === "externalIds"
        ? review.memberFields?.some((name) => name.startsWith("externalIds:"))
        : held.has(field),
    ),
  );
  const { brandId, brandCreate, ...rest } = observed;
  group.product = {
    kind: "create",
    create: storedCreate.parse({
      ...rest,
      ...("brandId" in corrections || "brandCreate" in corrections
        ? {}
        : { brandId, brandCreate }),
      name: observed.name ?? review.observedName,
      ...corrections,
    }),
  };
  review.provenMatch = null;
  review.observedIdentity = undefined;
  review.productChanges = undefined;
  review.fieldSuggestions = undefined;
  review.fieldDecisionRevisions = undefined;
  review.brandCreateInputFingerprint = undefined;
  review.confirmation = null;
  if (group.inventory) group.inventory = withoutStockChoice(group.inventory);
  return false;
}

// ---------------------------------------------------------------------------
// Open-proposal convergence
// ---------------------------------------------------------------------------

type ConvergeOpenPhotoProposalsResult = {
  scanned: number;
  preBound: number;
  restaged: number;
  skipped: number;
  remaining: number;
};

type RunContext = {
  runId: RunId;
  imageCodeById: Map<ImageId, string>;
  imageIdByCode: Map<string, ImageId>;
  vetoes: Map<ImageId, Set<ProductId>>;
};

type Outcome = "preBound" | "restaged" | "skipped";

const parseReview = (raw: unknown) => {
  if (!raw) return null;
  const parsed = photoGroupReview.safeParse(raw);
  return parsed.success ? parsed.data : null;
};

function liveImageCodes(row: ProposalRow, ctx: RunContext): string[] {
  return row.images.flatMap(
    (entry) => ctx.imageCodeById.get(entry.imageId) ?? [],
  );
}

function lineageImageIds(
  row: ProposalRow,
  review: PhotoGroupReview | null,
  ctx: RunContext,
): ImageId[] {
  return [
    ...new Set([
      ...row.images.map((entry) => entry.imageId),
      ...row.skip.map((entry) => entry.imageId),
      ...(review?.candidateScopeImageIds ?? []).flatMap(
        (code) => ctx.imageIdByCode.get(code) ?? [],
      ),
    ]),
  ];
}

async function brandCode(db: Database, id: VendorId | null) {
  if (!id) return null;
  const [row] = await getDb(db)
    .select({ shortcode: vendor.shortcode })
    .from(vendor)
    .where(and(eq(vendor.id, id), notDeleted(vendor)));
  return row ? parseShortcodeFor("vendor", row.shortcode) : null;
}

async function categoryCode(db: Database, id: ProductCategoryId | null) {
  if (!id) return null;
  const [row] = await getDb(db)
    .select({ shortcode: productCategory.shortcode })
    .from(productCategory)
    .where(and(eq(productCategory.id, id), notDeleted(productCategory)));
  return row ? parseShortcodeFor("productCategory", row.shortcode) : null;
}

/** The observed identity a row would be bound from, with resolved FK ids. */
async function observedForRow(
  db: Database,
  row: ProposalRow,
  review: PhotoGroupReview | null,
): Promise<{
  observed: PhotoObservedIdentity;
  brandId: VendorId | null;
  categoryId: ProductCategoryId | null;
} | null> {
  if (row.productKind === "create") {
    const create = storedCreate.safeParse(row.productCreate);
    if (!create.success) return null;
    const brand = await brandCode(db, row.productCreateBrandId);
    const category = await categoryCode(db, row.productCreateCategoryId);
    return {
      observed: observedIdentityFromCreate({
        ...create.data,
        brandId: brand,
        categoryId: category,
      }),
      brandId: brand ? row.productCreateBrandId : null,
      categoryId: category ? row.productCreateCategoryId : null,
    };
  }
  const observed = review?.observedIdentity;
  if (!observed || !review?.provenMatch) return null;
  const brandId = observed.brandId
    ? await resolveLiveShortcode(db, observed.brandId, "vendor")
    : null;
  const categoryId = observed.categoryId
    ? await resolveLiveShortcode(db, observed.categoryId, "productCategory")
    : null;
  return { observed, brandId, categoryId };
}

type Plan =
  | { kind: "skip" }
  | {
      kind: "bind";
      binding: ProvenPhotoBinding;
      review: PhotoGroupReview | null;
    }
  | { kind: "revert"; review: PhotoGroupReview };

async function planRow(
  db: Database,
  row: ProposalRow,
  ctx: RunContext,
): Promise<Plan> {
  if (row.state !== "proposed" || row.origin === "member")
    return { kind: "skip" };
  if (!liveImageCodes(row, ctx).length) return { kind: "skip" };
  const review = parseReview(row.review);
  if (row.productKind === "existing" && !review?.provenMatch)
    return { kind: "skip" };
  const identity = await observedForRow(db, row, review);
  if (!identity) return { kind: "skip" };
  const binding = await findProvenPhotoBinding(db, {
    ...identity,
    vetoedProductIds: vetoedProductIdsFor(
      ctx.vetoes,
      lineageImageIds(row, review, ctx),
    ),
    previous: review?.provenMatch,
  });
  if (binding) return { kind: "bind", binding, review };
  return row.productKind === "existing" && review
    ? { kind: "revert", review }
    : { kind: "skip" };
}

const suggestionKey = (review: PhotoGroupReview | null | undefined) =>
  canonicalJson(
    (review?.fieldSuggestions ?? [])
      .map((entry) => ({ id: entry.id, field: entry.field }))
      .sort((a, b) => a.field.localeCompare(b.field)),
  );

function eligibleChangeFields(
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

function bindingReviewPreview(
  row: ProposalRow,
  plan: Extract<Plan, { kind: "bind" }>,
): { changed: boolean; hasEligibleChanges: boolean } {
  const { binding } = plan;
  const previous = plan.review;
  const productChanges = Object.keys(binding.productChanges).length
    ? binding.productChanges
    : undefined;
  const next: PhotoGroupReview = {
    ...(previous ?? {
      observedName: binding.observedIdentity.name ?? row.groupKey,
      unresolvedReason: null,
      stockIntent: row.inventory ? "receive" : "evidence",
    }),
    observedIdentity: binding.observedIdentity,
    provenMatch: binding.provenMatch,
    productChanges,
    confirmation: null,
  };
  const sameTarget =
    row.productKind === "existing" &&
    row.productId === binding.winner.productId;
  const eligible = eligibleChangeFields(productChanges);
  if (!sameTarget) {
    return { changed: true, hasEligibleChanges: eligible.length > 0 };
  }
  const stored = storedPhotoGroupReview(next);
  const retainedSuggestions = previous?.fieldSuggestions ?? [];
  const suggestionsCoverEligible =
    retainedSuggestions.length === eligible.length &&
    eligible.every(([field, value]) =>
      retainedSuggestions.some(
        (candidate) =>
          candidate.field === field &&
          canonicalJson(candidate.value) === canonicalJson(value),
      ),
    );
  const brandCreateChanged = Boolean(
    productChanges?.brandCreate &&
    (!previous?.brandCreateInputFingerprint ||
      canonicalJson(previous.productChanges?.brandCreate ?? null) !==
        canonicalJson(productChanges.brandCreate)),
  );
  const unchanged =
    canonicalJson(stored.productChanges ?? null) ===
      canonicalJson(previous?.productChanges ?? null) &&
    (row.productCreateBrandId ?? null) === binding.changeBrandId &&
    canonicalJson(previous?.provenMatch ?? null) ===
      canonicalJson(binding.provenMatch) &&
    suggestionsCoverEligible &&
    !brandCreateChanged;
  return { changed: !unchanged, hasEligibleChanges: eligible.length > 0 };
}

async function prepareBindingReview(
  db: Database,
  ctx: RunContext,
  row: ProposalRow,
  plan: Extract<Plan, { kind: "bind" }>,
): Promise<{ stored: PhotoGroupReview; changed: boolean }> {
  const { binding } = plan;
  const previous = plan.review;
  const productChanges = Object.keys(binding.productChanges).length
    ? binding.productChanges
    : undefined;
  const next: PhotoGroupReview = {
    ...(previous ?? {
      observedName: binding.observedIdentity.name ?? row.groupKey,
      unresolvedReason: null,
      stockIntent: row.inventory ? "receive" : "evidence",
    }),
    observedIdentity: binding.observedIdentity,
    provenMatch: binding.provenMatch,
    productChanges,
    confirmation: null,
  };
  const sameTarget =
    row.productKind === "existing" &&
    row.productId === binding.winner.productId;
  await stageExistingProductReview(db, {
    productCode: binding.provenMatch.productId,
    review: next,
    imageCodes: liveImageCodes(row, ctx),
    retained: sameTarget ? previous : null,
    origin: row.origin ?? null,
    refreshSuggestions: true,
  });
  const stored = storedPhotoGroupReview(next);
  const unchanged =
    sameTarget &&
    canonicalJson(stored.productChanges ?? null) ===
      canonicalJson(previous?.productChanges ?? null) &&
    (row.productCreateBrandId ?? null) === binding.changeBrandId &&
    suggestionKey(stored) === suggestionKey(previous) &&
    canonicalJson(previous?.provenMatch ?? null) ===
      canonicalJson(binding.provenMatch);
  return { stored, changed: !unchanged };
}

async function writeBinding(
  txDb: Database,
  ctx: RunContext,
  row: ProposalRow,
  plan: Extract<Plan, { kind: "bind" }>,
): Promise<Outcome> {
  const { binding } = plan;
  const { stored, changed } = await prepareBindingReview(txDb, ctx, row, plan);
  if (!changed) return "skipped";
  const inventory =
    row.productId !== binding.winner.productId && row.inventory
      ? withoutStockChoice(row.inventory)
      : row.inventory;
  await getDb(txDb)
    .update(photoGroupProposal)
    .set({
      productKind: "existing",
      productId: binding.winner.productId,
      productCreate: null,
      productCreateBrandId: binding.changeBrandId,
      productCreateCategoryId: null,
      inventory,
      review: stored,
      conflictProductIds: null,
      lastError: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(photoGroupProposal.id, row.id),
        eq(photoGroupProposal.state, "proposed"),
      ),
    );
  return row.productKind === "create" ? "preBound" : "restaged";
}

async function writeRevert(
  txDb: Database,
  row: ProposalRow,
  review: PhotoGroupReview,
): Promise<Outcome> {
  const observed = review.observedIdentity;
  if (!observed) return "skipped";
  const { brandId: brandCode, categoryId: categoryCode, ...rest } = observed;
  const create = storedCreate.safeParse({
    ...rest,
    name: observed.name ?? review.observedName,
  });
  if (!create.success) return "skipped";
  const brandId = brandCode
    ? await resolveLiveShortcode(txDb, brandCode, "vendor")
    : null;
  const categoryId = categoryCode
    ? await resolveLiveShortcode(txDb, categoryCode, "productCategory")
    : null;
  const {
    productChanges: _changes,
    fieldSuggestions: _suggestions,
    fieldDecisionRevisions: _revisions,
    brandCreateInputFingerprint: _fingerprint,
    observedIdentity: _observed,
    ...kept
  } = review;
  const inventory = row.inventory && withoutStockChoice(row.inventory);
  await getDb(txDb)
    .update(photoGroupProposal)
    .set({
      productKind: "create",
      productId: null,
      productCreate: {
        ...create.data,
        brandId: undefined,
        categoryId: undefined,
      },
      productCreateBrandId: brandId,
      productCreateCategoryId: categoryId,
      inventory,
      review: { ...kept, provenMatch: null, confirmation: null },
      conflictProductIds: null,
      lastError: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(photoGroupProposal.id, row.id),
        eq(photoGroupProposal.state, "proposed"),
      ),
    );
  return "restaged";
}

/** One proposal, one short transaction: Run row first, then Products. */
async function convergeRow(
  db: Database,
  ctx: RunContext,
  rowId: string,
): Promise<Outcome> {
  return withTransactionDatabase(db, async (txDb) => {
    const [locked] = await getDb(txDb)
      .select({ status: runTable.status, purpose: runTable.purpose })
      .from(runTable)
      .where(and(eq(runTable.id, ctx.runId), notDeleted(runTable)))
      .for("update");
    if (
      !locked ||
      locked.purpose !== "photo_inventory" ||
      !OPEN_RUN_STATUSES.some((status) => status === locked.status)
    )
      return "skipped";
    const [row] = await getDb(txDb)
      .select()
      .from(photoGroupProposal)
      .where(eq(photoGroupProposal.id, rowId));
    if (!row) return "skipped";
    // The Run lock fences proposal replacements and member vetoes. Recheck
    // the live attachments as well, while preserving historical veto lineage.
    if (!row.images.length) return "skipped";
    const runImages = await getDb(txDb)
      .select({
        id: image.id,
        shortcode: image.shortcode,
        deletedAt: image.deletedAt,
      })
      .from(photoRunImage)
      .innerJoin(image, eq(image.id, photoRunImage.imageId))
      .where(eq(photoRunImage.runId, ctx.runId));
    const rowImageIds = new Set(row.images.map(({ imageId }) => imageId));
    const imageCodeById = new Map<ImageId, string>();
    const imageIdByCode = new Map<string, ImageId>();
    let hasLiveRowImage = false;
    for (const entry of runImages) {
      imageIdByCode.set(entry.shortcode, entry.id);
      if (entry.deletedAt === null) {
        imageCodeById.set(entry.id, entry.shortcode);
        if (rowImageIds.has(entry.id)) hasLiveRowImage = true;
      }
    }
    if (!hasLiveRowImage) return "skipped";
    const freshCtx: RunContext = {
      ...ctx,
      imageCodeById,
      imageIdByCode,
      vetoes: await loadPhotoProductVetoes(txDb, ctx.runId),
    };
    const plan = await planRow(txDb, row, freshCtx);
    const outcome =
      plan.kind === "bind"
        ? await writeBinding(txDb, freshCtx, row, plan)
        : plan.kind === "revert"
          ? await writeRevert(txDb, row, plan.review)
          : "skipped";
    if (outcome !== "skipped")
      await recordChange(txDb, {
        kind: "source",
        categories: ["run"],
        ringFromBackground: true,
      });
    return outcome;
  });
}

async function loadRunContexts(
  db: Database,
  runIds: readonly RunId[],
): Promise<Map<RunId, RunContext>> {
  const out = new Map<RunId, RunContext>();
  if (!runIds.length) return out;
  const rows = await getDb(db)
    .select({
      runId: photoRunImage.runId,
      imageId: photoRunImage.imageId,
      shortcode: image.shortcode,
      deletedAt: image.deletedAt,
    })
    .from(photoRunImage)
    .innerJoin(image, eq(image.id, photoRunImage.imageId))
    .where(inArray(photoRunImage.runId, runIds));
  for (const runId of runIds) {
    out.set(runId, {
      runId,
      imageCodeById: new Map(),
      imageIdByCode: new Map(),
      vetoes: await loadPhotoProductVetoes(db, runId),
    });
  }
  for (const row of rows) {
    const ctx = out.get(row.runId);
    if (!ctx) continue;
    if (row.deletedAt === null)
      ctx.imageCodeById.set(row.imageId, row.shortcode);
    ctx.imageIdByCode.set(row.shortcode, row.imageId);
  }
  return out;
}

type TargetIdentity = ProvenIdentityFields & { id: ProductId };

async function loadTargetIdentities(
  db: Database,
  productIds: readonly ProductId[],
): Promise<TargetIdentity[]> {
  if (!productIds.length) return [];
  const rows = await getDb(db)
    .select({
      id: product.id,
      name: product.name,
      aliases: product.aliases,
      brandId: product.brandId,
      categoryId: product.categoryId,
      model: product.model,
      color: product.color,
      size: product.size,
      fit: product.fit,
      ...productVariantColumns,
    })
    .from(product)
    .where(and(inArray(product.id, [...productIds]), notDeleted(product)));
  const identifiers = await loadVerifiedIdentifiers(
    getDb(db),
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({ ...row, ...identifiers.get(row.id) }));
}

/** Cheap in-memory gate: could this create row be proven to any changed Product? */
function mayProveAgainst(
  row: ProposalRow,
  targets: readonly TargetIdentity[],
): boolean {
  const create = storedCreate.safeParse(row.productCreate);
  if (!create.success) return false;
  const incoming = provenFieldsForObserved(
    observedIdentityFromCreate(create.data),
    {
      brandId: row.productCreateBrandId,
      categoryId: row.productCreateCategoryId,
    },
  );
  return targets.some(
    (target) => evaluateProvenIdentityMatch(incoming, target).proven,
  );
}

/**
 * Pre-bind and re-stage open photo proposals. With `productIds`, narrow
 * new-Product proposals to likely matches. Recheck all pre-bound proposals
 * because a changed Product can become a rival to an existing match.
 */
export async function convergeOpenPhotoProposalsForProducts(
  db: Database,
  options: {
    productIds?: readonly ProductId[];
    runIds?: readonly RunId[];
    dryRun?: boolean;
    /** Null drains the selected snapshot without rescanning changed proposals. */
    batchSize?: number | null;
  } = {},
): Promise<ConvergeOpenPhotoProposalsResult> {
  const result: ConvergeOpenPhotoProposalsResult = {
    scanned: 0,
    preBound: 0,
    restaged: 0,
    skipped: 0,
    remaining: 0,
  };
  if (options.productIds && options.productIds.length === 0) return result;
  if (options.runIds && options.runIds.length === 0) return result;
  const batchSize =
    options.batchSize === null
      ? Infinity
      : Math.max(1, Math.min(options.batchSize ?? DEFAULT_BATCH_SIZE, 500));
  const productIds = options.productIds
    ? [...new Set(options.productIds)]
    : null;

  // Always load all pre-bound proposals alongside `create` rows when
  // `productIds` is supplied: a newly created or edited rival Product B can
  // make a pre-bound proposal targeting live Product A ambiguous and require
  // reverting it back to `create`.
  const rows = await getDb(db)
    .select({ row: photoGroupProposal })
    .from(photoGroupProposal)
    .innerJoin(runTable, eq(runTable.id, photoGroupProposal.runId))
    .where(
      and(
        eq(runTable.purpose, "photo_inventory"),
        inArray(runTable.status, [...OPEN_RUN_STATUSES]),
        notDeleted(runTable),
        options.runIds ? inArray(runTable.id, [...options.runIds]) : undefined,
        eq(photoGroupProposal.state, "proposed"),
        or(
          isNull(photoGroupProposal.origin),
          ne(photoGroupProposal.origin, "member"),
        ),
        or(
          eq(photoGroupProposal.productKind, "create"),
          sql`${photoGroupProposal.review}->'provenMatch'->>'productId' IS NOT NULL`,
        ),
      ),
    )
    .orderBy(
      asc(photoGroupProposal.runId),
      asc(photoGroupProposal.createdAt),
      asc(photoGroupProposal.groupKey),
    );

  const targets = productIds ? await loadTargetIdentities(db, productIds) : [];
  const candidates = rows.filter(({ row }) =>
    productIds && row.productKind === "create"
      ? mayProveAgainst(row, targets)
      : true,
  );
  const runIds = [...new Set(candidates.map(({ row }) => row.runId))];
  const contexts = await loadRunContexts(db, runIds);
  let changed = false;
  let index = 0;
  for (
    ;
    index < candidates.length && result.preBound + result.restaged < batchSize;
    index += 1
  ) {
    const { row } = candidates[index]!;
    result.scanned += 1;
    const ctx = contexts.get(row.runId);
    if (!ctx) {
      result.skipped += 1;
      continue;
    }
    try {
      // A read-only plan first so a no-op never opens a write transaction.
      const plan = await planRow(db, row, ctx);
      if (plan.kind === "skip") {
        result.skipped += 1;
        continue;
      }
      if (plan.kind === "bind") {
        const preview = bindingReviewPreview(row, plan);
        if (
          !preview.changed &&
          (options.dryRun || !preview.hasEligibleChanges)
        ) {
          result.skipped += 1;
          continue;
        }
      }
      if (options.dryRun) {
        if (plan.kind === "bind" && row.productKind === "create")
          result.preBound += 1;
        else result.restaged += 1;
        continue;
      }
      const outcome = await convergeRow(db, ctx, row.id);
      result[outcome] += 1;
      if (outcome !== "skipped") changed = true;
    } catch (error) {
      result.skipped += 1;
      log.warn("Open photo proposal convergence skipped a proposal", {
        runId: row.runId,
        groupKey: row.groupKey,
        error: String(error),
      });
    }
  }
  result.remaining = candidates.length - index;
  if (changed) log.info("Converged open photo proposals", { ...result });
  return result;
}

/** Converge after the enclosing Product transaction commits (never inside it). */
export async function convergeOpenPhotoProposalsForProductsAfterCommit(
  tx: DrizzleTransaction,
  productIds: readonly ProductId[],
): Promise<void> {
  if (productIds.length === 0) return;
  await runAfterCommit(tx, {
    key: "converge-open-photo-proposals-for-products",
    items: [...productIds],
    flush: async (db, ids) => {
      await convergeOpenPhotoProposalsForProducts(db, {
        productIds: [...new Set(ids)],
        batchSize: null,
      }).catch((error) =>
        log.warn("Open photo proposal convergence failed", {
          error: String(error),
        }),
      );
    },
  });
}

/**
 * Drain one open Run before advancing catch-up's Run cursor. A Run has at
 * most one live proposed group per photo, so processing one roster keeps
 * work bounded and never re-plans earlier groups to reach the tail.
 */
export async function convergeOpenPhotoProposalsPage(
  db: Database,
  after?: RunId | null,
): Promise<RunId | null> {
  const [current, next] = await getDb(db)
    .select({ id: runTable.id })
    .from(runTable)
    .where(
      and(
        eq(runTable.purpose, "photo_inventory"),
        inArray(runTable.status, [...OPEN_RUN_STATUSES]),
        notDeleted(runTable),
        after ? gt(runTable.id, after) : undefined,
      ),
    )
    .orderBy(asc(runTable.id))
    .limit(2);
  if (!current) return null;
  await convergeOpenPhotoProposalsForProducts(db, {
    runIds: [current.id],
    batchSize: null,
  });
  return next ? current.id : null;
}
