import type { ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  productId as productIdSchema,
  vendorId as vendorIdSchema,
  type VendorId,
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

import { convergeOpenPhotoProposalsForProducts } from "~/domains/photo-import/server/repo/run/converge-open-proposals";
import { convergePhotoPurchaseDuplicatesPage } from "~/domains/product/server/operations/converge-duplicates";
import { updateProduct } from "~/domains/product/server/repo/crud";
import { findProductIdentityPeer } from "~/domains/product/server/repo/identity-peer";
import {
  extractOrderLineStructuredFields,
  type SellerVendorRef,
} from "~/domains/product/server/repo/proven-identity";
import { reconsiderAllUnboundOrderLines } from "~/domains/purchase-import/server/repo/retained-product-reconsideration";
import { orderLineProductFields } from "~/domains/purchase-import/server/repo/writer";
import { acceptedOrderLinesSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import { assignmentsInForce } from "~/server/ai/fields/repo/field-decisions";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { acquireMoneyScope } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { AppError } from "~/server/errors/app-error";
import { isUniqueViolation } from "~/server/errors/db-errors";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  agreedStructuredIdentity,
  applyBackfillPage,
  BACKFILL_HELD_FIELDS,
  backfillCandidates,
  backfillProductRow,
  dropCollision,
  explicitBrandIsSeller,
  lineBrandId,
  loadBackfillGuards,
  plannedIdentity,
  planStructuredBackfill,
  resolveExplicitBrands,
  selectPageBackfills,
  SetBackfillUnsupported,
  type AgreedStructuredIdentity,
  type BackfillProductRow,
  type PageSelection,
} from "./structured-backfill";

export {
  agreedStructuredIdentity,
  planStructuredBackfill,
  type AgreedStructuredIdentity,
} from "./structured-backfill";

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
  SELECT p.id, p.shortcode, p.name, p."brandId"::text AS "brandId", p.model, p.color, p.size, p."sizeSystem", p.attributes
  FROM "Product" p JOIN linked ON linked."productId" = p.id
  WHERE ${notDeleted("p")}
    AND (p."brandId" IS NULL OR p.model IS NULL OR p.color IS NULL OR p.size IS NULL)`;

async function loadLinkedLines(db: Database, ids: readonly string[]) {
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

/**
 * The structured identity each Product's accepted order lines agree on, for
 * one page in a fixed number of statements: linked lines, their sellers, and
 * one lookup for every explicit brand that is not the seller's own name.
 */
async function loadAgreedIdentities(
  db: Database,
  rows: readonly BackfillProductRow[],
): Promise<Map<string, AgreedStructuredIdentity>> {
  const lines = await loadLinkedLines(
    db,
    rows.map((row) => row.id),
  );
  const sellers = await loadSellers(db, [
    ...new Set(lines.map((line) => line.vendorId)),
  ]);
  const parsed = lines.flatMap((line) => {
    const retained = extractedPurchaseLine.safeParse(line.retainedLine);
    if (!retained.success) return [];
    const seller = sellers.get(line.vendorId) ?? null;
    return [
      {
        productId: line.productId,
        line: retained.data,
        seller,
        fields: extractOrderLineStructuredFields(retained.data, seller),
      },
    ];
  });
  const explicitBrands = await resolveExplicitBrands(
    db,
    parsed.flatMap(({ fields, seller }) =>
      fields.explicitBrand &&
      !explicitBrandIsSeller(fields.explicitBrand, seller)
        ? [fields.explicitBrand]
        : [],
    ),
  );
  const identities = new Map<string, AgreedStructuredIdentity[]>();
  for (const { productId, line, seller, fields } of parsed) {
    const brandId = lineBrandId(
      fields,
      seller,
      (name) => explicitBrands.get(name) ?? null,
    );
    const writable = orderLineProductFields(line, { brandId });
    identities.set(productId, [
      ...(identities.get(productId) ?? []),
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
  return new Map(
    [...identities].map(([productId, stated]) => [
      productId,
      agreedStructuredIdentity(stated),
    ]),
  );
}

async function loadFreshProduct(
  db: Database,
  id: string,
): Promise<BackfillProductRow | null> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.name, p."brandId"::text AS "brandId", p.model, p.color, p.size, p."sizeSystem", p.attributes
    FROM "Product" p
    WHERE p.id = ${id}::uuid AND ${notDeleted("p")}
    LIMIT 1 FOR UPDATE`);
  const [row] = z.array(backfillProductRow).parse(rows);
  return row ?? null;
}

async function vendorShortcode(db: Database, id: VendorId) {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT v.shortcode FROM "Vendor" v WHERE v.id = ${id}::uuid AND ${notDeleted("v")} FOR SHARE`);
  const [row] = z.array(z.object({ shortcode: z.string() })).parse(rows);
  return row ? parseShortcodeFor("vendor", row.shortcode) : null;
}

const isBrandNameCollision = (error: unknown) =>
  (error instanceof AppError && error.reason === "PRODUCT_ALREADY_EXISTS") ||
  isUniqueViolation(error, "Product_name_brandId_key");

/** A page the set write refuses is replayed one Product at a time. */
const needsPerProductReplay = (error: unknown) =>
  error instanceof SetBackfillUnsupported ||
  isBrandNameCollision(error) ||
  isUniqueViolation(error);

type PageOutcome = Omit<PageSelection, "planned"> & { updated: number };

/**
 * The per-Product path: each Product re-reads its live columns and held
 * fields and writes through `updateProduct`. Kept as the fallback for a page
 * the set write cannot take, so one conflicting row never blocks the rest.
 */
async function backfillRowsIndividually(
  db: Database,
  actor: ActorContext,
  rows: readonly BackfillProductRow[],
  agreedById: ReadonlyMap<string, AgreedStructuredIdentity>,
  limit: number,
): Promise<PageOutcome> {
  const outcome: PageOutcome = {
    scanned: 0,
    updated: 0,
    skippedCollisions: 0,
    skippedMemberCleared: 0,
    last: null,
    reachedLimit: false,
  };
  for (const row of rows) {
    if (outcome.updated >= limit) break;
    outcome.scanned += 1;
    outcome.last = row;
    const agreed = agreedById.get(row.id);
    if (!agreed) continue;
    const preliminary = planStructuredBackfill(row, agreed, new Set());
    if (Object.keys(preliminary.patch).length === 0) continue;
    let updated: boolean;
    try {
      updated = await withTransaction(db, async (tx) => {
        const txDb = databaseForTransaction(tx);
        const candidateBrandId = agreed.brandId;
        await acquireMoneyScope(tx, [
          `product:${row.id}`,
          ...(candidateBrandId ? [`vendor:${candidateBrandId}`] : []),
        ]);
        const liveBrand = candidateBrandId
          ? await vendorShortcode(txDb, candidateBrandId)
          : null;
        const current = await loadFreshProduct(txDb, row.id);
        if (!current) return false;
        const heldFields = new Set(
          (
            await assignmentsInForce(
              txDb,
              "product",
              current.id,
              BACKFILL_HELD_FIELDS,
            )
          ).keys(),
        );
        const plan = planStructuredBackfill(current, agreed, heldFields);
        outcome.skippedMemberCleared += plan.held.length;
        const { patch } = plan;
        const planned = plannedIdentity(current, patch);
        if (
          planned &&
          (await findProductIdentityPeer(repositoryQueries(txDb), planned, [
            parseEntityId("product", current.id),
          ]))
        ) {
          dropCollision(patch);
          outcome.skippedCollisions += 1;
        }
        if (Object.keys(patch).length === 0) return false;
        const { brandId, ...fields } = patch;
        const brand = brandId === candidateBrandId ? liveBrand : null;
        if (brandId && !brand) return false;
        await updateProduct(
          txDb,
          parseEntityId("product", current.id),
          { ...fields, ...(brand && { brandId: brand }) },
          actor,
          (_tx, updated) => Promise.resolve(updated),
          { deferConvergence: true },
        );
        return true;
      });
    } catch (error) {
      if (!isBrandNameCollision(error)) throw error;
      outcome.skippedCollisions += 1;
      continue;
    }
    if (updated) outcome.updated += 1;
  }
  outcome.reachedLimit = outcome.updated >= limit;
  return outcome;
}

/** Products per page: one page is a fixed number of statements. */
const BACKFILL_PAGE_SIZE = 100;

/**
 * Write one page: every planned Product in one set-based transaction, or,
 * when the set write refuses the page, each Product through the per-Product
 * path. `apply` is the set writer (injectable for the fallback test).
 */
export async function writeBackfillPage(
  db: Database,
  actor: ActorContext,
  rows: readonly BackfillProductRow[],
  agreed: ReadonlyMap<string, AgreedStructuredIdentity>,
  limit: number,
  apply: typeof applyBackfillPage = applyBackfillPage,
): Promise<PageOutcome> {
  try {
    const {
      planned: _planned,
      written,
      ...selection
    } = await apply(db, actor, rows, agreed, limit);
    return { ...selection, updated: written.length };
  } catch (error) {
    if (!needsPerProductReplay(error)) throw error;
    return backfillRowsIndividually(db, actor, rows, agreed, limit);
  }
}

/** One backfill page: plan against batch-loaded guards, then write (or count). */
async function backfillPage(
  db: Database,
  actor: ActorContext,
  rows: readonly BackfillProductRow[],
  dryRun: boolean,
  limit: number,
): Promise<PageOutcome> {
  const agreed = await loadAgreedIdentities(db, rows);
  if (!dryRun) return writeBackfillPage(db, actor, rows, agreed, limit);
  const guards = await loadBackfillGuards(
    db,
    backfillCandidates(rows, agreed),
    agreed,
    { lock: false },
  );
  const { planned, ...selection } = selectPageBackfills(
    rows,
    agreed,
    guards,
    limit,
  );
  return { ...selection, updated: planned.length };
}

async function backfillStructuredIdentity(
  db: Database,
  actor: ActorContext,
  input: ConvergeProductIdentityInput,
): Promise<ConvergeProductIdentityOut["backfillStructuredIdentity"]> {
  const queries = repositoryQueries(db);
  const maxScan = Math.max(input.batchSize * 10, 1000);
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
      .array(backfillProductRow)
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

    const page = await backfillPage(
      db,
      actor,
      rows,
      input.dryRun,
      input.batchSize - counts.updated,
    );
    counts.scanned += page.scanned;
    counts.updated += page.updated;
    counts.skippedCollisions += page.skippedCollisions;
    counts.skippedMemberCleared += page.skippedMemberCleared;
    if (page.last) {
      cursorId = page.last.id;
      lastShortcode = page.last.shortcode;
    }

    if (page.reachedLimit) {
      stoppedEarly = true;
      break;
    }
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
