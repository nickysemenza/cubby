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
import { resolveOrderShipmentTargets } from "~/domains/shipment/server/repo/delivery-state";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { email, ledgerParty, purchase } from "~/server/db/schema";

export type PendingDeliveredOrderMail = Awaited<
  ReturnType<typeof pendingDeliveredOrderMail>
>[number];

/**
 * Pairs of a live Email and a live Purchase (from the `purchases` relation of
 * `id`) linked by an active link on a current `OrderMailEvent(event =
 * 'delivered')` whose delivery no Shipment of that Purchase records yet.
 */
const pendingDeliveredPairsSql = (purchases: SQL, emailId: EmailId | null) =>
  sql`FROM ${emailLinkDecisionsForPurchasesSql(purchases)} link
          JOIN "OrderMailEvent" event ON event.id = link."eventId"
            AND event.event = ${"delivered"} AND event."supersededAt" IS NULL
          JOIN "Email" e ON e.id = link."emailId" AND e."orderMailId" = event."orderMailId"
            AND ${notDeleted("e")}
          JOIN "Purchase" p ON p.id = link."purchaseId" AND ${notDeleted("p")}
          WHERE link.active AND link.decision = ${"linked"}
            AND (${emailId}::uuid IS NULL OR e.id = ${emailId}::uuid)
            AND NOT EXISTS (
              SELECT 1 FROM "ShipmentObservation" o
              JOIN "Shipment" s ON s.id = o."shipmentId" AND ${notDeleted("s")}
              WHERE s."purchaseId" = p.id
                AND o."sourceEventKey" = e.shortcode || ${":delivered"}
            )`;

/**
 * Live Purchases of live Shipments with a pending `delivered` order Email
 * (`pendingDeliveredOrderMail`'s exact predicate), as one uncorrelated
 * relation of `id` that a Shipment page filters by.
 */
export const pendingDeliveredPurchaseIdsSql = () =>
  sql`SELECT DISTINCT p.id ${pendingDeliveredPairsSql(
    sql`SELECT DISTINCT shipped."purchaseId" AS id FROM "Shipment" shipped
      WHERE shipped."purchaseId" IS NOT NULL AND ${notDeleted("shipped")}`,
    null,
  )}`;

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
  const purchaseIds = [...new Set(input.purchaseIds)];
  if (!purchaseIds.length) return [];
  const pairs = z
    .array(z.object({ emailId: z.string(), purchaseId: z.string() }))
    .parse([
      ...(await getDb(db).execute(
        sql`SELECT DISTINCT e.id::text AS "emailId", p.id::text AS "purchaseId"
          ${pendingDeliveredPairsSql(
            sql`SELECT unnest(${uuidArrayParam(purchaseIds)}) AS id`,
            input.emailId ?? null,
          )}
          ORDER BY 1, 2
          LIMIT 50`,
        "objects",
      )),
    ]);
  if (!pairs.length) return [];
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
            pairs.map((pair) => parseEntityId("email", pair.emailId)),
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
            pairs.map((pair) => parseEntityId("purchase", pair.purchaseId)),
          ),
        )
    ).map((row) => [row.id, row]),
  );
  return pairs.flatMap((pair) => {
    const message = emails.get(parseEntityId("email", pair.emailId));
    const order = purchases.get(parseEntityId("purchase", pair.purchaseId));
    return message?.orderMailId && order
      ? [
          {
            email: { ...message, orderMailId: message.orderMailId },
            purchase: order,
          },
        ]
      : [];
  });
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
            AND o.event->>'timeBasis' <> ${"estimate"}
        ) AS found`,
      "objects",
    )),
  ]);
  return Boolean(row?.found);
}

export type DeliveredOrderMailResolution = {
  evidence: RecordShipmentEvidenceInput;
  preloadedMail: RetainedMail;
};

/**
 * Resolves a pending `delivered` Email's Shipment evidence and returns the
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
    lock?: "share" | "update";
  },
): Promise<DeliveredOrderMailResolution | null> {
  const { email: message, purchase: order } = pending;
  const [row] = await readRetainedMailRows(
    db,
    {
      ledgerPartyIds: [message.ledgerPartyId],
      orderMailIds: [message.orderMailId],
    },
    options.lock,
  );
  if (!row) return null;
  const original: RetainedMail =
    options.preloadedMail && matchesPreloadedMail(row, options.preloadedMail)
      ? { ...row, content: options.preloadedMail.content }
      : await hydrateRetainedMailRow(row);
  const content = mailReadContent(original.content, {});
  const match = await resolveOrderShipmentTargets(db, {
    ledgerPartyId: message.ledgerPartyId,
    purchaseIds: [order.id],
    orderKeys:
      message.mailKeysChecksum === original.rawChecksum
        ? (message.orderKeys ?? [])
        : [],
    vendorId: order.vendorId,
    excludeEmailId: message.id,
    text: [message.subject, content.bodyText].filter(Boolean).join("\n"),
  });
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
                value: householdLocalDate(message.receivedAt ?? new Date()),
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

/**
 * The Shipment evidence that records a pending `delivered` Email on the one
 * open Shipment its order reaches (`resolveOrderShipmentTargets`), else null:
 * several open boxes, or one box while the order still has unshipped items,
 * leave the choice to review rather than guessing. A deferred convergence
 * (`deferred`) also abstains from a sole open box once a sibling box has a
 * stated delivery, since the Email may describe that one.
 */
export async function deliveredOrderMailEvidence(
  db: Database,
  pending: PendingDeliveredOrderMail,
  options: {
    deferred: boolean;
    preloadedMail?: RetainedMail;
    lock?: "share" | "update";
  },
): Promise<RecordShipmentEvidenceInput | null> {
  const resolved = await resolveDeliveredOrderMailEvidence(
    db,
    pending,
    options,
  );
  return resolved?.evidence ?? null;
}
