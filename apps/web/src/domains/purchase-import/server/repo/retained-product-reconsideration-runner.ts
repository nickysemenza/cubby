import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { dataCheck } from "@cubby/schemas/data-quality";
import { entitySchema } from "@cubby/schemas/entity";
import { costTypeSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { externalIdKind } from "@cubby/schemas/external-id";
import {
  parseShortcodeFor,
  productId,
  type ProductId,
} from "@cubby/schemas/identifiers";
import {
  extractedPurchaseLine,
  type CommitAcceptedSourceOrderReconciliationInput,
  type preparedProductResolution,
} from "@cubby/schemas/purchase-import";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { productLinkHeld } from "~/domains/expense/server/repo/product-link-hold";
import { convergePhysicalCopyAcquisitionLinks } from "~/domains/inventory/server/repo/acquisition-convergence";
import {
  externalIdKey,
  findProductsByExternalIds,
} from "~/domains/product/server/repo/find-by-external-ids";
import {
  evaluateProvenIdentityMatch,
  extractOrderLineStructuredIdentity,
  findProvenProducts,
  loadVerifiedIdentifiers,
  productVariantColumns,
  type ProvenIdentityFields,
  type ProvenProductMatch,
} from "~/domains/product/server/repo/proven-identity";
import { acceptedOrderLinesForObservationsSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { orderScopeSubjectsOfObservationSql } from "~/domains/purchase-money/server/repo/order-observation-keys";
import { lineIdentifierRequests } from "~/domains/purchase-money/server/repo/writer-decisions";
import { expenseProductExpectedSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  runAfterCommit,
  unwrapDb,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { inventoryEntry, product, vendor } from "~/server/db/schema";
import { createLogger } from "~/server/observability/log";

import { loadSellerVendors, orderLineProvenQuery } from "./order-line-proof";

const log = createLogger("retained-product-reconsideration");

export type CommitAcceptedSourceOrderReconciliationFn = (
  db: Database,
  raw: CommitAcceptedSourceOrderReconciliationInput,
  actor: ActorContext,
) => Promise<unknown>;

let registeredCommitAcceptedReconciliation: CommitAcceptedSourceOrderReconciliationFn | null =
  null;

/** Wire the accepted-order reconciliation commit handler without forming a repo import cycle. */
export function registerRetainedProductReconsiderationCommit(
  commit: CommitAcceptedSourceOrderReconciliationFn,
): void {
  registeredCommitAcceptedReconciliation = commit;
}

function resolveCommitAcceptedReconciliation(): CommitAcceptedSourceOrderReconciliationFn {
  if (!registeredCommitAcceptedReconciliation) {
    throw new Error(
      "Retained product reconsideration commit handler is not registered.",
    );
  }
  return registeredCommitAcceptedReconciliation;
}

const affectedSkuLine = z.object({
  sourceOrderId: z.uuid(),
  lineIndex: z.number().int().nonnegative(),
  vendorId: z.uuid(),
  productCode: z.string(),
  productId,
  expenseCode: z.string(),
  source: z.string(),
  retainedLine: extractedPurchaseLine,
});

const unboundAcceptedLine = z.object({
  sourceOrderId: z.uuid(),
  lineIndex: z.number().int().nonnegative(),
  vendorId: z.uuid(),
  issuerSource: z.string().nullable(),
  expenseCode: z.string(),
  retainedLine: extractedPurchaseLine,
});
type UnboundAcceptedLine = z.infer<typeof unboundAcceptedLine>;
type LineKey = Pick<UnboundAcceptedLine, "sourceOrderId" | "lineIndex">;

export type LearnedSku = {
  productId: ProductId;
  source: string;
  externalId: string;
};

const DEFAULT_BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 500;
/** One sweep's ceiling; `remaining` reports what a later sweep still owes. */
const MAX_SWEEP_LINES = 5_000;

const lineExpr = sql`line.extraction->'candidate'->'lines'->line."lineIndex"`;

/**
 * Eligible unbound accepted order lines across every live household member
 * (never one actor): a principal goods line whose newest line decision is a
 * system/agent `unresolved` abstention, with no `DataException` waiver and no
 * active member hold on the Expense's `productId`. A member's own `unresolved`
 * is never revisited.
 *
 * Drives from `"DecisionCurrentState"` (the trigger-maintained latest state
 * per `(subject, channel, slot)`) filtered to `purchase` and `purchaseEvent`
 * subjects with a current system/agent `unresolved` `line:%` decision, instead
 * of sequentially scanning the full append-only `"Decision"` log. Resolves
 * `purchaseEvent:<key>` via the GIN-indexed `SourceOrderObservation.factKeys`
 * and `purchase:<uuid>` via `purchaseId`/`Entity.mergedIntoId`/reimports. When
 * `keys` are given (the in-lock re-read), restricts directly by
 * `SourceOrderObservation.id`.
 */
function eligibleUnboundLinesQuery(
  window: { after: LineKey | null } | { keys: readonly LineKey[] },
) {
  const isKeyed = "keys" in window;
  const acceptedLines = isKeyed
    ? acceptedOrderLinesForObservationsSql(
        sql`observation.id = ANY(${uuidArrayParam([...new Set(window.keys.map((key) => key.sourceOrderId))])})`,
      )
    : acceptedOrderLinesForObservationsSql(
        sql`observation.id = ANY(ARRAY(SELECT id FROM candidate_observations))`,
      );
  const unresolvedKind: z.infer<typeof preparedProductResolution>["kind"] =
    "unresolved";
  const cte = isKeyed
    ? sql``
    : sql`WITH unresolved_subjects AS MATERIALIZED (
      SELECT DISTINCT d.subject, d."subjectType", d."subjectKey"
      FROM "DecisionCurrentState" d
      WHERE d."subjectType" IN (${"purchase"}, ${"purchaseEvent"})
        AND d.channel = ${"assignment"}
        AND d."actorKind" IN (${"system"}, ${"agent"})
        AND d.kind = ${"set"}
        AND d.field LIKE 'line:%'
        AND d.value->>'kind' = ${unresolvedKind}
    ),
    unresolved_purchases AS MATERIALIZED (
      SELECT s."subjectKey"::uuid AS id
      FROM unresolved_subjects s
      WHERE s."subjectType" = ${"purchase"}
        AND s."subjectKey" ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    ),
    candidate_observations AS MATERIALIZED (
      SELECT o.id
      FROM "SourceOrderObservation" o
      WHERE o."factKeys" && ARRAY(
        SELECT s."subjectKey"
        FROM unresolved_subjects s
        WHERE s."subjectType" = ${"purchaseEvent"}
      )
      UNION
      SELECT o.id
      FROM "SourceOrderObservation" o
      WHERE o."purchaseId" = ANY(ARRAY(SELECT id FROM unresolved_purchases))
      UNION
      SELECT o.id
      FROM "SourceOrderObservation" o
      WHERE o."purchaseId" = ANY(ARRAY(
        SELECT owner.id
        FROM "Entity" owner
        WHERE owner."mergedIntoId" = ANY(ARRAY(SELECT id FROM unresolved_purchases))
      ))
      UNION
      SELECT (reimport.value->>'observationId')::uuid
      FROM "Decision" reimport
      LEFT JOIN "Entity" owner ON owner.id = (reimport.value->>'purchaseId')::uuid
      WHERE reimport.channel = ${"assignment"}
        AND reimport.field = 'reimport-purchase'
        AND reimport.kind = ${"set"}
        AND reimport.value->>'observationId' IS NOT NULL
        AND (
          (reimport.value->>'purchaseId')::uuid = ANY(ARRAY(SELECT id FROM unresolved_purchases))
          OR owner."mergedIntoId" = ANY(ARRAY(SELECT id FROM unresolved_purchases))
        )
    ) `;
  const extra = isKeyed ? amongKeys(window.keys) : afterKey(window.after);
  return {
    cte,
    body: sql`
      FROM ${acceptedLines} line
      JOIN "SourceOrderObservation" observation ON observation.id=line."sourceOrderId"
        AND observation."ledgerPartyId" IN (SELECT id FROM "LedgerParty" party
          WHERE party.kind IN (${"member"}, ${"household"}) AND ${notDeleted("party")})
      JOIN "Purchase" target ON target.id=line."purchaseId"
        AND target."vendorId"=observation."vendorId"
        AND ${notDeleted("target")}
      JOIN "Expense" expense ON expense.id=line."expenseId"
        AND expense."purchaseId"=line."purchaseId"
        AND expense."productId" IS NULL
        AND ${notDeleted("expense")}
        AND ${expenseProductExpectedSql("expense")}
      LEFT JOIN LATERAL (
        SELECT s.slug FROM "ExternalSource" s
        WHERE s."vendorId"=observation."vendorId" AND s.issuer = true
        ORDER BY s.slug LIMIT 1
      ) issuer ON true
      JOIN LATERAL (
        SELECT d."actorKind", d.kind, d.value FROM "DecisionCurrentState" d
        WHERE d.channel=${"assignment"}
          AND d.subject = ANY(
            ARRAY['purchase:'||line."purchaseId"::text]
            || ARRAY(${orderScopeSubjectsOfObservationSql(sql`observation.id`)})
          )
          AND d.slot='line:'||line."lineKey"
          AND d.field='line:'||line."lineKey"
        ORDER BY d.at DESC, d."decisionId" DESC LIMIT 1
      ) choice ON choice."actorKind" IN (
          ${"system"},
          ${"agent"}
        )
        AND choice.kind=${"set"}
        AND choice.value->>'kind'=${"unresolved" satisfies z.infer<typeof preparedProductResolution>["kind"]}
      WHERE line."productId" IS NULL
        AND ${lineExpr}->>'lineKind'=${expenseLineKindSchema.enum.principal}
        AND ${lineExpr}->>'costType' IN (${costTypeSchema.enum.tools},${costTypeSchema.enum.materials})
        AND coalesce((${lineExpr}->>'amount')::numeric,0) >= 0
        AND NOT EXISTS (
          SELECT 1 FROM "DataException" waiver WHERE waiver."entityId"=expense.id
            AND waiver."check"=${dataCheck.enum.expense_product_resolution}
        )
        AND NOT ${productLinkHeld(sql`expense.id`)}
        AND ${extra}`,
  };
}

const afterKey = (cursor: LineKey | null) =>
  cursor
    ? sql`(line."sourceOrderId", line."lineIndex") > (${cursor.sourceOrderId}::uuid, ${cursor.lineIndex}::int)`
    : sql`true`;

const amongKeys = (keys: readonly LineKey[]) => {
  const requested = requestedRows(
    keys,
    { sourceOrderId: "uuid", lineIndex: "int" },
    "requested_lines",
  );
  return sql`EXISTS (SELECT 1 FROM ${requested.from}
    WHERE ${requested.col("sourceOrderId")}=line."sourceOrderId"
      AND ${requested.col("lineIndex")}=line."lineIndex")`;
};

/** Full page query for eligible unbound lines; exported for plan/equivalence tests. */
export function eligibleUnboundLinesPageQuerySql(
  window: { after: LineKey | null; limit: number } | { keys: LineKey[] },
) {
  const query = eligibleUnboundLinesQuery(window);
  return sql`
    ${query.cte}
    SELECT DISTINCT
      line."sourceOrderId",
      line."lineIndex",
      observation."vendorId",
      issuer.slug AS "issuerSource",
      expense.shortcode AS "expenseCode",
      ${lineExpr} AS "retainedLine"
    ${query.body}
    ORDER BY line."sourceOrderId", line."lineIndex"
    ${"keys" in window ? sql`` : sql`LIMIT ${window.limit}`}
  `;
}

/** One keyset page of eligible lines, or exactly `keys` when given. */
async function loadEligibleUnboundLines(
  db: Database,
  window: { after: LineKey | null; limit: number } | { keys: LineKey[] },
): Promise<UnboundAcceptedLine[]> {
  if ("keys" in window && window.keys.length === 0) return [];
  const { rows } = await repositoryQueries(db).execute<UnboundAcceptedLine>(
    eligibleUnboundLinesPageQuerySql(window),
  );
  return z.array(unboundAcceptedLine).parse(rows);
}

async function countEligibleUnboundLines(
  db: Database,
  after: LineKey | null,
): Promise<number> {
  const query = eligibleUnboundLinesQuery({ after });
  const { rows } = await repositoryQueries(db).execute<{ count: number }>(sql`
    ${query.cte}
    SELECT count(*)::int AS count FROM (
      SELECT DISTINCT line."sourceOrderId", line."lineIndex"
      ${query.body}
    ) eligible
  `);
  return z.object({ count: z.number().int() }).parse(rows[0]).count;
}

async function countLinkedPhysicalCopies(
  db: Database,
  productIds: readonly ProductId[],
): Promise<number> {
  if (productIds.length === 0) return 0;
  const rows = await unwrapDb(db)
    .select({ count: sql<number>`count(*)::int` })
    .from(inventoryEntry)
    .where(
      and(
        inArray(inventoryEntry.productId, [...productIds]),
        sql`${inventoryEntry.sourceExpenseId} IS NOT NULL`,
        notDeleted(inventoryEntry),
      ),
    );
  return rows[0]?.count ?? 0;
}

type TargetProfile = ProvenIdentityFields & { id: ProductId };

/** Target Products' identity, with their verified identifiers, for prefiltering. */
async function loadTargetProfiles(
  db: Database,
  productIds: readonly ProductId[],
): Promise<TargetProfile[]> {
  const ids = [...new Set(productIds)];
  if (!ids.length) return [];
  const client = unwrapDb(db);
  const rows = await client
    .select({
      id: product.id,
      name: product.name,
      aliases: product.aliases,
      brandId: product.brandId,
      brandName: vendor.name,
      categoryId: product.categoryId,
      model: product.model,
      color: product.color,
      size: product.size,
      sizeSystem: product.sizeSystem,
      fit: product.fit,
      ...productVariantColumns,
    })
    .from(product)
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .where(and(inArray(product.id, ids), notDeleted(product)));
  const identifiers = await loadVerifiedIdentifiers(
    client,
    rows.map(({ id }) => id),
  );
  return rows.map((row) => ({ ...row, ...identifiers.get(row.id) }));
}

type ProvenBinding = { line: UnboundAcceptedLine; winner: ProvenProductMatch };

/**
 * The lines live proof binds: a unique `proven` Product across the whole
 * live catalog (`findProvenProducts`, zero LLM), restricted to `targets` when
 * given, and never a line whose identifier another Product already owns.
 */
async function provenBindings(
  db: Database,
  lines: readonly UnboundAcceptedLine[],
  targets: readonly TargetProfile[] | null,
): Promise<ProvenBinding[]> {
  if (!lines.length) return [];
  const sellers = await loadSellerVendors(
    db,
    lines.map(({ vendorId }) => vendorId),
  );
  const staged: ProvenBinding[] = [];
  for (const line of lines) {
    const seller = sellers.get(line.vendorId);
    const identity = await extractOrderLineStructuredIdentity(
      db,
      line.retainedLine,
      seller ? { ...seller, issuerSource: line.issuerSource } : null,
    );
    const query = orderLineProvenQuery(line.retainedLine, identity);
    if (
      targets &&
      !targets.some(
        (target) => evaluateProvenIdentityMatch(query, target).proven,
      )
    )
      continue;
    const lookup = await findProvenProducts(db, query);
    const winner = lookup.status === "unique" ? lookup.winner : null;
    if (!winner) continue;
    if (targets && !targets.some((target) => target.id === winner.productId))
      continue;
    staged.push({ line, winner });
  }
  if (!staged.length) return staged;
  const requestsOf = (line: UnboundAcceptedLine) =>
    lineIdentifierRequests(line.issuerSource ?? "", line.retainedLine);
  const owners = await findProductsByExternalIds(
    db,
    staged.flatMap(({ line }) => requestsOf(line)),
  );
  return staged.filter(
    ({ line, winner }) =>
      !requestsOf(line).some((request) =>
        owners
          .get(externalIdKey(request))
          ?.some((owner) => owner.id !== winner.productId),
      ),
  );
}

type SweepResult = {
  scanned: number;
  bound: number;
  linkedCopies: number;
  skipped: number;
  remaining: number;
};

/**
 * Pages through eligible unbound lines, stages unique proven bindings outside
 * the money gate, then re-reads and re-proves them inside it before binding
 * with `attach_only` and converging physical-copy acquisition links.
 */
async function sweepUnboundLines(
  db: Database,
  options: {
    actor: ActorContext;
    targets: readonly ProductId[] | null;
    dryRun: boolean;
    batchSize: number;
  },
): Promise<SweepResult> {
  const result: SweepResult = {
    scanned: 0,
    bound: 0,
    linkedCopies: 0,
    skipped: 0,
    remaining: 0,
  };
  const targets = options.targets
    ? await loadTargetProfiles(db, options.targets)
    : null;
  if (targets && targets.length === 0) return result;
  const batchSize = Math.min(
    Math.max(1, Math.trunc(options.batchSize)),
    MAX_BATCH_SIZE,
  );
  const commitActor: ActorContext = { ...options.actor, channel: "system" };
  let cursor: LineKey | null = null;
  let reachedEnd = false;
  while (result.scanned < MAX_SWEEP_LINES) {
    const pageLimit = Math.min(batchSize, MAX_SWEEP_LINES - result.scanned);
    const page = await loadEligibleUnboundLines(db, {
      after: cursor,
      limit: pageLimit,
    });
    if (!page.length) {
      reachedEnd = true;
      break;
    }
    const last: UnboundAcceptedLine = page[page.length - 1]!;
    cursor = { sourceOrderId: last.sourceOrderId, lineIndex: last.lineIndex };
    result.scanned += page.length;
    const shortPage = page.length < pageLimit;
    const staged = await provenBindings(db, page, targets);
    if (options.dryRun || !staged.length) {
      result.bound += options.dryRun ? staged.length : 0;
      result.skipped += page.length - (options.dryRun ? staged.length : 0);
      if (shortPage) {
        reachedEnd = true;
        break;
      }
      continue;
    }
    const commit = resolveCommitAcceptedReconciliation();
    let boundInPage = 0;
    await withMoneyLock(db, async (database) => {
      const current = await loadEligibleUnboundLines(database, {
        keys: staged.map(({ line }) => ({
          sourceOrderId: line.sourceOrderId,
          lineIndex: line.lineIndex,
        })),
      });
      const confirmed = await provenBindings(database, current, targets);
      const confirmedProductIds = [
        ...new Set(confirmed.map(({ winner }) => winner.productId)),
      ];
      const linkedBefore = await countLinkedPhysicalCopies(
        database,
        confirmedProductIds,
      );
      const newlyBound: ProductId[] = [];
      for (const { line, winner } of confirmed) {
        try {
          await withTransactionDatabase(database, (candidateDb) =>
            commit(
              candidateDb,
              {
                sourceOrderId: line.sourceOrderId,
                resolution: {
                  kind: "attach_only",
                  lines: [
                    {
                      lineIndex: line.lineIndex,
                      expenseId: parseShortcodeFor("expense", line.expenseCode),
                      productId: parseShortcodeFor("product", winner.shortcode),
                    },
                  ],
                },
              },
              commitActor,
            ),
          );
          boundInPage += 1;
          newlyBound.push(winner.productId);
        } catch (error) {
          log.warn("Accepted source refused automatic Product binding", {
            sourceOrderId: line.sourceOrderId,
            lineIndex: line.lineIndex,
            error: String(error),
          });
        }
      }
      if (newlyBound.length) {
        // `commit` (`attach_only`) already invokes `convergePhysicalCopyLinksForPurchases`;
        // measure newly linked copies directly and run `convergePhysicalCopyAcquisitionLinks`
        // only as a fallback for any non-standard registered commit handler.
        const converged = await convergePhysicalCopyAcquisitionLinks(
          database,
          [...new Set(newlyBound)],
          commitActor,
        );
        const linkedAfter = await countLinkedPhysicalCopies(
          database,
          confirmedProductIds,
        );
        result.linkedCopies += Math.max(
          converged.linkedCount,
          linkedAfter - linkedBefore,
        );
      }
    });
    result.bound += boundInPage;
    result.skipped += page.length - boundInPage;
    if (shortPage) {
      reachedEnd = true;
      break;
    }
    if (!options.dryRun && result.bound >= batchSize) break;
  }
  if (
    !reachedEnd &&
    (result.scanned >= MAX_SWEEP_LINES ||
      (!options.dryRun && result.bound >= batchSize))
  )
    result.remaining = await countEligibleUnboundLines(db, cursor);
  return result;
}

/**
 * Re-evaluate eligible unbound accepted order lines against newly created or
 * enriched Products: a line binds (`attach_only`) only when live proof finds
 * exactly one proven Product across the whole catalog and it is one of
 * `productIds`. Converges durable physical-copy acquisition links.
 */
export async function reconsiderRetainedImportProductsForProducts(
  db: Database,
  actor: ActorContext,
  productIds: readonly ProductId[],
): Promise<{ boundCount: number; linkedCopyCount: number }> {
  if (productIds.length === 0) return { boundCount: 0, linkedCopyCount: 0 };
  const swept = await sweepUnboundLines(db, {
    actor,
    targets: productIds,
    dryRun: false,
    batchSize: DEFAULT_BATCH_SIZE,
  });
  return { boundCount: swept.bound, linkedCopyCount: swept.linkedCopies };
}

/**
 * Household maintenance sweep: re-prove every eligible unbound accepted
 * order line across all live members and bind each unique proven match.
 * Bounded per call (`remaining` counts what is left), idempotent, and it
 * never overrides a member's `unresolved` decision or a `DataException`
 * waiver. `dryRun` reports what would bind without taking the money gate.
 */
export async function reconsiderAllUnboundOrderLines(
  db: Database,
  options: { dryRun?: boolean; batchSize?: number } = {},
): Promise<SweepResult> {
  return sweepUnboundLines(db, {
    actor: systemActor(),
    targets: null,
    dryRun: options.dryRun ?? false,
    batchSize: options.batchSize ?? DEFAULT_BATCH_SIZE,
  });
}

/** One authoritative newly learned issuer SKU can revisit older automatic abstentions matching its SKU and title. */
async function affectedLinesForLearnedSkus(
  db: Database,
  actor: ActorContext,
  targets: readonly LearnedSku[],
) {
  if (targets.length === 0) return [];
  const requested = requestedRows(
    targets,
    { productId: "uuid", source: "text", externalId: "text" },
    "requested_products",
  );
  const acceptedLines = acceptedOrderLinesForObservationsSql(sql`
    observation."ledgerPartyId" IN (SELECT id FROM "LedgerParty" party
      WHERE party."userId"=${actor.userId} AND ${notDeleted("party")})
    AND EXISTS (SELECT 1 FROM identifiers item WHERE item."vendorId"=observation."vendorId"
      AND observation.extraction#>'{candidate,lines}' @> jsonb_build_array(jsonb_build_object('sku', item."externalId")))
  `);
  const { rows } = await repositoryQueries(db).execute<
    z.infer<typeof affectedSkuLine>
  >(sql`
    WITH identifiers AS MATERIALIZED (
      SELECT DISTINCT issuer."vendorId", identifier."externalId", identifier.source, item.id, item.shortcode, item.name
      FROM "EntityExternalId" identifier
      JOIN ${requested.from} ON ${requested.col("productId")}=identifier."entityId"
        AND ${requested.col("source")}=identifier.source
        AND ${requested.col("externalId")}=identifier."externalId"
      JOIN "ExternalSource" issuer ON issuer.slug=identifier.source AND issuer.issuer
      JOIN "Product" item ON item.id=identifier."entityId" AND ${notDeleted("item")}
      WHERE identifier."entityKind"=${entitySchema.enum.product} AND identifier.kind=${externalIdKind.enum.retailer_sku}
        AND ${notDeleted("identifier")}
        AND NOT EXISTS (
          SELECT 1 FROM "EntityExternalId" conflict
          WHERE conflict.source=identifier.source AND conflict."externalId"=identifier."externalId"
            AND conflict.kind IN (${externalIdKind.enum.retailer_sku},${externalIdKind.enum.asin}) AND conflict."entityId"<>identifier."entityId"
            AND ${notDeleted("conflict")}
        )
    )
    SELECT DISTINCT line."sourceOrderId", line."lineIndex", observation."vendorId", item.shortcode AS "productCode",
      item.id AS "productId", item.source, expense.shortcode AS "expenseCode",
      line.extraction->'candidate'->'lines'->line."lineIndex" AS "retainedLine"
    FROM ${acceptedLines} line
    JOIN "SourceOrderObservation" observation ON observation.id=line."sourceOrderId"
    JOIN "Purchase" target ON target.id=line."purchaseId" AND target."vendorId"=observation."vendorId" AND ${notDeleted("target")}
    JOIN "Expense" expense ON expense.id=line."expenseId" AND expense."purchaseId"=line."purchaseId"
      AND expense."productId" IS NULL AND ${notDeleted("expense")}
      AND ${expenseProductExpectedSql("expense")}
    JOIN identifiers item ON item."vendorId"=observation."vendorId"
      AND item."externalId"=line.extraction->'candidate'->'lines'->line."lineIndex"->>'sku'
    JOIN LATERAL (
      SELECT d."actorKind",d.kind,d.value FROM "Decision" d
      WHERE d.channel=${"assignment"}
        AND (d.subject='purchase:'||line."purchaseId"::text OR d.subject IN ${orderScopeSubjectsOfObservationSql(sql`observation.id`)})
        AND d.field='line:'||line."lineKey"
      ORDER BY d.at DESC,d.id DESC LIMIT 1
    ) choice ON choice."actorKind" IN (
        ${"system"},
        ${"agent"}
      )
      AND choice.kind=${"set"}
      AND choice.value->>'kind'=${"unresolved" satisfies z.infer<typeof preparedProductResolution>["kind"]}
    WHERE line."productId" IS NULL
      AND line.extraction->'candidate'->'lines'->line."lineIndex"->>'lineKind'=${expenseLineKindSchema.enum.principal}
      AND line.extraction->'candidate'->'lines'->line."lineIndex"->>'costType' IN (${costTypeSchema.enum.tools},${costTypeSchema.enum.materials})
      AND coalesce((line.extraction->'candidate'->'lines'->line."lineIndex"->>'amount')::numeric,0) >= 0
      AND lower(trim(item.name))=lower(trim(line.extraction->'candidate'->'lines'->line."lineIndex"->>'title'))
      AND NOT EXISTS (
        SELECT 1 FROM "DataException" waiver WHERE waiver."entityId"=expense.id
          AND waiver."check"=${dataCheck.enum.expense_product_resolution}
      )
      AND NOT ${productLinkHeld(sql`expense.id`)}
  `);
  return z.array(affectedSkuLine).parse(rows);
}

async function reconsiderRetainedImportProducts(
  db: Database,
  actor: ActorContext,
  targets: readonly LearnedSku[],
) {
  if (targets.length === 0) return;
  const precheck = await affectedLinesForLearnedSkus(db, actor, targets);
  if (precheck.length === 0) return;

  const commitAcceptedSourceOrderReconciliation =
    resolveCommitAcceptedReconciliation();

  await withMoneyLock(db, async (database) => {
    const candidates = (
      await affectedLinesForLearnedSkus(database, actor, targets)
    ).map((line) => ({
      line,
      requests: lineIdentifierRequests(line.source, line.retainedLine),
    }));
    if (candidates.length === 0) return;
    const owners = await findProductsByExternalIds(
      database,
      candidates.flatMap(({ requests }) => requests),
    );
    const profiles = new Map(
      (
        await loadTargetProfiles(
          database,
          candidates.map(({ line }) => line.productId),
        )
      ).map((profile) => [profile.id, profile]),
    );
    const sellers = await loadSellerVendors(
      database,
      candidates.map(({ line }) => line.vendorId),
    );
    const newlyBoundProducts: ProductId[] = [];
    for (const { line, requests } of candidates) {
      if (
        requests.some((request) =>
          owners
            .get(externalIdKey(request))
            ?.some((owner) => owner.id !== line.productId),
        )
      )
        continue;
      const targetProfile = profiles.get(line.productId);
      if (!targetProfile) continue;
      const seller = sellers.get(line.vendorId);
      const identity = await extractOrderLineStructuredIdentity(
        database,
        line.retainedLine,
        seller ? { ...seller, issuerSource: line.source } : null,
      );
      const query = orderLineProvenQuery(line.retainedLine, identity);
      if (!evaluateProvenIdentityMatch(query, targetProfile).proven) continue;
      try {
        await withTransactionDatabase(database, (candidateDb) =>
          commitAcceptedSourceOrderReconciliation(
            candidateDb,
            {
              sourceOrderId: line.sourceOrderId,
              resolution: {
                kind: "attach_only",
                lines: [
                  {
                    lineIndex: line.lineIndex,
                    expenseId: parseShortcodeFor("expense", line.expenseCode),
                    productId: parseShortcodeFor("product", line.productCode),
                  },
                ],
              },
            },
            { ...actor, channel: "system" },
          ),
        );
        newlyBoundProducts.push(line.productId);
      } catch (error) {
        log.warn("Accepted source refused automatic Product binding", {
          sourceOrderId: line.sourceOrderId,
          lineIndex: line.lineIndex,
          error: String(error),
        });
      }
    }
    if (newlyBoundProducts.length > 0) {
      await convergePhysicalCopyAcquisitionLinks(database, newlyBoundProducts, {
        ...actor,
        channel: "system",
      });
    }
  });
}

/** Reconsideration takes the money gate only after the catalog/photo transaction commits. */
export async function reconsiderRetainedImportProductsForProductsAfterCommit(
  tx: DrizzleTransaction,
  actor: ActorContext,
  productIds: ProductId[],
) {
  if (productIds.length === 0) return;
  await runAfterCommit(tx, {
    key: `retained-import-products-by-id:${actor.userId}`,
    items: productIds,
    flush: async (db, ids) => {
      await reconsiderRetainedImportProductsForProducts(db, actor, ids).catch(
        (error) =>
          log.warn("Retained Product reconsideration failed", { error }),
      );
    },
  });
}

/** Reconsideration for newly learned issuer SKUs: revisits only lines matching those learned SKUs. */
export async function reconsiderRetainedImportProductsAfterCommit(
  tx: DrizzleTransaction,
  actor: ActorContext,
  targets: LearnedSku[],
) {
  if (targets.length === 0) return;
  await runAfterCommit(tx, {
    key: `retained-import-products:${actor.userId}`,
    items: targets,
    flush: (db, learned) =>
      reconsiderRetainedImportProducts(db, actor, learned).catch((error) =>
        log.warn("Retained Product reconsideration failed", { error }),
      ),
  });
}
