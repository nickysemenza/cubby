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
} from "@cubby/schemas/identifiers";
import { imageSourceEvidence } from "@cubby/schemas/image-capture-fields";
import { mealKindSchema } from "@cubby/schemas/meal-classification";
import { sourceOccurrenceReviewState } from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import {
  MEAL_HOME_FALLBACK_RADIUS_METERS,
  MEAL_RESTAURANT_MAX_GPS_ACCURACY_METERS,
} from "@cubby/schemas/values/meal-restaurant";
import { nullableMinorToMoney } from "@cubby/schemas/values/money";
import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import { readMealRecipeRows } from "~/domains/diary/server/repo/recipe-reads";
import { normalizeRawVsCleanDescriptor } from "~/domains/financial-transaction/server/policy/bipartite-dedup";
import {
  fungibleMerchantKey,
  sourceAuthorityTier,
} from "~/domains/financial-transaction/server/policy/fungible-dedup";
import { parseP2pDescriptor } from "~/domains/financial-transaction/server/policy/p2p-stored-value";
import type { mealContract } from "~/domains/meal/meal.contract";
import { distanceMeters } from "~/domains/place/server/repo/place";
import {
  statementNamesPayment,
  statementTransactionKind,
} from "~/domains/transaction-import/server/policy/statement-transaction-kind";
import {
  sourceOccurrenceStates,
  sourceObservationFactsForRecords,
  statementRowIsHold,
} from "~/domains/transaction-import/server/repo/source-observation-state";
import { merchantVendorInferences } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import {
  householdDaysAgo,
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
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
  accountLabel: string | null;
  source: string;
  snapshotKey: string;
  hold: boolean;
  usable: boolean;
}

const candidateRoots = (from: string, to: string) => sql`
  SELECT DISTINCT o.id
  FROM "SourceTransactionRecord" r
  JOIN "SourceTransactionRecord" o ON o.id = r."eventId" AND ${notDeleted("o")}
  WHERE r."statementDate" BETWEEN ${from} AND ${to}
    AND r."amountMinor" > 0 AND ${notDeleted("r")}
    AND o.id = o."eventId" AND o."retiredAt" IS NULL
    AND o."supersededByEventId" IS NULL
`;

/** Follow replacements for old Meal links. A cycle has no terminal anchor. */
async function mealChargeRows(db: Database | DrizzleTransaction, roots: SQL) {
  return unwrapDb(db).execute<ChargeRow>(
    sql`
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
      JOIN "SourceTransactionRecord" o ON o.id = chain.id AND ${notDeleted("o")}
      JOIN LATERAL (
        SELECT r.* FROM "SourceTransactionRecord" r
        WHERE r."eventId" = o.id AND ${notDeleted("r")}
          AND (r.id = o."currentObservationId" OR (
            r."statementDate" IS NOT NULL AND r."amountMinor" > 0 AND NOT ${statementRowIsHold}
          ))
        ORDER BY (r.id = o."currentObservationId") DESC NULLS LAST, r."createdAt" DESC, r.id
        LIMIT 1
      ) r ON true
      WHERE chain.successor IS NULL AND o.id = o."eventId" AND o."retiredAt" IS NULL
    ), facts AS MATERIALIZED (
      SELECT r.* FROM ${sourceObservationFactsForRecords(sql`SELECT "observationId" FROM heads`)} r
    )
    SELECT heads."requestedId", o.id AS "eventId", o.shortcode,
      r."statementDate", r."amountMinor", r.merchant, r."rawDescription",
      ft.id AS "acceptedId", ft.kind AS "bookedKind", ft.merchant AS "bookedMerchant",
      ft."ledgerTransferId" AS "linkedTransferId", confirmed.name AS "vendorName", confirmed.id AS "vendorId",
      a.id AS "accountId", a.identity->>'kind' AS "accountKind", a.name AS "accountLabel",
      r.source, COALESCE(r."physicalImportId", r."batchId")::text AS "snapshotKey",
      heads.hold,
      (r.disposition = ${open} AND states."reviewState" = ${ready} AND r."withdrawnAt" IS NULL
        AND NOT states.superseded AND r."supersededByRowId" IS NULL
        AND (o."acceptedTransactionId" IS NULL OR ft.id IS NOT NULL)) AS usable
    FROM heads
    JOIN "SourceTransactionRecord" o ON o.id = heads.id AND ${notDeleted("o")}
    JOIN facts r ON r.id = heads."observationId"
    JOIN ${sourceOccurrenceStates} states ON states."eventId" = o.id
    LEFT JOIN "FinancialAccount" a ON a.id = r."accountId" AND ${notDeleted("a")}
    LEFT JOIN "FinancialTransaction" ft ON ft.id = r."acceptedTransactionId" AND ${notDeleted("ft")} AND ft.status <> ${voidTransaction}
    LEFT JOIN LATERAL (
      SELECT min(v.name) AS name, min(v.id::text) AS id
      FROM "Vendor" v
      WHERE ${notDeleted("v")} AND (
        v.id = ft."merchantVendorId" OR v.id IN (
          SELECT p."vendorId" FROM "FinancialTransactionAllocation" alloc
          JOIN "Purchase" p ON p.id = alloc."purchaseId" AND ${notDeleted("p")}
          WHERE alloc."transactionId" = ft.id AND alloc."confirmsMerchant" AND ${notDeleted("alloc")}
        )
      )
      HAVING count(*) = 1
    ) confirmed ON true
  `,
    "objects",
  );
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
  if (
    statementNamesPayment(row) ||
    parseP2pDescriptor(row.merchant, row.rawDescription)
  )
    return false;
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

export async function requireMealCharge(
  tx: DrizzleTransaction,
  id: SourceTransactionRecordId,
  date: string,
) {
  const row = (await readMealChargeLinks(tx, [id])).get(id);
  if (!row || !isEligibleCharge(row, date, shiftPlainDate(date, 1))) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Choose an available card charge dated the day of the meal or the next day.",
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
  const candidates = [...preferred.values()];
  const inferred = await merchantVendorInferences(
    db,
    candidates.filter((row) => !row.vendorName).map(chargeMerchant),
  );
  const twins = new Map<string, ChargeRow[]>();
  for (const row of candidates) {
    if (row.acceptedId || !row.accountId) continue;
    const key = JSON.stringify([
      row.accountId,
      row.statementDate,
      String(row.amountMinor),
      fungibleMerchantKey(row.merchant, row.rawDescription),
    ]);
    const current = twins.get(key) ?? [];
    current.push(row);
    twins.set(key, current);
  }
  const ambiguous = new Map<string, string>();
  for (const group of twins.values()) {
    if (new Set(group.map((row) => row.snapshotKey)).size < 2) continue;
    for (const row of group) ambiguous.set(row.eventId, group[0]!.shortcode);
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
    WITH scoped AS (
      SELECT incoming."eventId", incoming."acceptedId", COALESCE(incoming."vendorId", v.id) AS "vendorId"
      FROM jsonb_to_recordset(${scope}::jsonb) AS incoming(
        "eventId" uuid, "acceptedId" uuid, "vendorId" uuid, "vendorCode" text
      )
      LEFT JOIN "Vendor" v ON v.shortcode = incoming."vendorCode" AND ${notDeleted("v")}
    ), matches AS (
      SELECT scoped."eventId", m."placeId", m."sourceTransactionRecordId" = scoped."eventId" AS direct
      FROM scoped
      JOIN "Meal" m ON m."sourceTransactionRecordId" IS NOT NULL AND m."placeId" IS NOT NULL AND ${notDeleted("m")}
      JOIN "SourceTransactionRecord" s ON s.id = m."sourceTransactionRecordId" AND ${notDeleted("s")}
      LEFT JOIN "FinancialTransaction" ft ON ft.id = s."acceptedTransactionId" AND ${notDeleted("ft")} AND ft.status <> ${voidTransaction}
      WHERE s.id = scoped."eventId" OR ft.id = scoped."acceptedId" OR (
        scoped."vendorId" IS NOT NULL AND (
          ft."merchantVendorId" = scoped."vendorId" OR EXISTS (
            SELECT 1 FROM "FinancialTransactionAllocation" alloc
            JOIN "Purchase" buy ON buy.id = alloc."purchaseId" AND ${notDeleted("buy")}
            WHERE alloc."transactionId" = ft.id AND alloc."confirmsMerchant" AND ${notDeleted("alloc")}
              AND buy."vendorId" = scoped."vendorId"
          )
        )
      )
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

export function deriveMealPhotoHome(points: Point[]): ShelfOutput["home"] {
  if (points.length < 5) return null;
  // At most 2,000 points. Cheap latitude rejection keeps exact distances
  // across cell boundaries and works at high latitudes and the antimeridian.
  const clusters = points
    .map((center) => ({
      center,
      neighbors: points.filter(
        (point) =>
          Math.abs(center.lat - point.lat) <= 0.0014 &&
          distanceMeters(center, point) <= homeRadius,
      ),
    }))
    .sort((a, b) => b.neighbors.length - a.neighbors.length);
  const best = clusters[0]!;
  const bestMembers = new Set(best.neighbors);
  const second = clusters.find(
    (cluster) =>
      distanceMeters(best.center, cluster.center) > homeRadius &&
      !cluster.neighbors.some((point) => bestMembers.has(point)),
  );
  const count = best.neighbors.length;
  if (
    count < 5 ||
    count === second?.neighbors.length ||
    (count / points.length < 0.3 && count < 2 * (second?.neighbors.length ?? 0))
  )
    return null;
  const median = (values: number[]) => {
    values.sort((a, b) => a - b);
    return (
      (values[Math.floor((values.length - 1) / 2)]! +
        values[Math.floor(values.length / 2)]!) /
      2
    );
  };
  const lngOffset = median(
    best.neighbors.map(
      ({ lng }) => ((lng - best.center.lng + 540) % 360) - 180,
    ),
  );
  return {
    lat: median(best.neighbors.map(({ lat }) => lat)),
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
    WHERE ${notDeleted("m")} AND m.date BETWEEN ${householdDaysAgo(365)} AND ${today}
      AND m."mealKind" NOT IN (${restaurantKinds}) AND m."placeId" IS NULL
    ORDER BY m.date DESC, m.id LIMIT 2000
  `,
    "objects",
  );
  const recent = samples
    .filter((row) => row.date >= shiftPlainDate(today, -180))
    .flatMap((row) => usablePoint(row.point) ?? []);
  return deriveMealPhotoHome(
    recent.length >= 5
      ? recent
      : samples.flatMap((row) => usablePoint(row.point) ?? []),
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
    readCharges(db, from, shiftPlainDate(to, 1)),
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
