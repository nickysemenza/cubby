import {
  parseEntityId,
  parseShortcodeFor,
  type EmailId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import type { RecordShipmentEvidenceInput } from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { emailLinkDecisionsForPurchasesSql } from "~/domains/email/server/repo/email-decision-sql";
import {
  hydrateRetainedMailRow,
  matchesPreloadedMail,
  readRetainedMailRows,
  type RetainedMail,
} from "~/domains/mail/server/repo/retained-mail";
import { mailReadContent } from "~/domains/purchase-import/server/repo/gmail/read-content";
import {
  loadShipmentDeliveryStates,
  orderShipmentIds,
  orderShipmentIdsBatch,
  resolveOrderShipmentTargetsFromStates,
  type ShipmentDeliveryState,
} from "~/domains/shipment/server/repo/delivery-state";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { email, ledgerParty, purchase } from "~/server/db/schema";

export type DeliveredMailCursor = {
  emailId: EmailId;
  purchaseId: PurchaseId;
};

const DELIVERED_MAIL_PAGE_SIZE = 50;

export type PendingDeliveredOrderMail = Awaited<
  ReturnType<typeof pendingDeliveredOrderMail>
>[number];

/**
 * Pairs of a live Email and a live Purchase (from the `purchases` relation of
 * `id`) linked by an active link on a current `OrderMailEvent(event =
 * 'delivered')` whose delivery no Shipment of that Purchase records yet.
 * Materializes the `delivered` links first so `Email`, `Purchase`, `Shipment`,
 * and `ShipmentObservation` are probed only for delivered events rather than
 * every linked order/shipping Email of the Purchase.
 */
const pendingDeliveredPairsSql = (
  purchases: SQL,
  emailId: EmailId | null,
  after: DeliveredMailCursor | null,
) =>
  sql`WITH delivered_links AS MATERIALIZED (
        SELECT DISTINCT link."emailId", link."purchaseId", event."orderMailId"
        FROM ${emailLinkDecisionsForPurchasesSql(purchases)} link
        JOIN "OrderMailEvent" event ON event.id = link."eventId"
          AND event.event = ${"delivered"} AND event."supersededAt" IS NULL
        WHERE link.active AND link.decision = ${"linked"}
          AND (${emailId}::uuid IS NULL OR link."emailId" = ${emailId}::uuid)
      )
      SELECT DISTINCT e.id::text AS "emailId", p.id::text AS "purchaseId"
      FROM delivered_links dl
      JOIN "Email" e ON e.id = dl."emailId" AND e."orderMailId" = dl."orderMailId"
        AND ${notDeleted("e")}
      JOIN "Purchase" p ON p.id = dl."purchaseId" AND ${notDeleted("p")}
      WHERE NOT EXISTS (
        SELECT 1 FROM "ShipmentObservation" o
        JOIN "Shipment" s ON s.id = o."shipmentId" AND ${notDeleted("s")}
        WHERE s."purchaseId" = p.id
          AND o."sourceEventKey" = e.shortcode || ${":delivered"}
      )
      ${
        after
          ? sql`AND (e.id, p.id) > (${after.emailId}::uuid, ${after.purchaseId}::uuid)`
          : sql``
      }`;

/**
 * Live Emails linked to these live Purchases by an active link on a current
 * `OrderMailEvent(event = 'delivered')` whose delivery no Shipment of that
 * Purchase records yet, with the member who owns each. Bounded; each
 * converged Email leaves the set.
 */
export async function pendingDeliveredOrderMail(
  db: Database,
  input: { purchaseIds: readonly PurchaseId[]; emailId?: EmailId },
) {
  return (await pendingDeliveredOrderMailPage(db, input)).items;
}

export async function pendingDeliveredOrderMailPage(
  db: Database,
  input: {
    purchaseIds: readonly PurchaseId[];
    emailId?: EmailId;
    after?: DeliveredMailCursor;
  },
) {
  const purchaseIds = [...new Set(input.purchaseIds)];
  if (!purchaseIds.length) return { items: [], next: null };
  const available = z
    .array(z.object({ emailId: z.string(), purchaseId: z.string() }))
    .parse([
      ...(await getDb(db).execute(
        sql`${pendingDeliveredPairsSql(
          sql`SELECT unnest(${uuidArrayParam(purchaseIds)}) AS id`,
          input.emailId ?? null,
          input.after ?? null,
        )}
          ORDER BY 1, 2
          LIMIT ${DELIVERED_MAIL_PAGE_SIZE + 1}`,
        "objects",
      )),
    ]);
  const pairs = available.slice(0, DELIVERED_MAIL_PAGE_SIZE).map((pair) => ({
    emailId: parseEntityId("email", pair.emailId),
    purchaseId: parseEntityId("purchase", pair.purchaseId),
  }));
  const last = pairs.at(-1);
  if (!last) return { items: [], next: null };
  const next = available.length > DELIVERED_MAIL_PAGE_SIZE ? last : null;
  const emails = new Map(
    (
      await getDb(db)
        .select({
          id: email.id,
          shortcode: email.shortcode,
          ledgerPartyId: email.ledgerPartyId,
          orderMailId: email.orderMailId,
          orderKeys: email.orderKeys,
          mailKeysChecksum: email.mailKeysChecksum,
          subject: email.subject,
          receivedAt: email.receivedAt,
          ownerUserId: ledgerParty.userId,
        })
        .from(email)
        .leftJoin(
          ledgerParty,
          and(
            eq(ledgerParty.id, email.ledgerPartyId),
            eq(ledgerParty.kind, "member"),
            notDeleted(ledgerParty),
          ),
        )
        .where(
          inArray(
            email.id,
            pairs.map((pair) => pair.emailId),
          ),
        )
    ).map((row) => [row.id, row]),
  );
  const purchases = new Map(
    (
      await getDb(db)
        .select({
          id: purchase.id,
          shortcode: purchase.shortcode,
          vendorId: purchase.vendorId,
        })
        .from(purchase)
        .where(
          inArray(
            purchase.id,
            pairs.map((pair) => pair.purchaseId),
          ),
        )
    ).map((row) => [row.id, row]),
  );
  const items = pairs.flatMap((pair) => {
    const message = emails.get(pair.emailId);
    const order = purchases.get(pair.purchaseId);
    return message?.orderMailId && order
      ? [
          {
            email: { ...message, orderMailId: message.orderMailId },
            purchase: order,
          },
        ]
      : [];
  });
  return { items, next };
}

/**
 * Whether another Shipment of the Purchase already carries a stated delivery:
 * an order-level `delivered` Email arriving after it may describe that box, so
 * a later sole open box is not its target.
 */
async function siblingDelivered(
  db: Database,
  input: { purchaseId: string; shipmentId: string },
) {
  const [row] = z.array(z.object({ found: z.boolean() })).parse([
    ...(await getDb(db).execute(
      sql`SELECT EXISTS (
          SELECT 1 FROM "Shipment" s
          JOIN "ShipmentObservation" o ON o."shipmentId" = s.id AND o."supersededById" IS NULL
          WHERE s."purchaseId" = ${input.purchaseId}::uuid AND ${notDeleted("s")}
            AND s.id <> ${input.shipmentId}::uuid
            AND s.purpose <> ${shipmentPurpose.enum.return}
            AND o.event->>'kind' = ${"delivered"}
            AND coalesce(o.event->>'timeBasis', '') <> ${"estimate"}
        ) AS found`,
      "objects",
    )),
  ]);
  return Boolean(row?.found);
}

type DeliveredOrderMailResolution = {
  evidence: RecordShipmentEvidenceInput;
  preloadedMail: RetainedMail;
};

type RetainedMailMetadataRow = Awaited<
  ReturnType<typeof readRetainedMailRows>
>[number];

type PrecomputedDeliveredTarget = {
  row: RetainedMailMetadataRow;
  reached: { shipmentIds: string[]; shopOrderIds: string[] };
  states: ReadonlyMap<string, ShipmentDeliveryState>;
};

const deliveredTargetKey = (item: PendingDeliveredOrderMail) =>
  `${item.email.id.toLowerCase()}:${item.purchase.id.toLowerCase()}`;

const mailAndPartyKey = (orderMailId: string, ledgerPartyId: string) =>
  `${orderMailId.toLowerCase()}:${ledgerPartyId.toLowerCase()}`;

const deliveryStateFor = (
  states: ReadonlyMap<string, ShipmentDeliveryState>,
  id: string,
) => states.get(id) ?? states.get(id.toLowerCase());

/**
 * Batch-preflights a page of pending `delivered` order Emails in constant O(1)
 * queries without hydrating R2 bodies, returning only pairs that currently
 * reach at least one active Shipment along with their preloaded mail metadata
 * and delivery states.
 */
export async function preflightDeliveredOrderMailTargets(
  db: Database,
  pending: readonly PendingDeliveredOrderMail[],
): Promise<
  Array<{
    item: PendingDeliveredOrderMail;
    precomputed: PrecomputedDeliveredTarget;
  }>
> {
  const dated = pending.filter((item) => Boolean(item.email.receivedAt));
  if (!dated.length) return [];

  const ledgerPartyIds = [
    ...new Set(dated.map((item) => item.email.ledgerPartyId)),
  ];
  const orderMailIds = [
    ...new Set(dated.map((item) => item.email.orderMailId)),
  ];
  const rows = await readRetainedMailRows(db, {
    ledgerPartyIds,
    orderMailIds,
  });
  const rowByMailAndParty = new Map(
    rows.map((row) => [mailAndPartyKey(row.id, row.ledgerPartyId), row]),
  );

  const withRows = dated.flatMap((item) => {
    const row = rowByMailAndParty.get(
      mailAndPartyKey(item.email.orderMailId, item.email.ledgerPartyId),
    );
    return row ? [{ item, row }] : [];
  });
  if (!withRows.length) return [];

  const reachedByKey = await orderShipmentIdsBatch(
    db,
    withRows.map(({ item, row }) => ({
      key: deliveredTargetKey(item),
      input: {
        ledgerPartyId: item.email.ledgerPartyId,
        purchaseIds: [item.purchase.id],
        orderKeys:
          item.email.mailKeysChecksum === row.rawChecksum
            ? (item.email.orderKeys ?? [])
            : [],
        vendorId: item.purchase.vendorId,
        excludeEmailId: item.email.id,
      },
    })),
  );

  const allShipmentIds = [
    ...new Set(
      [...reachedByKey.values()].flatMap((reached) => reached.shipmentIds),
    ),
  ];
  if (!allShipmentIds.length) return [];

  const states = await loadShipmentDeliveryStates(db, allShipmentIds);
  const candidates: Array<{
    item: PendingDeliveredOrderMail;
    precomputed: PrecomputedDeliveredTarget;
  }> = [];
  for (const { item, row } of withRows) {
    const reached = reachedByKey.get(deliveredTargetKey(item));
    if (!reached?.shipmentIds.length) continue;
    const hasOpen = reached.shipmentIds.some(
      (id) => deliveryStateFor(states, id)?.lifecycle === "active",
    );
    if (!hasOpen) continue;
    candidates.push({
      item,
      precomputed: { row, reached, states },
    });
  }
  return candidates;
}

/**
 * Resolves a pending `delivered` Email's Shipment evidence on the one open
 * Shipment its order reaches (`resolveOrderShipmentTargets`), else null:
 * several open boxes, or one box while the order still has unshipped items,
 * leave the choice to review rather than guessing. A deferred convergence
 * (`deferred`) also abstains from a sole open box once a sibling box has a
 * stated delivery, since the Email may describe that one. Returns the
 * hydrated mail alongside it so callers can preflight outside `cubby:money`
 * and revalidate under lock without repeating R2 fetches when `rawChecksum`
 * and content identity are unchanged.
 */
export async function resolveDeliveredOrderMailEvidence(
  db: Database,
  pending: PendingDeliveredOrderMail,
  options: {
    deferred: boolean;
    preloadedMail?: RetainedMail;
    precomputed?: PrecomputedDeliveredTarget;
    lock?: "share" | "update";
  },
): Promise<DeliveredOrderMailResolution | null> {
  const { email: message, purchase: order } = pending;
  if (!message.receivedAt) return null;
  const row =
    options.precomputed && !options.lock
      ? options.precomputed.row
      : (
          await readRetainedMailRows(
            db,
            {
              ledgerPartyIds: [message.ledgerPartyId],
              orderMailIds: [message.orderMailId],
            },
            options.lock,
          )
        )[0];
  if (!row) return null;

  const targetInput = {
    ledgerPartyId: message.ledgerPartyId,
    purchaseIds: [order.id],
    orderKeys:
      message.mailKeysChecksum === row.rawChecksum
        ? (message.orderKeys ?? [])
        : [],
    vendorId: order.vendorId,
    excludeEmailId: message.id,
  };
  const reached =
    options.precomputed && !options.lock
      ? options.precomputed.reached
      : await orderShipmentIds(db, targetInput);
  if (!reached.shipmentIds.length) return null;
  const states =
    options.precomputed && !options.lock
      ? options.precomputed.states
      : await loadShipmentDeliveryStates(db, reached.shipmentIds);
  const hasOpen = reached.shipmentIds.some(
    (id) => deliveryStateFor(states, id)?.lifecycle === "active",
  );
  if (!hasOpen) return null;

  const original: RetainedMail =
    options.preloadedMail && matchesPreloadedMail(row, options.preloadedMail)
      ? { ...row, content: options.preloadedMail.content }
      : await hydrateRetainedMailRow(row);
  const content = mailReadContent(original.content, {});
  const match = await resolveOrderShipmentTargetsFromStates(
    db,
    {
      ...targetInput,
      text: [message.subject, content.bodyText].filter(Boolean).join("\n"),
    },
    reached,
    states,
  );
  if (match.kind !== "unique") return null;
  const target = match.shipment;
  if (
    options.deferred &&
    match.basis === "sole_open" &&
    (await siblingDelivered(db, {
      purchaseId: order.id,
      shipmentId: target.id,
    }))
  )
    return null;
  return {
    preloadedMail: original,
    evidence: {
      source: {
        kind: "email",
        emailId: parseShortcodeFor("email", message.shortcode),
        checksum: original.rawChecksum,
      },
      purchaseId: parseShortcodeFor("purchase", order.shortcode),
      shipments: [
        {
          shipmentId: parseShortcodeFor("shipment", target.shortcode),
          sourceShipmentKey: null,
          distinctPackageEvidence: null,
          carrierId: null,
          carrierName: null,
          trackingNumber: target.trackingNumber,
          extraTrackingNumbers: [],
          purpose: "unknown",
          observations: [
            {
              sourceEventKey: `${message.shortcode}:delivered`,
              kind: "delivered",
              time: {
                kind: "date",
                value: householdLocalDate(message.receivedAt),
              },
              timeBasis: "notification_received",
              rawStatus: message.subject?.trim() || "Delivered",
              location: null,
              carrierId: null,
              carrierName: null,
              trackingNumber: target.trackingNumber,
            },
          ],
        },
      ],
    },
  };
}
