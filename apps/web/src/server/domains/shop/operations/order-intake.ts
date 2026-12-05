import { actorInRun, type ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type VendorId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  shopOrder,
  entityExternalId,
  purchase,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { bookConnectedOrder } from "~/server/domains/purchase-import/operations/import-orders";
import { resolveImportVendor } from "~/server/domains/purchase-import/repo/import-vendor";
import {
  purchaseForOrderAliases,
  retainOrderAliases,
} from "~/server/domains/purchase-import/repo/order-aliases";
import { recordShipmentEvidence } from "~/server/domains/shipment/repo/evidence";
import { vendorIdentityMatches } from "~/server/domains/vendor/repo/vendor";
import { recordChange } from "~/server/generic/changes/repo/change";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { householdWrite } from "~/server/kernel/api";

import type { MappedShopOrder } from "../policy/order";
import { shopShipmentCaptures } from "../policy/shipments";

async function orderVendor(
  db: Database,
  row: MappedShopOrder["row"],
  actor: ActorContext,
) {
  const q = getDb(db);
  const ids = [
    ...(row.shopifyShopId
      ? [{ kind: "shopify_shop_id" as const, value: row.shopifyShopId }]
      : []),
    ...(row.myshopifyDomain
      ? [{ kind: "shopify_domain" as const, value: row.myshopifyDomain }]
      : []),
  ];
  const known = ids.length
    ? await q
        .select({
          id: vendor.id,
          kind: entityExternalId.kind,
          value: entityExternalId.externalId,
        })
        .from(entityExternalId)
        .innerJoin(vendor, eq(vendor.id, entityExternalId.entityId))
        .where(
          and(
            notDeleted(entityExternalId),
            notDeleted(vendor),
            eq(entityExternalId.entityKind, "vendor"),
            eq(entityExternalId.source, "shopify"),
            or(
              row.shopifyShopId
                ? and(
                    eq(entityExternalId.kind, "shopify_shop_id"),
                    eq(entityExternalId.externalId, row.shopifyShopId),
                  )
                : undefined,
              row.myshopifyDomain
                ? and(
                    eq(entityExternalId.kind, "shopify_domain"),
                    eq(entityExternalId.externalId, row.myshopifyDomain),
                  )
                : undefined,
            ),
          ),
        )
    : [];
  const owners = new Set(known.map((item) => item.id));
  if (owners.size > 1)
    throw new Error("Shop seller identifiers belong to different vendors.");
  let id = known[0]?.id;
  const domain = row.sellerDomain ?? row.myshopifyDomain;
  if (!id && (row.sellerName || domain)) {
    const website = domain ? "https://" + domain : null;
    const matches = await vendorIdentityMatches(db, {
      website,
      names: row.sellerName ? [row.sellerName] : [],
      ordinaryOnly: true,
    });
    if (matches.length > 1) return null;
    id =
      matches[0]?.id ??
      (row.source === "shopify" && row.sellerName
        ? await resolveImportVendor(
            db,
            { name: row.sellerName, website, sender: null, evidence: null },
            actor,
          )
        : undefined);
  }
  if (!id) return null;
  const missing = ids.filter(
    (item) =>
      !known.some(
        (held) => held.kind === item.kind && held.value === item.value,
      ),
  );
  if (row.source === "shopify" && missing.length) {
    await ensureExternalSources(db, ["shopify"]);
    await q.insert(entityExternalId).values(
      missing.map((item) => ({
        entityId: id!,
        entityKind: "vendor" as const,
        source: "shopify",
        kind: item.kind,
        externalId: item.value,
      })),
    );
    await recordChange(db, { kind: "source", categories: ["vendor"] });
  }
  return id;
}

async function emailPurchase(
  db: Database,
  row: MappedShopOrder["row"],
  vendorId: VendorId | null,
  member: LedgerPartyId,
) {
  const alias = row.orderStatusToken
    ? await purchaseForOrderAliases(db, [
        {
          source: "shopify",
          kind: "order_status_token",
          value: row.orderStatusToken,
        },
      ])
    : null;
  if (
    !alias &&
    (!vendorId ||
      !row.placedAt ||
      (row.total !== null && row.currency !== "USD"))
  )
    return null;
  const day = row.placedAt && householdLocalDate(row.placedAt);
  const matches = await getDb(db)
    .select({ id: purchase.id })
    .from(purchase)
    .leftJoin(vendorAccount, eq(vendorAccount.id, purchase.vendorAccountId))
    .where(
      and(
        notDeleted(purchase),
        sql`coalesce(${purchase.purchaserOverrideId},${vendorAccount.ledgerPartyId},${member}::uuid)=${member}::uuid`,
        alias
          ? sql`${purchase.id}=${alias}::uuid`
          : and(
              vendorId ? eq(purchase.vendorId, vendorId) : undefined,
              sql`${purchase.date} BETWEEN ${day}::date - 2 AND ${day}::date + 2`,
              row.total === null
                ? undefined
                : eq(purchase.statedTotal, row.total),
            ),
      ),
    )
    .limit(2);
  return matches.length === 1 ? matches[0]!.id : null;
}

async function legacyMailOrderId(
  db: Database,
  row: MappedShopOrder["row"],
  vendorId: VendorId,
  member: LedgerPartyId,
  aliases: NonNullable<MappedShopOrder["candidate"]>["orderAliases"],
) {
  if (!row.placedAt || row.total === null || row.currency !== "USD")
    return null;
  if (await purchaseForOrderAliases(db, aliases)) return null;
  const day = householdLocalDate(row.placedAt);
  const matches = await getDb(db)
    .select({ id: purchase.id, orderId: purchase.orderId })
    .from(purchase)
    .leftJoin(vendorAccount, eq(vendorAccount.id, purchase.vendorAccountId))
    .leftJoin(
      entityExternalId,
      and(
        notDeleted(entityExternalId),
        eq(entityExternalId.entityKind, "purchase"),
        eq(entityExternalId.entityId, purchase.id),
        eq(entityExternalId.source, "shopify"),
        eq(entityExternalId.kind, "platform_order_id"),
      ),
    )
    .where(
      and(
        notDeleted(purchase),
        eq(purchase.vendorId, vendorId),
        isNotNull(purchase.orderId),
        isNull(entityExternalId.id),
        eq(purchase.statedTotal, row.total),
        sql`coalesce(${purchase.purchaserOverrideId},${vendorAccount.ledgerPartyId},${member}::uuid)=${member}::uuid`,
        sql`${purchase.date} BETWEEN ${day}::date - 2 AND ${day}::date + 2`,
      ),
    )
    .limit(2);
  return matches.length === 1 ? matches[0]!.orderId : null;
}

export function intakeShopOrder(
  db: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  runId: RunId,
  mapped: MappedShopOrder,
) {
  if (actor.runId && actor.runId !== runId)
    throw new Error("The Shop sync Run differs from the calling Run.");
  return householdWrite(db, async (tx) => {
    const q = getDb(tx);
    const { row, candidate } = mapped;
    const [previous] = await q
      .select()
      .from(shopOrder)
      .where(
        and(
          notDeleted(shopOrder),
          eq(shopOrder.shopOrderId, row.shopOrderId),
          eq(shopOrder.ledgerPartyId, ledgerPartyId),
        ),
      );
    const vendorId = await orderVendor(tx, row, actor);
    const linkedPurchaseId =
      row.source === "email"
        ? await emailPurchase(tx, row, vendorId, ledgerPartyId)
        : (previous?.linkedPurchaseId ?? null);
    const values = {
      ...row,
      ledgerPartyId,
      vendorId,
      linkedPurchaseId,
      lastSyncedAt: new Date(),
    };
    const saved = previous
      ? (
          await q
            .update(shopOrder)
            .set(values)
            .where(eq(shopOrder.id, previous.id))
            .returning()
        )[0]!
      : await insertWithShortcode(tx, "shopOrder", values);
    let shipmentPurchaseId = saved.linkedPurchaseId;
    const checksum = row.financialChecksum;
    if (candidate && checksum && vendorId) {
      if (
        previous?.financialChecksum === checksum &&
        previous.linkedPurchaseId
      ) {
        await retainOrderAliases(
          tx,
          previous.linkedPurchaseId,
          candidate.orderAliases,
        );
      } else {
        const [seller] = await q
          .select({ shortcode: vendor.shortcode })
          .from(vendor)
          .where(and(notDeleted(vendor), eq(vendor.id, vendorId)));
        if (!seller) throw new Error("Shop seller is no longer available.");
        const matchedOrderId =
          candidate.orderId ??
          (await legacyMailOrderId(
            tx,
            row,
            vendorId,
            ledgerPartyId,
            candidate.orderAliases,
          ));
        const effectiveCandidate = matchedOrderId
          ? { ...candidate, orderId: matchedOrderId }
          : candidate;
        const id = saved.shortcode;
        const code = await bookConnectedOrder(tx, actor, runId, {
          stableOrderId: id,
          itemOperationId: id + ":" + checksum,
          vendorId: parseShortcodeFor("vendor", seller.shortcode),
          source: {
            kind: "shop_order",
            externalKey: row.shopOrderId,
            checksum,
          },
          evidenceChecksum: checksum,
          extraction: { status: "ready", candidate: effectiveCandidate },
          extractionRevision: "shop@1",
          lineIds: effectiveCandidate.lines.map((_, i) => id + ":" + i),
          primaryDocumentImageId: null,
          screenshotImageId: null,
        });
        if (code) {
          shipmentPurchaseId = await resolveOrThrow(tx, "purchase", code);
          await q
            .update(shopOrder)
            .set({
              linkedPurchaseId: shipmentPurchaseId,
            })
            .where(eq(shopOrder.id, saved.id));
        }
      }
    }
    const captures = shopShipmentCaptures(
      row.rawPayload,
      values.lastSyncedAt,
      parseShortcodeFor("shopOrder", saved.shortcode),
    );
    if (captures.length) {
      const [linked] = shipmentPurchaseId
        ? await q
            .select({ code: purchase.shortcode })
            .from(purchase)
            .where(eq(purchase.id, shipmentPurchaseId))
        : [];
      const purchaseId = linked
        ? parseShortcodeFor("purchase", linked.code)
        : null;
      for (const capture of captures)
        await recordShipmentEvidence(
          tx,
          { ...capture, purchaseId },
          actorInRun(actor, runId),
        );
    }
    await recordChange(tx, { kind: "source", categories: ["shopOrder"] });
    return { purchaseId: shipmentPurchaseId };
  });
}
