import type { EmailStructuredSignals } from "@cubby/schemas/email-fields";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  ACTIVE_TRACKING_REGISTRATION_STATUSES,
  shipmentTrackingRegistrationStatus,
} from "@cubby/schemas/parcel";
import type {
  ShipmentTrackingLinkOutcome,
  ShipmentTrackingLinkStatus,
  ShipmentTrackingPortalKind,
} from "@cubby/schemas/shipment-evidence";
import { shipmentTrackingIdentityNumber } from "@cubby/schemas/shipment-fields";
import {
  and,
  asc,
  eq,
  getTableColumns,
  inArray,
  lte,
  or,
  sql,
} from "drizzle-orm";

import { resolveOrderShipmentTargets } from "~/domains/shipment/server/repo/delivery-state";
import { shipmentTrackingKeySql } from "~/domains/shipment/server/repo/shipment-identity-sql";
import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import {
  email,
  ledgerParty,
  orderMail,
  purchase,
  shipment,
  shipmentTrackingLink,
  shipmentTrackingRegistration,
} from "~/server/db/schema";
import { sqlEnumList } from "~/server/db/sql-enum";
import { constraintViolation } from "~/server/errors/app-error";

import {
  redactTrackingUrl,
  TRACKING_LINK_LIFETIME_MS,
} from "./tracking-portals";

/**
 * Registered public tracking pages and their decaying re-poll schedule:
 * 6h, then 12h, then daily, never inside quiet hours, closed on delivery, a
 * permanent refusal, or 14 days after registration. Scheduled polls skip a
 * Shipment a tracking API actively tracks (fallback only).
 */

const HOUR = 3_600_000;

const CADENCE_HOURS = [6, 12, 24] as const;
/** Short claim lease that keeps concurrent workers from polling the same due link twice. */
const TRACKING_LINK_CLAIM_LEASE_MS = 5 * 60_000;
/** Checks after which a link that keeps failing stops polling. */
const MAX_FAILING_ATTEMPTS = 4;
const FAILING = new Set<ShipmentTrackingLinkOutcome | null>([
  "unavailable",
  "error",
]);

/** The next check after `attempts` completed checks, outside quiet hours. */
function nextTrackingCheck(attempts: number, now: Date): Date {
  const hours =
    CADENCE_HOURS[Math.min(attempts, CADENCE_HOURS.length - 1)] ?? 24;
  const due = new Date(now.getTime() + hours * HOUR);
  return quietHoursEnd(due) ?? due;
}

export type TrackingLinkRow = typeof shipmentTrackingLink.$inferSelect;

/** One link's public projection; the URL is redacted. */
export async function trackingLinkOut(db: Database, rows: TrackingLinkRow[]) {
  if (!rows.length) return [];
  const database = getDb(db);
  const ids = <T>(values: (T | null)[]) => [
    ...new Set(values.filter((value): value is T => value !== null)),
  ];
  const [emails, shipments, purchases] = await Promise.all([
    ids(rows.map((row) => row.emailId)).length
      ? database
          .select({ id: email.id, shortcode: email.shortcode })
          .from(email)
          .where(inArray(email.id, ids(rows.map((row) => row.emailId))))
      : [],
    ids(rows.map((row) => row.shipmentId)).length
      ? database
          .select({ id: shipment.id, shortcode: shipment.shortcode })
          .from(shipment)
          .where(inArray(shipment.id, ids(rows.map((row) => row.shipmentId))))
      : [],
    ids(rows.map((row) => row.purchaseId)).length
      ? database
          .select({ id: purchase.id, shortcode: purchase.shortcode })
          .from(purchase)
          .where(inArray(purchase.id, ids(rows.map((row) => row.purchaseId))))
      : [],
  ]);
  const code = (list: { id: string; shortcode: string }[], id: string | null) =>
    id ? (list.find((row) => row.id === id)?.shortcode ?? null) : null;
  return rows.map((row) => {
    const emailCode = code(emails, row.emailId);
    const shipmentCode = code(shipments, row.shipmentId);
    const purchaseCode = code(purchases, row.purchaseId);
    return {
      url: redactTrackingUrl(row.url),
      portalKind: row.portalKind,
      status: row.status,
      emailId: emailCode ? parseShortcodeFor("email", emailCode) : null,
      shipmentId: shipmentCode
        ? parseShortcodeFor("shipment", shipmentCode)
        : null,
      purchaseId: purchaseCode
        ? parseShortcodeFor("purchase", purchaseCode)
        : null,
      attemptCount: row.attemptCount,
      nextCheckAt: row.nextCheckAt?.toISOString() ?? null,
      expiresAt: row.expiresAt.toISOString(),
      lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
      lastOutcome: row.lastOutcome,
      lastError: row.lastError,
      lastDurationMs: row.lastDurationMs,
    };
  });
}

/**
 * Registers unwrapped tracking pages. A known URL keeps its schedule and only
 * gains a missing Email, Shipment or Purchase link.
 */
export async function registerTrackingLinks(
  db: Database,
  links: readonly {
    url: string;
    portalKind: ShipmentTrackingPortalKind;
    emailId: string | null;
    shipmentId: string | null;
    purchaseId: string | null;
  }[],
  now = new Date(),
): Promise<void> {
  if (!links.length) return;
  const unique = [...new Map(links.map((link) => [link.url, link])).values()];
  await getDb(db)
    .insert(shipmentTrackingLink)
    .values(
      unique.map((link) => ({
        url: link.url,
        portalKind: link.portalKind,
        emailId: link.emailId ? parseEntityId("email", link.emailId) : null,
        shipmentId: link.shipmentId
          ? parseEntityId("shipment", link.shipmentId)
          : null,
        purchaseId: link.purchaseId
          ? parseEntityId("purchase", link.purchaseId)
          : null,
        nextCheckAt: quietHoursEnd(now) ?? now,
        expiresAt: new Date(now.getTime() + TRACKING_LINK_LIFETIME_MS),
      })),
    )
    .onConflictDoUpdate({
      target: shipmentTrackingLink.url,
      set: {
        emailId: sql`coalesce(${shipmentTrackingLink.emailId}, excluded."emailId")`,
        shipmentId: sql`coalesce(${shipmentTrackingLink.shipmentId}, excluded."shipmentId")`,
        purchaseId: sql`coalesce(${shipmentTrackingLink.purchaseId}, excluded."purchaseId")`,
        updatedAt: now,
      },
      setWhere: sql`coalesce(${shipmentTrackingLink.emailId}, excluded."emailId") IS DISTINCT FROM ${shipmentTrackingLink.emailId}
        OR coalesce(${shipmentTrackingLink.shipmentId}, excluded."shipmentId") IS DISTINCT FROM ${shipmentTrackingLink.shipmentId}
        OR coalesce(${shipmentTrackingLink.purchaseId}, excluded."purchaseId") IS DISTINCT FROM ${shipmentTrackingLink.purchaseId}`,
    });
}

/** Registered links of one Email or one Shipment, oldest first. */
export async function listTrackingLinks(
  db: Database,
  where: { emailId: string } | { shipmentId: string },
): Promise<TrackingLinkRow[]> {
  return getDb(db)
    .select()
    .from(shipmentTrackingLink)
    .where(
      "emailId" in where
        ? eq(
            shipmentTrackingLink.emailId,
            parseEntityId("email", where.emailId),
          )
        : eq(
            shipmentTrackingLink.shipmentId,
            parseEntityId("shipment", where.shipmentId),
          ),
    )
    .orderBy(asc(shipmentTrackingLink.createdAt));
}

/** One registered tracking link by id, or null. */
export async function getTrackingLink(
  db: Database,
  id: string,
): Promise<TrackingLinkRow | null> {
  const [row] = await getDb(db)
    .select()
    .from(shipmentTrackingLink)
    .where(eq(shipmentTrackingLink.id, id))
    .limit(1);
  return row ?? null;
}

/** Closes active links past their lifetime and atomically leases due ones. */
export async function claimDueTrackingLinks(
  db: Database,
  now: Date,
  limit: number,
): Promise<TrackingLinkRow[]> {
  return withTransactionDatabase(db, async (tx) => {
    const database = getDb(tx);
    await database
      .update(shipmentTrackingLink)
      .set({ status: "expired", nextCheckAt: null, updatedAt: now })
      .where(
        and(
          eq(shipmentTrackingLink.status, "active"),
          lte(shipmentTrackingLink.expiresAt, now),
        ),
      );
    // A tracking API already polls the carrier for a Shipment that has its own
    // tracking number and an active registration. The public page stays the
    // fallback for links still waiting on a Shipment, trackingless Shipments,
    // carriers the API does not cover and accounts since disconnected (their
    // registrations turn `disconnected`).
    const next = database.$with("next").as(
      database
        .select({
          id: shipmentTrackingLink.id,
          dueAt: sql<Date>`${shipmentTrackingLink.nextCheckAt}`.as("due_at"),
        })
        .from(shipmentTrackingLink)
        .where(
          and(
            eq(shipmentTrackingLink.status, "active"),
            lte(shipmentTrackingLink.nextCheckAt, now),
            sql`NOT EXISTS (SELECT 1 FROM ${shipmentTrackingRegistration} r
              JOIN "Shipment" tracked ON tracked.id = r."shipmentId" AND tracked."trackingNumber" IS NOT NULL
                AND ${notDeleted("tracked")}
              WHERE r."shipmentId" = ${shipmentTrackingLink.shipmentId}
                AND r.status IN (${sqlEnumList(shipmentTrackingRegistrationStatus, ACTIVE_TRACKING_REGISTRATION_STATUSES)}))`,
          ),
        )
        .orderBy(
          asc(shipmentTrackingLink.nextCheckAt),
          asc(shipmentTrackingLink.id),
        )
        .limit(limit)
        .for("update", { skipLocked: true }),
    );
    const leaseUntil = new Date(now.getTime() + TRACKING_LINK_CLAIM_LEASE_MS);
    const claimed = await database
      .with(next)
      .update(shipmentTrackingLink)
      .set({ nextCheckAt: leaseUntil, updatedAt: now })
      .from(next)
      .where(eq(shipmentTrackingLink.id, next.id))
      .returning({
        ...getTableColumns(shipmentTrackingLink),
        dueAt: next.dueAt,
      });
    claimed.sort((left, right) => {
      const leftTime = left.dueAt ? new Date(left.dueAt).getTime() : 0;
      const rightTime = right.dueAt ? new Date(right.dueAt).getTime() : 0;
      return leftTime - rightTime || left.id.localeCompare(right.id);
    });
    return claimed.map(({ dueAt: _dueAt, ...row }) => row);
  });
}

/** The member user who owns a link's Email, or null when it has none. */
export async function trackingLinkOwnerUser(
  db: Database,
  emailId: string | null,
): Promise<{ userId: string; emailShortcode: string } | null> {
  if (!emailId) return null;
  const [row] = await getDb(db)
    .select({ userId: ledgerParty.userId, shortcode: email.shortcode })
    .from(email)
    .innerJoin(ledgerParty, eq(ledgerParty.id, email.ledgerPartyId))
    .where(
      and(
        eq(email.id, parseEntityId("email", emailId)),
        eq(ledgerParty.kind, "member"),
        notDeleted(email),
        notDeleted(ledgerParty),
      ),
    )
    .limit(1);
  return row?.userId
    ? { userId: row.userId, emailShortcode: row.shortcode }
    : null;
}

/** Records one check and schedules the next, closing the link when terminal. */
export async function recordTrackingLinkCheck(
  db: Database,
  link: TrackingLinkRow,
  check: {
    outcome: ShipmentTrackingLinkOutcome;
    delivered: boolean;
    error: string | null;
    durationMs: number;
    shipmentId: string | null;
  },
  now = new Date(),
): Promise<TrackingLinkRow | null> {
  const attempts = link.attemptCount + 1;
  const status: ShipmentTrackingLinkStatus = check.delivered
    ? "delivered"
    : check.outcome === "not_found" ||
        check.outcome === "auth_wall" ||
        (FAILING.has(check.outcome) &&
          FAILING.has(link.lastOutcome) &&
          attempts >= MAX_FAILING_ATTEMPTS)
      ? "failed"
      : link.expiresAt <= now
        ? "expired"
        : "active";
  const [row] = await getDb(db)
    .update(shipmentTrackingLink)
    .set({
      status,
      attemptCount: attempts,
      nextCheckAt:
        status === "active" ? nextTrackingCheck(attempts - 1, now) : null,
      lastCheckedAt: now,
      lastOutcome: check.outcome,
      lastError: check.error?.slice(0, 1000) ?? null,
      lastDurationMs: Math.max(0, Math.round(check.durationMs)),
      ...(check.shipmentId && {
        shipmentId: sql`coalesce(${shipmentTrackingLink.shipmentId}, ${check.shipmentId}::uuid)`,
      }),
      updatedAt: now,
    })
    .where(sameLink(link))
    .returning();
  return row ?? null;
}

/** Read the target and purchase siblings to distinguish shared pages. */
export async function trackingLinkNumbers(
  db: Database,
  link: Pick<TrackingLinkRow, "shipmentId" | "purchaseId">,
) {
  if (!link.shipmentId && !link.purchaseId) return [];
  return getDb(db)
    .select({
      id: shipment.id,
      shortcode: shipment.shortcode,
      purchaseId: shipment.purchaseId,
      extraTrackingNumbers: shipment.extraTrackingNumbers,
      trackingNumber: shipment.trackingNumber,
    })
    .from(shipment)
    .where(
      and(
        or(
          link.shipmentId ? eq(shipment.id, link.shipmentId) : undefined,
          link.purchaseId
            ? eq(shipment.purchaseId, link.purchaseId)
            : link.shipmentId
              ? sql`${shipment.purchaseId} = (select s."purchaseId" from "Shipment" s where s.id = ${link.shipmentId}::uuid and ${notDeleted("s")})`
              : undefined,
        ),
        notDeleted(shipment),
      ),
    );
}

type LinkedShipment = Awaited<ReturnType<typeof trackingLinkNumbers>>[number];

export function trackingReferences(row: LinkedShipment) {
  return [
    row.trackingNumber,
    ...row.extraTrackingNumbers.map((ref) => ref.trackingNumber),
  ].filter((number): number is string => !!number);
}

export function pageParcelTarget(
  known: LinkedShipment[],
  target: LinkedShipment,
  parcel: { trackingNumber: string | null },
) {
  if (!parcel.trackingNumber)
    return trackingReferences(target).length ? null : target;
  const key = shipmentTrackingIdentityNumber(parcel.trackingNumber);
  const matches = known.filter((row) =>
    trackingReferences(row).some(
      (number) => shipmentTrackingIdentityNumber(number) === key,
    ),
  );
  return matches.length === 1 && matches[0]!.purchaseId === target.purchaseId
    ? matches[0]!
    : null;
}

export async function trackingLinkScope(db: Database, link: TrackingLinkRow) {
  const anchor =
    link.emailId && (!link.shipmentId || !link.purchaseId)
      ? await emailShipmentAnchor(db, link.emailId)
      : { shipmentId: null, purchaseId: null };
  return {
    shipmentId:
      link.shipmentId ??
      (anchor.shipmentId ? parseEntityId("shipment", anchor.shipmentId) : null),
    purchaseId:
      link.purchaseId ??
      (anchor.purchaseId ? parseEntityId("purchase", anchor.purchaseId) : null),
  };
}

export type TrackingPageBinding = {
  link: TrackingLinkRow;
  scope: Pick<TrackingLinkRow, "shipmentId" | "purchaseId">;
  target: LinkedShipment | null;
  destinations: (LinkedShipment | null)[];
};

function sameLink(link: TrackingLinkRow) {
  return and(
    eq(shipmentTrackingLink.id, link.id),
    eq(shipmentTrackingLink.url, link.url),
    eq(shipmentTrackingLink.attemptCount, link.attemptCount),
    eq(shipmentTrackingLink.status, "active"),
    sql`${shipmentTrackingLink.shipmentId} is not distinct from ${link.shipmentId}::uuid`,
    sql`${shipmentTrackingLink.purchaseId} is not distinct from ${link.purchaseId}::uuid`,
    sql`${shipmentTrackingLink.emailId} is not distinct from ${link.emailId}::uuid`,
  );
}

// The external read can outlive a correction. Recheck inside the existing
// shipment write lock, before retaining a page or publishing observations.
export async function verifyTrackingPageBinding(
  db: Database,
  { link, scope, target, destinations }: TrackingPageBinding,
  packets: readonly { trackingNumber: string | null }[],
) {
  const [current] = await getDb(db)
    .select({ id: shipmentTrackingLink.id })
    .from(shipmentTrackingLink)
    .where(sameLink(link))
    .for("update");
  if (!current)
    return constraintViolation("The tracking link changed during the read.");
  const liveScope = await trackingLinkScope(db, link);
  if (
    liveScope.shipmentId !== scope.shipmentId ||
    liveScope.purchaseId !== scope.purchaseId
  )
    return constraintViolation("The source email changed during the read.");
  if (!target) return;
  const known = await trackingLinkNumbers(db, {
    shipmentId: target.id,
    purchaseId: target.purchaseId,
  });
  const live = known.find((row) => row.id === target.id);
  if (
    !live ||
    live.purchaseId !== target.purchaseId ||
    !packets.every(
      (packet, i) =>
        destinations[i] &&
        pageParcelTarget(known, live, packet)?.id === destinations[i]?.id,
    )
  )
    return constraintViolation("The linked parcel changed during the read.");
}

/**
 * The record a tracking-page fetch is logged against, by public shortcode:
 * its Shipment when known, else the Email that linked it. The web-fetch
 * attempt log never carries a raw UUID.
 */
export async function trackingFetchAttribution(
  db: Database,
  target: { shipmentId: string | null; emailId: string | null },
): Promise<{ entityType: "shipment" | "email"; entityId: string } | null> {
  if (target.shipmentId) {
    const [row] = await getDb(db)
      .select({ shortcode: shipment.shortcode })
      .from(shipment)
      .where(eq(shipment.id, parseEntityId("shipment", target.shipmentId)))
      .limit(1);
    if (row)
      return {
        entityType: "shipment",
        entityId: parseShortcodeFor("shipment", row.shortcode),
      };
  }
  if (!target.emailId) return null;
  const [row] = await getDb(db)
    .select({ shortcode: email.shortcode })
    .from(email)
    .where(eq(email.id, parseEntityId("email", target.emailId)))
    .limit(1);
  return row
    ? {
        entityType: "email",
        entityId: parseShortcodeFor("email", row.shortcode),
      }
    : null;
}

/**
 * The one live Shipment carrying any of these tracking numbers as its primary
 * or an alternate (`extraTrackingNumbers`) reference, else null.
 */
export async function shipmentForTrackingNumbers(
  db: Database,
  numbers: readonly string[],
): Promise<{ shipmentId: string; purchaseId: string | null } | null> {
  if (!numbers.length) return null;
  const rows = await getDb(db).execute<{
    shipmentId: string;
    purchaseId: string | null;
  }>(
    sql`SELECT s.id::text AS "shipmentId", s."purchaseId"::text AS "purchaseId"
    FROM "Shipment" s
    CROSS JOIN LATERAL (SELECT ARRAY(SELECT ${shipmentTrackingKeySql(sql`n`)}
      FROM unnest(${textArrayParam([...numbers])}) AS refs(n)) AS keys) wanted
    WHERE ${notDeleted("s")} AND (${shipmentTrackingKeySql(sql`s."trackingNumber"`)} = ANY(wanted.keys)
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(s."extraTrackingNumbers") ref
        WHERE ${shipmentTrackingKeySql(sql`ref->>'trackingNumber'`)} = ANY(wanted.keys)))
    LIMIT 2`,
    "objects",
  );
  const list = [...rows];
  return list.length === 1 ? list[0]! : null;
}

/** The one live Shipment's id for a shortcode intake returned, else null. */
export async function shipmentIdForShortcode(
  db: Database,
  shortcode: string,
): Promise<string | null> {
  const [row] = await getDb(db)
    .select({ id: shipment.id })
    .from(shipment)
    .where(and(eq(shipment.shortcode, shortcode), notDeleted(shipment)))
    .limit(1);
  return row?.id ?? null;
}

/**
 * The Shipment and Purchase an Email's own shipment evidence names: its one
 * captured Shipment, and the one Purchase all its captured Shipments share.
 * An Email that captured nothing falls back to its order: the one open
 * Shipment its order number reaches through a Purchase, ShopOrder or sibling
 * Email (`resolveOrderShipmentTargets`), never a guess among several boxes.
 */
export async function emailShipmentAnchor(
  db: Database,
  emailId: string,
): Promise<{ shipmentId: string | null; purchaseId: string | null }> {
  const [anchor] = await getDb(db).execute<{
    shipmentId: string | null;
    purchaseId: string | null;
  }>(
    sql`WITH captured AS (
      SELECT DISTINCT s.id::text AS "shipmentId", s."purchaseId"::text AS "purchaseId"
      FROM "ShipmentSourceCapture" c
      CROSS JOIN LATERAL (
        SELECT oc."observationId" AS id FROM "ShipmentObservationCapture" oc
        WHERE oc."captureId" = c.id
        UNION
        SELECT legacy.id FROM "ShipmentObservation" legacy
        WHERE legacy."sourceCaptureId" = c.id
      ) observed
      JOIN "ShipmentObservation" o ON o.id = observed.id AND o."supersededById" IS NULL
      JOIN "Shipment" s ON s.id = o."shipmentId" AND ${notDeleted("s")}
      WHERE c."emailId" = ${emailId}::uuid
    )
    SELECT CASE WHEN count(*) = 1 THEN min("shipmentId") END AS "shipmentId",
      CASE WHEN count(DISTINCT "purchaseId") = 1 AND count("purchaseId") = count(*)
        THEN min("purchaseId") END AS "purchaseId"
    FROM captured HAVING count(*) > 0`,
    "objects",
  );
  return anchor ?? orderShipmentAnchor(db, emailId);
}

async function orderShipmentAnchor(
  db: Database,
  emailId: string,
): Promise<{ shipmentId: string | null; purchaseId: string | null }> {
  const none = { shipmentId: null, purchaseId: null };
  const [row] = await getDb(db)
    .select({
      ledgerPartyId: email.ledgerPartyId,
      orderKeys: email.orderKeys,
      keysChecksum: email.mailKeysChecksum,
      checksum: email.checksum,
      vendorId: orderMail.vendorId,
      subject: email.subject,
    })
    .from(email)
    .leftJoin(orderMail, eq(orderMail.id, email.orderMailId))
    .where(
      and(eq(email.id, parseEntityId("email", emailId)), notDeleted(email)),
    )
    .limit(1);
  const orderKeys =
    row && row.keysChecksum === row.checksum ? (row.orderKeys ?? []) : [];
  if (!row || !orderKeys.length) return none;
  const match = await resolveOrderShipmentTargets(db, {
    ledgerPartyId: row.ledgerPartyId,
    orderKeys,
    vendorId: row.vendorId,
    excludeEmailId: emailId,
    text: row.subject,
  });
  return match.kind === "unique"
    ? {
        shipmentId: match.shipment.id,
        purchaseId: match.shipment.purchaseId,
      }
    : none;
}

export async function purchaseCode(db: Database, purchaseId: string) {
  const [row] = await getDb(db)
    .select({ shortcode: purchase.shortcode })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", purchaseId)),
        notDeleted(purchase),
      ),
    )
    .limit(1);
  return row ? parseShortcodeFor("purchase", row.shortcode) : null;
}

export async function readTrackingMessage(db: Database, emailId: string) {
  const [message] = await getDb(db)
    .select({
      shortcode: email.shortcode,
      sender: email.sender,
      orderKeys: email.orderKeys,
      signals: email.structuredSignals,
      orderMailId: email.orderMailId,
      ledgerPartyId: email.ledgerPartyId,
    })
    .from(email)
    .where(
      and(eq(email.id, parseEntityId("email", emailId)), notDeleted(email)),
    )
    .limit(1);
  return message;
}

export async function readDiscoveredTrackingMessage(
  db: Database,
  input: { ledgerPartyId: string; orderMailId: string },
) {
  const [row] = await getDb(db)
    .select({
      id: email.id,
      signals: email.structuredSignals,
      receivedAt: email.receivedAt,
    })
    .from(email)
    .where(
      and(
        eq(email.orderMailId, input.orderMailId),
        eq(
          email.ledgerPartyId,
          parseEntityId("ledgerParty", input.ledgerPartyId),
        ),
        notDeleted(email),
      ),
    )
    .limit(1);
  return row;
}
export async function storeResolvedTracking(
  db: Database,
  emailId: string,
  checksum: string,
  signals: EmailStructuredSignals,
  proofs: NonNullable<EmailStructuredSignals["resolvedTracking"]>,
  checked: boolean,
) {
  await getDb(db)
    .update(email)
    .set({
      structuredSignals: {
        ...signals,
        trackingLinksChecked: checked,
        ...(proofs.length ? { resolvedTracking: proofs } : {}),
      },
      updatedAt: sql`${email.updatedAt}`,
    })
    .where(
      and(
        eq(email.id, parseEntityId("email", emailId)),
        eq(email.checksum, checksum),
        eq(email.mailKeysChecksum, checksum),
        eq(email.structuredSignals, signals),
        notDeleted(email),
      ),
    );
}
