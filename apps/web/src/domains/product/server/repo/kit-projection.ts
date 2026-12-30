import type { ProductId } from "@cubby/schemas/identifiers";
/**
 * Projecting a kit's ledger down into the parts it contains.
 *
 * A kit or multi-pack keeps its OWN Expense — buying a 9-piece combo kit is one
 * $199 line against the kit Product, and it is never split into nine per-part
 * expenses. `productComponent` says what came out of it, and this module is how
 * that edge carries money and units to the parts:
 *
 *   componentShare = parentKnownCost × weightᵢ / Σweight(that parent's live components)
 *   componentUnits = parentKnownUnits × qtyᵢ
 *
 * A component weighs `qtyᵢ × its recorded unit price` once every live component
 * of the kit has a `Price`, and plain `qtyᵢ` until then: mixing real prices with
 * a count would hand the unpriced parts an arbitrary share. See
 * {@link kitSharesText}. Cost is divided by the sibling total and units are not,
 * which is what makes the two agree: nine single-quantity unpriced parts of a
 * $199 kit each derive $199/9 = $22.11 for one unit, and a 4-pack recorded as
 * one row with `quantity: 4` derives the whole $20 spread over four units — $5
 * each. Either way the shares add up to what the kit cost.
 *
 * The walk is UPWARD, from each target product through the kits it is listed
 * inside, carrying two multiplicative weights:
 *
 *   costWeight = Π (weight / Σweight)   unitWeight = Π qty
 *
 * so a target's projected total is `Σ over ancestor paths (ancestor's own
 * aggregate × that path's weight)`. That is algebraically identical to pushing
 * each kit's blended total down into its parts one level at a time — the
 * projection is linear, so distributing it over paths changes nothing — but it
 * is the shape a *correlated scalar* can afford: the recursion touches only one
 * product's ancestors, not the whole catalog, so the same fragment serves both
 * the batch loaders and the raw-SQL twins the Product list sorts and filters by.
 *
 * Two things a reader of the generated SQL should expect:
 *
 *  - **Every kit on a path is live.** Each step joins the parent Product and
 *    requires it live, the edge itself must be undeleted, and the sibling total
 *    counts only live components — so detaching or deleting a part reweighs its
 *    siblings rather than leaking a share into nothing.
 *
 *  - **Depth is capped, and exceeding the cap stops projecting rather than
 *    erroring.** See {@link MAX_KIT_PROJECTION_DEPTH}.
 */
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import { PRICING_OWN_PREDICATES } from "~/domains/product/server/repo/acquisition-lines";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { liveAliasSqlText } from "~/server/lib/live-row";

/**
 * How many kit hops a projection will walk before it stops.
 *
 * `productComponent` has a CHECK against the one-row self-reference and the
 * merge path has a write-time reachability guard, but neither makes a longer
 * cycle (A contains B contains A) unrepresentable in rows that already exist —
 * and a read path that assumed a clean graph would spin forever inside a
 * `WITH RECURSIVE`. So the recursion carries a depth and refuses to extend a
 * path past this many hops.
 *
 * Exceeding it is not an error: the over-long paths are simply never generated,
 * so a cyclic graph yields a bounded, finite (if meaningless) projection and a
 * legitimately deep nesting yields the first four levels. Failing closed here
 * means a bad row costs a wrong number on one product, not a hung Product list.
 *
 * Four is chosen to be generous against reality — a kit inside a kit is already
 * exotic and nothing in the ledger nests past two — while keeping the worst-case
 * fan-out of a correlated scalar bounded by a small constant.
 */
export const MAX_KIT_PROJECTION_DEPTH = 4;

/**
 * One row per live link of the kit `parentExpr`: the component's `quantity`, the
 * recorded price it is weighed at, and its `share` of the kit's cost.
 *
 * The price is per `each`, the unit a component quantity counts. A $0 price
 * says a thing was free, which weighs nothing, so it is skipped. A real price
 * beats an estimate; among those, the one seen nearest the kit's first purchase
 * wins, so a price recorded later does not rewrite an old kit. A kit never bought
 * directly uses the newest.
 *
 * The denominator counts live components only. A deleted component keeps a share
 * while the kit splits by count, because what it cost stays answerable. Once the
 * live parts are priced it has no weight to compare, so its share is NULL and
 * the kit contributes neither cost nor units to it. The same holds for a kit
 * with no live parts.
 */
export const kitSharesText = (parentExpr: string) => `
  SELECT kw.*,
         kw."weight" / NULLIF(sum(kw."weight") FILTER (WHERE kw."live") OVER (), 0) AS "share"
    FROM (
      SELECT kl."id" AS "linkId", kl."toEntityId" AS "componentId", kl."quantity",
             ${liveAliasSqlText("kc")} AS "live",
             kp."priceId", kp."unitPrice",
             bool_and(kp."unitPrice" IS NOT NULL) FILTER (WHERE ${liveAliasSqlText("kc")}) OVER () AS "priced",
             kl."quantity"::numeric * CASE
               WHEN bool_and(kp."unitPrice" IS NOT NULL) FILTER (WHERE ${liveAliasSqlText("kc")}) OVER ()
               THEN kp."unitPrice" ELSE 1 END AS "weight"
        FROM "EntityLink" kl
        JOIN "Product" kc ON kc."id" = kl."toEntityId"
        CROSS JOIN (
          SELECT min(coalesce(kpo."date", kpe."date")) AS "boughtOn"
            FROM "Expense" kpe
            LEFT JOIN "Purchase" kpo ON kpo."id" = kpe."purchaseId" AND ${liveAliasSqlText("kpo")}
           WHERE kpe."productId" = ${parentExpr} AND ${PRICING_OWN_PREDICATES}
        ) kb
        LEFT JOIN LATERAL (
          SELECT kpr."id" AS "priceId",
                 kpr."priceMinor"::numeric / 100 / kpr."amountValue"::numeric AS "unitPrice"
            FROM "Price" kpr
           WHERE kpr."productId" = kc."id" AND ${liveAliasSqlText("kpr")} AND kpr."amountUnit" = 'each' AND kpr."priceMinor" > 0
           ORDER BY kpr."estimated", abs(kpr."seenOn" - kb."boughtOn"), kpr."seenOn" DESC, kpr."id"
           LIMIT 1
        ) kp ON true
       WHERE kl."fromEntityId" = ${parentExpr} AND kl."kind" = 'productComponent' AND ${liveAliasSqlText("kl")}
    ) kw`;

/**
 * The recursive term. One copy, shared by every projection in every consumer:
 * this is the "keep the four copies in agreement" clause made structural rather
 * than aspirational.
 */
const kitAncestorStep = (costShares: boolean) => `SELECT ka.target,
           kpc."fromEntityId",
           ${costShares ? 'ka."costWeight" * ks."share"' : "NULL::numeric"},
           ka."unitWeight" * kpc."quantity",
           ka.depth + 1
      FROM kit_anc ka
      JOIN "EntityLink" kpc
        ON kpc."toEntityId" = ka."productId"
       AND ${liveAliasSqlText("kpc")} AND kpc."kind" = 'productComponent'
      JOIN "Product" kparent
        ON kparent."id" = kpc."fromEntityId"
       AND ${liveAliasSqlText("kparent")}
      ${costShares ? `JOIN LATERAL (${kitSharesText('kpc."fromEntityId"')}) ks ON ks."linkId" = kpc."id" AND ks."share" IS NOT NULL` : ""}
     WHERE ka.depth < ${MAX_KIT_PROJECTION_DEPTH}`;

/**
 * `(target, "productId", "costWeight", "unitWeight", depth)`. Naming the columns
 * on the CTE frees every seed from having to label them, and `depth = 0` is what
 * marks a row as the product's own contribution rather than a projected one.
 */
const KIT_ANCESTOR_COLUMNS = `(target, "productId", "costWeight", "unitWeight", depth)`;

const cteOpen = `WITH RECURSIVE kit_anc ${KIT_ANCESTOR_COLUMNS} AS (`;
const cteClose = (costShares: boolean) =>
  `UNION ALL ${kitAncestorStep(costShares)})`;

/**
 * Weighing a kit's parts reads their prices and the kit's orders, so only a
 * caller that reads `"costWeight"` asks for it. Without `costShares` that column
 * is NULL past the seed.
 */
type KitAncestorOptions = { costShares?: boolean };

export const kitAncestorCteText = (
  seed: string,
  { costShares = false }: KitAncestorOptions = {},
) => `${cteOpen} ${seed} ${cteClose(costShares)}`;

export const kitAncestorCteSql = (
  seed: SQL,
  { costShares = false }: KitAncestorOptions = {},
): SQL => sql`${sql.raw(cteOpen)} ${seed} ${sql.raw(cteClose(costShares))}`;

/**
 * Seed one product, correlated to the enclosing query's alias. No FROM: the id
 * is an outer reference, which is exactly what makes the recursion touch only
 * this product's ancestors.
 */
export const kitSeedForProductAlias = (productAlias: string) =>
  `SELECT ${productAlias}."id", ${productAlias}."id", 1::numeric, 1::numeric, 0`;

/**
 * Seed a batch. `wholeCatalog` drops the id filter — pass it only when `ids`
 * already IS every live product (see `loadProductPricing`'s note).
 *
 * Deliberately NOT filtered on the target's own liveness: "what did this cost"
 * and "how many should there be" stay answerable for a soft-deleted product,
 * which is what the grouped queries this replaced did. Liveness is enforced
 * where it changes an answer — on every ancestor hop, and on the siblings whose
 * quantities set the denominator.
 */
export const kitSeedForProductIds = (
  ids: readonly ProductId[],
  wholeCatalog = false,
): SQL =>
  sql`SELECT kp."id", kp."id", 1::numeric, 1::numeric, 0
        FROM "Product" kp ${
          wholeCatalog
            ? sql.empty()
            : sql`WHERE kp."id" = ANY(${uuidArrayParam(ids)})`
        }`;

/**
 * `FROM kit_anc ka JOIN LATERAL (<own aggregate>) ko ON true`.
 *
 * The lateral body is the consumer's own per-product Expense aggregate, keyed on
 * `ka."productId"`; it is what differs between the money side (`pricing.ts`) and
 * the units side (`quantity-ledger.ts`), and it is all that differs. An
 * aggregate-only subquery always yields exactly one row, so a product with no
 * Expense rows still produces its `depth = 0` row with NULL sums — which the
 * outer `sum` skips and `COALESCE` reads as zero.
 */
export const kitProjectionFrom = (ownAggregate: string) =>
  `FROM kit_anc ka JOIN LATERAL (${ownAggregate}) ko ON true`;

/**
 * Weighted projections of one lateral-aggregate column.
 *
 * Both cast through numeric because the weights are `numeric` while the
 * aggregated columns are `double precision` (`Expense.cost` and, since
 * quantities went fractional, `Expense.productQuantity`) — Postgres has no
 * `double precision * numeric` operator, and the cast is the fix, not a
 * rounding decision. `unitWeighted` needed no cast while `productQuantity` was
 * an integer; dropping it again fails at runtime, not at typecheck.
 */
export const costWeighted = (column: string) =>
  `sum(ko.${column}::numeric * ka."costWeight")`;

export const unitWeighted = (column: string) =>
  `sum(ko.${column}::numeric * ka."unitWeight")`;

/** Own-only: a projected row must not inflate a count of THIS product's lines. */
export const ownOnly = (column: string) =>
  `sum(ko.${column}) FILTER (WHERE ka.depth = 0)`;

type UnparsedProjectionRow = z.input<z.ZodUnknown>;

/** Parse raw-driver rows at the shared projection ingress. */
export const projectionRows = <Schema extends z.ZodType>(
  result: { rows: readonly UnparsedProjectionRow[] },
  rowSchema: Schema,
): Array<z.output<Schema>> => z.array(rowSchema).parse(result.rows);
