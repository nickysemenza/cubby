import { parseEntityId, type VendorId } from "@cubby/schemas/identifiers";
import {
  and,
  asc,
  between,
  eq,
  inArray,
  sql,
  type SQLWrapper,
} from "drizzle-orm";

import {
  normalizeOrderKey,
  RECEIPT_DAYS,
  resolvePurchaseOwner,
  withoutStoreName,
  type PurchaseOwnerRequest,
} from "~/domains/purchase-money/server/policy/order-identity";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import {
  orderObservationKeysLikeSql,
  orderObservationNamesKeySql,
} from "~/domains/purchase-money/server/repo/order-observation-keys";
import { shiftPlainDate } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { withDecisionScopeRekey } from "~/server/db/owned-columns";
import {
  expense,
  purchase,
  run,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";

export {
  canonicalOrderId,
  normalizeOrderKey,
} from "~/domains/purchase-money/server/policy/order-identity";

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

/** Observations whose `sourceOrderKey` names any of `orderIds`, at any Vendor. */
export const observedOrderIdsSql = (orderIds: readonly string[]) => {
  const { orderKey } = sourceOrderObservation;
  const at = sql`position('/order/' in ${orderKey})`;
  return sql<boolean>`(${at} > 0 AND ${vendorOrderIdsSql(sql`substring(${orderKey} from ${at} + 7)`, orderIds)})`;
};

/**
 * The keys of these order numbers, each as this Vendor's one order has it when
 * the two differ only by the store's own name. `beside`: more held numbers.
 */
export async function heldOrderKeys(
  db: Database | DrizzleTransaction,
  vendorId: VendorId,
  orderIds: readonly string[],
  beside: readonly string[] = [],
) {
  if (!orderIds.length) return [];
  const ends = orderIds.map((id) => id.trim().slice(-5));
  const { rows } = await unwrapDb(db).execute<{ store: string; held: string }>(
    sql`SELECT v.name AS store, coalesce(p."orderId", '') AS held FROM "Vendor" v
      LEFT JOIN "Purchase" p ON p."vendorId" = v.id AND ${notDeleted("p")}
        AND right(p."orderId", 5) = ANY(${textArrayParam(ends)})
      WHERE v.id = ${vendorId}`,
  );
  const bare = (id: string) => withoutStoreName(id, rows[0]?.store ?? "");
  const held = [...beside, ...rows.map((row) => row.held)];
  const keys = orderIds.map((id) => {
    const forms = held.filter((form) => bare(form) === bare(id));
    const [form = id, ...others] = new Set(forms.map(normalizeOrderKey));
    return normalizeOrderKey(others.length ? id : form);
  });
  return [...new Set(keys)];
}

type VendorOrderOwner =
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
  const purchases = options.lock ? await query.for(options.lock) : await query;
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

/** Commit callers run under the household money lock. Prepare reads the same proof. */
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
              AND NOT ${expense.future}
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

const ORDER_KEY_REKEY_PREFIXES = [
  "",
  "purchaseEvent:",
  "decision:",
  "decision:purchaseEvent:",
  "scope-decision:purchaseEvent:",
  "drift:purchaseEvent:",
  "decision:drift:purchaseEvent:",
  "owned:purchaseEvent:",
  "binding:event:",
  "baseline:empty:purchaseEvent:",
  "binding:event:baseline:empty:purchaseEvent:",
] as const;

type OrderScopeMove = {
  old_key: string;
  tuple_key: string;
  mapping_class: string;
  new_key: string;
};

type OrderKeyMove = {
  old_key: string;
  new_key: string;
};

function buildOrderKeyMoves(moves: readonly OrderScopeMove[]): OrderKeyMove[] {
  const keyMap = new Map<string, string>();
  for (const move of moves) {
    if (move.old_key === move.new_key) continue;
    for (const prefix of ORDER_KEY_REKEY_PREFIXES) {
      keyMap.set(`${prefix}${move.old_key}`, `${prefix}${move.new_key}`);
    }
    keyMap.set(
      JSON.stringify(["purchaseEvent", move.old_key]),
      JSON.stringify(["purchaseEvent", move.new_key]),
    );
  }
  const keyMoves: OrderKeyMove[] = [];
  for (const [old_key, new_key] of keyMap) {
    keyMoves.push({ old_key, new_key });
  }
  return keyMoves;
}

/** The Vendor merge has already resolved every shared booking before moving keys. */
export async function rekeyMergedVendorOrders(
  tx: DrizzleTransaction,
  survivor: string,
  retired: readonly string[],
) {
  if (!retired.length) return;
  const retiredPrefixes = retired.map((id) => `order:vendor:${id}:`);
  const prefixes = retiredPrefixes.map((prefix) => `${prefix}%`);
  const survivingPrefix = `order:vendor:${survivor}:`;
  const moves = await unwrapDb(tx).execute<OrderScopeMove>(
    sql`
    WITH retired_prefixes(prefix) AS (
      SELECT unnest(${textArrayParam(retiredPrefixes)})
    ), retired_keys(old_key) AS (
      SELECT key FROM ${orderObservationKeysLikeSql(prefixes)} observed
      UNION
      SELECT substr(subject, length('purchaseEvent:') + 1) FROM "Decision"
      WHERE subject LIKE ANY (${textArrayParam(prefixes.map((prefix) => `purchaseEvent:${prefix}`))})
    ), requested AS MATERIALIZED (
      SELECT rk.old_key, ${survivingPrefix} || substr(rk.old_key, length(matched.prefix) + 1) AS tuple_key
      FROM retired_keys rk
      JOIN LATERAL (
        SELECT p.prefix
        FROM retired_prefixes p
        WHERE starts_with(rk.old_key, p.prefix)
        ORDER BY length(p.prefix) DESC
        LIMIT 1
      ) matched ON true
    ), present AS (
      SELECT DISTINCT tuple_key FROM requested r
      WHERE ${orderObservationNamesKeySql(sql`r.tuple_key`)}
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
    SELECT old_key, tuple_key, mapping_class, new_key
    FROM mapping
    WHERE old_key <> new_key
  `,
    "objects",
  );

  if (moves.length === 0) return;

  const keyMoves = buildOrderKeyMoves(moves);
  const keyMovesJson = JSON.stringify(keyMoves);
  const oldKeys = keyMoves.map((move) => move.old_key);

  await tx.execute(sql`
    WITH key_move AS MATERIALIZED (
      SELECT old_key, new_key
      FROM jsonb_to_recordset(${keyMovesJson}::jsonb)
        AS m(old_key text, new_key text)
    )
    UPDATE "SourceOrderObservation" o SET "factKeys" = ARRAY(
      SELECT DISTINCT coalesce(m.new_key, fact.key)
      FROM unnest(o."factKeys") AS fact(key)
      LEFT JOIN key_move m ON m.old_key = fact.key
      ORDER BY 1
    )
    WHERE o."factKeys" && ARRAY(SELECT old_key FROM key_move)
  `);

  // Rewrite affected Decision rows directly inside PostgreSQL so untouched
  // JSONB payloads (JSON null vs SQL NULL, large integers, __proto__ keys)
  // never pass through JavaScript serialization.
  await withDecisionScopeRekey(async () => {
    await tx.execute(sql`
      WITH RECURSIVE key_move AS MATERIALIZED (
        SELECT old_key, new_key
        FROM jsonb_to_recordset(${keyMovesJson}::jsonb)
          AS m(old_key text, new_key text)
      ), affected AS MATERIALIZED (
        SELECT d.id, d.subject, d.other, d.slot, d.field, d."proposalHash", d.value
        FROM "Decision" d
        WHERE d.subject = ANY(${textArrayParam(oldKeys)})
           OR d.other = ANY(${textArrayParam(oldKeys)})
      ), walked(row_id, path, val) AS (
        SELECT a.id, ARRAY[]::text[], a.value
        FROM affected a
        WHERE a.value IS NOT NULL
        UNION ALL
        SELECT w.row_id, w.path || child.segment, child.val
        FROM walked w
        CROSS JOIN LATERAL (
          SELECT e.k AS segment, e.v AS val
          FROM jsonb_each(
            CASE WHEN jsonb_typeof(w.val) = 'object' THEN w.val ELSE '{}'::jsonb END
          ) AS e(k, v)
          UNION ALL
          SELECT (a.ord - 1)::text AS segment, a.v AS val
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(w.val) = 'array' THEN w.val ELSE '[]'::jsonb END
          ) WITH ORDINALITY AS a(v, ord)
        ) child
      ), replacements AS MATERIALIZED (
        SELECT w.row_id, w.path, m.new_key,
          row_number() OVER (PARTITION BY w.row_id ORDER BY w.path) AS step,
          count(*) OVER (PARTITION BY w.row_id) AS total
        FROM walked w
        JOIN key_move m
          ON jsonb_typeof(w.val) = 'string' AND (w.val #>> '{}') = m.old_key
      ), applied(row_id, step, total, doc) AS (
        SELECT r.row_id, 0::bigint, r.total, a.value
        FROM (SELECT DISTINCT row_id, total FROM replacements) r
        JOIN affected a ON a.id = r.row_id
        UNION ALL
        SELECT app.row_id, r.step, app.total,
          CASE WHEN cardinality(r.path) = 0 THEN to_jsonb(r.new_key)
            ELSE jsonb_set(app.doc, r.path, to_jsonb(r.new_key), false) END
        FROM applied app
        JOIN replacements r ON r.row_id = app.row_id AND r.step = app.step + 1
      ), final_docs AS (
        SELECT row_id, doc FROM applied WHERE step = total
      ), rekeyed AS (
        SELECT a.id,
          coalesce(ms.new_key, a.subject) AS next_subject,
          CASE WHEN a.other IS NOT NULL THEN coalesce(mo.new_key, a.other) END AS next_other,
          coalesce(msl.new_key, a.slot) AS next_slot,
          CASE WHEN a.field IS NOT NULL THEN coalesce(mf.new_key, a.field) END AS next_field,
          CASE WHEN a."proposalHash" IS NOT NULL THEN coalesce(mp.new_key, a."proposalHash") END AS next_proposal_hash,
          CASE WHEN fd.row_id IS NOT NULL THEN fd.doc ELSE a.value END AS next_value
        FROM affected a
        LEFT JOIN key_move ms ON ms.old_key = a.subject
        LEFT JOIN key_move mo ON mo.old_key = a.other
        LEFT JOIN key_move msl ON msl.old_key = a.slot
        LEFT JOIN key_move mf ON mf.old_key = a.field
        LEFT JOIN key_move mp ON mp.old_key = a."proposalHash"
        LEFT JOIN final_docs fd ON fd.row_id = a.id
      )
      UPDATE "Decision" d SET
        subject = least(r.next_subject, coalesce(r.next_other, r.next_subject)),
        other = CASE WHEN r.next_other IS NOT NULL THEN greatest(r.next_subject, r.next_other) END,
        slot = CASE WHEN r.next_other IS NOT NULL THEN greatest(r.next_subject, r.next_other) ELSE r.next_slot END,
        field = r.next_field,
        "proposalHash" = r.next_proposal_hash,
        value = r.next_value
      FROM rekeyed r
      WHERE d.id = r.id
    `);
  });

  // A Sweep stores a closed roster, plus the scope addresses already visited.
  // Carry its roster in the existing order so its numeric cursor stays valid.
  const activeSweepRuns = await tx
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        eq(run.purpose, "sweep"),
        inArray(run.status, ["running", "paused", "paused_auth"]),
      ),
    );

  if (activeSweepRuns.length > 0) {
    const runIds = activeSweepRuns.map((row) => row.id);
    await tx.execute(sql`
      WITH RECURSIVE key_move AS MATERIALIZED (
        SELECT old_key, new_key
        FROM jsonb_to_recordset(${keyMovesJson}::jsonb)
          AS m(old_key text, new_key text)
      ), targets AS MATERIALIZED (
        SELECT id AS row_id, input AS doc
        FROM "Run"
        WHERE id = ANY(${uuidArrayParam(runIds)}) AND input IS NOT NULL
      ), walked(row_id, path, val) AS (
        SELECT t.row_id, ARRAY[]::text[], t.doc
        FROM targets t
        UNION ALL
        SELECT w.row_id, w.path || child.segment, child.val
        FROM walked w
        CROSS JOIN LATERAL (
          SELECT e.k AS segment, e.v AS val
          FROM jsonb_each(
            CASE WHEN jsonb_typeof(w.val) = 'object' THEN w.val ELSE '{}'::jsonb END
          ) AS e(k, v)
          UNION ALL
          SELECT (a.ord - 1)::text AS segment, a.v AS val
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(w.val) = 'array' THEN w.val ELSE '[]'::jsonb END
          ) WITH ORDINALITY AS a(v, ord)
        ) child
      ), replacements AS MATERIALIZED (
        SELECT w.row_id, w.path, m.new_key,
          row_number() OVER (PARTITION BY w.row_id ORDER BY w.path) AS step,
          count(*) OVER (PARTITION BY w.row_id) AS total
        FROM walked w
        JOIN key_move m
          ON jsonb_typeof(w.val) = 'string' AND (w.val #>> '{}') = m.old_key
      ), applied(row_id, step, total, doc) AS (
        SELECT r.row_id, 0::bigint, r.total, t.doc
        FROM (SELECT DISTINCT row_id, total FROM replacements) r
        JOIN targets t ON t.row_id = r.row_id
        UNION ALL
        SELECT app.row_id, r.step, app.total,
          CASE WHEN cardinality(r.path) = 0 THEN to_jsonb(r.new_key)
            ELSE jsonb_set(app.doc, r.path, to_jsonb(r.new_key), false) END
        FROM applied app
        JOIN replacements r ON r.row_id = app.row_id AND r.step = app.step + 1
      ), final_docs AS (
        SELECT row_id, doc FROM applied WHERE step = total
      )
      UPDATE "Run" r SET input = fd.doc
      FROM final_docs fd
      WHERE r.id = fd.row_id AND r.input IS DISTINCT FROM fd.doc
    `);

    await tx.execute(sql`
      WITH RECURSIVE key_move AS MATERIALIZED (
        SELECT old_key, new_key
        FROM jsonb_to_recordset(${keyMovesJson}::jsonb)
          AS m(old_key text, new_key text)
      ), targets AS MATERIALIZED (
        SELECT id AS row_id, cursor AS doc
        FROM "RunStep"
        WHERE "runId" = ANY(${uuidArrayParam(runIds)})
          AND key = 'reconcile_records'
          AND jsonb_typeof(cursor) = 'object'
      ), walked(row_id, path, val) AS (
        SELECT t.row_id, ARRAY[]::text[], t.doc
        FROM targets t
        UNION ALL
        SELECT w.row_id, w.path || child.segment, child.val
        FROM walked w
        CROSS JOIN LATERAL (
          SELECT e.k AS segment, e.v AS val
          FROM jsonb_each(
            CASE WHEN jsonb_typeof(w.val) = 'object' THEN w.val ELSE '{}'::jsonb END
          ) AS e(k, v)
          UNION ALL
          SELECT (a.ord - 1)::text AS segment, a.v AS val
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(w.val) = 'array' THEN w.val ELSE '[]'::jsonb END
          ) WITH ORDINALITY AS a(v, ord)
        ) child
      ), replacements AS MATERIALIZED (
        SELECT w.row_id, w.path, m.new_key,
          row_number() OVER (PARTITION BY w.row_id ORDER BY w.path) AS step,
          count(*) OVER (PARTITION BY w.row_id) AS total
        FROM walked w
        JOIN key_move m
          ON jsonb_typeof(w.val) = 'string' AND (w.val #>> '{}') = m.old_key
      ), applied(row_id, step, total, doc) AS (
        SELECT r.row_id, 0::bigint, r.total, t.doc
        FROM (SELECT DISTINCT row_id, total FROM replacements) r
        JOIN targets t ON t.row_id = r.row_id
        UNION ALL
        SELECT app.row_id, r.step, app.total,
          CASE WHEN cardinality(r.path) = 0 THEN to_jsonb(r.new_key)
            ELSE jsonb_set(app.doc, r.path, to_jsonb(r.new_key), false) END
        FROM applied app
        JOIN replacements r ON r.row_id = app.row_id AND r.step = app.step + 1
      ), final_docs AS (
        SELECT row_id, doc FROM applied WHERE step = total
      )
      UPDATE "RunStep" s SET cursor = fd.doc
      FROM final_docs fd
      WHERE s.id = fd.row_id AND s.cursor IS DISTINCT FROM fd.doc
    `);
  }

  // Read the canonical discovery roster while the accepted occurrence keeps its
  // own keys. Merchant payment lookups can follow the surviving Vendor while
  // accepted payment scopes retain their independent bank bindings.
  const keyedMoves = moves.filter((move) => move.mapping_class === "keyed");
  if (keyedMoves.length > 0) {
    await tx.execute(sql`
      WITH scope_move AS MATERIALIZED (
        SELECT tuple_key, mapping_class, new_key
        FROM jsonb_to_recordset(${JSON.stringify(keyedMoves)}::jsonb)
          AS m(tuple_key text, mapping_class text, new_key text)
      )
      UPDATE "SourceOrderObservation" o SET "factKeys" = ARRAY(
        SELECT DISTINCT fact.key FROM (
          SELECT unnest(o."factKeys") AS key
          UNION ALL
          SELECT m.tuple_key FROM scope_move m
          WHERE m.new_key <> m.tuple_key AND o."factKeys" @> ARRAY[m.new_key]
          UNION ALL
          SELECT 'payment:order:' || substr(m.tuple_key, length('order:vendor:') + 1) FROM scope_move m
          WHERE o."factKeys" @> ARRAY[m.new_key]
        ) AS fact(key) ORDER BY 1
      )
      WHERE o."factKeys" && ARRAY(SELECT new_key FROM scope_move)
    `);
  }
}
