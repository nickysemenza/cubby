import { createHash } from "node:crypto";

import {
  extractUrlAsin,
  knownOrderAccountSentinelKey,
  knownOrderIndexKey,
  normalizeKnownUrl,
} from "@cubby/schemas/values/browser-domains";
import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  browserOrderLocator,
  browserProductEvidence,
} from "~/server/db/browser-companion-schema";
import { entityExternalId } from "~/server/db/external-identifier-tables";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, recipe, vendorAccount } from "~/server/db/schema";
import { product } from "~/server/generated/identity-storage-tables.gen";

import type { CaptureMember } from "./grants";

const MAX_KNOWN_INDEX_HASHES = 20_000;
const SOURCE_LIMIT = 6_000;

/** The rows the index is made from, newest first, each with its own cap. */
function indexSources(db: Database, member: CaptureMember) {
  const q = repositoryQueries(db);
  return {
    extRows: q
      .select({
        kind: entityExternalId.kind,
        externalId: entityExternalId.externalId,
        url: entityExternalId.url,
      })
      .from(entityExternalId)
      .innerJoin(product, eq(product.id, entityExternalId.entityId))
      .where(
        and(
          eq(entityExternalId.entityKind, "product"),
          isNull(entityExternalId.deletedAt),
          isNull(product.deletedAt),
        ),
      )
      .orderBy(desc(entityExternalId.updatedAt))
      .limit(SOURCE_LIMIT),
    evidenceRows: q
      .select({ url: browserProductEvidence.url })
      .from(browserProductEvidence)
      .innerJoin(product, eq(product.id, browserProductEvidence.productId))
      .where(
        and(
          eq(browserProductEvidence.ledgerPartyId, member.ledgerPartyId),
          isNull(product.deletedAt),
        ),
      )
      .orderBy(desc(browserProductEvidence.observedAt))
      .limit(SOURCE_LIMIT),
    recipeRows: q
      .select({ sourceUrl: recipe.sourceUrl })
      .from(recipe)
      .where(and(isNull(recipe.deletedAt), isNotNull(recipe.sourceUrl)))
      .orderBy(desc(recipe.updatedAt))
      .limit(SOURCE_LIMIT),
    locatorRows: q
      .select({ detailUrl: browserOrderLocator.detailUrl })
      .from(browserOrderLocator)
      .where(
        and(
          eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
          isNotNull(browserOrderLocator.detailUrl),
        ),
      )
      .orderBy(desc(browserOrderLocator.updatedAt))
      .limit(SOURCE_LIMIT),
    orderRows: q
      .select({
        vendorAccount: vendorAccount.shortcode,
        orderId: purchase.orderId,
      })
      .from(purchase)
      .innerJoin(vendorAccount, eq(purchase.vendorAccountId, vendorAccount.id))
      .where(
        and(
          eq(vendorAccount.ledgerPartyId, member.ledgerPartyId),
          isNull(vendorAccount.deletedAt),
          isNull(purchase.deletedAt),
          isNotNull(purchase.orderId),
        ),
      )
      .orderBy(sql`${purchase.date} DESC NULLS LAST`, desc(purchase.updatedAt))
      .limit(SOURCE_LIMIT),
  };
}

/** Raise when the same rows would make different keys or hashes. */
const KNOWN_INDEX_RULES = 1;

/**
 * Names the index's present content without reading its rows out of Postgres:
 * an order-independent sum of each source row's own hash. Nearly every config
 * sync finds the index unchanged, and building it costs most of the request.
 */
export async function knownIndexVersion(
  db: Database,
  member: CaptureMember,
): Promise<string> {
  const q = repositoryQueries(db);
  const sources = indexSources(db, member);
  const sum = {
    sum: sql<string | null>`sum(hashtextextended(source::text, 0))::text`,
  };
  const sums = await Promise.all([
    q.select(sum).from(sources.extRows.as("source")),
    q.select(sum).from(sources.evidenceRows.as("source")),
    q.select(sum).from(sources.recipeRows.as("source")),
    q.select(sum).from(sources.locatorRows.as("source")),
    q.select(sum).from(sources.orderRows.as("source")),
  ]);
  return [KNOWN_INDEX_RULES, ...sums.map(([row]) => row?.sum ?? 0)].join(":");
}

/**
 * Builds the member's compact offline SHA-256 prefix index for `GET /api/capture/config`
 * (ETag-cached). Chrome checks tabs against this set in 0ms with zero network
 * requests and zero readable catalog data in `chrome.storage.local`.
 */
export async function buildKnownIndex(
  db: Database,
  member: CaptureMember,
): Promise<{ hashes: string[] }> {
  const sources = indexSources(db, member);
  const [extRows, evidenceRows, recipeRows, locatorRows, orderRows] =
    await Promise.all([
      sources.extRows,
      sources.evidenceRows,
      sources.recipeRows,
      sources.locatorRows,
      sources.orderRows,
    ]);

  const rawKeys = new Set<string>();
  const addUrl = (raw: string | null | undefined) => {
    const normalized = normalizeKnownUrl(raw);
    if (normalized) rawKeys.add(`url:${normalized}`);
    const asin = extractUrlAsin(raw);
    if (asin) rawKeys.add(`asin:${asin}`);
  };

  // Insert member-scoped order hashes (and per-account sentinels) first so the hash cap never evicts them.
  for (const row of orderRows) {
    if (!row.orderId) continue;
    const key = knownOrderIndexKey(row.vendorAccount, row.orderId);
    if (key) {
      rawKeys.add(key);
      const sentinel = knownOrderAccountSentinelKey(row.vendorAccount);
      if (sentinel) rawKeys.add(sentinel);
    }
  }
  for (const row of extRows) {
    if (row.kind === "asin" && row.externalId) {
      rawKeys.add(`asin:${row.externalId.trim().toUpperCase()}`);
    } else if (row.kind === "gtin_14" && row.externalId) {
      rawKeys.add(`gtin:${row.externalId.trim()}`);
    }
    addUrl(row.url);
  }
  for (const row of evidenceRows) addUrl(row.url);
  for (const row of recipeRows) addUrl(row.sourceUrl);
  for (const row of locatorRows) addUrl(row.detailUrl);

  const bounded = [...rawKeys].slice(0, MAX_KNOWN_INDEX_HASHES);
  // `knownIndexHash`, synchronously: every config sync hashes the whole index,
  // and one WebCrypto promise per key costs more than the hash.
  const hashed = bounded.map((key) =>
    createHash("sha256").update(key).digest("hex").slice(0, 16),
  );
  return { hashes: [...new Set(hashed)].sort() };
}
