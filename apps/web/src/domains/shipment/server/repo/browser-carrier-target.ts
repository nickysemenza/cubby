import {
  expandTrackingUrlTemplate,
  parcelSourceDestination,
  trackingTemplateOrigin,
} from "@cubby/schemas/browser-repair";
import {
  SHARED_COMMERCE_PLATFORM_DOMAINS,
  browserHostMatchesDomain,
  normalizeBrowserDomain,
} from "@cubby/schemas/values/browser-domains";
import { eq, and, asc, desc, isNotNull, sql } from "drizzle-orm";

import { registrableDomain } from "~/domains/retailer-capture/server/policy/domain-scope";
import type { CaptureMember } from "~/domains/retailer-capture/server/repo/grants";
import { memberOwnsPurchase } from "~/domains/retailer-capture/server/repo/purchase-scope";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, shipment, vendor, run } from "~/server/db/schema";

import {
  carrierFamilyName,
  carrierFromNumber,
  normalizeTrackingNumber,
} from "./carrier-recognition";
import {
  loadShipmentDeliveryStates,
  shipmentObservationDaySql,
  type ShipmentDeliveryState,
} from "./delivery-state";

const trackingTemplateSql = sql<
  string | null
>`${vendor.agentHints}->>'trackingUrlTemplate'`;

// A historical import can create a new row for an expired tracking number.
// Prefer the parcel's own dates. The purchase dates an otherwise undated label.
function currentParcel(
  state: ShipmentDeliveryState | undefined,
  purchaseDate: string | null,
  cutoff: string,
) {
  if (!state || state.lifecycle === "closed") return false;
  const day =
    [state.lastEventDay, state.etaDay]
      .filter((date): date is string => !!date)
      .sort()
      .at(-1) ?? purchaseDate;
  return !!day && day >= cutoff;
}

const COMPAT_CARRIER_PATTERNS: Readonly<Record<string, RegExp>> = {
  ups: /^1Z[A-Z0-9]{16}$/u,
  usps: /^(?:9\d{19,21}|[A-Z]{2}\d{9}[A-Z]{2})$/u,
  fedex: /^(?:\d{12}|\d{15}|\d{20}|\d{22})$/u,
};

function resolveCarrierDestination(
  carrierName: string,
  template: string | null,
  rawNumber: string,
) {
  const number = normalizeTrackingNumber(rawNumber);
  const destination = expandTrackingUrlTemplate(template, number);
  if (!destination) return null;
  const family = carrierFamilyName(carrierName);
  const familyKey = family?.toLowerCase();
  const compatPattern =
    familyKey && Object.hasOwn(COMPAT_CARRIER_PATTERNS, familyKey)
      ? COMPAT_CARRIER_PATTERNS[familyKey]
      : undefined;
  if (compatPattern) {
    if (!compatPattern.test(number)) return null;
  } else {
    const proved = carrierFromNumber(number);
    if (proved && family && proved !== family) return null;
  }
  return {
    number,
    destination,
    origin: destination.origin,
    carrier: compatPattern ? familyKey : undefined,
  };
}

/** Only a live, member-owned Purchase shipment with a configured carrier template can be read. */
export async function readBrowserCarrierTarget(
  db: Database,
  member: CaptureMember,
  shipmentCode: string,
  scope: { origin?: string; carrier?: string },
  automatic: boolean,
) {
  if (!scope.origin && !scope.carrier) return null;
  const [record] = await repositoryQueries(db)
    .select({
      purchaseDate: purchase.date,
      trackingUrlTemplate: trackingTemplateSql,
      shipmentId: shipment.id,
      purchaseId: purchase.id,
      carrierId: vendor.id,
      carrierName: vendor.name,
      trackingNumber: shipment.trackingNumber,
    })
    .from(shipment)
    .innerJoin(purchase, eq(shipment.purchaseId, purchase.id))
    .innerJoin(vendor, eq(shipment.carrierId, vendor.id))
    .where(
      and(
        eq(shipment.shortcode, shipmentCode),
        automatic ? eq(shipment.purpose, "incoming") : undefined,
        memberOwnsPurchase(member),
        notDeleted(shipment),
        notDeleted(purchase),
        notDeleted(vendor),
      ),
    )
    .for("share", { of: [shipment, purchase, vendor] })
    .limit(1);
  if (!record || !record.trackingNumber) return null;
  const { purchaseDate, trackingUrlTemplate, ...row } = record;
  const resolved = resolveCarrierDestination(
    row.carrierName,
    trackingUrlTemplate,
    record.trackingNumber,
  );
  if (!resolved) return null;
  if (scope.origin && resolved.origin !== scope.origin) return null;
  if (
    !scope.origin &&
    scope.carrier &&
    resolved.carrier !== scope.carrier.toLowerCase()
  )
    return null;
  const state = (await loadShipmentDeliveryStates(db, [row.shipmentId])).get(
    row.shipmentId,
  );
  if (
    automatic &&
    !currentParcel(
      state,
      purchaseDate,
      shiftPlainDate(householdLocalDate(), -30),
    )
  )
    return null;
  return {
    row,
    origin: resolved.origin,
    carrier: resolved.carrier,
    target: {
      kind: "carrier_tracking" as const,
      destinationUrl: resolved.destination.href,
      ...(resolved.carrier && { carrier: resolved.carrier }),
      trackingNumber: resolved.number,
    },
    covered: state?.lifecycle === "closed",
  };
}

/** Only the exact, same-member Shop fulfillment on the active order.
 * Read the distinct candidate paths, never the full order payload. */
export async function savedCarrierLink(
  db: Database,
  member: CaptureMember,
  code: string,
  destinationUrl: string,
  number: string,
  allowPath: boolean,
) {
  const rows = await repositoryQueries(db).execute<{ url: string }>(sql`
    SELECT DISTINCT ev->>'tracking_url' AS url
    FROM "Shipment" s JOIN "Purchase" ON "Purchase".id=s."purchaseId"
    JOIN "ShopOrder" so ON so."linkedPurchaseId"="Purchase".id
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(so."rawPayload"#>'{fulfillment,events}')='array'
      THEN coalesce(nullif(so."rawPayload"#>'{fulfillment,events}', '[]'::jsonb),jsonb_build_array(so."rawPayload")) ELSE jsonb_build_array(so."rawPayload") END) ev
    WHERE s.shortcode=${code} AND ${notDeleted("s")} AND ${notDeleted(purchase)} AND ${memberOwnsPurchase(member)}
      AND ${notDeleted("so")} AND so."ledgerPartyId"=${member.ledgerPartyId}
      AND coalesce(ev->>'tracking_number',ev#>>'{tracking,number}')=${number}
      AND coalesce(ev#>>'{tracking,number}',ev->>'tracking_number')=${number}
      AND length(ev->>'tracking_url') BETWEEN 1 AND 512
    LIMIT 2`);
  const [one] = rows.rows;
  if (rows.rows.length !== 1 || !one) return;
  return parcelSourceDestination(destinationUrl, number, one.url, allowPath)
    ?.href;
}

/** Find recent open parcels matching granted tracking origins (or legacy carrier slugs). */
export async function carrierCandidates(
  db: Database,
  member: CaptureMember,
  filter: {
    origins?: readonly string[];
    carriers?: readonly string[];
  },
  parcelReview = false,
) {
  const origins = new Set(filter.origins ?? []);
  const carriers = new Set(
    (filter.carriers ?? []).map((code) => code.toLowerCase()),
  );
  if (!origins.size && !carriers.size) return [];
  const cutoff = shiftPlainDate(householdLocalDate(), -30);
  const rows = await repositoryQueries(db)
    .select({
      id: shipment.id,
      code: shipment.shortcode,
      purchaseDate: purchase.date,
      name: vendor.name,
      trackingUrlTemplate: trackingTemplateSql,
      number: shipment.trackingNumber,
    })
    .from(shipment)
    .innerJoin(purchase, eq(shipment.purchaseId, purchase.id))
    .innerJoin(vendor, eq(shipment.carrierId, vendor.id))
    .where(
      and(
        memberOwnsPurchase(member),
        notDeleted(shipment),
        notDeleted(purchase),
        notDeleted(vendor),
        eq(shipment.purpose, "incoming"),
        isNotNull(shipment.trackingNumber),
        sql`${trackingTemplateSql} is not null`,
        // Keep an old order when a later scan or forecast can still qualify
        // it. The shared lifecycle below decides which event actually counts.
        sql`(${purchase.date} >= ${cutoff}::date or exists (
          select 1 from "ShipmentObservation" o
          where o."shipmentId" = ${shipment.id} and o."supersededById" is null
            and ${shipmentObservationDaySql} >= ${cutoff}::date))`,
        parcelReview
          ? undefined
          : sql`not exists (select 1 from ${run} where ${run.actorUserId} = ${member.userId}
        and ${run.ledgerPartyId} = ${member.ledgerPartyId}
        and ${run.input}->>'kind' = 'browser_evidence'
        and ${run.input}->'approval'->>'shipment' = ${shipment.shortcode}
        and ${run.createdAt} >= ${shipment.updatedAt})`,
      ),
    )
    .orderBy(desc(purchase.date), desc(shipment.id));
  // A page of newer closed or unsupported shipments must not hide open ones.
  // Batch lifecycle reads before applying the 30-day window. The grant fence
  // still revalidates the selected parcel and its number under lock.
  const candidates = rows.flatMap(
    ({ id, code, name, trackingUrlTemplate, number, purchaseDate }) => {
      if (!number) return [];
      const resolved = resolveCarrierDestination(
        name,
        trackingUrlTemplate,
        number,
      );
      if (!resolved) return [];
      const matched = origins.size
        ? origins.has(resolved.origin)
        : Boolean(resolved.carrier && carriers.has(resolved.carrier));
      if (!matched) return [];
      return [
        {
          id,
          code,
          origin: resolved.origin,
          carrier: resolved.carrier,
          purchaseDate,
        },
      ];
    },
  );
  const states = await loadShipmentDeliveryStates(
    db,
    candidates.map((row) => row.id),
  );
  return candidates.filter((row) =>
    currentParcel(states.get(row.id), row.purchaseDate, cutoff),
  );
}

function domainFromVendorWebsite(website: string | null): string | null {
  if (!website) return null;
  const trimmed = website.trim();
  if (!trimmed) return null;
  if (trimmed.includes("://")) {
    const parsed = URL.parse(trimmed);
    if (
      !parsed ||
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return registrableDomain(parsed.hostname);
  }
  return registrableDomain(trimmed);
}

function isAutomaticTrackingOrigin(
  origin: string,
  row: { website: string | null; browserDomains: readonly string[] },
): boolean {
  const originHost = URL.parse(origin)?.hostname;
  if (!originHost) return false;
  const normalizedHost = normalizeBrowserDomain(originHost);
  const originDomain = registrableDomain(originHost);
  if (!normalizedHost || !originDomain) return false;
  if (
    SHARED_COMMERCE_PLATFORM_DOMAINS.some(
      (platform) =>
        browserHostMatchesDomain(originDomain, platform) ||
        browserHostMatchesDomain(normalizedHost, platform),
    )
  ) {
    return false;
  }
  if (domainFromVendorWebsite(row.website) === originDomain) return true;
  return row.browserDomains.some(
    (domain) => registrableDomain(domain) === originDomain,
  );
}

/**
 * Data-driven tracking sites configured on non-deleted carrier Vendors, plus
 * the subset whose origin matches the Vendor's own registrable domain and is
 * not a shared commerce platform.
 */
export async function listTrackingSiteConfig(db: Database): Promise<{
  trackingSites: Array<{ origin: string; label: string }>;
  automaticTrackingOrigins: string[];
}> {
  const rows = await repositoryQueries(db)
    .select({
      name: vendor.name,
      website: vendor.website,
      browserDomains: vendor.browserDomains,
      trackingUrlTemplate: trackingTemplateSql,
    })
    .from(vendor)
    .where(and(notDeleted(vendor), sql`${trackingTemplateSql} is not null`))
    .orderBy(asc(vendor.name));
  const seen = new Set<string>();
  const automaticSet = new Set<string>();
  const trackingSites: Array<{ origin: string; label: string }> = [];
  for (const row of rows) {
    const origin = trackingTemplateOrigin(row.trackingUrlTemplate);
    if (!origin) continue;
    if (!seen.has(origin) && trackingSites.length < 20) {
      seen.add(origin);
      const label =
        row.name.trim().slice(0, 120).trim() || new URL(origin).hostname;
      trackingSites.push({ origin, label });
    }
    if (
      seen.has(origin) &&
      !automaticSet.has(origin) &&
      automaticSet.size < 20 &&
      isAutomaticTrackingOrigin(origin, row)
    ) {
      automaticSet.add(origin);
    }
  }
  return {
    trackingSites,
    automaticTrackingOrigins: [...automaticSet],
  };
}

/** Data-driven tracking sites configured on non-deleted carrier Vendors. */
export async function listTrackingSites(
  db: Database,
): Promise<Array<{ origin: string; label: string }>> {
  return (await listTrackingSiteConfig(db)).trackingSites;
}
