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
import { inventoryOwnershipMode } from "@cubby/schemas/inventory-ownership";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { cleanPublicProductTerms } from "@cubby/schemas/values/public-product-terms";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import { loadInheritedProductOwners } from "~/domains/inventory/server/repo/ownership";
import {
  lockLiveGrant,
  type CaptureMember,
} from "~/domains/retailer-capture/server/repo/grants";
import { unattendedEnabled } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { ownedByReceipt } from "~/domains/retailer-capture/server/repo/purchase-scope";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import { quietHoursEnd } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { browserProductEvidence } from "~/server/db/browser-companion-schema";
import {
  actualExpense,
  expenseAcquisitionSql,
} from "~/server/db/computed/expense-aggregate-sql";
import { liveProductAndLocation } from "~/server/db/computed/inventory-placement";
import { entityExternalId } from "~/server/db/external-identifier-tables";
import {
  databaseForTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  inventoryEntry,
  ledgerParty,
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

export const PRODUCT_RESEARCH_PREFIX = "product-research:";
const RESEARCH_WRITE_PREFIX = "product-research-write:";

type Candidate = {
  id: ProductId;
  shortcode: string;
  name: string;
  brand: string | null;
  model: string | null;
  size: string | null;
  color: string | null;
  baseKey: string;
  ownsPurchase: boolean;
};

const PAGE_SIZE = 32;
const scanPosition = z.object({ after: z.uuid() });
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
      observedAt: browserProductEvidence.observedAt,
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

const { explicit, inherit } = inventoryOwnershipMode.enum;

// includes-installed: live fixtures can establish ownership for catalog enrichment.
const eligibleInventory = (member: CaptureMember) =>
  and(
    gt(inventoryEntry.amountValue, 0),
    liveProductAndLocation(),
    or(
      eq(inventoryEntry.ownershipMode, inherit),
      and(
        eq(inventoryEntry.ownershipMode, explicit),
        or(
          eq(inventoryEntry.ownerLedgerPartyId, member.ledgerPartyId),
          isNull(inventoryEntry.ownerLedgerPartyId),
        ),
      ),
    ),
  );

async function ownedInventoryProducts(
  db: Database,
  member: CaptureMember,
  products: ProductId[],
  lock: boolean,
) {
  if (!products.length) return new Set<ProductId>();
  const query = repositoryQueries(db)
    .select({
      productId: inventoryEntry.productId,
      mode: inventoryEntry.ownershipMode,
    })
    .from(inventoryEntry)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, member.ledgerPartyId),
        eq(ledgerParty.userId, member.userId),
        eq(ledgerParty.kind, ledgerPartyKind.enum.member),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        inArray(inventoryEntry.productId, products),
        notDeleted(inventoryEntry),
        eligibleInventory(member),
      ),
    )
    .orderBy(inventoryEntry.id);
  // Hold active inventory when the scheduled recheck protects a writer.
  const entries = lock
    ? await query.for("share", { of: inventoryEntry })
    : await query;
  const owned = new Set(
    entries
      .filter(({ mode }) => mode === explicit)
      .map(({ productId }) => productId),
  );
  const inherited = await loadInheritedProductOwners(
    db,
    [...new Set(entries.map(({ productId }) => productId))].filter(
      (id) => !owned.has(id),
    ),
  );
  for (const [id, owner] of inherited) {
    if (owner?.id === member.ledgerPartyId) owned.add(id);
  }
  return owned;
}

/** A Product fact writer consumes the identity it just produced. This must
 * commit with the fact so the scheduler never sees it as new outside evidence. */
export async function recordProductResearchEvidenceKey(
  tx: DrizzleTransaction,
  productId: ProductId,
): Promise<void> {
  const [target] = await tx
    .select({ baseKey: baseResearchEvidenceKey() })
    .from(product)
    .leftJoin(vendor, liveBrand)
    .where(and(eq(product.id, productId), notDeleted(product)));
  if (!target) return;
  const catalog = await catalogEvidence(databaseForTransaction(tx), [
    productId,
  ]);
  const key =
    RESEARCH_WRITE_PREFIX +
    (await catalogKey(target.baseKey, catalog[productId] ?? []));
  await tx
    .insert(observabilitySnapshot)
    .values({ key, payload: {}, computedAt: sql`clock_timestamp()` })
    .onConflictDoUpdate({
      target: observabilitySnapshot.key,
      set: { computedAt: sql`clock_timestamp()` },
    });
}

function candidateRows(
  db: Database,
  member: CaptureMember,
  { only, after }: { only?: ProductId; after?: string },
) {
  const baseKey = baseResearchEvidenceKey();
  return repositoryQueries(db).execute<Candidate>(sql`
    SELECT ${product.id} AS id, ${product.shortcode} AS shortcode,
      ${product.name} AS name, ${vendor.name} AS brand, ${product.model} AS model,
      ${product.size} AS size, ${product.color} AS color, ${baseKey} AS "baseKey",
      acquisition.owned AS "ownsPurchase"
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
        ) AS "latestItemization"
      FROM ${expense}
      JOIN ${purchase} ON ${purchase.id} = ${expense.purchaseId}
      WHERE ${expense.productId} = ${product.id}
        AND ${notDeleted(expense)} AND ${notDeleted(purchase)}
        AND ${actualExpense()} AND ${sql.raw(expenseAcquisitionSql('"Expense"'))}
        AND ${ownedByReceipt(member)}
    ) acquisition
    WHERE ${notDeleted(product)}
      AND ${only ? sql`${product.id} = ${only}` : sql`true`}
      AND ${after ? sql`${product.id} > ${after}` : sql`true`}
      AND NOT (${catalogResearchDoesNotApply(product)})
      AND char_length(${product.name}) <= 120
      AND (acquisition.owned OR EXISTS (
        SELECT FROM ${inventoryEntry}
        WHERE ${inventoryEntry.productId} = ${product.id}
          AND ${notDeleted("InventoryEntry")} AND ${eligibleInventory(member)}
      ))
      AND (
        CASE WHEN quality.checks->>'product_brand' = ${gap}
          THEN ${liveQualityGap(productKind, "product_brand", product) ?? sql`false`} ELSE false END
        OR CASE WHEN quality.checks->>'product_external_id' = ${gap}
          THEN ${liveQualityGap(productKind, "product_external_id", product) ?? sql`false`} ELSE false END
        OR CASE WHEN quality.checks->>'product_category' = ${gap}
          THEN ${liveQualityGap(productKind, "product_category", product) ?? sql`false`} ELSE false END
        OR CASE WHEN quality.checks->>'product_nutrition' = ${gap}
          THEN ${unwaivedGap("product_nutrition")} ELSE false END
        OR (
          acquisition."latestItemization" >= now() - interval '7 days'
          AND (
            (${unwaivedGap("product_brand")})
            OR (${unwaivedGap("product_category")})
            OR (${unwaivedGap("product_external_id")})
          )
        )
      )
      ${
        only
          ? sql``
          : sql`
        -- includes-deleted: removing a Run does not restore its search allowance.
        AND (NOT EXISTS (SELECT FROM ${run} WHERE ${run.clientKey} = ${baseKey})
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
    LIMIT ${only ? 1 : PAGE_SIZE}
  `);
}

async function firstEligibleCandidate(
  db: Database,
  member: CaptureMember,
  rows: readonly Candidate[],
  allowSpent: boolean,
) {
  const publicTerms = rows.filter((row) => cleanPublicProductTerms(row));
  const inventory = await ownedInventoryProducts(
    db,
    member,
    publicTerms.filter(({ ownsPurchase }) => !ownsPurchase).map(({ id }) => id),
    allowSpent,
  );
  const safe = publicTerms.filter(
    ({ ownsPurchase, id }) => ownsPurchase || inventory.has(id),
  );
  if (!safe.length) return null;
  const ids = safe.map(({ id }) => id);
  const [catalog, receipts] = await Promise.all([
    catalogEvidence(db, ids),
    receiptEvidence(db, member.ledgerPartyId, ids),
  ]);
  const candidates = await Promise.all(
    safe.map(async ({ baseKey, id, shortcode }) => {
      const evidence = catalog[id] ?? [];
      const key = await catalogKey(baseKey, evidence);
      const listings = (receipts[id] ?? []).filter(
        ({ url, sku }) =>
          !evidence.some(
            (identifier) =>
              identifier.url === url &&
              (sku === null || sku === identifier.code),
          ),
      );
      return {
        candidate: {
          id,
          shortcode,
          clientKey: await extendKey(
            key,
            listings.map(({ vendorId, url, sku }) => [vendorId, url, sku]),
          ),
        },
        markerKey: RESEARCH_WRITE_PREFIX + key,
        listings,
      };
    }),
  );
  const q = repositoryQueries(db);
  const [markers, spent] = await Promise.all([
    q
      .select({
        key: observabilitySnapshot.key,
        at: observabilitySnapshot.computedAt,
      })
      .from(observabilitySnapshot)
      .where(
        inArray(
          observabilitySnapshot.key,
          candidates.map(({ markerKey }) => markerKey),
        ),
      ),
    // includes-deleted: removing a Run does not restore its search allowance.
    allowSpent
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
  const writtenAt = new Map(markers.map(({ key, at }) => [key, at]));
  const spentKeys = new Set(spent.map(({ key }) => key));
  return (
    candidates.find(({ candidate, markerKey, listings }) => {
      const written = writtenAt.get(markerKey);
      return (
        !spentKeys.has(candidate.clientKey) &&
        (!written || listings.some(({ observedAt }) => observedAt > written))
      );
    })?.candidate ?? null
  );
}

export async function nextUnattendedProductResearch(
  db: Database,
  member: CaptureMember,
  only?: ProductId,
) {
  if (only) {
    const { rows } = await candidateRows(db, member, { only });
    return firstEligibleCandidate(db, member, rows, true);
  }
  const q = repositoryQueries(db);
  const key = `product-research-scan:${member.ledgerPartyId}`;
  const [stored] = await q
    .select({ payload: observabilitySnapshot.payload })
    .from(observabilitySnapshot)
    .where(eq(observabilitySnapshot.key, key));
  const after = scanPosition.safeParse(stored?.payload).data?.after;
  const { rows } = await candidateRows(db, member, { after });
  const candidate = await firstEligibleCandidate(db, member, rows, false);
  if (candidate) return candidate;
  // Move past a full page of spent or unusable Products. Wrap on the
  // following poll so new evidence can enter.
  const last = rows.length === PAGE_SIZE ? rows.at(-1) : undefined;
  if (last || after) {
    const payload = last ? { after: last.id } : {};
    await q
      .insert(observabilitySnapshot)
      .values({ key, payload })
      .onConflictDoUpdate({
        target: observabilitySnapshot.key,
        set: { payload },
      });
  }
  return null;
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
