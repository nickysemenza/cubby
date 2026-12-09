import type {
  EntityReportOut,
  OperatorHealth,
  ReportBlock,
  ReportCommand,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { worseOperatorHealth } from "@cubby/schemas/entity-report";
import { shipmentTrackingLinkStatus } from "@cubby/schemas/shipment-evidence";
import { countLabel } from "@cubby/shared/pluralize";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { operationCommandRequest } from "~/contracts/define";
import { shipmentContract } from "~/contracts/shipment.contract";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { carrierFromNumber } from "~/server/domains/shipment/repo/carrier-recognition";
import { loadShipmentDeliveryStates } from "~/server/domains/shipment/repo/delivery-state";
import {
  formatDuration,
  isoText,
  operatorRows,
} from "~/server/generic/entity-report/repo/operator-baseline";

/** No new scan this long on an undelivered, unclosed parcel reads as stalled. */
const QUIET_DAYS = 7;
/** A due tracking-page check this late means the poller is not running. */
const POLL_OVERDUE_MS = 2 * 60 * 60_000;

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
        label: `${countLabel(link.attemptCount, "attempt")}`,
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

const shipmentRow = z.object({
  id: z.uuid(),
  shortcode: z.string(),
  trackingNumber: z.string().nullable(),
  extraTrackingNumbers: z.unknown().nullable(),
  carrier: z.string().nullable(),
  carrierCode: z.string().nullable(),
  purpose: z.string(),
  purchase: z.string().nullable(),
  orderId: z.string().nullable(),
});

const sourceRow = z.object({
  kind: z.string(),
  observations: z.number(),
  lastSeenAt: z.string(),
  firstSeenAt: z.string(),
  latestKind: z.string().nullable(),
});

const itemRow = z.object({
  product: z.string(),
  name: z.string().nullable(),
  expense: z.string().nullable(),
  quantity: z.number().nullable(),
});

const shopRow = z.object({
  shortcode: z.string(),
  name: z.string().nullable(),
  deliveryStatus: z.string().nullable(),
});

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
};

/** Whether the recorded carrier agrees with the carrier each tracking number's format names. */
function carrierRecognition(
  carrier: string | null,
  numbers: readonly string[],
) {
  const recognized = numbers.map((number) => ({
    number,
    family: carrierFromNumber(number),
  }));
  return {
    recognized,
    mismatch:
      carrier !== null &&
      recognized.some(
        ({ family }) =>
          family !== null &&
          !carrier.toLowerCase().includes(family.toLowerCase().split(" ")[0]!),
      ),
    missingCarrier: carrier === null && numbers.length > 0,
  };
}

/**
 * `shipment.operator`: where the parcel stands and why, which sources reported it, how its
 * carrier was recognized, the public tracking pages Cubby re-polls and when, its items and the
 * Purchase and Shop order it converged on.
 */
export async function shipmentOperatorReport(
  db: Database,
  code: string,
): Promise<EntityReportOut> {
  const [shipment] = await operatorRows(
    db,
    shipmentRow,
    sql`SELECT s.id::text AS id, s.shortcode, s."trackingNumber", s."extraTrackingNumbers", v.name AS carrier, v.shortcode AS "carrierCode",
      s.purpose, p.shortcode AS purchase, s."orderId"
    FROM "Shipment" s LEFT JOIN "Vendor" v ON v.id = s."carrierId" LEFT JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
    WHERE s.shortcode = ${code} AND ${notDeleted("s")} LIMIT 1`,
  );
  if (!shipment)
    return {
      blocks: [
        { kind: "note", text: "This Shipment is deleted.", tone: "muted" },
      ],
    };
  const [states, sources, links, items, shopOrders] = await Promise.all([
    loadShipmentDeliveryStates(db, [shipment.id]),
    operatorRows(
      db,
      sourceRow,
      sql`SELECT c.source->>'kind' AS kind, count(*)::int AS observations,
        ${isoText(sql`max(o."lastSeenAt")`)} AS "lastSeenAt", ${isoText(sql`min(o."firstSeenAt")`)} AS "firstSeenAt",
        (array_agg(o.event->>'kind' ORDER BY o."lastSeenAt" DESC))[1] AS "latestKind"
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
    operatorRows(
      db,
      itemRow,
      sql`SELECT pr.shortcode AS product, pr.name, e.shortcode AS expense, i.quantity
      FROM "ShipmentItem" i JOIN "Product" pr ON pr.id = i."productId" AND ${notDeleted("pr")}
      LEFT JOIN "Expense" e ON e.id = i."expenseId" AND ${notDeleted("e")}
      WHERE i."shipmentId" = ${shipment.id}::uuid ORDER BY pr.name LIMIT 50`,
    ),
    operatorRows(
      db,
      shopRow,
      sql`SELECT DISTINCT so.shortcode, so."displayName" AS name, so."deliveryStatus"
      FROM "ShipmentObservation" o JOIN "ShipmentSourceCapture" c ON c.id = o."sourceCaptureId"
      JOIN "ShopOrder" so ON so.id = c."shopOrderId" AND ${notDeleted("so")}
      WHERE o."shipmentId" = ${shipment.id}::uuid ORDER BY so.shortcode LIMIT 10`,
    ),
  ]);
  const state = states.get(shipment.id);
  const today = householdLocalDate();
  const quiet =
    state?.lifecycle === "active" &&
    (state.lastEventDay ?? "") < shiftPlainDate(today, -QUIET_DAYS);
  const overdue = links.filter(
    (link) =>
      link.status === shipmentTrackingLinkStatus.enum.active &&
      link.nextCheckAt !== null &&
      Date.now() - Date.parse(link.nextCheckAt) > POLL_OVERDUE_MS,
  );
  const failingLinks = links.filter(linkFailing);

  const numbers = [
    shipment.trackingNumber,
    ...extraNumbers(shipment.extraTrackingNumbers),
  ].filter((value): value is string => !!value);
  const { recognized, mismatch, missingCarrier } = carrierRecognition(
    shipment.carrier,
    numbers,
  );
  const problems: string[] = [];
  let health: OperatorHealth = "ok";
  const raise = (to: OperatorHealth, problem: string) => {
    health = worseOperatorHealth(health, to);
    problems.push(problem);
  };
  if (overdue.length)
    raise(
      "stalled",
      `${countLabel(overdue.length, "tracking page check")} overdue`,
    );
  if (quiet)
    raise("stalled", `No scan since ${state?.lastEventDay ?? "creation"}`);
  if (state?.status === "exception") raise("warning", "Carrier exception");
  if (state?.status === "delayed") raise("warning", "Delayed");
  if (state?.lifecycle === "stale")
    raise("warning", "Stale: archived from active views");
  if (failingLinks.length)
    raise(
      "warning",
      `${countLabel(failingLinks.length, "tracking page")} failing`,
    );
  if (missingCarrier) raise("warning", "Carrier not recognized");
  if (mismatch)
    raise("warning", "Carrier disagrees with tracking number format");
  const statusWord = state?.status
    ? state.status.replaceAll("_", " ")
    : state?.lifecycle === "closed"
      ? "closed"
      : "no tracking yet";
  const summary = [
    `${statusWord[0]!.toUpperCase()}${statusWord.slice(1)}`,
    state?.etaDay && state.status !== "delivered"
      ? `ETA ${state.etaDay}`
      : null,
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
          value: null,
          format: "text",
          text: statusWord,
          tone: health === "ok" ? undefined : "warning",
        },
        {
          label: "Lifecycle",
          value: null,
          format: "text",
          text: state?.lifecycle ?? "unknown",
        },
        {
          label: "Last scan",
          value: null,
          format: "text",
          text: state?.lastEventDay ?? "—",
        },
        {
          label: "ETA",
          value: null,
          format: "text",
          text: state?.etaDay ?? "—",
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
        ...recognized.map((row): ReportRecordRow => ({
          entity: null,
          id: null,
          key: `number:${row.number}`,
          title: row.number,
          trailing: row.family ?? "Unproven",
          state: row.family
            ? { kind: "done", label: "Format recognized" }
            : { kind: "warning", label: "No format match" },
          lines: [
            {
              text: row.family
                ? `The number's format proves ${row.family}.`
                : "No known carrier format matches; the carrier needs naming evidence.",
              tone: "muted",
            },
          ],
        })),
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
    {
      kind: "records",
      key: "operator:links",
      title: "Tracking pages",
      empty: "No public tracking page is registered.",
      rows: links.map(trackingLinkRow),
    },
    {
      kind: "records",
      key: "operator:items",
      title: "Items in this box",
      empty:
        "No parcel-level items recorded; the whole Purchase stands for it.",
      rows: items.map((item): ReportRecordRow => ({
        entity: "product",
        id: item.product,
        title: item.name ?? item.product,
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
