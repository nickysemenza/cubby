import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type PurchaseShortcode,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import {
  normalizeOrderKey,
  vendorOrderIdsSql,
} from "~/domains/purchase-money/server/repo/order-identity";
import { browserHoldSql } from "~/domains/purchase-money/server/repo/order-observation-keys";
import type { Database } from "~/server/db";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { purchase } from "~/server/generated/entity-table-definitions.gen";

import type { CaptureMember } from "./grants";
import { memberOwnsPurchase } from "./purchase-scope";
import {
  orderStatusOf,
  readPurchaseStates,
  type PurchaseState,
} from "./purchase-state";

/** `order:<NORMALIZED>`, or null for an empty order number. */
export function orderMemoryKey(orderId: string): string | null {
  const key = normalizeOrderKey(orderId);
  return key ? `order:${key}` : null;
}

export type KnownPurchase = {
  id: string;
  shortcode: PurchaseShortcode;
  orderId: string | null;
  label: string | null;
  date: string | null;
  total: bigint | null;
  vendorId: string;
  state: PurchaseState;
};

/**
 * The member's own live Purchases at these Vendors (a Vendor and its sibling
 * retailers) for each order number, matched as `normalizeOrderKey` compares
 * them. Keyed by normalized order key; several Purchases for one key are all
 * returned so callers refuse the ambiguity instead of picking one.
 */
export async function findMemberPurchasesByOrder(
  db: Database,
  member: CaptureMember,
  vendorIds: readonly VendorId[],
  orderIds: readonly string[],
  purpose: "detail" | "history" = "detail",
): Promise<Map<string, KnownPurchase[]>> {
  const keys = [...new Set(orderIds.map(normalizeOrderKey).filter(Boolean))];
  if (!keys.length || !vendorIds.length) return new Map();
  const rows = await repositoryQueries(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      orderId: purchase.orderId,
      label: purchase.displayLabel,
      date: purchase.date,
      total: purchase.statedTotal,
      vendorId: purchase.vendorId,
    })
    .from(purchase)
    .where(
      and(
        inArray(purchase.vendorId, [...vendorIds]),
        vendorOrderIdsSql(purchase.orderId, keys),
        isNull(purchase.deletedAt),
        memberOwnsPurchase(member),
      ),
    )
    .limit(keys.length * 4 + 10);
  const states = await readPurchaseStates(
    db,
    rows.map((row) => row.id),
    purpose === "detail" ? member : undefined,
  );
  const out = new Map<string, KnownPurchase[]>();
  for (const row of rows) {
    if (!row.orderId) continue;
    const key = normalizeOrderKey(row.orderId);
    out.set(key, [
      ...(out.get(key) ?? []),
      {
        id: row.id,
        shortcode: parseShortcodeFor("purchase", row.shortcode),
        orderId: row.orderId,
        label: row.label ?? null,
        date: row.date ?? null,
        total: row.total,
        vendorId: row.vendorId,
        state: states.get(row.id)!,
      },
    ]);
  }
  return out;
}

/** One member-owned live Purchase by id, with its state, or null. */
export async function readMemberPurchase(
  db: Database,
  member: CaptureMember,
  purchaseId: string,
): Promise<KnownPurchase | null> {
  const [row] = await repositoryQueries(db)
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      orderId: purchase.orderId,
      label: purchase.displayLabel,
      date: purchase.date,
      total: purchase.statedTotal,
      vendorId: purchase.vendorId,
    })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", purchaseId)),
        isNull(purchase.deletedAt),
        memberOwnsPurchase(member),
      ),
    )
    .limit(1);
  if (!row) return null;
  const state = (await readPurchaseStates(db, [row.id], member)).get(row.id)!;
  return {
    id: row.id,
    shortcode: parseShortcodeFor("purchase", row.shortcode),
    orderId: row.orderId,
    label: row.label ?? null,
    date: row.date ?? null,
    total: row.total,
    vendorId: row.vendorId,
    state,
  };
}

/** The member-owned live Purchase with this shortcode, or null. */
export async function readMemberPurchaseByShortcode(
  db: Database,
  member: CaptureMember,
  shortcode: string,
): Promise<KnownPurchase | null> {
  const [row] = await repositoryQueries(db)
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(
        eq(purchase.shortcode, shortcode),
        isNull(purchase.deletedAt),
        memberOwnsPurchase(member),
      ),
    )
    .limit(1);
  return row ? readMemberPurchase(db, member, row.id) : null;
}

const MAX_HELD = 500;

/**
 * Normalized order keys of the member's unreleased Browser Companion holds
 * at these Vendors: a held receipt has no Purchase yet, so it is found by
 * its order key.
 */
export async function heldOrderKeys(
  db: Database,
  member: CaptureMember,
  vendorIds: readonly VendorId[],
): Promise<Set<string>> {
  if (!vendorIds.length) return new Set();
  const rows = await repositoryQueries(db)
    .select({ orderKey: sourceOrderObservation.orderKey })
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
        inArray(sourceOrderObservation.vendorId, [...vendorIds]),
        browserHoldSql(),
      ),
    )
    .orderBy(desc(sourceOrderObservation.createdAt))
    .limit(MAX_HELD);
  return new Set(
    rows.flatMap((row) => {
      const marker = row.orderKey.indexOf("/order/");
      if (marker < 0) return [];
      const key = normalizeOrderKey(row.orderKey.slice(marker + 7));
      return key ? [key] : [];
    }),
  );
}

/**
 * Order numbers the member's mail or other imports already observed at these
 * Vendors without a Purchase yet: an observed order is not missing, it is
 * unitemized until a Purchase with lines exists.
 */
export async function observedOrderKeys(
  db: Database,
  member: CaptureMember,
  vendorIds: readonly VendorId[],
  orderIds: readonly string[],
): Promise<Set<string>> {
  const keys = [...new Set(orderIds.map(normalizeOrderKey).filter(Boolean))];
  if (!keys.length || !vendorIds.length) return new Set();
  const suffix = sql`substring(${sourceOrderObservation.orderKey} from position('/order/' in ${sourceOrderObservation.orderKey}) + 7)`;
  const rows = await repositoryQueries(db)
    .select({ orderKey: sourceOrderObservation.orderKey })
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.ledgerPartyId, member.ledgerPartyId),
        inArray(sourceOrderObservation.vendorId, [...vendorIds]),
        sql`position('/order/' in ${sourceOrderObservation.orderKey}) > 0`,
        vendorOrderIdsSql(suffix, keys),
      ),
    )
    .limit(keys.length * 4 + 10);
  return new Set(
    rows.map((row) =>
      normalizeOrderKey(
        row.orderKey.slice(row.orderKey.indexOf("/order/") + 7),
      ),
    ),
  );
}

export type OrderLocatorRow = typeof browserOrderLocator.$inferSelect;

/** The member's verified locators at these Vendors for a detail URL. */
export async function locatorsByUrl(
  db: Database,
  member: CaptureMember,
  vendorIds: readonly VendorId[],
  urls: readonly string[],
): Promise<OrderLocatorRow[]> {
  const verified = [
    ...new Set(
      urls.map(verifiedPageUrl).filter((url): url is string => url !== null),
    ),
  ];
  if (!verified.length || !vendorIds.length) return [];
  return repositoryQueries(db)
    .select()
    .from(browserOrderLocator)
    .where(
      and(
        eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
        inArray(browserOrderLocator.vendorId, [...vendorIds]),
        inArray(browserOrderLocator.detailUrl, verified),
        isNotNull(browserOrderLocator.verifiedAt),
      ),
    )
    .limit(5);
}

/** The member's memory rows at these Vendors for these keys. */
export async function locatorsByKey(
  db: Database,
  member: CaptureMember,
  vendorIds: readonly VendorId[],
  orderKeys: readonly string[],
): Promise<OrderLocatorRow[]> {
  if (!orderKeys.length || !vendorIds.length) return [];
  return repositoryQueries(db)
    .select()
    .from(browserOrderLocator)
    .where(
      and(
        eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
        inArray(browserOrderLocator.vendorId, [...vendorIds]),
        inArray(browserOrderLocator.orderKey, [...orderKeys]),
      ),
    );
}

/**
 * Remember what the browser verified about one order: its detail URL (only a
 * verified HTTPS page; signed, tokenized, redirect and tracking links are
 * dropped), the Purchase it converged on, and the receipt fingerprint. An
 * existing detail URL or Purchase is never cleared by a later, emptier read.
 */
export async function recordOrderMemory(
  db: Database,
  member: CaptureMember,
  input: {
    vendorId: VendorId;
    orderKey: string;
    orderId: string | null;
    purchaseId: string | null;
    detailUrl: string | null;
    fingerprint: string | null;
  },
): Promise<void> {
  const now = new Date();
  const detailUrl = input.detailUrl ? verifiedPageUrl(input.detailUrl) : null;
  await repositoryQueries(db)
    .insert(browserOrderLocator)
    .values({
      ledgerPartyId: member.ledgerPartyId,
      vendorId: input.vendorId,
      orderKey: input.orderKey,
      orderId: input.orderId,
      purchaseId: input.purchaseId
        ? parseEntityId("purchase", input.purchaseId)
        : null,
      detailUrl,
      verifiedAt: detailUrl ? now : null,
      receiptFingerprint: input.fingerprint,
      fingerprintedAt: input.fingerprint ? now : null,
    })
    .onConflictDoUpdate({
      target: [
        browserOrderLocator.ledgerPartyId,
        browserOrderLocator.vendorId,
        browserOrderLocator.orderKey,
      ],
      set: {
        orderId: sql`coalesce(excluded."orderId", ${browserOrderLocator.orderId})`,
        purchaseId: sql`coalesce(excluded."purchaseId", ${browserOrderLocator.purchaseId})`,
        detailUrl: sql`coalesce(excluded."detailUrl", ${browserOrderLocator.detailUrl})`,
        verifiedAt: sql`coalesce(excluded."verifiedAt", ${browserOrderLocator.verifiedAt})`,
        receiptFingerprint: sql`coalesce(excluded."receiptFingerprint", ${browserOrderLocator.receiptFingerprint})`,
        fingerprintedAt: sql`coalesce(excluded."fingerprintedAt", ${browserOrderLocator.fingerprintedAt})`,
        updatedAt: now,
      },
    });
}

// Check again under the action savepoint. A saved number is evidence
// only while the same member, vendor and purchase still own that locator.
export async function automaticOrderSource(
  db: Database,
  member: CaptureMember,
  input: {
    vendorId: VendorId;
    purchaseId: PurchaseId;
    orderId: string;
    destination: string | undefined;
    requireSavedNumber: boolean;
    lock: boolean;
  },
) {
  const key = orderMemoryKey(input.orderId);
  if (!key) return { source: null };
  const query = repositoryQueries(db)
    .select({
      purchaseId: browserOrderLocator.purchaseId,
      orderId: browserOrderLocator.orderId,
      detailUrl: browserOrderLocator.detailUrl,
      verifiedAt: browserOrderLocator.verifiedAt,
    })
    .from(browserOrderLocator)
    .where(
      and(
        eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
        eq(browserOrderLocator.vendorId, input.vendorId),
        eq(browserOrderLocator.orderKey, key),
      ),
    )
    .limit(1);
  const [row] = await (input.lock ? query.for("no key update") : query);
  if (row?.purchaseId && row.purchaseId !== input.purchaseId)
    return { source: null, row };
  if (row?.orderId && orderMemoryKey(row.orderId) !== key)
    return { source: null, row };
  if (
    input.requireSavedNumber &&
    (!row?.verifiedAt ||
      !row.orderId ||
      row.purchaseId !== input.purchaseId ||
      !row.detailUrl)
  )
    return { source: null, row };
  const raw = input.destination ?? row?.detailUrl;
  const source = raw ? verifiedPageUrl(raw) : null;
  const isOther = row?.detailUrl && row.detailUrl !== source;
  return { source: isOther ? null : source, row };
}

export type OrderLocatorUpsertResult =
  | { written: false }
  | {
      written: true;
      before: {
        existed: boolean;
        detailUrl: string | null;
        verifiedAt: string | null;
        purchaseId: string | null;
        orderId: string | null;
      };
      after: {
        detailUrl: string | null;
        verifiedAt: string | null;
        purchaseId: string | null;
        orderId: string | null;
      };
    };

/**
 * Atomically inserts or locks-and-updates a `BrowserOrderLocator` row for
 * purchase repair, returning exact pre- and post-write snapshots under lock so
 * Undo never clears concurrently inserted URLs or leaks `purchaseId`/`orderId`.
 */
export async function upsertOrderLocatorForRepair(
  db: Database,
  member: CaptureMember,
  input: {
    vendorId: VendorId;
    orderKey: string;
    orderId: string | null;
    purchaseId: string | null;
    detailUrl: string;
    requireMatchingLocator: boolean;
  },
): Promise<OrderLocatorUpsertResult> {
  const detailUrl = verifiedPageUrl(input.detailUrl);
  if (!detailUrl) return { written: false };
  const purchaseEntityId = input.purchaseId
    ? parseEntityId("purchase", input.purchaseId)
    : null;
  const q = repositoryQueries(db);
  const where = and(
    eq(browserOrderLocator.ledgerPartyId, member.ledgerPartyId),
    eq(browserOrderLocator.vendorId, input.vendorId),
    eq(browserOrderLocator.orderKey, input.orderKey),
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const now = new Date();
    const [inserted] = await q
      .insert(browserOrderLocator)
      .values({
        ledgerPartyId: member.ledgerPartyId,
        vendorId: input.vendorId,
        orderKey: input.orderKey,
        orderId: input.orderId,
        purchaseId: purchaseEntityId,
        detailUrl,
        verifiedAt: now,
        receiptFingerprint: null,
        fingerprintedAt: null,
      })
      .onConflictDoNothing({
        target: [
          browserOrderLocator.ledgerPartyId,
          browserOrderLocator.vendorId,
          browserOrderLocator.orderKey,
        ],
      })
      .returning({
        id: browserOrderLocator.id,
        verifiedAt: browserOrderLocator.verifiedAt,
      });
    if (inserted) {
      return {
        written: true,
        before: {
          existed: false,
          detailUrl: null,
          verifiedAt: null,
          purchaseId: null,
          orderId: null,
        },
        after: {
          detailUrl,
          verifiedAt: inserted.verifiedAt?.toISOString() ?? now.toISOString(),
          purchaseId: purchaseEntityId,
          orderId: input.orderId,
        },
      };
    }
    const [cur] = await q
      .select({
        detailUrl: browserOrderLocator.detailUrl,
        verifiedAt: browserOrderLocator.verifiedAt,
        purchaseId: browserOrderLocator.purchaseId,
        orderId: browserOrderLocator.orderId,
      })
      .from(browserOrderLocator)
      .where(where)
      .for("no key update")
      .limit(1);
    if (!cur) continue;
    if (
      input.requireMatchingLocator &&
      ((cur.purchaseId && cur.purchaseId !== purchaseEntityId) ||
        (cur.detailUrl && cur.detailUrl !== detailUrl))
    ) {
      return { written: false };
    }
    const nextOrderId = input.orderId ?? cur.orderId;
    const nextPurchaseId = purchaseEntityId ?? cur.purchaseId;
    const [updated] = await q
      .update(browserOrderLocator)
      .set({
        orderId: nextOrderId,
        purchaseId: nextPurchaseId,
        detailUrl,
        verifiedAt: now,
        updatedAt: now,
      })
      .where(where)
      .returning({ verifiedAt: browserOrderLocator.verifiedAt });
    return {
      written: true,
      before: {
        existed: true,
        detailUrl: cur.detailUrl,
        verifiedAt: cur.verifiedAt?.toISOString() ?? null,
        purchaseId: cur.purchaseId,
        orderId: cur.orderId,
      },
      after: {
        detailUrl,
        verifiedAt: updated?.verifiedAt?.toISOString() ?? now.toISOString(),
        purchaseId: nextPurchaseId,
        orderId: nextOrderId,
      },
    };
  }
  return { written: false };
}

/** The order status of a known order key: Purchase first, then hold, then mail. */
export function classifyOrder(input: {
  purchases: readonly KnownPurchase[];
  held: boolean;
  observed: boolean;
}): ReturnType<typeof orderStatusOf> | "ambiguous" {
  if (input.purchases.length > 1) return "ambiguous";
  const [only] = input.purchases;
  if (only) return orderStatusOf(only.state);
  if (input.held) return "held";
  return input.observed ? "unitemized" : "missing";
}
