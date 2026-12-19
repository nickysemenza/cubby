import type {
  EntityReportOut,
  OperatorHealth,
  ReportBlock,
  ReportCommand,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { worseOperatorHealth } from "@cubby/schemas/entity-report";
import {
  ACTIVE_TRACKING_REGISTRATION_STATUSES,
  type ShipmentTrackingRegistrationStatus,
  type ShipmentTrackingRegistrationSummary,
} from "@cubby/schemas/parcel";
import {
  shipmentTimeBasis,
  shipmentTrackingLinkStatus,
} from "@cubby/schemas/shipment-evidence";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";

import { operationCommandRequest } from "~/contracts/define";
import { parcelContract } from "~/domains/shipment/parcel.contract";
import {
  carrierFamilyName,
  carrierFromNumber,
  carrierFromNumberInContext,
  trackingIdentityNumber,
} from "~/domains/shipment/server/repo/carrier-recognition";
import {
  loadShipmentDeliveryStates,
  type ShipmentDeliveryState,
} from "~/domains/shipment/server/repo/delivery-state";
import { registrableParcelCarrierCode } from "~/domains/shipment/server/repo/parcel-carrier-map";
import {
  shipmentIdentityWindowSql,
  shipmentTrackingKeySql,
} from "~/domains/shipment/server/repo/shipment-identity-sql";
import { shipmentTrackingRegistrations } from "~/domains/shipment/server/repo/tracking-registrations";
import { shipmentContract } from "~/domains/shipment/shipment.contract";
import { shopShipmentLineItems } from "~/domains/shop/server/policy/shipments";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense as expenseTable,
  ledgerParty,
  product as productTable,
  purchase as purchaseTable,
  shipment as shipmentTable,
  shipmentItem,
  vendor as vendorTable,
} from "~/server/db/schema";
import {
  formatDuration,
  isoText,
  operatorRows,
} from "~/server/generic/entity-report/repo/operator-baseline";
import { externalAccountStub } from "~/server/generic/external-account/client";

import { parcelItemProblems } from "./item-integrity";

/** No new scan this long on an undelivered, unclosed parcel reads as stalled. */
const QUIET_DAYS = 7;
/** A due tracking-page check this late means the poller is not running (mailbox-discovery runs every 2h). */
const POLL_OVERDUE_MS = 3 * 60 * 60_000;

export const trackingLinkSchema = z.object({
  url: z.string(),
  portalKind: z.string(),
  status: z.string(),
  shipment: z.string().nullable(),
  attemptCount: z.number(),
  nextCheckAt: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  lastOutcome: z.string().nullable(),
  lastError: z.string().nullable(),
  lastDurationMs: z.number().nullable(),
});
type TrackingLink = z.infer<typeof trackingLinkSchema>;

export const trackingLinkColumns = sql`l.url, l."portalKind", l.status, s.shortcode AS shipment, l."attemptCount",
  ${isoText(sql`l."nextCheckAt"`)} AS "nextCheckAt", ${isoText(sql`l."lastCheckedAt"`)} AS "lastCheckedAt",
  l."lastOutcome", l."lastError", l."lastDurationMs"`;

/** Host and path only: a tracking page's query can carry an order token. */
const redact = (url: string) => {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname.length > 32 ? `${parsed.pathname.slice(0, 31)}…` : parsed.pathname}`;
  } catch {
    return url.slice(0, 48);
  }
};

const linkFailing = (link: TrackingLink) =>
  link.lastError !== null ||
  link.lastOutcome === "error" ||
  link.lastOutcome === "unavailable" ||
  link.lastOutcome === "not_found" ||
  link.lastOutcome === "auth_wall";

/** One ShipmentTrackingLink with its re-poll schedule, shared with `email.operator`. */
export function trackingLinkRow(link: TrackingLink): ReportRecordRow {
  const failing = linkFailing(link);
  return {
    entity: link.shipment ? "shipment" : null,
    id: link.shipment,
    key: `link:${link.url}`,
    title: `${link.portalKind.replaceAll("_", " ")} · ${redact(link.url)}`,
    trailing: formatDuration(link.lastDurationMs),
    at: link.lastCheckedAt ?? undefined,
    state:
      link.status === shipmentTrackingLinkStatus.enum.active
        ? { kind: failing ? "warning" : "running", label: "Polling" }
        : link.status === shipmentTrackingLinkStatus.enum.delivered
          ? { kind: "done", label: "Delivered" }
          : link.status === shipmentTrackingLinkStatus.enum.failed
            ? { kind: "failed", label: "Failed" }
            : { kind: "skipped", label: "Expired" },
    badges: [
      ...(link.lastOutcome
        ? [
            {
              label: link.lastOutcome.replaceAll("_", " "),
              tone: failing ? ("warning" as const) : ("muted" as const),
            },
          ]
        : []),
      {
        label: countLabel(link.attemptCount, "attempt"),
        tone: "muted" as const,
      },
    ],
    lines: [
      ...(link.nextCheckAt &&
      link.status === shipmentTrackingLinkStatus.enum.active
        ? [
            {
              text: `Next check ${link.nextCheckAt.slice(0, 16).replace("T", " ")} UTC`,
              tone: "muted" as const,
            },
          ]
        : []),
      ...(link.lastError
        ? [{ text: link.lastError.slice(0, 400), tone: "warning" as const }]
        : []),
    ],
  };
}

const REGISTRATION_STATE = {
  pending: { kind: "not_reached", label: "Pending" },
  uncertain: { kind: "warning", label: "Add unconfirmed" },
  registered: { kind: "running", label: "Registered" },
  synced_from_provider: { kind: "running", label: "Synced" },
  unsupported: { kind: "skipped", label: "Unsupported" },
  rejected: { kind: "failed", label: "Rejected" },
  paused_cap: { kind: "warning", label: "Paused (200 cap)" },
  disconnected: { kind: "skipped", label: "Disconnected" },
} as const satisfies Record<
  ShipmentTrackingRegistrationStatus,
  NonNullable<ReportRecordRow["state"]>
>;

/** Parcel says it completed but listed no carrier scan, so Cubby recorded no delivery. */
export const PARCEL_EMPTY_DELIVERED_WARNING =
  "Parcel reports completed without carrier scan events; confirm delivery manually.";

const ACTIVE_REGISTRATION = new Set<ShipmentTrackingRegistrationStatus>(
  ACTIVE_TRACKING_REGISTRATION_STATUSES,
);

/** One Shipment's tracking-API registration: which account tracks it and how it last went. */
function trackingRegistrationRow(
  row: ShipmentTrackingRegistrationSummary,
): ReportRecordRow {
  return {
    entity: null,
    id: null,
    key: `tracking-api:${row.provider}`,
    title: row.carrierCode ? `Parcel · ${row.carrierCode}` : "Parcel",
    trailing: row.trackingNumber,
    at: row.lastSyncedAt ?? row.registeredAt ?? undefined,
    state: REGISTRATION_STATE[row.status],
    badges: [
      ...(row.lastParcelStatusCode === null
        ? []
        : [
            {
              label: `Parcel status ${row.lastParcelStatusCode}`,
              tone: "muted" as const,
            },
          ]),
      ...(row.attemptCount
        ? [
            {
              label: countLabel(row.attemptCount, "add attempt"),
              tone: "muted" as const,
            },
          ]
        : []),
    ],
    lines: [
      ...(row.ledgerPartyId
        ? [
            {
              text: "Tracked on this member's Parcel account",
              ref: { entity: "ledgerParty", id: row.ledgerPartyId },
              tone: "muted" as const,
            },
          ]
        : []),
      {
        text: row.lastSyncedAt
          ? `Last synced ${row.lastSyncedAt.slice(0, 16).replace("T", " ")} UTC`
          : "Not synced from Parcel yet",
        tone: "muted" as const,
      },
      ...(row.emptyDeliveredWarning
        ? [{ text: PARCEL_EMPTY_DELIVERED_WARNING, tone: "warning" as const }]
        : []),
      ...(row.lastError
        ? [{ text: row.lastError.slice(0, 400), tone: "warning" as const }]
        : []),
    ],
  };
}

export type ShipmentOperatorPorts = {
  /** Members whose Parcel account is connected right now. */
  connectedParcelMembers?: (db: Database) => Promise<ReadonlySet<string>>;
};

/**
 * Members whose Parcel account object says it is connected now, read live
 * the way `/system/sources` reads them. An unreadable object counts as not
 * connected, so the report never offers an add nobody can take.
 */
async function liveParcelMembers(db: Database): Promise<ReadonlySet<string>> {
  const members = await getDb(db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        notDeleted(ledgerParty),
        eq(ledgerParty.kind, "member"),
        isNotNull(ledgerParty.userId),
      ),
    );
  const connected = new Set<string>();
  await Promise.all(
    members.map(async ({ id }) => {
      try {
        const state = await externalAccountStub(
          "parcel",
          id,
        )?.getAccountState();
        if (state?.provider === "parcel" && state.connected) connected.add(id);
      } catch {
        // SILENT: an unreadable account object offers no add; the Sources page reports it.
      }
    }),
  );
  return connected;
}

/**
 * The Shipment's tracking-API block, its operator problems and one command:
 * "Sync Parcel now" (for the member whose account tracks it) while Parcel
 * tracks it, else "Register in Parcel" while any member's Parcel account is
 * connected and the open parcel's carrier is one Cubby may add.
 */
function trackingApiSection(input: {
  code: string;
  trackingNumber: string | null;
  carrier: string | null;
  registrations: readonly ShipmentTrackingRegistrationSummary[];
  open: boolean;
  parcelConnected: boolean;
}): { block: ReportBlock; problems: string[] } {
  const registration =
    input.registrations.find((row) => row.provider === "parcel") ?? null;
  const problems = [
    ...(registration?.emptyDeliveredWarning
      ? [PARCEL_EMPTY_DELIVERED_WARNING]
      : []),
    ...(registration?.status === "paused_cap"
      ? ["Parcel paused: its 200-delivery store is full"]
      : []),
    ...(registration?.status === "rejected"
      ? ["Parcel rejected the tracking number"]
      : []),
    ...(registration?.status === "uncertain"
      ? ["Parcel add unconfirmed: the next sync checks it"]
      : []),
  ];
  const carrierCode = input.trackingNumber
    ? registrableParcelCarrierCode({
        carrierName: input.carrier,
        trackingNumber: input.trackingNumber,
      })
    : null;
  const commands: ReportCommand[] =
    registration && ACTIVE_REGISTRATION.has(registration.status)
      ? [
          {
            id: `operator:parcel-sync:${input.code}`,
            label: "Sync Parcel now",
            prominent: registration.emptyDeliveredWarning,
            confirm: null,
            request: operationCommandRequest(
              parcelContract,
              "syncNow",
              registration.ledgerPartyId
                ? { ledgerPartyId: registration.ledgerPartyId }
                : {},
            ),
          },
        ]
      : carrierCode && input.parcelConnected && input.open
        ? [
            {
              id: `operator:parcel-register:${input.code}`,
              label: "Register in Parcel",
              prominent: false,
              confirm: null,
              request: operationCommandRequest(
                parcelContract,
                "registerShipment",
                { shipmentId: input.code },
              ),
            },
          ]
        : [];
  return {
    problems,
    block: {
      kind: "records",
      key: "operator:tracking-api",
      title: "Tracking API",
      empty: carrierCode
        ? "Not registered with Parcel."
        : "No Parcel carrier recognized for this tracking number.",
      rows: input.registrations.map(trackingRegistrationRow),
      commands,
    },
  };
}

const identityProofRow = z.object({
  firstDay: z.string().nullable(),
  lastDay: z.string().nullable(),
  spanDays: z.number().int().nullable(),
  activeObservations: z.number().int(),
  supersededObservations: z.number().int(),
  expectedKeys: z.number().int(),
  indexedKeys: z.number().int(),
  missingKeys: z.number().int(),
  extraKeys: z.number().int(),
});
type IdentityProof = z.infer<typeof identityProofRow>;

function identityProofBlock(
  proof: IdentityProof | "unavailable" | null,
  refCount: number,
): ReportBlock[] {
  if (proof === "unavailable") {
    return [
      {
        kind: "stats",
        title: "Identity proof",
        figures: [
          {
            label: "Status",
            value: null,
            format: "text",
            text: "Unavailable",
            tone: "warning",
          },
        ],
      },
    ];
  }
  if (!proof) return [];
  const windowText =
    proof.firstDay && proof.lastDay
      ? proof.firstDay === proof.lastDay
        ? proof.firstDay
        : `${proof.firstDay} → ${proof.lastDay}`
      : "No dated evidence";
  const indexDrift = proof.missingKeys > 0 || proof.extraKeys > 0;
  const keySummary = indexDrift
    ? `${proof.indexedKeys} indexed · ${proof.expectedKeys} normalized (${proof.missingKeys} missing, ${proof.extraKeys} extra)`
    : `${proof.indexedKeys} indexed · ${proof.expectedKeys} normalized (${refCount} raw)`;
  return [
    {
      kind: "stats",
      title: "Identity proof",
      figures: [
        {
          label: "Canonical window",
          value: null,
          format: "text",
          text: windowText,
          tone:
            proof.expectedKeys > 0 && proof.firstDay === null
              ? "warning"
              : undefined,
        },
        {
          label: "Window span",
          value: null,
          format: "text",
          text:
            proof.spanDays === null ? "—" : `${proof.spanDays}d / 60d limit`,
          tone:
            proof.spanDays !== null && proof.spanDays > 60
              ? "warning"
              : undefined,
        },
        {
          label: "Indexed keys",
          value: null,
          format: "text",
          text: keySummary,
          tone: indexDrift ? "warning" : undefined,
        },
        {
          label: "Observations",
          value: null,
          format: "text",
          text: `${proof.activeObservations} active · ${proof.supersededObservations} superseded`,
        },
      ],
    },
  ];
}

const sourceRow = z.object({
  kind: z.string(),
  observations: z.number(),
  lastSeenAt: z.string(),
  firstSeenAt: z.string(),
  latestKind: z.string().nullable(),
});

const shopRow = z.object({
  shortcode: z.string(),
  name: z.string().nullable(),
  deliveryStatus: z.string().nullable(),
});

const shopPayloadRow = z.object({ rawPayload: z.unknown() });

type ShopParcelLine = { title: string | null; quantity: number | null };

/**
 * The lines Shop lists for this parcel's tracking numbers, from the linked
 * Shop orders' payloads: what the box holds when no ShipmentItem says so.
 */
async function shopParcelLines(
  db: Database,
  shipmentId: string,
  numbers: readonly string[],
): Promise<ShopParcelLine[]> {
  const payloads = await operatorRows(
    db,
    shopPayloadRow,
    sql`SELECT so."rawPayload" FROM "ShopOrder" so
    WHERE ${notDeleted("so")} AND so.id IN (
      SELECT c."shopOrderId" FROM "ShipmentObservation" o JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
      WHERE o."shipmentId" = ${shipmentId}::uuid AND c."shopOrderId" IS NOT NULL)
    ORDER BY so."createdAt" LIMIT 10`,
  );
  const wanted = new Set(numbers.map(trackingIdentityNumber));
  return payloads.flatMap(({ rawPayload }) => {
    const record = z.record(z.string(), z.json()).safeParse(rawPayload).data;
    if (!record) return [];
    return [...shopShipmentLineItems(record)].flatMap(([tracking, lines]) =>
      wanted.has(trackingIdentityNumber(tracking)) ? lines : [],
    );
  });
}

const extraNumbers = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap((entry) =>
        entry &&
        typeof entry === "object" &&
        "trackingNumber" in entry &&
        typeof entry.trackingNumber === "string"
          ? [entry.trackingNumber]
          : [],
      )
    : [];

const sourceLabel: Record<string, string> = {
  email: "Email",
  shop_order: "Shop order",
  tracking_page: "Tracking page",
  sms_export: "SMS export",
  sms_message: "SMS message",
  carrier_api: "Tracking API",
};

/**
 * Whether the recorded carrier agrees with the carrier each tracking number's
 * format names. A format proven on its own (`format`) can disagree with the
 * recorded carrier; one only the recorded carrier gates (`context`, such as an
 * all-digit FedEx number) confirms it. Families compare canonically, so
 * "GOFO (formerly Cirro)" agrees with a GOFO number.
 */
function carrierRecognition(
  carrier: string | null,
  numbers: readonly string[],
) {
  const recordedFamily = carrier ? carrierFamilyName(carrier) : null;
  const recognized = numbers.map((number) => {
    const proven = carrierFromNumber(number);
    if (proven) return { number, family: proven, basis: "format" as const };
    const gated = carrier ? carrierFromNumberInContext(number, carrier) : null;
    return {
      number,
      family: gated,
      basis: gated ? ("context" as const) : null,
    };
  });
  return {
    recognized,
    mismatch:
      carrier !== null &&
      recognized.some(
        ({ family, basis }) => basis === "format" && family !== recordedFamily,
      ),
    missingCarrier: carrier === null && numbers.length > 0,
  };
}

function recognitionRow(
  row: ReturnType<typeof carrierRecognition>["recognized"][number],
): ReportRecordRow {
  return {
    entity: null,
    id: null,
    key: `number:${row.number}`,
    title: row.number,
    trailing: row.family ?? "Unproven",
    state:
      row.basis === "format"
        ? { kind: "done", label: "Format recognized" }
        : row.basis === "context"
          ? { kind: "done", label: "Format matches carrier" }
          : { kind: "warning", label: "No format match" },
    lines: [
      {
        text:
          row.basis === "format"
            ? `The number's format proves ${row.family}.`
            : row.basis === "context"
              ? `Matches ${row.family}'s number format (context-gated; confirmed by recorded carrier).`
              : "No known carrier format matches; the carrier needs naming evidence.",
        tone: "muted",
      },
    ],
  };
}

/**
 * Delivery-state and tracking-page problems. `pollingLinks` excludes pages a
 * Parcel registration covers, so those never read as overdue or failing.
 */
function deliveryProblems(
  state: ShipmentDeliveryState | undefined,
  pollingLinks: readonly TrackingLink[],
): [OperatorHealth, string][] {
  const problems: [OperatorHealth, string][] = [];
  const overdue = pollingLinks.filter(
    (link) =>
      link.status === shipmentTrackingLinkStatus.enum.active &&
      link.nextCheckAt !== null &&
      Date.now() - Date.parse(link.nextCheckAt) > POLL_OVERDUE_MS,
  );
  if (overdue.length)
    problems.push([
      "stalled",
      `${countLabel(overdue.length, "tracking page check")} overdue`,
    ]);
  if (
    state?.lifecycle === "active" &&
    (state.lastEventDay ?? "") <
      shiftPlainDate(householdLocalDate(), -QUIET_DAYS)
  )
    problems.push([
      "stalled",
      `No scan since ${state.lastEventDay ?? "creation"}`,
    ]);
  if (state?.status === "exception")
    problems.push(["warning", "Carrier exception"]);
  if (state?.status === "delayed") problems.push(["warning", "Delayed"]);
  if (state?.lifecycle === "stale")
    problems.push(["warning", "Stale: archived from active views"]);
  const failing = pollingLinks.filter(linkFailing).length;
  if (failing)
    problems.push([
      "warning",
      `${countLabel(failing, "tracking page")} failing`,
    ]);
  return problems;
}

/**
 * `shipment.operator`: where the parcel stands and why, which sources reported it, how its
 * carrier was recognized, the public tracking pages Cubby re-polls and when, its items and the
 * Purchase and Shop order it converged on.
 */
export async function shipmentOperatorReport(
  db: Database,
  code: string,
  ports: ShipmentOperatorPorts = {},
): Promise<EntityReportOut> {
  const [shipment] = await repositoryQueries(db)
    .select({
      id: shipmentTable.id,
      shortcode: shipmentTable.shortcode,
      trackingNumber: shipmentTable.trackingNumber,
      extraTrackingNumbers: shipmentTable.extraTrackingNumbers,
      carrier: vendorTable.name,
      carrierCode: vendorTable.shortcode,
      purchase: purchaseTable.shortcode,
      purchaseId: purchaseTable.id,
      orderId: shipmentTable.orderId,
    })
    .from(shipmentTable)
    .leftJoin(vendorTable, eq(vendorTable.id, shipmentTable.carrierId))
    .leftJoin(
      purchaseTable,
      and(
        eq(purchaseTable.id, shipmentTable.purchaseId),
        notDeleted(purchaseTable),
      ),
    )
    .where(and(eq(shipmentTable.shortcode, code), notDeleted(shipmentTable)))
    .limit(1);
  if (!shipment)
    return {
      blocks: [
        { kind: "note", text: "This Shipment is deleted.", tone: "muted" },
      ],
    };
  const [
    states,
    sources,
    links,
    items,
    itemProblems,
    shopOrders,
    registrations,
    parcelMembers,
    identityProofRows,
  ] = await Promise.all([
    loadShipmentDeliveryStates(db, [shipment.id]),
    operatorRows(
      db,
      sourceRow,
      sql`SELECT c.source->>'kind' AS kind, count(*)::int AS observations,
        ${isoText(sql`max(o."lastSeenAt")`)} AS "lastSeenAt", ${isoText(sql`min(o."firstSeenAt")`)} AS "firstSeenAt",
        (array_agg(o.event->>'kind' ORDER BY o."lastSeenAt" DESC)
          FILTER (WHERE o.event->>'timeBasis' IS DISTINCT FROM ${shipmentTimeBasis.enum.estimate}))[1] AS "latestKind"
      FROM "ShipmentObservation" o JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
      WHERE o."shipmentId" = ${shipment.id}::uuid AND o."supersededById" IS NULL
      GROUP BY 1 ORDER BY max(o."lastSeenAt") DESC`,
    ),
    operatorRows(
      db,
      trackingLinkSchema,
      sql`SELECT ${trackingLinkColumns} FROM "ShipmentTrackingLink" l LEFT JOIN "Shipment" s ON s.id = l."shipmentId"
      WHERE l."shipmentId" = ${shipment.id}::uuid ORDER BY l."createdAt" LIMIT 20`,
    ),
    repositoryQueries(db)
      .select({
        product: productTable.shortcode,
        name: productTable.name,
        expense: expenseTable.shortcode,
        quantity: shipmentItem.quantity,
      })
      .from(shipmentItem)
      .innerJoin(
        productTable,
        and(
          eq(productTable.id, shipmentItem.productId),
          notDeleted(productTable),
        ),
      )
      .leftJoin(
        expenseTable,
        and(
          eq(expenseTable.id, shipmentItem.expenseId),
          eq(expenseTable.productId, shipmentItem.productId),
          shipment.purchaseId
            ? eq(expenseTable.purchaseId, shipment.purchaseId)
            : sql`false`,
          notDeleted(expenseTable),
        ),
      )
      .where(eq(shipmentItem.shipmentId, shipment.id))
      .orderBy(productTable.name)
      .limit(50),
    parcelItemProblems(db, [shipment.id]),
    operatorRows(
      db,
      shopRow,
      sql`SELECT DISTINCT so.shortcode, so."displayName" AS name, so."deliveryStatus"
      FROM "ShipmentObservation" o JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
      JOIN "ShopOrder" so ON so.id = c."shopOrderId" AND ${notDeleted("so")}
      WHERE o."shipmentId" = ${shipment.id}::uuid ORDER BY so.shortcode LIMIT 10`,
    ),
    shipmentTrackingRegistrations(db, shipment.id),
    // "Register" is worth offering only while a Parcel account is connected now.
    (ports.connectedParcelMembers ?? liveParcelMembers)(db),
    operatorRows(
      db,
      identityProofRow,
      sql`WITH expected AS (
        SELECT DISTINCT ${shipmentTrackingKeySql(sql`raw.number`)} AS tk
        FROM "Shipment" s
        CROSS JOIN LATERAL (
          SELECT s."trackingNumber" AS number
          UNION ALL
          SELECT ref->>'trackingNumber'
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(s."extraTrackingNumbers") = 'array'
              THEN s."extraTrackingNumbers" ELSE '[]'::jsonb END
          ) ref
        ) raw
        WHERE s.id = ${shipment.id}::uuid
          AND ${notDeleted("s")}
          AND nullif(regexp_replace(raw.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
      ), expected_clean AS (
        SELECT tk FROM expected WHERE tk IS NOT NULL AND tk <> ''
      ), stored AS (
        SELECT k."trackingKey" AS tk
        FROM "ShipmentTrackingKey" k
        WHERE k."shipmentId" = ${shipment.id}::uuid
      )
      SELECT
        to_char(w.first_day, 'YYYY-MM-DD') AS "firstDay",
        to_char(w.last_day, 'YYYY-MM-DD') AS "lastDay",
        CASE WHEN w.first_day IS NOT NULL AND w.last_day IS NOT NULL
          THEN (w.last_day - w.first_day)::int ELSE NULL END AS "spanDays",
        coalesce((SELECT count(*)::int FROM "ShipmentObservation" o
          WHERE o."shipmentId" = ${shipment.id}::uuid AND o."supersededById" IS NULL), 0) AS "activeObservations",
        coalesce((SELECT count(*)::int FROM "ShipmentObservation" o
          WHERE o."shipmentId" = ${shipment.id}::uuid AND o."supersededById" IS NOT NULL), 0) AS "supersededObservations",
        (SELECT count(*)::int FROM expected_clean) AS "expectedKeys",
        (SELECT count(*)::int FROM stored) AS "indexedKeys",
        (SELECT count(*)::int FROM expected_clean e
          WHERE NOT EXISTS (SELECT 1 FROM stored st WHERE st.tk = e.tk)) AS "missingKeys",
        (SELECT count(*)::int FROM stored st
          WHERE NOT EXISTS (SELECT 1 FROM expected_clean e WHERE e.tk = st.tk)) AS "extraKeys"
      FROM ${shipmentIdentityWindowSql(sql`${shipment.id}::uuid`)} w`,
    ).catch(() => null),
  ]);
  const identityProof: IdentityProof | "unavailable" | null =
    identityProofRows === null ? "unavailable" : (identityProofRows[0] ?? null);
  // Same predicate as tracking-page polling: an active registration on a
  // Shipment with its own number stands its public pages down to fallback.
  const coveredByParcel =
    shipment.trackingNumber !== null &&
    registrations.some((row) => ACTIVE_REGISTRATION.has(row.status));
  const state = states.get(shipment.id);

  const numbers = [
    shipment.trackingNumber,
    ...extraNumbers(shipment.extraTrackingNumbers),
  ].filter((value): value is string => !!value);
  const { recognized, mismatch, missingCarrier } = carrierRecognition(
    shipment.carrier,
    numbers,
  );
  const shopLines =
    !items.length && shopOrders.length && numbers.length
      ? await shopParcelLines(db, shipment.id, numbers)
      : [];
  const problems: string[] = [];
  let health: OperatorHealth = "ok";
  const raise = (to: OperatorHealth, problem: string) => {
    health = worseOperatorHealth(health, to);
    problems.push(problem);
  };
  for (const [to, problem] of deliveryProblems(
    state,
    coveredByParcel ? [] : links,
  ))
    raise(to, problem);
  const itemProblem = itemProblems.get(shipment.id);
  if (itemProblem) raise("warning", itemProblem);
  if (missingCarrier) raise("warning", "Carrier not recognized");
  const trackingApi = trackingApiSection({
    code,
    trackingNumber: shipment.trackingNumber,
    carrier: shipment.carrier,
    registrations,
    open: state?.status !== "delivered" && state?.lifecycle !== "closed",
    parcelConnected: parcelMembers.size > 0,
  });
  for (const problem of trackingApi.problems) raise("warning", problem);
  if (mismatch)
    raise("warning", "Carrier disagrees with tracking number format");
  const statusWord = state?.status
    ? state.status.replaceAll("_", " ")
    : state?.lifecycle === "closed"
      ? "closed"
      : "no tracking yet";
  const eta =
    state?.etaDay && state.lifecycle !== "closed"
      ? state.etaBounds && state.etaBounds.from !== state.etaBounds.until
        ? state.etaWindow
        : [state.etaDay, state.etaWindow].filter(Boolean).join(" · ")
      : null;
  const summary = [
    `${statusWord[0]!.toUpperCase()}${statusWord.slice(1)}`,
    eta ? `ETA ${eta}` : null,
    ...problems,
  ]
    .filter(Boolean)
    .join(" · ");

  const commands: ReportCommand[] = links.length
    ? [
        {
          id: `operator:fetch-links:${shipment.shortcode}`,
          label: "Fetch tracking links now",
          prominent: health !== "ok",
          confirm: null,
          request: operationCommandRequest(
            shipmentContract,
            "fetch_tracking_links",
            {
              shipmentId: code,
              poll: true,
            },
          ),
        },
      ]
    : [];

  const blocks: ReportBlock[] = [
    {
      kind: "stats",
      title: "Delivery state",
      figures: [
        {
          label: "Status",
          icon: "shipment",
          value: null,
          format: "text",
          text: statusWord,
          tone: health === "ok" ? undefined : "warning",
        },
        {
          label: "Lifecycle",
          icon: "flow",
          value: null,
          format: "text",
          text: state?.lifecycle ?? "unknown",
        },
        {
          label: "Last status date",
          icon: "date",
          value: null,
          format: "text",
          text: state?.lastEventDay ?? "—",
        },
        {
          label: "ETA",
          icon: "scheduled",
          value: null,
          format: "text",
          text: eta ?? "—",
        },
      ],
    },
    {
      kind: "records",
      key: "operator:sources",
      title: "Tracking sources",
      presentation: "timeline",
      empty: "No source has reported this parcel.",
      rows: sources.map((source): ReportRecordRow => ({
        entity: null,
        id: null,
        key: `source:${source.kind}`,
        title: sourceLabel[source.kind] ?? source.kind,
        trailing: `${source.observations} obs.`,
        at: source.lastSeenAt,
        state: {
          kind: "done",
          label: source.latestKind?.replaceAll("_", " ") ?? "Reported",
        },
        lines: [
          {
            text: `First seen ${source.firstSeenAt.slice(0, 10)}`,
            tone: "muted",
          },
        ],
      })),
      commands,
    },
    {
      kind: "records",
      key: "operator:carrier",
      title: "Carrier recognition",
      empty: "No tracking number recorded.",
      rows: [
        ...recognized.map(recognitionRow),
        {
          entity: shipment.carrierCode ? "vendor" : null,
          id: shipment.carrierCode,
          key: "carrier:recorded",
          title: shipment.carrier ?? "No carrier recorded",
          trailing: null,
          state: mismatch
            ? { kind: "warning", label: "Disagrees" }
            : shipment.carrier
              ? { kind: "done", label: "Recorded carrier" }
              : {
                  kind: numbers.length ? "warning" : "skipped",
                  label: "Missing",
                },
        },
      ],
    },
    ...identityProofBlock(identityProof, numbers.length),
    {
      kind: "records",
      key: "operator:links",
      title: "Tracking pages",
      empty: "No public tracking page is registered.",
      rows: links.map((link) =>
        coveredByParcel &&
        link.status === shipmentTrackingLinkStatus.enum.active
          ? {
              ...trackingLinkRow(link),
              state: { kind: "skipped", label: "Covered by Parcel" },
            }
          : trackingLinkRow(link),
      ),
    },
    trackingApi.block,
    {
      kind: "records",
      key: "operator:items",
      title: "Items in this box",
      empty: shipment.purchase
        ? "No items linked to this parcel. Open the purchase to see the full order."
        : "No parcel-level items recorded.",
      rows: [
        ...items.map((item): ReportRecordRow => ({
          entity: "product",
          id: item.product,
          title: item.name,
          trailing: item.quantity === null ? null : `× ${item.quantity}`,
          lines: item.expense
            ? [
                {
                  text: item.expense,
                  ref: { entity: "expense", id: item.expense },
                  tone: "muted",
                },
              ]
            : undefined,
        })),
        ...shopLines.map((line, index): ReportRecordRow => ({
          entity: null,
          id: null,
          key: `shop-line:${index}`,
          title: line.title ?? "Untitled line",
          trailing: line.quantity === null ? null : `× ${line.quantity}`,
          badges: [{ label: "From Shop order", tone: "muted" }],
        })),
      ],
    },
    {
      kind: "records",
      key: "operator:converged",
      title: "Converged records",
      empty: "Not linked to a Purchase or Shop order.",
      rows: [
        ...(shipment.purchase
          ? [
              {
                entity: "purchase",
                id: shipment.purchase,
                title: shipment.orderId
                  ? `Order ${shipment.orderId}`
                  : "Purchase",
                trailing: null,
                badges: [{ label: "Purchase", tone: "positive" as const }],
              } satisfies ReportRecordRow,
            ]
          : []),
        ...shopOrders.map((row): ReportRecordRow => ({
          entity: "shopOrder",
          id: row.shortcode,
          title: row.name ?? "Shop order",
          trailing: row.deliveryStatus,
          badges: [{ label: "Shop reports", tone: "muted" }],
        })),
      ],
    },
  ];
  return {
    blocks,
    operator: {
      health,
      summary,
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: links.reduce<number | null>(
        (latest, link) => latest ?? link.lastDurationMs,
        null,
      ),
      runId: null,
    },
  };
}
