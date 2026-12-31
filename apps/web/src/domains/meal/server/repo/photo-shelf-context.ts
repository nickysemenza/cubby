import { RECENT_FOOD_WINDOW_DAYS } from "@cubby/schemas/diary";
import { entitySchema } from "@cubby/schemas/entity";
import type { FinancialAccountIdentity } from "@cubby/schemas/financial-account";
import {
  financialTransactionStatus,
  type FinancialTransactionKind,
} from "@cubby/schemas/financial-transaction-fields";
import {
  parseShortcodeFor,
  type SourceTransactionRecordId,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import { imageSourceEvidence } from "@cubby/schemas/image-capture-fields";
import { mealKindSchema } from "@cubby/schemas/meal-classification";
import { sourceOccurrenceReviewState } from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import {
  MEAL_CHARGE_MAX_DAYS_AFTER,
  MEAL_HOME_FALLBACK_RADIUS_METERS,
  MEAL_RESTAURANT_MAX_GPS_ACCURACY_METERS,
} from "@cubby/schemas/values/meal-restaurant";
import { nullableMinorToMoney } from "@cubby/schemas/values/money";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { eq, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import { readMealRecipeRows } from "~/domains/diary/server/repo/recipe-reads";
import { normalizeRawVsCleanDescriptor } from "~/domains/financial-transaction/server/policy/bipartite-dedup";
import {
  fungibleMerchantKey,
  sourceAuthorityTier,
} from "~/domains/financial-transaction/server/policy/fungible-dedup";
import type { mealContract } from "~/domains/meal/meal.contract";
import { distanceMeters } from "~/domains/place/server/repo/place";
import {
  statementNamesPayment,
  statementTransactionKind,
} from "~/domains/transaction-import/server/policy/statement-transaction-kind";
import {
  sourceObservationFactsForRecords,
  statementRowIsHold,
} from "~/domains/transaction-import/server/repo/source-observation-state";
import { merchantVendorInferences } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import {
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sourceTransactionRecord } from "~/server/db/schema";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import { createAppError } from "~/server/errors/app-error";

import { mealTitleSql } from "./meal-title";

type ShelfOperation = typeof mealContract.ops.photoShelfContext;
type ShelfInput = z.output<ShelfOperation["input"]>;
type ShelfOutput = z.output<ShelfOperation["output"]>;
type Charge = ShelfOutput["charges"][number];
type Point = NonNullable<
  ShelfOutput["linkedMealsNeedingInfo"][number]["captureLocation"]
>;

const open = sqlEnumConstant(
  sourceTransactionRecordDisposition,
  sourceTransactionRecordDisposition.enum.open,
);
const ready = sqlEnumConstant(
  sourceOccurrenceReviewState,
  sourceOccurrenceReviewState.enum.ready,
);
const voidTransaction = sqlEnumConstant(
  financialTransactionStatus,
  financialTransactionStatus.enum.void,
);
const mealEntity = sqlEnumConstant(entitySchema, entitySchema.enum.meal);
const imageSource = imageSourceEvidence.shape.value;
const screenshot = sqlEnumConstant(imageSource, imageSource.enum.screenshot);
const restaurantKinds = sqlEnumList(mealKindSchema, [
  mealKindSchema.enum.eating_out,
  mealKindSchema.enum.takeout,
]);

interface ChargeRow {
  requestedId: SourceTransactionRecordId;
  eventId: SourceTransactionRecordId;
  shortcode: string;
  statementDate: string | null;
  amountMinor: string | bigint | null;
  merchant: string | null;
  rawDescription: string | null;
  acceptedId: string | null;
  bookedKind: FinancialTransactionKind | null;
  bookedMerchant: string | null;
  linkedTransferId: string | null;
  vendorName: string | null;
  vendorId: string | null;
  accountId: string | null;
  accountKind: FinancialAccountIdentity["kind"] | null;
  accountType:
    | Extract<FinancialAccountIdentity, { kind: "bank_account" }>["accountType"]
    | null;
  accountDescriptor: string;
  providerTransactionId: string | null;
  accountLabel: string | null;
  source: string;
  snapshotKey: string;
  hold: boolean;
  usable: boolean;
}

const candidateRoots = (from: string, to: string) => sql`
  SELECT DISTINCT o.id
  FROM "SourceTransactionRecord" r
  -- includes-deleted: the event anchor can outlive its original observation.
  JOIN "SourceTransactionRecord" o ON o.id = r."eventId"
  WHERE r."statementDate" BETWEEN ${from} AND ${to}
    AND r."amountMinor" > 0 AND ${notDeleted("r")}
    AND o.id = o."eventId" AND o."retiredAt" IS NULL
    AND o."supersededByEventId" IS NULL
`;

/** Follow replacements for old Meal links. A cycle has no terminal anchor. */
export function mealChargeRowsSql(roots: SQL) {
  return sql`
    WITH RECURSIVE chain("requestedId", id, successor) AS (
      -- includes-deleted: a historical anchor can still redirect to a live successor.
      SELECT root.id, root.id, root."supersededByEventId"
      FROM "SourceTransactionRecord" root WHERE root.id IN (${roots})
        AND (root.id = root."eventId" OR root."supersededByEventId" IS NOT NULL)
      UNION
      -- includes-deleted: follow a retained redirect even if its observation was removed.
      SELECT chain."requestedId", next.id, next."supersededByEventId"
      FROM chain JOIN "SourceTransactionRecord" next ON next.id = chain.successor
    ), heads AS MATERIALIZED (
      SELECT chain."requestedId", o.id, r.id AS "observationId", ${statementRowIsHold} AS hold
      FROM chain
      -- includes-deleted: a tombstoned anchor can still own a live current observation.
      JOIN "SourceTransactionRecord" o ON o.id = chain.id
      JOIN LATERAL (
        SELECT r.* FROM "SourceTransactionRecord" r
        WHERE r.id = o."currentObservationId" AND r."eventId" = o.id AND ${notDeleted("r")}
        LIMIT 1
      ) r ON true
      WHERE chain.successor IS NULL AND o.id = o."eventId" AND o."retiredAt" IS NULL
    )
    SELECT heads."requestedId", o.id AS "eventId", o.shortcode,
      r."statementDate", r."amountMinor", r.merchant, r."rawDescription",
      ft.id AS "acceptedId", ft.kind AS "bookedKind", ft.merchant AS "bookedMerchant",
      ft."ledgerTransferId" AS "linkedTransferId", confirmed.name AS "vendorName", confirmed.id AS "vendorId",
      a.id AS "accountId", a.identity->>'kind' AS "accountKind", a.name AS "accountLabel",
      a.identity->>'accountType' AS "accountType", r."accountDescriptor", r."providerTransactionId",
      r.source, COALESCE(r."physicalImportId", r."batchId")::text AS "snapshotKey",
      heads.hold,
      (r.disposition = ${open} AND o."reviewState" = ${ready}
        AND NOT ${sourceOccurrenceHasUnresolvedHistory(sql`o.id`, sql`o."acceptedTransactionId"`)} AND r."withdrawnAt" IS NULL
        AND o."replacementObservationId" IS NULL AND r."supersededByRowId" IS NULL
        AND (o."acceptedTransactionId" IS NULL OR ft.id IS NOT NULL)) AS usable
    FROM heads
    -- includes-deleted: heads has already checked live current evidence.
    JOIN "SourceTransactionRecord" o ON o.id = heads.id
    JOIN LATERAL (
      SELECT facts.* FROM ${sourceObservationFactsForRecords(sql`SELECT heads."observationId"`)} facts
      LIMIT 1
    ) r ON true
    LEFT JOIN "FinancialAccount" a ON a.id = r."accountId" AND ${notDeleted("a")}
    LEFT JOIN "FinancialTransaction" ft ON ft.id = r."acceptedTransactionId" AND ${notDeleted("ft")} AND ft.status <> ${voidTransaction}
    LEFT JOIN LATERAL (
      SELECT min(v.name) AS name, min(v.id::text) AS id
      FROM (
        SELECT ft."merchantVendorId" AS id
        UNION
        SELECT p."vendorId" FROM "FinancialTransactionAllocation" alloc
        JOIN "Purchase" p ON p.id = alloc."purchaseId" AND ${notDeleted("p")}
        WHERE alloc."transactionId" = ft.id AND alloc."confirmsMerchant" AND ${notDeleted("alloc")}
      ) vendor_ids
      JOIN "Vendor" v ON v.id = vendor_ids.id AND ${notDeleted("v")}
      HAVING count(*) = 1
    ) confirmed ON true
  `;
}

function mealChargeRows(db: Database | DrizzleTransaction, roots: SQL) {
  return unwrapDb(db).execute<ChargeRow>(mealChargeRowsSql(roots), "objects");
}

export async function readMealChargeLinks(
  db: Database | DrizzleTransaction,
  ids: readonly SourceTransactionRecordId[],
) {
  if (!ids.length) return new Map<SourceTransactionRecordId, ChargeRow>();
  const rows = await mealChargeRows(
    db,
    sql`SELECT unnest(${uuidArrayParam(ids)})`,
  );
  return new Map(rows.map((row) => [row.requestedId, row]));
}

export function mealChargeAmount(row: ChargeRow) {
  return nullableMinorToMoney(
    row.amountMinor === null ? null : BigInt(row.amountMinor),
  );
}

function chargeMerchant(row: ChargeRow) {
  return (
    row.bookedMerchant?.trim() ||
    row.merchant?.trim() ||
    row.vendorName ||
    normalizeRawVsCleanDescriptor(row.rawDescription ?? "")
  );
}

function isEligibleCharge(row: ChargeRow, from: string, to: string) {
  if (
    !row.usable ||
    row.hold ||
    row.linkedTransferId ||
    row.accountKind === "loan" ||
    row.accountKind === "stored_value" ||
    !row.statementDate ||
    row.statementDate < from ||
    row.statementDate > to ||
    row.amountMinor === null ||
    BigInt(row.amountMinor) <= 0n ||
    !chargeMerchant(row)
  )
    return false;
  if (statementNamesPayment(row)) return false;
  const descriptorKind = statementTransactionKind({
    sourceCategory: null,
    accountKind: row.accountKind ?? undefined,
    merchant: row.merchant,
    rawDescription: row.rawDescription,
    amountMinor: BigInt(row.amountMinor),
  }).kind;
  return (
    descriptorKind === "purchase" &&
    (row.bookedKind === null || row.bookedKind === "purchase")
  );
}

const lastMealChargeDate = (mealDate: string) =>
  shiftPlainDate(mealDate, MEAL_CHARGE_MAX_DAYS_AFTER);

export async function resolveMealChargeId(
  tx: DrizzleTransaction,
  shortcode: z.output<
    typeof mealContract.ops.linkRestaurant.input
  >["sourceTransactionRecordId"],
) {
  const [row] = await tx
    .select({ id: sourceTransactionRecord.id })
    .from(sourceTransactionRecord)
    .where(eq(sourceTransactionRecord.shortcode, shortcode));
  if (!row)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "The card charge is no longer available.",
    );
  return parseEntityId("sourceTransactionRecord", row.id);
}

export async function requireMealCharge(
  tx: DrizzleTransaction,
  id: SourceTransactionRecordId,
  date: string,
  previous?: SourceTransactionRecordId | null,
) {
  if (id === previous) return previous;
  const links = await readMealChargeLinks(tx, previous ? [id, previous] : [id]);
  const row = links.get(id);
  if (previous && row && links.get(previous)?.eventId === row.eventId)
    return previous;
  if (!row || !isEligibleCharge(row, date, lastMealChargeDate(date))) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Choose an available card charge dated the day of the meal or up to ${countLabel(MEAL_CHARGE_MAX_DAYS_AFTER, "day")} later.`,
    );
  }
  return row.eventId;
}

async function readCharges(
  db: Database,
  from: string,
  to: string,
): Promise<Charge[]> {
  const rows = (await mealChargeRows(db, candidateRoots(from, to)))
    .filter((row) => isEligibleCharge(row, from, to))
    .sort(
      (a, b) =>
        sourceAuthorityTier({ source: b.source }) -
          sourceAuthorityTier({ source: a.source }) ||
        a.shortcode.localeCompare(b.shortcode),
    );
  const preferred = new Map<string, ChargeRow>();
  for (const row of rows) {
    const key = row.acceptedId ?? row.eventId;
    if (!preferred.has(key)) preferred.set(key, row);
  }
  const twinKey = (row: ChargeRow) =>
    row.accountId &&
    JSON.stringify([
      row.accountId,
      row.statementDate,
      String(row.amountMinor),
      fungibleMerchantKey(row.merchant, row.rawDescription),
    ]);
  const candidates = [...preferred.values()];
  const inferred = await merchantVendorInferences(
    db,
    candidates.filter((row) => !row.vendorName).map(chargeMerchant),
  );
  const twins = new Map<string, ChargeRow[]>();
  for (const row of candidates) {
    const key = twinKey(row);
    if (!key) continue;
    const current = twins.get(key) ?? [];
    current.push(row);
    twins.set(key, current);
  }
  const ambiguous = new Map<string, string>();
  for (const group of twins.values()) {
    const possibleTwins = group.filter((row) =>
      group.some(
        (other) =>
          row.source !== other.source ||
          (row.snapshotKey !== other.snapshotKey &&
            (!row.providerTransactionId ||
              !other.providerTransactionId ||
              row.providerTransactionId === other.providerTransactionId)),
      ),
    );
    for (const row of possibleTwins)
      ambiguous.set(row.eventId, possibleTwins[0]!.shortcode);
  }
  const suggestedVendors = new Map(
    candidates.map((row) => {
      const inference = inferred.get(statementMerchantKey(chargeMerchant(row)));
      return [
        row.eventId,
        inference?.status === "suggested" ? inference.candidates[0] : undefined,
      ];
    }),
  );
  const matched = await readConfirmedPlaces(
    db,
    candidates.map(({ eventId, acceptedId, vendorId }) => ({
      eventId,
      acceptedId,
      vendorId,
      vendorCode: suggestedVendors.get(eventId)?.vendorId ?? null,
    })),
  );
  return candidates
    .map((row) => {
      const displayMerchant = chargeMerchant(row);
      const terms = [
        displayMerchant,
        row.vendorName ?? suggestedVendors.get(row.eventId)?.vendorName,
        normalizeRawVsCleanDescriptor(row.rawDescription ?? ""),
      ];
      const searchTerms = new Map<string, string>();
      for (const term of terms) {
        if (!term) continue;
        const key = statementMerchantKey(term);
        if (!searchTerms.has(key)) searchTerms.set(key, term);
      }
      return {
        sourceTransactionRecordId: parseShortcodeFor(
          "sourceTransactionRecord",
          row.shortcode,
        ),
        statementDate: row.statementDate!,
        amount: mealChargeAmount(row)!,
        displayMerchant,
        searchTerms: [...searchTerms.values()],
        accountLabel: row.accountLabel,
        ambiguousGroupKey: ambiguous.get(row.eventId) ?? null,
        matchedPlace: matched.get(row.eventId) ?? null,
      };
    })
    .sort(
      (a, b) =>
        a.statementDate.localeCompare(b.statementDate) ||
        a.sourceTransactionRecordId.localeCompare(b.sourceTransactionRecordId),
    );
}

async function readConfirmedPlaces(
  db: Database,
  charges: (Pick<ChargeRow, "eventId" | "acceptedId" | "vendorId"> & {
    vendorCode: string | null;
  })[],
) {
  const result = new Map<string, NonNullable<Charge["matchedPlace"]>>();
  if (!charges.length) return result;
  const scope = JSON.stringify(charges);
  const rows = await unwrapDb(db).execute<{
    eventId: string;
    shortcode: string;
    name: string;
    latitude: number | null;
    longitude: number | null;
  }>(
    sql`
    WITH RECURSIVE scoped AS (
      SELECT incoming."eventId", incoming."acceptedId", COALESCE(incoming."vendorId", v.id) AS "vendorId"
      FROM jsonb_to_recordset(${scope}::jsonb) AS incoming(
        "eventId" uuid, "acceptedId" uuid, "vendorId" uuid, "vendorCode" text
      )
      LEFT JOIN "Vendor" v ON v.shortcode = incoming."vendorCode" AND ${notDeleted("v")}
    ), vendor_transactions AS (
      SELECT scoped."eventId", ft.id
      FROM scoped JOIN "FinancialTransaction" ft ON ft."merchantVendorId" = scoped."vendorId"
      WHERE ${notDeleted("ft")} AND ft.status <> ${voidTransaction}
      UNION
      SELECT scoped."eventId", ft.id
      FROM scoped
      JOIN "Purchase" buy ON buy."vendorId" = scoped."vendorId" AND ${notDeleted("buy")}
      JOIN "FinancialTransactionAllocation" alloc ON alloc."purchaseId" = buy.id
        AND alloc."confirmsMerchant" AND ${notDeleted("alloc")}
      JOIN "FinancialTransaction" ft ON ft.id = alloc."transactionId"
        AND ${notDeleted("ft")} AND ft.status <> ${voidTransaction}
    ), booked AS (
      SELECT "eventId", "acceptedId" AS id FROM scoped WHERE "acceptedId" IS NOT NULL
      UNION
      SELECT "eventId", id FROM vendor_transactions
    ), links("eventId", id, direct) AS (
      (
        SELECT "eventId", "eventId", true FROM scoped
        UNION ALL
        -- includes-deleted: a retained anchor can still own its booking.
        SELECT booked."eventId", s.id, false
        FROM booked JOIN "SourceTransactionRecord" s ON s."acceptedTransactionId" = booked.id
        WHERE s.id = s."eventId" AND s."retiredAt" IS NULL AND s."supersededByEventId" IS NULL
      )
      UNION
      -- includes-deleted: a retained predecessor can still be linked to a meal.
      SELECT links."eventId", predecessor.id, links.direct
      FROM links JOIN "SourceTransactionRecord" predecessor ON predecessor."supersededByEventId" = links.id
    ), matches AS (
      SELECT links."eventId", m."placeId", links.direct
      FROM links JOIN "Meal" m ON m."sourceTransactionRecordId" = links.id AND ${notDeleted("m")}
      WHERE m."placeId" IS NOT NULL
    )
    SELECT DISTINCT matches."eventId", p.shortcode, p.name, p.latitude, p.longitude
    FROM matches JOIN "Place" p ON p.id = matches."placeId" AND ${notDeleted("p")}
    WHERE matches.direct OR NOT EXISTS (
      SELECT 1 FROM matches exact WHERE exact."eventId" = matches."eventId" AND exact.direct
    )
  `,
    "objects",
  );
  const conflicted = new Set<string>();
  for (const { eventId, shortcode, ...place } of rows) {
    if (result.has(eventId)) conflicted.add(eventId);
    result.set(eventId, {
      ...place,
      placeId: parseShortcodeFor("place", shortcode),
    });
  }
  for (const eventId of conflicted) result.delete(eventId);
  return result;
}

function usablePoint(point: Point | null) {
  if (
    !point ||
    !Number.isFinite(point.lat) ||
    !Number.isFinite(point.lng) ||
    Math.abs(point.lat) > 90 ||
    Math.abs(point.lng) > 180 ||
    (point.horizontalAccuracy !== undefined &&
      (!Number.isFinite(point.horizontalAccuracy) ||
        point.horizontalAccuracy < 0 ||
        point.horizontalAccuracy > MEAL_RESTAURANT_MAX_GPS_ACCURACY_METERS))
  )
    return null;
  return point;
}

type ShelfMealRow = Omit<
  ShelfOutput["linkedMealsNeedingInfo"][number],
  | "mealId"
  | "captureLocation"
  | "imageIds"
  | "placeId"
  | "sourceTransactionRecordId"
> & {
  mealShortcode: string;
  imageShortcode: string;
  placeShortcode: string | null;
  eventId: SourceTransactionRecordId | null;
  captureLocation: Point | null;
};

async function readShelfMeals(db: Database, from: string, to: string) {
  const rows = await unwrapDb(db).execute<ShelfMealRow>(
    sql`
    SELECT "Meal".shortcode AS "mealShortcode", "Meal".date, "Meal"."mealType", "Meal"."mealKind",
      "Meal".name AS "storedName", ${mealTitleSql()} AS "displayName", p.shortcode AS "placeShortcode",
      "Meal"."sourceTransactionRecordId" AS "eventId", img.shortcode AS "imageShortcode",
      CASE WHEN img.source IS DISTINCT FROM ${screenshot} THEN img."captureLocation" END AS "captureLocation"
    FROM "Meal"
    JOIN "EntityAttachment" ea ON ea."entityId" = "Meal".id AND ea."entityKind" = ${mealEntity} AND ${notDeleted("ea")}
    JOIN "Image" img ON img.id = ea."imageId" AND ${notDeleted("img")}
    LEFT JOIN "Place" p ON p.id = "Meal"."placeId" AND ${notDeleted("p")}
    WHERE ${notDeleted("Meal")} AND "Meal".date BETWEEN ${from} AND ${to}
      AND ("Meal"."placeId" IS NULL OR "Meal"."sourceTransactionRecordId" IS NULL)
    ORDER BY "Meal".date, "Meal".id,
      (img."captureLocation"->>'horizontalAccuracy')::double precision NULLS LAST, ea."sortOrder", img.id
  `,
    "objects",
  );
  const charges = await readMealChargeLinks(db, [
    ...new Set(rows.flatMap((row) => row.eventId ?? [])),
  ]);
  const meals = new Map<
    string,
    ShelfOutput["linkedMealsNeedingInfo"][number]
  >();
  for (const row of rows) {
    let entry = meals.get(row.mealShortcode);
    if (!entry) {
      const charge = row.eventId ? charges.get(row.eventId) : undefined;
      entry = {
        mealId: parseShortcodeFor("meal", row.mealShortcode),
        date: row.date,
        mealType: row.mealType,
        mealKind: row.mealKind,
        storedName: row.storedName,
        displayName: row.displayName,
        placeId: row.placeShortcode
          ? parseShortcodeFor("place", row.placeShortcode)
          : null,
        sourceTransactionRecordId: charge
          ? parseShortcodeFor("sourceTransactionRecord", charge.shortcode)
          : null,
        captureLocation: null,
        imageIds: [],
      };
      meals.set(row.mealShortcode, entry);
    }
    const point = usablePoint(row.captureLocation);
    if (!entry.captureLocation && point)
      entry.captureLocation = {
        lat: point.lat,
        lng: point.lng,
        horizontalAccuracy: point.horizontalAccuracy,
      };
    entry.imageIds.push(parseShortcodeFor("image", row.imageShortcode));
  }
  return [...meals.values()];
}

const homeRadius = MEAL_HOME_FALLBACK_RADIUS_METERS;

type HomeSample = { date: string; point: Point };

export function deriveMealPhotoHome(
  samples: HomeSample[],
  today: string,
): ShelfOutput["home"] {
  const recent = shiftPlainDate(today, -60);
  return (
    clusterHome(samples.filter(({ date }) => date >= recent)) ??
    clusterHome(samples)
  );
}

function strongestHomeCluster(samples: HomeSample[]) {
  // A spherical grid avoids longitude seams and bounds the work even if
  // every photo is from the same kitchen. Keep one point per day per cell.
  const cellWidth = homeRadius / 2;
  const cells = new Map<
    string,
    { x: number; y: number; z: number; center: Point; days: Map<string, Point> }
  >();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  for (const { date, point } of samples) {
    const lat = (point.lat * Math.PI) / 180;
    const lng = (point.lng * Math.PI) / 180;
    const scale = 6_371_004 / cellWidth;
    const x = Math.floor(scale * Math.cos(lat) * Math.cos(lng));
    const y = Math.floor(scale * Math.cos(lat) * Math.sin(lng));
    const z = Math.floor(scale * Math.sin(lat));
    const cellKey = key(x, y, z);
    const cell = cells.get(cellKey) ?? {
      x,
      y,
      z,
      center: point,
      days: new Map<string, Point>(),
    };
    if (!cell.days.has(date)) cell.days.set(date, point);
    cells.set(cellKey, cell);
  }
  return Array.from(cells.values(), ({ x, y, z, center }) => {
    const points = new Map<string, Point>();
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dz = -2; dz <= 2; dz++) {
          const cell = cells.get(key(x + dx, y + dy, z + dz));
          if (!cell) continue;
          for (const [date, point] of cell.days) {
            if (
              !points.has(date) &&
              distanceMeters(center, point) <= homeRadius
            )
              points.set(date, point);
          }
        }
      }
    }
    return { center, points };
  }).sort((a, b) => b.points.size - a.points.size)[0];
}

function clusterHome(samples: HomeSample[]): ShelfOutput["home"] {
  const best = strongestHomeCluster(samples);
  if (!best || best.points.size < 5) return null;
  const dates = [...best.points.keys()].sort();
  if (plainDateDaysBetween(dates[0]!, dates[dates.length - 1]!) < 14)
    return null;
  const second = strongestHomeCluster(
    samples.filter(
      ({ point }) => distanceMeters(best.center, point) > homeRadius,
    ),
  );
  if (second && best.points.size < 2 * second.points.size) return null;
  const median = (values: number[]) => {
    values.sort((a, b) => a - b);
    return (
      (values[Math.floor((values.length - 1) / 2)]! +
        values[Math.floor(values.length / 2)]!) /
      2
    );
  };
  const points = [...best.points.values()];
  const lngOffset = median(
    points.map(({ lng }) => ((lng - best.center.lng + 540) % 360) - 180),
  );
  return {
    lat: median(points.map(({ lat }) => lat)),
    lng: ((best.center.lng + lngOffset + 540) % 360) - 180,
    radiusMeters: homeRadius,
  };
}

async function readHome(db: Database) {
  const today = householdLocalDate();
  const samples = await unwrapDb(db).execute<{ date: string; point: Point }>(
    sql`
    SELECT m.date, best.point FROM "Meal" m
    JOIN LATERAL (
      SELECT img."captureLocation" AS point
      FROM "EntityAttachment" ea
      JOIN "Image" img ON img.id = ea."imageId" AND ${notDeleted("img")}
      WHERE ea."entityId" = m.id AND ea."entityKind" = ${mealEntity} AND ${notDeleted("ea")}
        AND img.source IS DISTINCT FROM ${screenshot} AND img."captureLocation" IS NOT NULL
        AND COALESCE((img."captureLocation"->>'horizontalAccuracy')::double precision, 0)
          BETWEEN 0 AND ${MEAL_RESTAURANT_MAX_GPS_ACCURACY_METERS}
      ORDER BY (img."captureLocation"->>'horizontalAccuracy')::double precision NULLS LAST, ea."sortOrder", img.id
      LIMIT 1
    ) best ON true
    WHERE ${notDeleted("m")} AND m.date BETWEEN ${shiftPlainDate(today, -180)} AND ${today}
      AND m."mealKind" NOT IN (${restaurantKinds}) AND m."placeId" IS NULL
    ORDER BY m.date DESC, m.id LIMIT 2000
  `,
    "objects",
  );
  return deriveMealPhotoHome(
    samples.flatMap(({ date, point }) => {
      const usable = usablePoint(point);
      return usable ? [{ date, point: usable }] : [];
    }),
    today,
  );
}

export async function readMealPhotoShelfContext(
  db: Database,
  { from, to, includeHome = true }: ShelfInput,
): Promise<ShelfOutput> {
  const span = plainDateDaysBetween(from, to);
  if (span < 0 || span >= 62)
    throw createAppError(
      "INVALID_INPUT",
      "Choose an inclusive date range of up to 62 days.",
    );
  const [charges, linkedMealsNeedingInfo, home, recipes] = await Promise.all([
    readCharges(db, from, lastMealChargeDate(to)),
    readShelfMeals(db, from, to),
    includeHome ? readHome(db) : null,
    readMealRecipeRows(db, {
      from: shiftPlainDate(from, -RECENT_FOOD_WINDOW_DAYS),
      to,
    }),
  ]);
  const uniqueRecipes = new Map<string, ShelfOutput["recentRecipes"][number]>();
  for (const row of recipes) {
    const key = `${row.recipeId}:${row.mealType ?? ""}`;
    if (!uniqueRecipes.has(key)) uniqueRecipes.set(key, row);
  }
  return {
    charges,
    linkedMealsNeedingInfo,
    home,
    recentRecipes: [...uniqueRecipes.values()],
  };
}
