import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entitySchema } from "@cubby/schemas/entity";
import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import {
  GTIN_KIND,
  GTIN_SOURCE,
  externalIdKind,
  storedExternalIdUrl,
  type ExternalIdKind,
} from "@cubby/schemas/external-id";
import type { LedgerPartyId, ProductId } from "@cubby/schemas/identifiers";
import { cleanPublicProductTerms } from "@cubby/schemas/values/public-product-terms";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  priorityScore,
  workOutcomeKey,
  type WorkOutcome,
} from "@cubby/schemas/work-priority";
import { and, eq, inArray, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import {
  lockLiveGrant,
  type CaptureMember,
} from "~/domains/retailer-capture/server/repo/grants";
import { unattendedEnabled } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { ownedByReceipt } from "~/domains/retailer-capture/server/repo/purchase-scope";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import {
  boostedWorkRecordIdsSql,
  readWorkPriorities,
} from "~/domains/work/server/repo/work-priority";
import { householdLocalDate, quietHoursEnd } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { browserProductEvidence } from "~/server/db/browser-companion-schema";
import {
  actualExpense,
  expenseAcquisitionSql,
} from "~/server/db/computed/expense-aggregate-sql";
import { entityExternalId } from "~/server/db/external-identifier-tables";
import {
  databaseForTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  inventoryEntry,
  product,
  purchase,
  run,
  vendor,
} from "~/server/db/schema";
import {
  catalogResearchDoesNotApply,
  orderCatalogChecks,
} from "~/server/generic/data-quality/repo/checks/product";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  liveQualityGap,
  liveWaiver,
} from "~/server/generic/data-quality/repo/sql";

import {
  ownedInventoryProducts,
  possiblePublicResearchInventory,
  readAcceptedProductListingEvidence,
  readPublicProductListingBindings,
  trustedPublicCatalogBrand,
} from "./public-product-listing-bindings";
import { publicProductListingUrl } from "./public-product-listing-source";

export const PRODUCT_RESEARCH_PREFIX = "product-research:";
const RESEARCH_WRITE_PREFIX = "product-research-write:";

export const PRODUCT_RESEARCH_CHECKS = [
  "product_brand",
  "product_external_id",
  "product_category",
  "product_nutrition",
  "product_package_size",
] as const;
type ProductResearchCheck = (typeof PRODUCT_RESEARCH_CHECKS)[number];

const DAY_MS = 86_400_000;

type Candidate = {
  id: ProductId;
  shortcode: string;
  name: string;
  brand: string | null;
  brandWebsite: string | null;
  brandKind: string | null;
  model: string | null;
  size: string | null;
  color: string | null;
  baseKey: string;
  ownsPurchase: boolean;
  recent: boolean;
  createdAt: Date | string;
  latestItemization: Date | string | null;
  latestPurchaseDate: string | null;
  maxCostMinor: string | number | null;
  gapBrand: boolean;
  gapExternalId: boolean;
  gapCategory: boolean;
  gapNutrition: boolean;
  gapPackageSize: boolean;
};

type ResearchCandidateOptions = {
  /** Set false for read-only previews so scan cursors are never advanced. */
  advanceCursor?: boolean;
  /** Yield only explicitly or inherited-boosted candidates without advancing cursors. */
  boostedOnly?: boolean;
  now?: Date;
};

const PAGE_SIZE = 32;
const uuidCursor = z.object({ after: z.uuid() });
const turnState = z.object({ priorityStarts: z.number().int().nonnegative() });

export async function readUuidCursor(
  db: Database,
  key: string,
): Promise<string | undefined> {
  const [stored] = await repositoryQueries(db)
    .select({ payload: observabilitySnapshot.payload })
    .from(observabilitySnapshot)
    .where(eq(observabilitySnapshot.key, key));
  return uuidCursor.safeParse(stored?.payload).data?.after;
}

export async function advanceUuidCursor(
  db: Database,
  key: string,
  rows: readonly { id: string }[],
  pageSize: number,
  after: string | undefined,
): Promise<void> {
  const last = rows.length === pageSize ? rows.at(-1) : undefined;
  if (!last && !after) return;
  const payload = last ? { after: last.id } : {};
  await repositoryQueries(db)
    .insert(observabilitySnapshot)
    .values({ key, payload })
    .onConflictDoUpdate({
      target: observabilitySnapshot.key,
      set: { payload },
    });
}
const PRIORITY_STARTS = 3;
/** Order in which Chrome claims work when connected and idle. */
export const CHROME_IDLE_NEXT_ITEM_RULE = `Queued Chrome commands, then carrier tracking, then when idle: order repair and product research (reserving a backlog turn after ${PRIORITY_STARTS} priority starts).`;
type ResearchLane = "public" | "order";
type ResearchSchedule = ResearchLane | "capture";
type ResearchTurn = "priority" | "backlog";
const turnKey = (member: CaptureMember, lane: ResearchSchedule) =>
  `product-research-turn:${lane}:${member.ledgerPartyId}`;

async function researchTurns(
  db: Database,
  member: CaptureMember,
  lane: ResearchSchedule,
) {
  const [row] = await repositoryQueries(db)
    .select({ payload: observabilitySnapshot.payload })
    .from(observabilitySnapshot)
    .where(eq(observabilitySnapshot.key, turnKey(member, lane)));
  const count = turnState.safeParse(row?.payload).data?.priorityStarts ?? 0;
  return count >= PRIORITY_STARTS
    ? (["backlog", "priority"] as const)
    : (["priority", "backlog"] as const);
}

/** Store-only Orders also get a turn when public results keep arriving. */
export async function reserveCaptureForOrder(
  db: Database,
  member: CaptureMember,
) {
  return (await researchTurns(db, member, "capture"))[0] === "backlog";
}

/** Count only committed starts. After three recent starts, serve a backlog
 * item when one is available. Either side can borrow unused capacity. */
export async function recordProductResearchTurn(
  db: Database,
  member: CaptureMember,
  lane: ResearchSchedule,
  recent: boolean,
) {
  const key = turnKey(member, lane);
  await repositoryQueries(db)
    .insert(observabilitySnapshot)
    .values({ key, payload: { priorityStarts: recent ? 1 : 0 } })
    .onConflictDoUpdate({
      target: observabilitySnapshot.key,
      set: {
        payload: recent
          ? sql`jsonb_build_object('priorityStarts', least(${PRIORITY_STARTS}, 1 +
            coalesce((${observabilitySnapshot.payload}->>'priorityStarts')::int, 0)))`
          : { priorityStarts: 0 },
      },
    });
}
const { gap } = entityQualityCheckState.enum;
const productKind = entitySchema.enum.product;

/**
 * Product data makes one durable admission key. Changes to the Run, cover,
 * quantity or settlement don't authorize another public search. Owner
 * access and the quality gate are checked separately on every admission.
 */
function baseResearchEvidenceKey() {
  const identity = sql`jsonb_build_array(1, ${product.id}, ${product.name}, ${vendor.name},
    ${product.model}, ${product.size}, ${product.color}, (
      SELECT array_agg(DISTINCT code."externalId" ORDER BY code."externalId")
      FROM ${entityExternalId} code
      WHERE code."entityId" = ${product.id} AND code."entityKind" = ${productKind}
        AND (code.kind = ${GTIN_KIND} OR code.source = ${GTIN_SOURCE})
        AND ${notDeleted("code")}
    ))`;
  return sql<string>`${PRODUCT_RESEARCH_PREFIX} || encode(sha256(convert_to(${identity}::text, 'UTF8')), 'hex')`;
}

const liveBrand = sql`${vendor.id} = ${product.brandId} AND ${notDeleted(vendor)}`;
const recentCatalog = orderCatalogChecks();
const unwaivedGap = (
  check:
    | "product_brand"
    | "product_external_id"
    | "product_category"
    | "product_nutrition",
) =>
  sql`${recentCatalog[check]} = ${gap} AND NOT ${liveWaiver(productKind, check, product)}`;

/**
 * `product_package_size` is actionable by product research only while the
 * ingredient-linked product still lacks a live unit mapping AND lacks a
 * recorded `size` value that catalog/listing research can discover.
 */
const unwaivedPackageSizeGap = () => sql`
  NOT (${catalogResearchDoesNotApply(product)})
  AND EXISTS (
    SELECT 1 FROM "Ingredient" ing
    WHERE ing.id = ${product.ingredientId} AND ${notDeleted("ing")}
  )
  AND NOT EXISTS (
    SELECT 1 FROM "ProductUnitMapping" um
    WHERE um."productId" = ${product.id} AND ${notDeleted("um")}
  )
  AND (${product.size} IS NULL OR btrim(${product.size}) = '')
  AND NOT ${liveWaiver(productKind, "product_package_size", product)}
`;

const extendKey = async (key: string, evidence: readonly unknown[]) =>
  evidence.length
    ? PRODUCT_RESEARCH_PREFIX +
      (await sha256Hex(JSON.stringify([key, evidence])))
    : key;

type CatalogListing = {
  source: string;
  kind: ExternalIdKind;
  code: string;
  url: string | null;
};

async function catalogEvidence(db: Database, products: ProductId[]) {
  const rows = await repositoryQueries(db)
    .select({
      productId: entityExternalId.entityId,
      source: entityExternalId.source,
      kind: entityExternalId.kind,
      code: entityExternalId.externalId,
      url: entityExternalId.url,
    })
    .from(entityExternalId)
    .where(
      and(
        inArray(entityExternalId.entityId, products),
        eq(entityExternalId.entityKind, productKind),
        notDeleted(entityExternalId),
      ),
    )
    .orderBy(
      entityExternalId.source,
      entityExternalId.kind,
      entityExternalId.externalId,
    );
  return groupBy(
    rows.flatMap(({ kind: rawKind, url: raw, ...row }) => {
      const kind = externalIdKind.safeParse(rawKind);
      if (!kind.success) return [];
      const url = storedExternalIdUrl({ ...row, kind: kind.data, url: raw });
      const verifiedUrl = url ? verifiedPageUrl(url) : null;
      // The base key already represents canonical barcodes with no listing URL.
      if (kind.data === GTIN_KIND && row.source === GTIN_SOURCE && !verifiedUrl)
        return [];
      return [{ ...row, kind: kind.data, url: verifiedUrl }];
    }),
    (row) => row.productId,
  );
}

function catalogKey(baseKey: string, evidence: readonly CatalogListing[]) {
  return extendKey(
    baseKey,
    evidence.map(({ source, kind, code, url }) => [source, kind, code, url]),
  );
}

async function receiptEvidence(
  db: Database,
  member: LedgerPartyId,
  products: ProductId[],
) {
  const rows = await repositoryQueries(db)
    .select({
      productId: browserProductEvidence.productId,
      vendorId: browserProductEvidence.vendorId,
      url: browserProductEvidence.url,
      sku: browserProductEvidence.sku,
    })
    .from(browserProductEvidence)
    .where(
      and(
        eq(browserProductEvidence.ledgerPartyId, member),
        inArray(browserProductEvidence.productId, products),
      ),
    )
    .orderBy(browserProductEvidence.vendorId, browserProductEvidence.url);
  return groupBy(rows, (row) => row.productId);
}

type ListingIdentity = readonly [
  vendorId: string,
  url: string | null,
  sku: string | null,
  orderHost?: string,
];

function materialListingIdentities(
  evidence: readonly CatalogListing[],
  rows: readonly {
    vendorId: string;
    url: string | null;
    sku: string | null;
    orderHost?: string;
  }[],
) {
  const unique = new Map<string, ListingIdentity>();
  for (const { vendorId, url, sku, orderHost } of rows) {
    if (
      url &&
      evidence.some(
        (identifier) =>
          identifier.url === url && (sku === null || sku === identifier.code),
      )
    )
      continue;
    const identity: ListingIdentity = [vendorId, url, sku];
    unique.set(JSON.stringify(identity), identity);
    if (!url && orderHost) {
      const scoped: ListingIdentity = [vendorId, url, sku, orderHost];
      unique.set(JSON.stringify(scoped), scoped);
    }
  }
  return [...unique.entries()].sort(([left], [right]) =>
    left < right ? -1 : 1,
  );
}

const markerPayload = z.object({ listingHashes: z.array(z.string()) });
const listingHashes = (
  listings: ReturnType<typeof materialListingIdentities>,
) => Promise.all(listings.map(([serialized]) => sha256Hex(serialized)));

/** A Product fact writer consumes the identity it just produced. This must
 * commit with the fact so the scheduler never sees it as new outside evidence. */
export async function recordProductResearchEvidenceKey(
  tx: DrizzleTransaction,
  productId: ProductId,
  member: CaptureMember,
): Promise<void> {
  const [target] = await tx
    .select({ baseKey: baseResearchEvidenceKey() })
    .from(product)
    .leftJoin(vendor, liveBrand)
    .where(and(eq(product.id, productId), notDeleted(product)));
  if (!target) return;
  const database = databaseForTransaction(tx);
  const [catalog, receipts, accepted] = await Promise.all([
    catalogEvidence(database, [productId]),
    receiptEvidence(database, member.ledgerPartyId, [productId]),
    readAcceptedProductListingEvidence(database, member, [productId]),
  ]);
  const evidence = catalog[productId] ?? [];
  const hashes = await listingHashes(
    materialListingIdentities(evidence, [
      ...(receipts[productId] ?? []),
      ...(accepted[productId] ?? []),
    ]),
  );
  const key =
    RESEARCH_WRITE_PREFIX + (await catalogKey(target.baseKey, evidence));
  await tx
    .insert(observabilitySnapshot)
    .values({ key, payload: { listingHashes: hashes } })
    .onConflictDoUpdate({
      target: observabilitySnapshot.key,
      set: {
        computedAt: sql`clock_timestamp()`,
        payload: sql`jsonb_build_object('listingHashes', (
          SELECT COALESCE(jsonb_agg(DISTINCT entry ORDER BY entry), '[]'::jsonb)
          FROM jsonb_array_elements(COALESCE(${observabilitySnapshot.payload}->'listingHashes', '[]'::jsonb)
            || (excluded.payload->'listingHashes')) hash(entry)
        ))`,
      },
    });
}

function candidateRows(
  db: Database,
  member: CaptureMember,
  {
    only,
    pageIds,
    boosted,
    after,
    turn,
    lane,
  }: {
    only?: ProductId;
    pageIds?: readonly ProductId[];
    boosted?: boolean;
    after?: string;
    turn?: ResearchTurn;
    lane: ResearchLane;
  },
) {
  const baseKey = baseResearchEvidenceKey();
  const recent = sql`coalesce(acquisition."latestItemization" >= now() - interval '7 days', false)`;
  const gapBrand = sql`
    (CASE WHEN quality.checks->>'product_brand' = ${gap}
      THEN ${liveQualityGap(productKind, "product_brand", product) ?? sql`false`} ELSE false END)
    OR (acquisition."latestItemization" >= now() - interval '7 days' AND (${unwaivedGap("product_brand")}))
  `;
  const gapExternalId = sql`
    (CASE WHEN quality.checks->>'product_external_id' = ${gap}
      THEN ${liveQualityGap(productKind, "product_external_id", product) ?? sql`false`} ELSE false END)
    OR (acquisition."latestItemization" >= now() - interval '7 days' AND (${unwaivedGap("product_external_id")}))
  `;
  const gapCategory = sql`
    (CASE WHEN quality.checks->>'product_category' = ${gap}
      THEN ${liveQualityGap(productKind, "product_category", product) ?? sql`false`} ELSE false END)
    OR (acquisition."latestItemization" >= now() - interval '7 days' AND (${unwaivedGap("product_category")}))
  `;
  const gapNutrition = sql`
    CASE WHEN quality.checks->>'product_nutrition' = ${gap}
      THEN ${unwaivedGap("product_nutrition")} ELSE false END
  `;
  const gapPackageSize = sql`
    CASE WHEN quality.checks->>'product_package_size' = ${gap}
      THEN ${unwaivedPackageSizeGap()} ELSE false END
  `;
  return repositoryQueries(db).execute<Candidate>(sql`
    SELECT ${product.id} AS id, ${product.shortcode} AS shortcode,
      ${product.name} AS name, ${vendor.name} AS brand, ${product.model} AS model,
      ${vendor.website} AS "brandWebsite", ${vendor.kind} AS "brandKind",
      ${product.size} AS size, ${product.color} AS color, ${baseKey} AS "baseKey",
      acquisition.owned AS "ownsPurchase",
      ${recent} AS recent,
      ${product.createdAt} AS "createdAt",
      acquisition."latestItemization" AS "latestItemization",
      acquisition."latestPurchaseDate" AS "latestPurchaseDate",
      acquisition."maxCostMinor" AS "maxCostMinor",
      (${gapBrand}) AS "gapBrand",
      (${gapExternalId}) AS "gapExternalId",
      (${gapCategory}) AS "gapCategory",
      (${gapNutrition}) AS "gapNutrition",
      (${gapPackageSize}) AS "gapPackageSize"
    FROM ${product}
    LEFT JOIN ${vendor} ON ${liveBrand}
    LEFT JOIN "QualitySnapshot" quality
      ON quality."entityId" = ${product.id} AND quality.kind = ${productKind}
      AND quality."rulesVersion" = ${storedEntryFor("product").rulesVersion}
    CROSS JOIN LATERAL (
      SELECT count(*) > 0 AS owned,
        max(${expense.createdAt}) FILTER (
          WHERE ${expense.lineKind} = ${expenseLineKindSchema.enum.principal}
            AND ${expense.lineBasis} = ${expenseLineBasisSchema.enum.item_line}
        ) AS "latestItemization",
        max(${purchase.date})::text AS "latestPurchaseDate",
        max(${expense.cost})::text AS "maxCostMinor"
      FROM ${expense}
      JOIN ${purchase} ON ${purchase.id} = ${expense.purchaseId}
      WHERE ${expense.productId} = ${product.id}
        AND ${notDeleted(expense)} AND ${notDeleted(purchase)}
        AND ${actualExpense()} AND ${sql.raw(expenseAcquisitionSql('"Expense"'))}
        AND ${ownedByReceipt(member)}
    ) acquisition
    WHERE ${notDeleted(product)}
      AND ${only ? sql`${product.id} = ${only}` : sql`true`}
      AND ${pageIds ? sql`${product.id} = ANY(${uuidArrayParam(pageIds)})` : sql`true`}
      AND ${boosted ? sql`${product.shortcode} IN (${boostedWorkRecordIdsSql(member.ledgerPartyId)})` : sql`true`}
      AND ${after ? sql`${product.id} > ${after}` : sql`true`}
      AND ${lane === "order" ? sql`acquisition.owned` : sql`true`}
      AND ${turn ? sql`${recent} = ${turn === "priority"}` : sql`true`}
      AND NOT (${catalogResearchDoesNotApply(product)})
      AND (acquisition.owned OR EXISTS (
        SELECT FROM ${inventoryEntry}
        WHERE ${inventoryEntry.productId} = ${product.id}
          AND ${notDeleted("InventoryEntry")} AND ${possiblePublicResearchInventory(member)}
      ))
      AND (
        (${gapBrand})
        OR (${gapExternalId})
        OR (${gapCategory})
        OR (${gapNutrition})
        OR (${gapPackageSize})
      )
      ${
        only
          ? sql``
          : sql`
        -- includes-deleted: removing a Run does not restore its search allowance.
        AND (NOT EXISTS (SELECT FROM ${run} WHERE ${run.clientKey} = ${baseKey})
          OR acquisition.owned
          OR EXISTS (
            SELECT FROM ${entityExternalId} listing
            WHERE listing."entityId" = ${product.id} AND listing."entityKind" = ${productKind}
              AND ${notDeleted("listing")}
              AND (listing.source <> ${GTIN_SOURCE} OR listing.kind <> ${GTIN_KIND} OR listing.url IS NOT NULL)
          )
          OR EXISTS (
            SELECT FROM ${browserProductEvidence} receipt
            WHERE receipt."ledgerPartyId" = ${member.ledgerPartyId} AND receipt."productId" = ${product.id}
          )
        )
      `
      }
    ORDER BY ${product.id}
    LIMIT ${only ? 1 : (pageIds?.length ?? PAGE_SIZE)}
  `);
}

function openResearchChecksFor(
  row: Pick<
    Candidate,
    | "gapBrand"
    | "gapExternalId"
    | "gapCategory"
    | "gapNutrition"
    | "gapPackageSize"
  >,
): ProductResearchCheck[] {
  const checks: ProductResearchCheck[] = [];
  if (row.gapBrand) checks.push("product_brand");
  if (row.gapExternalId) checks.push("product_external_id");
  if (row.gapCategory) checks.push("product_category");
  if (row.gapNutrition) checks.push("product_nutrition");
  if (row.gapPackageSize) checks.push("product_package_size");
  return checks;
}

function toTimestampMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function minorToAmount(
  value: string | number | null | undefined,
): number | null {
  if (value === null || value === undefined) return null;
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric / 100 : null;
}

async function eligibleCandidates(
  db: Database,
  member: CaptureMember,
  rows: readonly Candidate[],
  allowSpent: boolean,
  lane: ResearchLane,
) {
  const inventory = await ownedInventoryProducts(
    db,
    member,
    rows.filter(({ ownsPurchase }) => !ownsPurchase).map(({ id }) => id),
    allowSpent,
  );
  const safe = rows.filter(
    ({ ownsPurchase, id }) => ownsPurchase || inventory.has(id),
  );
  if (!safe.length) return [];
  const ids = safe.map(({ id }) => id);
  const [catalog, receipts, accepted] = await Promise.all([
    catalogEvidence(db, ids),
    receiptEvidence(db, member.ledgerPartyId, ids),
    readAcceptedProductListingEvidence(
      db,
      member,
      safe.filter(({ ownsPurchase }) => ownsPurchase).map(({ id }) => id),
    ),
  ]);
  const candidates = await Promise.all(
    safe.map(async (row) => {
      const { baseKey, id, shortcode } = row;
      const evidence = catalog[id] ?? [];
      const key = await catalogKey(baseKey, evidence);
      const listings = materialListingIdentities(evidence, [
        ...(receipts[id] ?? []),
        ...(accepted[id] ?? []),
      ]);
      const terms = cleanPublicProductTerms(
        row,
        trustedPublicCatalogBrand({
          name: row.brand,
          website: row.brandWebsite,
          kind: row.brandKind,
        }),
      );
      const possibleListing =
        (accepted[id] ?? []).some(({ url }) => url !== null) ||
        (receipts[id] ?? []).some(({ url }) => url !== null) ||
        evidence.some(({ url }) => url && publicProductListingUrl(url));
      const directListing =
        !terms &&
        possibleListing &&
        (await readPublicProductListingBindings(db, member, id)).some(
          ({ url }) => url !== null,
        );
      if ((lane === "public") !== Boolean(terms || directListing)) return null;
      return {
        candidate: {
          id,
          shortcode,
          recent: row.recent,
          clientKey: await extendKey(
            key,
            listings.map(([, identity]) => identity),
          ),
          openChecks: openResearchChecksFor(row),
          waitingSinceMs:
            toTimestampMs(row.latestItemization) ??
            toTimestampMs(row.createdAt) ??
            0,
          purchaseDate: row.latestPurchaseDate,
          amount: minorToAmount(row.maxCostMinor),
        },
        markerKey: RESEARCH_WRITE_PREFIX + key,
        listings,
      };
    }),
  ).then((entries) => entries.filter((entry) => entry !== null));
  if (!candidates.length) return [];
  const q = repositoryQueries(db);
  const [markers, spent] = await Promise.all([
    q
      .select({
        key: observabilitySnapshot.key,
        payload: observabilitySnapshot.payload,
      })
      .from(observabilitySnapshot)
      .where(
        inArray(
          observabilitySnapshot.key,
          candidates.map(({ markerKey }) => markerKey),
        ),
      ),
    // includes-deleted: removing a Run does not restore its search allowance.
    allowSpent || lane === "order"
      ? []
      : q
          .select({ key: run.clientKey })
          .from(run)
          .where(
            inArray(
              run.clientKey,
              candidates.map(({ candidate }) => candidate.clientKey),
            ),
          ),
  ]);
  const writtenListings = new Map(
    markers.map(
      ({ key, payload }) =>
        [
          key,
          new Set(markerPayload.safeParse(payload).data?.listingHashes ?? []),
        ] as const,
    ),
  );
  const spentKeys = new Set(spent.map(({ key }) => key));
  const result = [];
  for (const { candidate, markerKey, listings } of candidates) {
    if (spentKeys.has(candidate.clientKey)) continue;
    const written = writtenListings.get(markerKey);
    if (
      written &&
      !(await listingHashes(listings)).some((hash) => !written.has(hash))
    )
      continue;
    result.push(candidate);
  }
  return result;
}

type EligibleCandidate = Awaited<ReturnType<typeof eligibleCandidates>>[number];

async function rankResearchCandidates(
  db: Database,
  member: CaptureMember,
  candidates: readonly EligibleCandidate[],
  now: Date,
  options?: { boostedOnly?: boolean },
) {
  if (!candidates.length) return [];
  const outcomes: WorkOutcome[] = candidates.flatMap(
    ({ shortcode, openChecks }) =>
      openChecks.map((check) => ({ id: shortcode, check })),
  );
  const priorities = await readWorkPriorities(
    db,
    member.ledgerPartyId,
    outcomes,
    {
      now,
    },
  );
  const todayMs = Date.parse(householdLocalDate(now));
  const ranked: Array<{
    candidate: EligibleCandidate & { boosted: boolean; score: number };
  }> = [];
  for (const candidate of candidates) {
    const unsnoozed = candidate.openChecks.filter(
      (check) =>
        priorities.get(workOutcomeKey({ id: candidate.shortcode, check }))
          ?.mode !== "snooze",
    );
    if (!unsnoozed.length) continue;
    const boosted = unsnoozed.some(
      (check) =>
        priorities.get(workOutcomeKey({ id: candidate.shortcode, check }))
          ?.mode === "boost",
    );
    if (options?.boostedOnly && !boosted) continue;
    const waitingDays = Math.max(
      0,
      Math.floor((now.getTime() - candidate.waitingSinceMs) / DAY_MS),
    );
    const purchaseMs = candidate.purchaseDate
      ? Date.parse(candidate.purchaseDate)
      : Number.NaN;
    const ageDays = Number.isFinite(purchaseMs)
      ? Math.max(0, (todayMs - purchaseMs) / DAY_MS)
      : null;
    const score = priorityScore({
      urgent: false,
      waitingDays,
      ageDays,
      amount: candidate.amount,
      fixableWeight: unsnoozed.length,
      boosted,
    });
    ranked.push({ candidate: { ...candidate, boosted, score } });
  }
  ranked.sort(
    (a, b) =>
      b.candidate.score - a.candidate.score ||
      a.candidate.shortcode.localeCompare(b.candidate.shortcode),
  );
  return ranked.map(({ candidate }) => candidate);
}

/** Batch-read open researchable quality checks for `productIds` without advancing cursors. */
export async function readProductOpenResearchChecks(
  db: Database,
  member: CaptureMember,
  productIds: readonly ProductId[],
): Promise<Map<ProductId, ProductResearchCheck[]>> {
  const result = new Map<ProductId, ProductResearchCheck[]>();
  const unique = [...new Set(productIds)];
  if (!unique.length) return result;
  const { rows } = await candidateRows(db, member, {
    pageIds: unique,
    lane: "public",
  });
  for (const row of rows) {
    result.set(row.id, openResearchChecksFor(row));
  }
  return result;
}

/**
 * Check whether every open researchable check on `productId` is currently
 * snoozed for `member`. Use ONLY during new admission lock rechecks, never
 * during continuation (`scheduledProductResearchAllowed`).
 */
export async function isProductResearchSnoozed(
  db: Database,
  member: CaptureMember,
  productId: ProductId,
  now = new Date(),
): Promise<boolean> {
  const { rows } = await candidateRows(db, member, {
    only: productId,
    lane: "public",
  });
  const [row] = rows;
  if (!row) return false;
  const openChecks = openResearchChecksFor(row);
  if (!openChecks.length) return false;
  const priorities = await readWorkPriorities(
    db,
    member.ledgerPartyId,
    openChecks.map((check) => ({ id: row.shortcode, check })),
    { now },
  );
  return openChecks.every(
    (check) =>
      priorities.get(workOutcomeKey({ id: row.shortcode, check }))?.mode ===
      "snooze",
  );
}

/** A page at a time, with independent cursors for recent imports and backlog.
 * Return the cursor only if the caller exhausts the page without starting work.
 * Passing `only` bypasses snooze/boost ranking so in-progress continuations are
 * never interrupted; passing `advanceCursor: false` makes reads pure. */
export async function* unattendedResearchCandidates(
  db: Database,
  member: CaptureMember,
  lane: ResearchLane,
  only?: ProductId,
  options?: ResearchCandidateOptions,
) {
  if (only) {
    const { rows } = await candidateRows(db, member, { only, lane });
    yield* await eligibleCandidates(db, member, rows, true, lane);
    return;
  }
  const now = options?.now ?? new Date();
  const advanceCursor = options?.advanceCursor ?? true;
  const boostedOnly = options?.boostedOnly ?? false;
  const turns = await researchTurns(db, member, lane);
  const backlogReserved = turns[0] === "backlog";
  const seen = new Set<string>();

  const yieldBoosted = async function* (turn?: ResearchTurn) {
    // Filter boosted shortcodes inside `candidateRows` so LIMIT applies after
    // gap/ownership filters, `allowSpent` stays false, and cursors stay untouched.
    const { rows } = await candidateRows(db, member, {
      boosted: true,
      lane,
      turn,
    });
    if (!rows.length) return;
    const eligible = await eligibleCandidates(db, member, rows, false, lane);
    for (const candidate of await rankResearchCandidates(
      db,
      member,
      eligible,
      now,
      { boostedOnly: true },
    )) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      yield candidate;
    }
  };

  const yieldTurnPage = async function* (
    turn: ResearchTurn,
    allowAdvance = advanceCursor,
  ) {
    const key =
      lane === "public" && turn === "backlog"
        ? `product-research-scan:${member.ledgerPartyId}`
        : `product-research-scan:${lane}:${turn}:${member.ledgerPartyId}`;
    const after = await readUuidCursor(db, key);
    const { rows } = await candidateRows(db, member, { after, lane, turn });
    const eligible = await eligibleCandidates(db, member, rows, false, lane);
    for (const candidate of await rankResearchCandidates(
      db,
      member,
      eligible,
      now,
    )) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      yield candidate;
    }
    if (!allowAdvance) return;
    // Wrap on the following poll so new evidence can enter.
    await advanceUuidCursor(db, key, rows, PAGE_SIZE, after);
  };

  if (backlogReserved) {
    // Protect the reserved backlog turn: boosted recent items cannot preempt
    // eligible unsnoozed backlog work when backlog owns this turn.
    yield* yieldBoosted("backlog");
    if (boostedOnly) {
      const nextBacklog = await yieldTurnPage("backlog", false).next();
      if (!nextBacklog.done) return;
      yield* yieldBoosted("priority");
      return;
    }
    yield* yieldTurnPage("backlog");
    yield* yieldBoosted("priority");
    yield* yieldTurnPage("priority");
    return;
  }

  yield* yieldBoosted();
  if (boostedOnly) return;
  for (const turn of turns) {
    yield* yieldTurnPage(turn);
  }
}

export async function nextUnattendedProductResearch(
  db: Database,
  member: CaptureMember,
  only?: ProductId,
  options?: ResearchCandidateOptions,
) {
  for await (const candidate of unattendedResearchCandidates(
    db,
    member,
    "public",
    only,
    options,
  ))
    return candidate;
  return null;
}

/** Pure read-only preview of the next eligible product research pick; never advances cursors. */
export async function peekUnattendedProductResearch(
  db: Database,
  member: CaptureMember,
  lane: ResearchLane = "public",
  now = new Date(),
) {
  for await (const candidate of unattendedResearchCandidates(
    db,
    member,
    lane,
    undefined,
    { advanceCursor: false, now },
  ))
    return candidate;
  return null;
}

/** Read eligibility for displayed records without advancing a scheduling turn. */
export async function eligiblePublicResearchProducts(
  db: Database,
  member: CaptureMember,
  pageIds: readonly ProductId[],
): Promise<ReadonlySet<string>> {
  if (!pageIds.length || !(await unattendedEnabled(db, member.ledgerPartyId)))
    return new Set();
  const { rows } = await candidateRows(db, member, { pageIds, lane: "public" });
  const eligible = await eligibleCandidates(db, member, rows, false, "public");
  return new Set(eligible.map(({ shortcode }) => shortcode));
}

/**
 * Run admission already identified the grant. Recheck it, member consent and
 * Product ownership under the writer's transaction before spending or saving.
 */
export async function scheduledProductResearchAllowed(
  db: Database,
  member: CaptureMember,
  scope: { productId: ProductId; grantId: string; clientKey: string | null },
) {
  if (quietHoursEnd() || !scope.clientKey?.startsWith(PRODUCT_RESEARCH_PREFIX))
    return false;
  return withTransactionDatabase(db, async (tx) => {
    if (
      (await lockLiveGrant(tx, member, scope.grantId)) ||
      !(await unattendedEnabled(tx, member.ledgerPartyId)) ||
      !(await findActivePurchaseAgentGrant(tx, member.userId, undefined, {
        lock: true,
      }))
    )
      return false;
    const [target] = await repositoryQueries(tx)
      .select({ id: product.id })
      .from(product)
      .where(and(eq(product.id, scope.productId), notDeleted(product)))
      .for("no key update");
    if (!target) return false;
    const selected = await nextUnattendedProductResearch(
      tx,
      member,
      scope.productId,
    );
    return selected?.clientKey === scope.clientKey;
  });
}
