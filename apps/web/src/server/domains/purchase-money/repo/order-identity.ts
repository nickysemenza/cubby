import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import { and, asc, between, eq, sql, type SQLWrapper } from "drizzle-orm";

import { plainDateDaysBetween, shiftPlainDate } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import type { evidenceBinding } from "~/server/db/kernel-schema";
import { expense, purchase, vendorAccount } from "~/server/db/schema";
import {
  normalizeOrderKey,
  ORDER_ID_REUSE_DAYS,
  RECEIPT_DAYS,
  resolvePurchaseOwner,
  type PurchaseOwnerRequest,
} from "~/server/domains/purchase-money/policy/order-identity";
import {
  orderEventKey,
  reviewedOrderPurchaseField,
} from "~/server/domains/purchase-money/policy/payment-keys";
import { normalizedOrderIdSql } from "~/server/domains/purchase-money/repo/order-identity-sql";
import {
  orderObservationKeysLikeSql,
  orderObservationNamesKeySql,
} from "~/server/domains/purchase-money/repo/order-observation-keys";
import type { Input } from "~/server/domains/purchase-money/repo/purchase-event-input";
import {
  effectiveBindings,
  type Binding,
  type Pure,
} from "~/server/kernel/declare";
export {
  canonicalOrderId,
  normalizeOrderKey,
} from "~/server/domains/purchase-money/policy/order-identity";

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

/** Commit callers run under the household money gate. Prepare reads the same proof. */
export async function purchaseOwnerFor(
  db: Database | DrizzleTransaction,
  request: PurchaseOwnerRequest,
) {
  const query = unwrapDb(db);
  const orderId = request.orderId;
  const owners = orderId
    ? vendorOrderOwners(
        await findVendorOrderOwner(db, { vendorId: request.vendorId, orderId }),
      )
    : [];
  const explicit =
    request.explicit && !owners.some((row) => row.id === request.explicit)
      ? (
          await query
            .select()
            .from(purchase)
            .where(
              and(
                eq(purchase.id, parseEntityId("purchase", request.explicit)),
                notDeleted(purchase),
              ),
            )
            .limit(1)
        )[0]
      : undefined;
  const purchases = explicit ? [...owners, explicit] : owners;
  const target =
    purchases.find((row) => row.id === request.explicit) ?? owners[0];
  const account =
    request.partyId && target?.vendorAccountId && !target.purchaserOverrideId
      ? (
          await query
            .select({ party: vendorAccount.ledgerPartyId })
            .from(vendorAccount)
            .where(
              and(
                eq(vendorAccount.id, target.vendorAccountId),
                notDeleted(vendorAccount),
              ),
            )
            .limit(1)
        )[0]
      : undefined;
  const competing = owners.filter((row) => row.id !== request.explicit);
  const lined =
    request.explicit && owners.length > 1
      ? await query
          .select({ purchaseId: expense.purchaseId })
          .from(expense)
          .where(
            and(
              sql`${expense.purchaseId} = ANY(${uuidArrayParam(competing.map((row) => row.id))})`,
              notDeleted(expense),
            ),
          )
      : [];
  const idless =
    !orderId &&
    request.date &&
    request.amountMinor != null &&
    request.explicit == null
      ? await query
          .select({ shortcode: purchase.shortcode })
          .from(purchase)
          .where(
            and(
              eq(purchase.vendorId, request.vendorId),
              notDeleted(purchase),
              between(
                purchase.date,
                shiftPlainDate(request.date, -RECEIPT_DAYS),
                shiftPlainDate(request.date, RECEIPT_DAYS),
              ),
              sql`coalesce(${purchase.statedTotal}, (
            SELECT sum(${expense.cost}) FROM ${expense}
            WHERE ${expense.purchaseId} = ${purchase.id} AND ${notDeleted(expense)}
          )) = ${request.amountMinor}`,
            ),
          )
          .orderBy(asc(purchase.shortcode))
      : [];
  return resolvePurchaseOwner(request, {
    purchases,
    idless: idless.map((row) => row.shortcode),
    partyOf: (row) => row.purchaserOverrideId ?? account?.party,
    hasLiveExpense: (row) => lined.some((line) => line.purchaseId === row.id),
  });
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
      cause: "orderIdentity.which-occurrence-printed-order-number-identifies",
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
  // includes-merged-record-key -- vendor merge retires every RecordKey under the old vendor prefix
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
      SELECT key FROM ${orderObservationKeysLikeSql(prefixes)} observed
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
         OR ${orderObservationNamesKeySql(sql`r.tuple_key`)}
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
    SELECT cubby_move_order_scope_keys(jsonb_agg(to_jsonb(mapping)))
    FROM mapping HAVING count(*) > 0
  `);
}
