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
import { sha256Hex } from "@cubby/schemas/values/sha256";
import {
  CARRIER_TRACKING_CHECK,
  workOutcomeKey,
  type WorkPriority,
} from "@cubby/schemas/work-priority";
import { eq, and, asc, desc, isNotNull, sql, type SQL } from "drizzle-orm";

import { isForbiddenBrowserHost } from "~/domains/retailer-capture/server/policy/browser-policy";
import { registrableDomain } from "~/domains/retailer-capture/server/policy/domain-scope";
import type { CaptureMember } from "~/domains/retailer-capture/server/repo/grants";
import { memberOwnsPurchase } from "~/domains/retailer-capture/server/repo/purchase-scope";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, shipment, vendor } from "~/server/db/schema";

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

export { CARRIER_TRACKING_CHECK };

/** Keep the approval fingerprint stable across discovery, claims and readback. */
export function carrierTargetBinding(row: {
  shipmentId: string;
  purchaseId: string;
  carrierId: string;
  carrierName: string;
  trackingNumber: string | null;
}) {
  const { shipmentId, purchaseId, carrierId, carrierName, trackingNumber } =
    row;
  return sha256Hex(
    JSON.stringify({
      shipmentId,
      purchaseId,
      carrierId,
      carrierName,
      trackingNumber,
    }),
  );
}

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

const CARRIER_NUMBER_PATTERNS: Readonly<Record<string, RegExp>> = {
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
  const numberPattern =
    familyKey && Object.hasOwn(CARRIER_NUMBER_PATTERNS, familyKey)
      ? CARRIER_NUMBER_PATTERNS[familyKey]
      : undefined;
  if (numberPattern) {
    if (!numberPattern.test(number)) return null;
  } else {
    const proved = carrierFromNumber(number);
    if (proved && family && proved !== family) return null;
  }
  return {
    number,
    destination,
    origin: destination.origin,
  };
}

const carrierTargetFields = {
  shipmentId: shipment.id,
  purchaseId: purchase.id,
  carrierId: vendor.id,
  carrierName: vendor.name,
  trackingNumber: shipment.trackingNumber,
  purchaseDate: purchase.date,
  trackingUrlTemplate: trackingTemplateSql,
};

function memberCarrierTargets(
  db: Database,
  member: CaptureMember,
  filter: SQL | undefined,
) {
  return repositoryQueries(db)
    .select({
      ...carrierTargetFields,
      code: shipment.shortcode,
      label: shipment.name,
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
        filter,
      ),
    );
}

/** Only a live, member-owned Purchase shipment with a configured carrier template can be read. */
export async function readBrowserCarrierTarget(
  db: Database,
  member: CaptureMember,
  shipmentCode: string,
  scope: { origin?: string; inspect?: true },
) {
  if (!scope.origin) return null;
  const lookup = memberCarrierTargets(
    db,
    member,
    eq(shipment.shortcode, shipmentCode),
  ).limit(1);
  const [record] = await (scope.inspect
    ? lookup
    : lookup.for("share", { of: [shipment, purchase, vendor] }));
  if (!record || !record.trackingNumber) return null;
  const {
    code: _code,
    label: _label,
    purchaseDate,
    trackingUrlTemplate,
    ...row
  } = record;
  const resolved = resolveCarrierDestination(
    row.carrierName,
    trackingUrlTemplate,
    record.trackingNumber,
  );
  if (!resolved) return null;
  if (resolved.origin !== scope.origin) return null;
  const state = (await loadShipmentDeliveryStates(db, [row.shipmentId])).get(
    row.shipmentId,
  );
  const eligible = currentParcel(
    state,
    purchaseDate,
    shiftPlainDate(householdLocalDate(), -30),
  );
  if (!eligible && !scope.inspect) return null;
  return {
    row,
    eligible,
    origin: resolved.origin,
    lastEventDay: state?.lastEventDay ?? null,
    target: {
      kind: "carrier_tracking" as const,
      destinationUrl: resolved.destination.href,
      trackingNumber: resolved.number,
    },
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
  return parcelSourceDestination(destinationUrl, number, one.url)?.href;
}

/** Find recent open parcels matching granted tracking origins. */
export async function carrierCandidates(
  db: Database,
  member: CaptureMember,
  filter: {
    origins: readonly string[];
    shipmentCode?: string;
  },
) {
  const origins = new Set(
    filter.origins.filter(
      (origin) => !isForbiddenBrowserHost(new URL(origin).hostname),
    ),
  );
  if (!origins.size) return [];
  const today = householdLocalDate();
  const cutoff = shiftPlainDate(today, -30);
  const rows = await memberCarrierTargets(
    db,
    member,
    and(
      isNotNull(shipment.trackingNumber),
      filter.shipmentCode === undefined
        ? undefined
        : eq(shipment.shortcode, filter.shipmentCode),
      sql`${trackingTemplateSql} is not null`,
      // Keep an old order when a later scan or forecast can still qualify
      // it. The shared lifecycle below decides which event actually counts.
      sql`(${purchase.date} >= ${cutoff}::date or exists (
        select 1 from "ShipmentObservation" o
        where o."shipmentId" = ${shipment.id} and o."supersededById" is null
          and ${shipmentObservationDaySql} >= ${cutoff}::date))`,
    ),
  ).orderBy(desc(purchase.date), desc(shipment.id));
  // A page of newer closed or unsupported shipments must not hide open ones.
  // Batch lifecycle reads before applying the 30-day window. The grant fence
  // still revalidates the selected parcel and its number under lock.
  const candidates = rows.flatMap(
    ({ code, label, trackingUrlTemplate, purchaseDate, ...row }) => {
      if (!row.trackingNumber) return [];
      const resolved = resolveCarrierDestination(
        row.carrierName,
        trackingUrlTemplate,
        row.trackingNumber,
      );
      if (!resolved || !origins.has(resolved.origin)) return [];
      return [
        {
          row,
          code,
          label,
          origin: resolved.origin,
          purchaseDate,
        },
      ];
    },
  );
  const states = await loadShipmentDeliveryStates(
    db,
    candidates.map(({ row }) => row.shipmentId),
  );
  return Promise.all(
    candidates.flatMap(({ row, ...candidate }) => {
      const state = states.get(row.shipmentId);
      if (!state || !currentParcel(state, candidate.purchaseDate, cutoff))
        return [];
      return [
        carrierTargetBinding(row).then((binding) => ({
          ...candidate,
          binding,
          state,
        })),
      ];
    }),
  );
}

export function rankCarrierCandidates(
  candidates: Awaited<ReturnType<typeof carrierCandidates>>,
  outForDeliveryBindings: ReadonlySet<string>,
  priorities: ReadonlyMap<string, WorkPriority>,
) {
  const today = householdLocalDate();
  const live = candidates.map((row) => {
    const { state } = row;
    const outForDelivery =
      state.status === "out_for_delivery" ||
      outForDeliveryBindings.has(row.binding);
    const dueEta = state.etaDay && state.etaDay <= today ? state.etaDay : null;
    return {
      ...row,
      outForDelivery,
      dueEta,
      outcome: { id: row.code, check: CARRIER_TRACKING_CHECK },
    };
  });
  return live
    .flatMap((row) => {
      const mode = priorities.get(workOutcomeKey(row.outcome))?.mode;
      // A parcel's independent delivery deadline can still justify a visit.
      if (mode === "snooze" && !row.outForDelivery && !row.dueEta) return [];
      return [{ ...row, boosted: mode === "boost" }];
    })
    .sort(
      (a, b) =>
        Number(b.outForDelivery || !!b.dueEta) -
          Number(a.outForDelivery || !!a.dueEta) ||
        Number(b.boosted) - Number(a.boosted) ||
        Number(b.outForDelivery) - Number(a.outForDelivery) ||
        (a.dueEta ?? "9999").localeCompare(b.dueEta ?? "9999"),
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
