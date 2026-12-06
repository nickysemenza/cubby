import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entitySchema } from "@cubby/schemas/entity";
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { gapWorkClass } from "@cubby/schemas/kernel/stage";
import { mailboxClassification } from "@cubby/schemas/mailbox-research";
import {
  nocTopologyData,
  sourcesOverviewData,
} from "@cubby/schemas/observability";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { runStatus } from "@cubby/schemas/run-fields";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { acceptedOrderPurchasesSql } from "~/server/domains/purchase-import/repo/accepted-order-read";
import { runStalledSql } from "~/server/domains/run/repo/run-rollup";
import { productionKernel } from "~/server/kernel/kernel";
import { scopeGapRecordsSql } from "~/server/kernel/work";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";
import type { ScheduledPassEntry } from "~/server/machinery/household/rpc";

import { qualityRules } from "./cohorts";
import { attachmentSearchSql } from "./coverage";
import { emailEvidenceCtes, emailFunnelCounts } from "./email";
import { reportRow } from "./query";

const n = z.int().nonnegative();
const schema = z.object({
  availableVendors: nocTopologyData.shape.availableVendors,
  mail: sourcesOverviewData.shape.globalEmailFunnel
    .omit({ approximateInboxNote: true })
    .extend({ kept: n, dropped: n }),
  media: sourcesOverviewData.shape.attachmentSearch,
  purchases: n,
  expenses: n,
  orders: n,
  linkedOrders: n,
  transactions: n,
  fundedPurchases: n,
  products: n,
  identifiedProducts: n,
  externalIds: n,
  household: n,
  activeRuns: n,
  quietHeldCount: n,
  stalledRuns: n,
  needsYouCount: n,
  openQualityChecks: n,
});
const querySchema = schema.extend({
  activeRunIds: z.array(z.string()),
});

async function readMachineryQuietState(): Promise<{
  runs: ActiveRunSummary[];
  passes: ScheduledPassEntry[];
}> {
  const stub = getHouseholdMachineryStub();
  if (!stub) return { runs: [], passes: [] };
  try {
    const [runs, passes] = await Promise.all([
      retryDoCall<ActiveRunSummary[]>(
        () => stub.listRuns({ includeFinished: false, limit: 200 }),
        {
          maxAttempts: 2,
        },
      ),
      retryDoCall<ScheduledPassEntry[]>(() => stub.listScheduledPasses(), {
        maxAttempts: 2,
      }),
    ]);
    return { runs, passes };
  } catch {
    return { runs: [], passes: [] };
  }
}

/** Period counts follow received mail, placed Shop orders and newly recorded purchases.
 * Linked rows follow their purchase cohort even if the linked record is older. */
export async function readNocEvidence(
  db: Database,
  since: string | undefined,
  vendorId?: string,
) {
  const period = (at: SQL) =>
    since ? sql`AND ${at} >= ${since}::timestamp` : sql``;
  const vendor = (id: SQL) =>
    vendorId ? sql`AND ${id}::text = ${vendorId}` : sql``;
  const kind = entitySchema.enum;
  const householdKinds = sql`(${kind.inventory},${kind.recipe},${kind.planting},${kind.project})`;
  const scopedIds = sql`SELECT id FROM selected`;
  const quietHeld = sql`"waitCause"=${kernelWaitCause.enum.quiet_hours} AND "availableAt">now() AND "claimToken" IS NULL`;
  const registry = (await productionKernel()).registry;
  const needsYou = scopeGapRecordsSql(registry, {
    workClass: gapWorkClass.enum.member_hold,
    memberPartyId: null,
  });
  const [row, machinery] = await Promise.all([
    reportRow(
      db,
      querySchema,
      sql`WITH ${emailEvidenceCtes(since, vendorId)},
    all_purchases AS MATERIALIZED (
      SELECT p.id,p."vendorId",p."defaultProjectId",p."runId" FROM "Purchase" p
      WHERE ${notDeleted("p")} ${period(sql`p."createdAt"`)}
    ), ${
      vendorId
        ? sql`all_vendor_emails AS (
      SELECT e.id, original."vendorId"
      FROM base_emails e
      JOIN "OrderMail" original ON original.id = e."orderMailId"
        AND original."ledgerPartyId" = e."ledgerPartyId"
      WHERE original."vendorId" IS NOT NULL
      UNION
      SELECT e.id, p."vendorId"
      FROM ${acceptedOrderPurchasesSql} accepted
      JOIN base_emails e ON e.id = accepted."emailId" AND e."ledgerPartyId" = accepted."ledgerPartyId"
      JOIN "Purchase" p ON p.id = accepted."boundPurchaseId" AND ${notDeleted("p")}
      WHERE accepted."emailId" IS NOT NULL AND p."vendorId" IS NOT NULL
    ), `
        : sql``
    }vendor_activity AS (
      SELECT v.shortcode,v.name,coalesce(m.n,0) AS "emailCount",coalesce(p.n,0) AS "purchaseCount"
      FROM "Vendor" v
      LEFT JOIN (SELECT "vendorId",count(*)::int AS n FROM ${vendorId ? sql`all_vendor_emails` : sql`attribution`} GROUP BY 1) m ON m."vendorId"=v.id
      LEFT JOIN (SELECT "vendorId",count(*)::int AS n FROM all_purchases GROUP BY 1) p ON p."vendorId"=v.id
      WHERE ${notDeleted("v")} AND v."systemKey" IS NULL AND (m.n>0 OR p.n>0)
      ORDER BY coalesce(m.n,0)+coalesce(p.n,0) DESC,v.name,v.shortcode LIMIT 30
    ), emails AS MATERIALIZED (
      SELECT * FROM f ${vendorId ? sql`WHERE id IN (SELECT id FROM attribution WHERE "vendorId"::text=${vendorId})` : sql``}
    ), mail_counts AS (
      SELECT ${emailFunnelCounts},
        count(*) FILTER (WHERE NOT coalesce(failed,false) AND classification IS DISTINCT FROM ${mailboxClassification.enum.unrelated})::int AS kept,
        count(*) FILTER (WHERE NOT coalesce(failed,false) AND classification=${mailboxClassification.enum.unrelated})::int AS dropped
      FROM emails f
    ), purchases AS (SELECT * FROM all_purchases WHERE true ${vendor(sql`"vendorId"`)}),
    orders AS (
      SELECT s.id,p.id AS "linkedPurchaseId" FROM "ShopOrder" s LEFT JOIN "Purchase" p ON p.id=s."linkedPurchaseId" AND ${notDeleted("p")}
      WHERE ${notDeleted("s")} AND s.source<>${shopOrderSource.enum.shipment}
      ${period(sql`coalesce(s."placedAt",s."firstSeenAt")`)} ${vendor(sql`coalesce(s."vendorId",p."vendorId")`)}
    ), expenses AS (SELECT e.* FROM "Expense" e JOIN purchases p ON p.id=e."purchaseId" WHERE ${notDeleted("e")}),
    products AS (
      SELECT p.id,p."ingredientId" FROM "Product" p WHERE ${notDeleted("p")} AND
      (p.id IN (SELECT "productId" FROM expenses)
       OR p.id IN (SELECT c."entityId" FROM "EntityExternalId" c JOIN "ExternalSource" s ON s.slug=c.source
         WHERE ${notDeleted("c")} AND c."entityKind"=${kind.product}
         ${period(sql`c."createdAt"`)} ${vendor(sql`s."vendorId"`)}))
    ),
    allocations AS (SELECT DISTINCT a."purchaseId",a."transactionId" FROM "FinancialTransactionAllocation" a
      JOIN purchases p ON p.id=a."purchaseId" JOIN "FinancialTransaction" t ON t.id=a."transactionId" AND ${notDeleted("t")} WHERE ${notDeleted("a")}),
    commerce AS (
      SELECT id FROM purchases UNION SELECT id FROM expenses UNION SELECT id FROM emails UNION SELECT id FROM orders
      UNION SELECT id FROM products UNION SELECT "transactionId" FROM allocations
    ), related_ids AS (
      SELECT id FROM commerce UNION SELECT "defaultProjectId" FROM purchases UNION SELECT "projectId" FROM expenses
      UNION SELECT i.id FROM "InventoryEntry" i JOIN products p ON p.id=i."productId" WHERE ${notDeleted("i")}
      UNION SELECT g.id FROM "Planting" g JOIN products p ON p.id=g."sourceProductId" WHERE ${notDeleted("g")}
      UNION SELECT s."recipeId" FROM "RecipeSectionIngredient" l JOIN products p ON p."ingredientId"=l."ingredientId"
        JOIN "RecipeSection" s ON s.id=l."recipeSectionId" AND ${notDeleted("s")} WHERE ${notDeleted("l")}
      UNION SELECT a."imageId" FROM "EntityAttachment" a WHERE a."entityId" IN (SELECT id FROM commerce) AND ${notDeleted("a")}
    ), selected AS MATERIALIZED (
      SELECT e.id,e.kind FROM "Entity" e WHERE ${notDeleted("e")} AND (e.id IN (SELECT id FROM related_ids)
      ${vendorId ? sql`` : sql`OR (true ${period(sql`e."createdAt"`)})`})
    ), rules AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(qualityRules())}::jsonb) AS r(kind text,key text,version int)
    ), claims AS (
      SELECT c.id,c."entityId" FROM "EntityExternalId" c JOIN selected s ON s.id=c."entityId" AND s.kind=${kind.product} WHERE ${notDeleted("c")}
    ), runs AS (
      SELECT "Run".id,${runStalledSql({ population: true })} AS stalled FROM "Run"
      LEFT JOIN "VendorAccount" account ON account.id="Run"."vendorAccountId" AND ${notDeleted("account")}
      WHERE ${notDeleted("Run")} AND "Run"."retiredAt" IS NULL AND "Run".status=${runStatus.enum.running}
      ${vendor(sql`coalesce("Run"."vendorId",account."vendorId")`)}
    ), quiet_holds AS (
      SELECT 1 FROM "ScopeDirty" WHERE ${quietHeld} ${vendorId ? sql`AND "scopeKey" IN (SELECT id::text FROM selected)` : sql``}
      UNION ALL SELECT 1 FROM "Ask" WHERE ${quietHeld} AND state=${askState.enum.queued} AND "cancelledAt" IS NULL
        ${
          vendorId
            ? sql`AND id IN (SELECT "askId" FROM "AskScope" WHERE "cancelledAt" IS NULL
          AND ("runId" IN (SELECT id FROM runs) OR "scopeKey" IN (SELECT id::text FROM selected)))`
            : sql``
        }
    ), media AS (${attachmentSearchSql(scopedIds)})
    SELECT coalesce((SELECT jsonb_agg(to_jsonb(v) ORDER BY v."emailCount"+v."purchaseCount" DESC,v.name,v.shortcode) FROM vendor_activity v),'[]'::jsonb) AS "availableVendors",
      (SELECT to_jsonb(m) FROM mail_counts m) AS mail,(SELECT to_jsonb(m) FROM media m) AS media,
      (SELECT count(*)::int FROM purchases) AS purchases,(SELECT count(*)::int FROM expenses) AS expenses,
      (SELECT count(*)::int FROM orders) AS orders,(SELECT count("linkedPurchaseId")::int FROM orders) AS "linkedOrders",
      (SELECT count(DISTINCT "transactionId")::int FROM allocations) AS transactions,(SELECT count(DISTINCT "purchaseId")::int FROM allocations) AS "fundedPurchases",
      (SELECT count(*)::int FROM selected WHERE kind=${kind.product}) AS products,(SELECT count(DISTINCT "entityId")::int FROM claims) AS "identifiedProducts",
      (SELECT count(*)::int FROM claims) AS "externalIds",(SELECT count(*)::int FROM selected WHERE kind IN ${householdKinds}) AS household,
      (SELECT count(*)::int FROM runs) AS "activeRuns",(SELECT count(*)::int FROM runs WHERE stalled) AS "stalledRuns",
      coalesce((SELECT jsonb_agg(id::text) FROM runs),'[]'::jsonb) AS "activeRunIds",
      (SELECT count(*)::int FROM quiet_holds) AS "quietHeldCount",
      (SELECT count(DISTINCT (w.entity,w.shortcode,w.cluster))::int FROM (${needsYou}) w JOIN selected s ON s.id=w.id AND s.kind=w.entity) AS "needsYouCount",
      (SELECT count(*)::int FROM selected s JOIN "QualitySnapshot" q ON q."entityId"=s.id
        JOIN rules r ON r.kind=s.kind AND r.version=q."rulesVersion" WHERE q.checks->>r.key=${entityQualityCheckState.enum.gap}) AS "openQualityChecks"`,
    ),
    readMachineryQuietState(),
  ]);

  const nowMs = Date.now();
  const activeRunIdSet = new Set(row.activeRunIds);
  const quietHeldRuns = machinery.runs.filter(
    (entry) =>
      entry.finishedAt === null &&
      (!vendorId || activeRunIdSet.has(entry.runId)) &&
      (entry.yieldedToDaylight ||
        (entry.waitingCause === kernelWaitCause.enum.quiet_hours &&
          entry.retryAt !== null &&
          Date.parse(entry.retryAt) > nowMs)),
  ).length;
  const quietHeldPasses = vendorId
    ? 0
    : machinery.passes.filter(
        (pass) =>
          pass.state !== "idle" &&
          pass.state !== "running" &&
          pass.claimToken === null &&
          (pass.yieldedToDaylight ||
            (pass.waitCause === kernelWaitCause.enum.quiet_hours &&
              pass.nextDueAt !== null &&
              Date.parse(pass.nextDueAt) > nowMs)),
      ).length;

  const { activeRunIds: _activeRunIds, ...evidence } = row;
  return {
    ...evidence,
    quietHeldCount: evidence.quietHeldCount + quietHeldRuns + quietHeldPasses,
  };
}
