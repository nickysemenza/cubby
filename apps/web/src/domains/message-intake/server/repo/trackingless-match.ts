import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { and, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { alias, type PgColumn } from "drizzle-orm/pg-core";

import { carrierFamilyName } from "~/domains/shipment/server/repo/carrier-recognition";
import {
  shipmentEventDaySql,
  shipmentIdentityWindowSql,
} from "~/domains/shipment/server/repo/shipment-identity-sql";
import {
  HOUSEHOLD_TIMEZONE,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { statementMerchantKeySql } from "~/server/db/helpers/merchant-key";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { purchase, shipment, vendor } from "~/server/db/schema";

const ACTIVE_WINDOW_DAYS = 60;
/** A Shipment whose first evidence lands this long after a text can still be the one it announced. */
const LATE_EVIDENCE_DAYS = 14;
/** How far before a text the Purchase it announces may have been placed. */
const PURCHASE_WINDOW_DAYS = 45;
/** Carriers print the shipper's name cut to this many characters. */
const PRINTED_NAME_LIMIT = 15;

type TrackinglessNotice = {
  carrierName: string | null;
  vendorName: string | null;
  orderId: string | null;
};

const printedName = (name: string | null) =>
  (name ? statementMerchantKey(name) : "") || null;

/**
 * True when a seller's name or alias is the name a carrier printed: equal,
 * the start of it ("Sephora" for "SEPHORA WDC 3"), or, for a name cut at the
 * carrier's limit, starting with it ("ZWILLING J.A. H" for "Zwilling J.A.
 * Henckels"). Whole words only, three characters or more.
 */
function sellerNamed(name: PgColumn, aliases: PgColumn, printed: string): SQL {
  const truncated = printed.length >= PRINTED_NAME_LIMIT;
  return sql`EXISTS (
    SELECT 1 FROM unnest(array_append(${aliases}, ${name})) AS n(v)
    CROSS JOIN LATERAL (SELECT ${statementMerchantKeySql(sql`n.v`)} AS k) s
    WHERE length(s.k) >= 3 AND (
      s.k = ${printed}
      OR starts_with(${printed}, s.k || ' ')
      OR (${truncated} AND starts_with(s.k, ${printed}))
    )
  )`;
}

/** Lowercase words and digits only, single-spaced: safe inside a LIKE pattern. */
const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * True when one of the Shipment's own live observations prints the shipper's
 * name as whole words, as an earlier tracked text does ("1Z… from AMPHORA
 * LOGISTI cleared customs"). This finds a Shipment with no Purchase yet, or
 * one whose seller is not the shipper a carrier prints (a customs broker).
 */
function shipmentEvidenceNames(shipmentId: PgColumn, printed: string): SQL {
  return sql`EXISTS (
    SELECT 1 FROM "ShipmentObservation" o
    WHERE o."shipmentId" = ${shipmentId} AND o."supersededById" IS NULL
      AND ' ' || trim(regexp_replace(lower(coalesce(o.event->>'rawStatus', '')), '[^[:alnum:]]+', ' ', 'g')) || ' '
        LIKE ${`% ${wordsOf(printed)} %`}
  )`;
}

/**
 * Incoming Shipments a trackingless carrier text could mean, as they stood
 * when the phone received it (`asOf`): first evidenced around then (its
 * record time when it has no dated evidence), not already finished before
 * that day, with the same order number (its own or its Purchase's), a
 * Purchase from the named seller, or, with no order number, its own evidence
 * naming the same shipper, carried by the named carrier family when
 * both sides name one. Judging by
 * the text's own time keeps a replayed old text from missing a Shipment
 * delivered since, or matching one recorded long after.
 */
export async function trackinglessShipmentCandidates(
  db: Database,
  input: TrackinglessNotice,
  asOf: Date,
): Promise<string[]> {
  const printed = printedName(input.vendorName);
  if (!printed && !input.orderId) return [];
  const carrier = alias(vendor, "carrier");
  const seller = alias(vendor, "seller");
  const event = shipmentEventKind.enum;
  const day = householdLocalDate(asOf);
  const since = shiftPlainDate(day, -ACTIVE_WINDOW_DAYS);
  const until = shiftPlainDate(day, LATE_EVIDENCE_DAYS);
  const family = input.carrierName
    ? carrierFamilyName(input.carrierName)
    : null;
  const candidateLimit = 20;
  const pageSize = 200;
  const matches: string[] = [];
  let cursor: typeof shipment.$inferSelect.id | null = null;
  for (;;) {
    const rows = await getDb(db)
      .select({
        id: shipment.id,
        shortcode: shipment.shortcode,
        carrier: carrier.name,
      })
      .from(shipment)
      .leftJoin(carrier, eq(carrier.id, shipment.carrierId))
      .leftJoin(
        purchase,
        and(eq(purchase.id, shipment.purchaseId), isNull(purchase.deletedAt)),
      )
      .leftJoin(seller, eq(seller.id, purchase.vendorId))
      .where(
        and(
          isNull(shipment.deletedAt),
          cursor ? gt(shipment.id, cursor) : undefined,
          inArray(shipment.purpose, ["incoming", "unknown"]),
          sql`coalesce(
          (SELECT w.first_day FROM LATERAL ${shipmentIdentityWindowSql(shipment.id)} w),
          (${shipment.createdAt} AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date
        ) BETWEEN ${since}::date AND ${until}::date`,
          sql`NOT EXISTS (
          SELECT 1 FROM "ShipmentObservation" o
          WHERE o."shipmentId" = ${shipment.id} AND o."supersededById" IS NULL
            AND o.event->>'kind' IN (${event.delivered}, ${event.returned}, ${event.cancelled})
            AND coalesce(o.event->>'timeBasis', '') <> ${shipmentTimeBasis.enum.estimate}
            AND coalesce(${shipmentEventDaySql(sql`o.event`)}, (o."firstSeenAt" AT TIME ZONE 'UTC' AT TIME ZONE ${HOUSEHOLD_TIMEZONE})::date) < ${day}::date
        )`,
          or(
            input.orderId ? eq(shipment.orderId, input.orderId) : undefined,
            input.orderId ? eq(purchase.orderId, input.orderId) : undefined,
            printed
              ? input.orderId
                ? and(
                    sellerNamed(seller.name, seller.aliases, printed),
                    isNull(shipment.orderId),
                    isNull(purchase.orderId),
                  )
                : sellerNamed(seller.name, seller.aliases, printed)
              : undefined,
            printed && !input.orderId && wordsOf(printed).length >= 3
              ? shipmentEvidenceNames(shipment.id, printed)
              : undefined,
          ),
        ),
      )
      .orderBy(shipment.id)
      .limit(pageSize);
    for (const row of rows) {
      if (!family || !row.carrier || carrierFamilyName(row.carrier) === family)
        matches.push(row.shortcode);
    }
    // A full page can hide a competing candidate after the carrier check.
    if (matches.length >= candidateLimit || rows.length < pageSize)
      return matches.slice(0, candidateLimit);
    cursor = rows.at(-1)!.id;
  }
}

/**
 * Purchases a trackingless carrier text could announce when no Shipment
 * matches it: placed in the weeks up to the text, with the same order number
 * or from the named seller, and with no Shipment of their own yet.
 */
export async function trackinglessPurchaseCandidates(
  db: Database,
  input: TrackinglessNotice,
  asOf: Date,
): Promise<string[]> {
  const printed = printedName(input.vendorName);
  if (!printed && !input.orderId) return [];
  const seller = alias(vendor, "seller");
  const day = householdLocalDate(asOf);
  const rows = await getDb(db)
    .select({ shortcode: purchase.shortcode })
    .from(purchase)
    .leftJoin(seller, eq(seller.id, purchase.vendorId))
    .where(
      and(
        isNull(purchase.deletedAt),
        sql`${purchase.date} BETWEEN ${shiftPlainDate(day, -PURCHASE_WINDOW_DAYS)}::date AND ${day}::date`,
        sql`NOT EXISTS (
          SELECT 1 FROM "Shipment" s
          WHERE s."purchaseId" = ${purchase.id} AND ${notDeleted("s")}
        )`,
        or(
          input.orderId ? eq(purchase.orderId, input.orderId) : undefined,
          printed
            ? input.orderId
              ? and(
                  sellerNamed(seller.name, seller.aliases, printed),
                  isNull(purchase.orderId),
                )
              : sellerNamed(seller.name, seller.aliases, printed)
            : undefined,
        ),
      ),
    )
    .limit(20);
  return rows.map(({ shortcode }) => shortcode);
}

/**
 * Serializes trackingless candidate selection with Shipment writes under the
 * money lock so concurrent texts for the same Purchase cannot each mint a
 * Shipment.
 */
export function withTrackinglessShipmentLock<T>(
  db: Database,
  fn: (tx: Database) => Promise<T>,
): Promise<T> {
  return withMoneyLock(db, fn);
}
