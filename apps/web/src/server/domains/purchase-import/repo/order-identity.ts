import type { VendorId } from "@cubby/schemas/identifiers";
import { and, asc, eq, sql, type SQLWrapper } from "drizzle-orm";

import { plainDateDaysBetween } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import type { evidenceBinding } from "~/server/db/kernel-schema";
import { expense, purchase } from "~/server/db/schema";
import type { Input } from "~/server/domains/financial-transaction/repo/purchase-event-input";
import {
  normalizeOrderKey,
  ORDER_ID_REUSE_DAYS,
} from "~/server/domains/purchase-import/policy/order-identity";
import {
  orderEventKey,
  reviewedOrderPurchaseField,
} from "~/server/domains/purchase-import/policy/payment-keys";
import { normalizedOrderIdSql } from "~/server/domains/purchase-import/repo/order-identity-sql";
import {
  effectiveBindings,
  type Binding,
  type Pure,
} from "~/server/kernel/api";
export {
  canonicalOrderId,
  normalizeOrderKey,
} from "~/server/domains/purchase-import/policy/order-identity";

/** Stored order ids matching any of `orderIds` after `normalizeOrderKey`. */
export const vendorOrderIdsSql = (
  column: SQLWrapper,
  orderIds: readonly string[],
) => {
  const keys = orderIds.map(normalizeOrderKey).filter(Boolean);
  return sql<boolean>`${column} IS NOT NULL
    AND md5(${normalizedOrderIdSql(column)}) = ANY(ARRAY(SELECT md5(k) FROM unnest(${textArrayParam(keys)}) AS keys(k)))
    AND ${normalizedOrderIdSql(column)} = ANY(${textArrayParam(keys)})`;
};

export type VendorOrderOwner =
  | { kind: "none" }
  | { kind: "one"; purchase: typeof purchase.$inferSelect }
  | { kind: "ambiguous"; purchases: (typeof purchase.$inferSelect)[] };

/**
 * The live Purchases of one Vendor that own an order id, compared as
 * `normalizeOrderKey` compares it, so case, label and whitespace variants and
 * stored duplicates are all found. Callers refuse `ambiguous` (ADR 0012);
 * none picks an arbitrary first match.
 */
export async function findVendorOrderOwner(
  db: Database | DrizzleTransaction,
  input: { vendorId: VendorId; orderId: string },
  options: { lock?: "update" | "share" } = {},
): Promise<VendorOrderOwner> {
  const query = unwrapDb(db)
    .select()
    .from(purchase)
    .where(
      and(
        eq(purchase.vendorId, input.vendorId),
        vendorOrderIdsSql(purchase.orderId, [input.orderId]),
        notDeleted(purchase),
      ),
    )
    .orderBy(asc(purchase.id));
  const purchases = await (options.lock ? query.for(options.lock) : query);
  const [first, ...rest] = purchases;
  if (!first) return { kind: "none" };
  return rest.length
    ? { kind: "ambiguous", purchases }
    : { kind: "one", purchase: first };
}

export const vendorOrderOwners = (owner: VendorOrderOwner) =>
  owner.kind === "none"
    ? []
    : owner.kind === "one"
      ? [owner.purchase]
      : owner.purchases;

/**
 * The writer's target for an order id. Several owners resolve only to the
 * reviewed `targetPurchaseId`, and only while no other owner holds lines;
 * prepare and commit share this refusal.
 */
export async function reviewedVendorOrderOwner(
  db: Database | DrizzleTransaction,
  input: { vendorId: VendorId; orderId: string | null },
  targetPurchaseId: string | null | undefined,
) {
  if (!input.orderId) return undefined;
  const owner = await findVendorOrderOwner(db, {
    vendorId: input.vendorId,
    orderId: input.orderId,
  });
  if (owner.kind !== "ambiguous") return vendorOrderOwners(owner)[0];
  const reviewed = owner.purchases.find((row) => row.id === targetPurchaseId);
  if (reviewed) {
    const others = owner.purchases.flatMap((row) =>
      row.id === reviewed.id ? [] : [row.id],
    );
    const [lined] = await unwrapDb(db)
      .select({ id: expense.id })
      .from(expense)
      .where(
        and(
          sql`${expense.purchaseId} = ANY(${uuidArrayParam(others)})`,
          notDeleted(expense),
        ),
      )
      .limit(1);
    if (!lined) return reviewed;
  }
  throw new Error(
    "Several Purchases of this Vendor carry this order ID. Choose a reviewed Purchase or review a source-order merge.",
  );
}

export function orderBindingScope(binding: Binding | undefined) {
  return binding?.basis === "baseline" && binding.scope.kind === "purchaseEvent"
    ? binding.scope.key
    : binding?.eventKey;
}

/** One settlement destination per capture, using kernel binding precedence. */
export function orderSettlementRoutes(
  orders: readonly (Parameters<typeof orderEventKey>[0] & { id: string })[],
  bindings: readonly (typeof evidenceBinding.$inferSelect)[],
) {
  const owners = new Map(
    effectiveBindings(
      bindings.map((row) => ({
        fact: { kind: row.factKind, id: row.factId },
        basis: row.basis,
        eventKey: row.eventKey,
        scope: { kind: row.scopeKind, key: row.scopeKey },
      })),
    ).map((binding) => [binding.fact.id, orderBindingScope(binding)]),
  );
  return new Map(
    orders.map((order) => [
      order.id,
      owners.get(order.id) ?? orderEventKey(order),
    ]),
  );
}

/** When a printed ID names competing occurrences, an answer addresses one capture. */
export function resolveOrderOccurrence(
  input: Input,
  c: Pure,
  heads: readonly Input["orders"][number][],
  ownerOf: (id: string) => string | undefined,
  existingPurchaseIds: () => readonly (string | null)[],
) {
  if (!input.key.startsWith("order:vendor:")) return false;
  const peers = heads.filter(
    (row) => !row.cancelled && orderEventKey(row.observation) === input.key,
  );
  const owners = new Set(
    peers.flatMap(({ purchaseOwner }) => purchaseOwner?.id ?? []),
  );
  let visited = false;
  for (const row of peers) {
    const subject = `orderObservation:${row.observation.id}`;
    const reviewed = c.decision(
      "assignment",
      subject,
      reviewedOrderPurchaseField,
    );
    const choice = reviewed ?? c.decision("assignment", subject, "purchaseId");
    const current = ownerOf(row.observation.id);
    if (current && reviewed?.kind !== "set") continue;
    const conflicting = peers.some(
      (peer) =>
        peer.observation.ledgerPartyId !== row.observation.ledgerPartyId ||
        (!!peer.date &&
          !!row.date &&
          Math.abs(plainDateDaysBetween(peer.date, row.date)) >
            ORDER_ID_REUSE_DAYS),
    );
    if (!conflicting && owners.size < 2 && reviewed?.kind !== "set") continue;
    const targets = new Map(
      peers.flatMap((peer) =>
        peer.purchaseOwner &&
        peer.observation.ledgerPartyId === row.observation.ledgerPartyId
          ? [[peer.purchaseOwner.id, peer.purchaseOwner] as const]
          : [],
      ),
    );
    for (const id of reviewed?.kind === "set" ? existingPurchaseIds() : []) {
      if (
        id &&
        input.purchases.some(
          (purchase) =>
            purchase.id === id &&
            !purchase.deletedAt &&
            purchase.vendorId === row.observation.vendorId &&
            normalizeOrderKey(purchase.orderId ?? "") ===
              normalizeOrderKey(
                row.observation.extraction.candidate?.orderId ?? "",
              ),
        )
      )
        targets.set(id, { id, scope: input.key });
    }
    const chosen =
      typeof choice?.value === "string" ? targets.get(choice.value) : undefined;
    const scope =
      choice?.kind === "none"
        ? `order:occurrence:${row.observation.id}`
        : chosen?.scope;
    if (scope) {
      if (scope === current) continue;
      visited = true;
      c.bind(
        { kind: "orderObservation", id: row.observation.id },
        scope,
        "decision",
      );
      if (scope !== input.key) c.emit({ kind: "purchaseEvent", key: scope });
      continue;
    }
    if (current) continue;
    visited = true;
    c.gap.choose("which occurrence the printed order number identifies", {
      holdKind: "duplicate",
      actions: [
        ...[...targets.keys()].map((id) => ({
          channel: "assignment" as const,
          kind: "set" as const,
          subject,
          field: "purchaseId",
          value: id,
          label: `Use ${input.purchases.find((purchase) => purchase.id === id)?.shortcode ?? "recorded Purchase"}`,
        })),
        {
          channel: "assignment",
          kind: "none",
          subject,
          field: "purchaseId",
          label: "Record a separate order",
        },
      ],
    });
  }
  return visited;
}

/** The Vendor merge has already resolved every shared booking before moving keys. */
export async function rekeyMergedVendorOrders(
  tx: DrizzleTransaction,
  survivor: string,
  retired: readonly string[],
) {
  if (!retired.length) return;
  const prefixes = retired.map((id) => `order:vendor:${id}:%`);
  const survivingPrefix = `order:vendor:${survivor}:`;
  await tx.execute(sql`
    WITH retired_keys(old_key) AS (
      SELECT "scopeKey" FROM "ScopeState" WHERE "scopeKind" = 'purchaseEvent'
        AND "scopeKey" LIKE ANY (${textArrayParam(prefixes)})
      UNION
      SELECT "scopeKey" FROM "ScopeDirty" WHERE "scopeKind" = 'purchaseEvent'
        AND "scopeKey" LIKE ANY (${textArrayParam(prefixes)})
      UNION
      SELECT "scopeKey" FROM "RecordKey" WHERE "scopeKind" = 'purchaseEvent'
        AND "scopeKey" LIKE ANY (${textArrayParam(prefixes)})
      UNION
      SELECT key FROM "FactKey" WHERE "factKind" = 'orderObservation'
        AND key LIKE ANY (${textArrayParam(prefixes)})
      UNION
      SELECT substr(subject, length('purchaseEvent:') + 1) FROM "Decision"
      WHERE subject LIKE ANY (${textArrayParam(prefixes.map((prefix) => `purchaseEvent:${prefix}`))})
    ), requested AS MATERIALIZED (
      SELECT old_key, ${survivingPrefix} || substr(old_key, length(${survivingPrefix}) + 1) AS tuple_key
      FROM retired_keys
    ), present AS (
      SELECT DISTINCT tuple_key FROM requested r
      WHERE EXISTS (SELECT 1 FROM "ScopeState" s WHERE s."scopeKind" = 'purchaseEvent' AND s."scopeKey" = r.tuple_key)
         OR EXISTS (SELECT 1 FROM "ScopeDirty" d WHERE d."scopeKind" = 'purchaseEvent' AND d."scopeKey" = r.tuple_key)
         OR EXISTS (SELECT 1 FROM "FactKey" f WHERE f.key = r.tuple_key AND f."factKind" = 'orderObservation')
    ), roster AS (
      SELECT old_key, tuple_key FROM requested UNION ALL
      SELECT tuple_key, tuple_key FROM present
    ), mapping AS (
      SELECT old_key, tuple_key, 'keyed' AS mapping_class,
        CASE WHEN count(*) OVER (PARTITION BY tuple_key) > 1
          THEN 'order:occurrence:' || encode(sha256(convert_to(old_key, 'UTF8')), 'hex')
          ELSE tuple_key END AS new_key
      FROM roster
    )
    SELECT cubby_move_order_scope_keys(jsonb_agg(to_jsonb(mapping)), false)
    FROM mapping HAVING count(*) > 0
  `);
}
