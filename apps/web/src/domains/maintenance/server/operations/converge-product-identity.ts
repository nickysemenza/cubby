import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  productId as productIdSchema,
  vendorId as vendorIdSchema,
  type ProductId,
  type VendorId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import {
  convergeProductIdentityInputSchema,
  convergeProductIdentityOutSchema,
  type ConvergeProductIdentityInput,
  type ConvergeProductIdentityOut,
} from "@cubby/schemas/maintenance";
import { extractedPurchaseLine } from "@cubby/schemas/purchase-import";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { assignmentsInForce } from "~/server/ai/fields/repo/field-decisions";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { convergeOpenPhotoProposalsForProducts } from "~/server/domains/photo-import/repo/run/converge-open-proposals";
import { convergePhotoPurchaseDuplicatesPage } from "~/server/domains/product/operations/converge-duplicates";
import { updateProduct } from "~/server/domains/product/repo/crud";
import {
  compareNormalizedSize,
  extractOrderLineStructuredIdentity,
  normalizeExactColor,
  normalizeProvenModel,
  normalizeSizeValue,
  type OrderLineStructuredIdentity,
  type SellerVendorRef,
} from "~/server/domains/product/repo/proven-identity";
import { reconsiderAllUnboundOrderLines } from "~/server/domains/purchase-import/repo/retained-product-reconsideration";
import { orderLineProductFields } from "~/server/domains/purchase-import/repo/writer";
import { acceptedOrderLinesSql } from "~/server/domains/purchase-money/repo/accepted-order-read";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import { AppError } from "~/server/errors/app-error";
import { isUniqueViolation } from "~/server/errors/db-errors";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Product fields the backfill may fill from retained order lines. */
const BACKFILL_FIELDS = ["brandId", "model", "color", "size"] as const;
const BACKFILL_HELD_FIELDS = [...BACKFILL_FIELDS, "sizeSystem"] as const;
type BackfillField = (typeof BACKFILL_FIELDS)[number];

export type AgreedStructuredIdentity = {
  brandId: VendorId | null;
  model: string | null;
  color: string | null;
  size: string | null;
  sizeSystem: string | null;
};

/**
 * The structured identity every linked order line agrees on. A field is kept
 * only when the lines that state it name one value (compared by canonical
 * key); lines silent on a field never veto it, two different values do.
 */
export function agreedStructuredIdentity(
  identities: readonly Pick<
    OrderLineStructuredIdentity,
    "brandId" | "model" | "color" | "size" | "sizeSystem"
  >[],
): AgreedStructuredIdentity {
  const agree = <T>(
    values: readonly (T | null | undefined)[],
    key: (value: T) => string | null,
  ): T | null => {
    let chosen: T | null = null;
    let chosenKey: string | null = null;
    for (const value of values) {
      if (value === null || value === undefined) continue;
      const valueKey = key(value);
      if (valueKey === null) continue;
      if (chosenKey === null) {
        chosen = value;
        chosenKey = valueKey;
      } else if (chosenKey !== valueKey) return null;
    }
    return chosen;
  };
  let chosenSize: { size: string; system: string | null } | null = null;
  for (const identity of identities) {
    const rawSize = identity.size?.trim();
    if (!rawSize) continue;
    if (!normalizeSizeValue(rawSize, identity.sizeSystem).size) continue;
    const rawSystem = identity.sizeSystem?.trim() || null;
    if (!chosenSize) {
      chosenSize = { size: rawSize, system: rawSystem };
      continue;
    }
    if (
      compareNormalizedSize(
        { size: chosenSize.size, sizeSystem: chosenSize.system },
        { size: rawSize, sizeSystem: rawSystem },
      ) !== "same"
    ) {
      chosenSize = null;
      break;
    }
    if (!chosenSize.system && rawSystem)
      chosenSize = { size: rawSize, system: rawSystem };
  }
  return {
    brandId: agree(
      identities.map((identity) => identity.brandId),
      (value) => value,
    ),
    model: agree(
      identities.map((identity) => identity.model?.trim()),
      normalizeProvenModel,
    ),
    color: agree(
      identities.map((identity) => identity.color?.trim()),
      normalizeExactColor,
    ),
    size: chosenSize?.size ?? null,
    sizeSystem: chosenSize?.system ?? null,
  };
}

export type BackfillPlan = {
  patch: Partial<{
    brandId: VendorId;
    model: string;
    color: string;
    size: string;
    sizeSystem: string;
  }>;
  /** Fields a person holds (cleared or chose), never refilled. */
  held: BackfillField[];
};

/**
 * Fill only the Product's empty fields, skipping any a person holds. The size
 * system rides with a filled size when the Product has none.
 */
export function planStructuredBackfill(
  current: {
    brandId: string | null;
    model: string | null;
    color: string | null;
    size: string | null;
    sizeSystem: string | null;
  },
  agreed: AgreedStructuredIdentity,
  heldFields: ReadonlySet<string>,
): BackfillPlan {
  const plan: BackfillPlan = { patch: {}, held: [] };
  const fillable = (field: BackfillField) => {
    if (current[field] !== null || agreed[field] === null) return false;
    if (!heldFields.has(field)) return true;
    plan.held.push(field);
    return false;
  };
  if (fillable("brandId") && agreed.brandId)
    plan.patch.brandId = agreed.brandId;
  if (fillable("model") && agreed.model) plan.patch.model = agreed.model;
  if (fillable("color") && agreed.color) plan.patch.color = agreed.color;
  if (fillable("size") && agreed.size) {
    plan.patch.size = agreed.size;
    if (
      current.sizeSystem === null &&
      agreed.sizeSystem &&
      !heldFields.has("sizeSystem")
    )
      plan.patch.sizeSystem = agreed.sizeSystem;
  }
  return plan;
}

const productRow = z.object({
  id: productIdSchema,
  shortcode: z.string(),
  name: z.string(),
  brandId: z.string().nullable(),
  model: z.string().nullable(),
  color: z.string().nullable(),
  size: z.string().nullable(),
  sizeSystem: z.string().nullable(),
});

const linkedLine = z.object({
  productId: productIdSchema,
  vendorId: z.uuid(),
  retainedLine: z.unknown(),
});

const sellerRow = z.object({
  id: vendorIdSchema,
  name: z.string(),
  aliases: z.array(z.string()).nullable(),
  issuerSource: z.string().nullable(),
});

/** Live Products with an empty structured field and an accepted order line. */
const backfillCandidatesSql = sql`
  WITH linked AS (
    SELECT DISTINCT coalesce(expense."productId", line."productId") AS "productId"
    FROM ${acceptedOrderLinesSql} line
    LEFT JOIN "Expense" expense ON expense.id = line."expenseId" AND ${notDeleted("expense")}
    WHERE coalesce(expense."productId", line."productId") IS NOT NULL
  )
  SELECT p.id, p.shortcode, p.name, p."brandId"::text AS "brandId", p.model, p.color, p.size, p."sizeSystem"
  FROM "Product" p JOIN linked ON linked."productId" = p.id
  WHERE ${notDeleted("p")}
    AND (p."brandId" IS NULL OR p.model IS NULL OR p.color IS NULL OR p.size IS NULL)`;

async function loadLinkedLines(db: Database, ids: readonly ProductId[]) {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT coalesce(expense."productId", line."productId") AS "productId",
      observation."vendorId",
      line.extraction->'candidate'->'lines'->line."lineIndex" AS "retainedLine"
    FROM ${acceptedOrderLinesSql} line
    JOIN "SourceOrderObservation" observation ON observation.id = line."sourceOrderId"
    LEFT JOIN "Expense" expense ON expense.id = line."expenseId" AND ${notDeleted("expense")}
    WHERE coalesce(expense."productId", line."productId") = ANY(${uuidArrayParam(ids)})`);
  return z.array(linkedLine).parse(rows);
}

async function loadSellers(
  db: Database,
  vendorIds: readonly string[],
): Promise<Map<string, SellerVendorRef>> {
  if (vendorIds.length === 0) return new Map();
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT DISTINCT ON (v.id) v.id, v.name, v.aliases, issuer.slug AS "issuerSource"
    FROM "Vendor" v
    LEFT JOIN "ExternalSource" issuer ON issuer."vendorId" = v.id AND issuer.issuer = true
    WHERE v.id = ANY(${uuidArrayParam(vendorIds)}) AND ${notDeleted("v")}
    ORDER BY v.id, issuer.slug`);
  return new Map(
    z
      .array(sellerRow)
      .parse(rows)
      .map((row) => [
        row.id,
        {
          id: row.id,
          name: row.name,
          aliases: row.aliases,
          issuerSource: row.issuerSource,
        },
      ]),
  );
}

async function loadFreshProduct(
  db: Database,
  id: ProductId,
): Promise<z.infer<typeof productRow> | null> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.name, p."brandId"::text AS "brandId", p.model, p.color, p.size, p."sizeSystem"
    FROM "Product" p
    WHERE p.id = ${id}::uuid AND ${notDeleted("p")}
    LIMIT 1`);
  const [row] = z.array(productRow).parse(rows);
  return row ?? null;
}

/** Another live Product already has this name and Brand (`Product_name_brandId_key`). */
async function brandPeerExists(
  db: Database,
  row: z.infer<typeof productRow>,
  brandId: string,
): Promise<boolean> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT 1 FROM "Product" peer
    WHERE peer.name = ${row.name} AND peer."brandId" = ${brandId}::uuid
      AND peer.id <> ${row.id}::uuid AND ${notDeleted("peer")}
    LIMIT 1`);
  return rows.length > 0;
}

async function vendorShortcode(db: Database, id: VendorId) {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT v.shortcode FROM "Vendor" v WHERE v.id = ${id}::uuid AND ${notDeleted("v")}`);
  const [row] = z.array(z.object({ shortcode: z.string() })).parse(rows);
  return row ? parseShortcodeFor("vendor", row.shortcode) : null;
}

const isBrandNameCollision = (error: unknown) =>
  (error instanceof AppError && error.reason === "PRODUCT_ALREADY_EXISTS") ||
  isUniqueViolation(error, "Product_name_brandId_key");

const BACKFILL_PAGE_SIZE = 200;

async function backfillStructuredIdentity(
  db: Database,
  actor: ActorContext,
  input: ConvergeProductIdentityInput,
): Promise<ConvergeProductIdentityOut["backfillStructuredIdentity"]> {
  const queries = repositoryQueries(db);
  const maxScan = Math.max(input.batchSize * 10, 1000);
  const vendorCodes = new Map<VendorId, VendorShortcode | null>();
  const resolveVendorCode = async (id: VendorId) => {
    if (vendorCodes.has(id)) return vendorCodes.get(id) ?? null;
    const code = await vendorShortcode(db, id);
    vendorCodes.set(id, code);
    return code;
  };
  let cursorId: string | null = input.afterProductId
    ? await resolveOrThrow(db, "product", input.afterProductId)
    : null;
  let lastShortcode: string | null = null;
  let stoppedEarly = false;

  const counts: ConvergeProductIdentityOut["backfillStructuredIdentity"] = {
    scanned: 0,
    updated: 0,
    skippedCollisions: 0,
    skippedMemberCleared: 0,
    remaining: 0,
    nextAfterProductId: null,
  };

  while (counts.scanned < maxScan && counts.updated < input.batchSize) {
    const pageLimit = Math.min(BACKFILL_PAGE_SIZE, maxScan - counts.scanned);
    const rows = z
      .array(productRow)
      .parse(
        (
          await queries.execute<Record<string, unknown>>(
            cursorId
              ? sql`SELECT * FROM (${backfillCandidatesSql}) candidates WHERE candidates.id > ${cursorId}::uuid ORDER BY candidates.id LIMIT ${pageLimit}`
              : sql`SELECT * FROM (${backfillCandidatesSql}) candidates ORDER BY candidates.id LIMIT ${pageLimit}`,
          )
        ).rows,
      );
    if (rows.length === 0) break;

    const ids = rows.map((row) => row.id);
    const lines = await loadLinkedLines(db, ids);
    const sellers = await loadSellers(db, [
      ...new Set(lines.map((line) => line.vendorId)),
    ]);
    const identities = new Map<string, AgreedStructuredIdentity[]>();
    for (const line of lines) {
      const parsed = extractedPurchaseLine.safeParse(line.retainedLine);
      if (!parsed.success) continue;
      const identity = await extractOrderLineStructuredIdentity(
        db,
        parsed.data,
        sellers.get(line.vendorId) ?? null,
      );
      const writable = orderLineProductFields(parsed.data, identity);
      identities.set(line.productId, [
        ...(identities.get(line.productId) ?? []),
        {
          brandId: writable.brandId
            ? parseEntityId("vendor", writable.brandId)
            : null,
          model: writable.model ?? null,
          color: writable.color ?? null,
          size: writable.size ?? null,
          sizeSystem: writable.sizeSystem ?? null,
        },
      ]);
    }

    for (const row of rows) {
      counts.scanned += 1;
      cursorId = row.id;
      lastShortcode = row.shortcode;

      const agreed = agreedStructuredIdentity(identities.get(row.id) ?? []);
      const preliminary = planStructuredBackfill(row, agreed, new Set());
      if (Object.keys(preliminary.patch).length === 0) continue;

      // Re-check canonical assignmentsInForce (and live columns right before
      // writing) so a concurrent member edit or clear is never overwritten.
      const current = input.dryRun ? row : await loadFreshProduct(db, row.id);
      if (!current) continue;
      const heldFields = new Set(
        (
          await assignmentsInForce(
            db,
            "product",
            current.id,
            BACKFILL_HELD_FIELDS,
          )
        ).keys(),
      );
      const plan = planStructuredBackfill(current, agreed, heldFields);
      counts.skippedMemberCleared += plan.held.length;
      const { patch } = plan;
      if (
        patch.brandId &&
        (await brandPeerExists(db, current, patch.brandId))
      ) {
        delete patch.brandId;
        counts.skippedCollisions += 1;
      }
      if (Object.keys(patch).length === 0) continue;
      if (!input.dryRun) {
        const { brandId, ...fields } = patch;
        const brand = brandId ? await resolveVendorCode(brandId) : null;
        if (brandId && !brand) continue;
        try {
          await updateProduct(
            db,
            current.id,
            { ...fields, ...(brand && { brandId: brand }) },
            actor,
            (_tx, updated) => Promise.resolve(updated),
            { deferConvergence: true },
          );
        } catch (error) {
          if (!isBrandNameCollision(error)) throw error;
          counts.skippedCollisions += 1;
          continue;
        }
      }
      counts.updated += 1;
      if (counts.updated >= input.batchSize) {
        stoppedEarly = true;
        break;
      }
    }

    if (stoppedEarly) break;
    if (rows.length < pageLimit) break;
    if (counts.scanned >= maxScan) {
      stoppedEarly = true;
      break;
    }
  }

  if (stoppedEarly && cursorId) {
    const [tail] = z
      .array(z.object({ count: z.coerce.number() }))
      .parse(
        (
          await queries.execute<Record<string, unknown>>(
            sql`SELECT count(*) AS count FROM (${backfillCandidatesSql}) candidates WHERE candidates.id > ${cursorId}::uuid`,
          )
        ).rows,
      );
    counts.remaining = tail?.count ?? 0;
    counts.nextAfterProductId =
      counts.remaining > 0 && lastShortcode
        ? parseShortcodeFor("product", lastShortcode)
        : null;
  }
  return counts;
}

const emptySteps = {
  backfillStructuredIdentity: {
    scanned: 0,
    updated: 0,
    skippedCollisions: 0,
    skippedMemberCleared: 0,
    remaining: 0,
    nextAfterProductId: null,
  },
  openPhotoProposals: {
    scanned: 0,
    preBound: 0,
    restaged: 0,
    skipped: 0,
    remaining: 0,
  },
  unboundOrderLines: {
    scanned: 0,
    bound: 0,
    linkedCopies: 0,
    skipped: 0,
    remaining: 0,
  },
  duplicateProducts: {
    scanned: 0,
    merged: 0,
    questionsOpened: 0,
    skippedBlocked: 0,
    skippedDistinct: 0,
    skipReasons: [],
    remaining: 0,
  },
} satisfies Omit<ConvergeProductIdentityOut, "dryRun">;

/**
 * Operator convergence of duplicate Product identity, one bounded batch per
 * step: backfill structured identity from retained order lines (opt-in),
 * pre-bind open photo proposals, bind unbound order lines, then merge proven
 * duplicate Products (inferred pairs open a quiet question). Only deterministic
 * proof acts; a dry run (the default) only counts.
 */
export async function convergeProductIdentity(
  db: Database,
  actor: ActorContext,
  rawInput: unknown,
): Promise<ConvergeProductIdentityOut> {
  requireMemberControl(actor);
  const input = convergeProductIdentityInputSchema.parse(rawInput);
  const { dryRun, batchSize } = input;
  return convergeProductIdentityOutSchema.parse({
    dryRun,
    backfillStructuredIdentity: input.backfillStructuredIdentity
      ? await backfillStructuredIdentity(db, actor, input)
      : emptySteps.backfillStructuredIdentity,
    openPhotoProposals: input.convergeOpenPhotoProposals
      ? await convergeOpenPhotoProposalsForProducts(db, { dryRun, batchSize })
      : emptySteps.openPhotoProposals,
    unboundOrderLines: input.reconsiderUnboundOrderLines
      ? await reconsiderAllUnboundOrderLines(db, { dryRun, batchSize })
      : emptySteps.unboundOrderLines,
    duplicateProducts: input.convergeDuplicateProducts
      ? await convergePhotoPurchaseDuplicatesPage(db, {
          dryRun,
          maxMerges: batchSize,
          maxQuestions: batchSize,
        })
      : emptySteps.duplicateProducts,
  });
}
