import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entitySchema } from "@cubby/schemas/entity";
import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import type { ProductId } from "@cubby/schemas/identifiers";
import { cleanPublicProductTerms } from "@cubby/schemas/values/public-product-terms";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import {
  lockLiveGrant,
  type CaptureMember,
} from "~/domains/retailer-capture/server/repo/grants";
import { unattendedEnabled } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { ownedByReceipt } from "~/domains/retailer-capture/server/repo/purchase-scope";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import { quietHoursEnd } from "~/lib/household-date";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  actualExpense,
  expenseAcquisitionSql,
} from "~/server/db/computed/expense-aggregate-sql";
import { entityExternalId } from "~/server/db/external-identifier-tables";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, product, purchase, run, vendor } from "~/server/db/schema";
import {
  catalogResearchDoesNotApply,
  orderCatalogChecks,
} from "~/server/generic/data-quality/repo/checks/product";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  liveQualityGap,
  liveWaiver,
} from "~/server/generic/data-quality/repo/sql";

export const PRODUCT_RESEARCH_PREFIX = "product-research:";
const RESEARCH_WRITE_PREFIX = "product-research-write:";

type Candidate = {
  id: ProductId;
  shortcode: string;
  name: string;
  brand: string | null;
  model: string | null;
  size: string | null;
  color: string | null;
  clientKey: string;
};

const PAGE_SIZE = 32;
const scanPosition = z.object({ after: z.uuid() });
const { gap } = entityQualityCheckState.enum;
const productKind = entitySchema.enum.product;

/**
 * Product data makes one durable admission key. Changes to the Run, cover,
 * quantity or settlement don't authorize another public search. Owner
 * access and the quality gate are checked separately on every admission.
 */
function researchEvidenceKey() {
  const identity = sql`jsonb_build_array(1, ${product.id}, ${product.name}, ${vendor.name},
    ${product.model}, ${product.size}, ${product.color}, (
      SELECT array_agg(DISTINCT code."externalId" ORDER BY code."externalId")
      FROM ${entityExternalId} code
      WHERE code."entityId" = ${product.id} AND code."entityKind" = ${productKind}
        AND (code.kind = ${GTIN_KIND} OR code.source = ${GTIN_SOURCE})
        AND ${notDeleted("code")}
    ))`;
  return sql<string>`${PRODUCT_RESEARCH_PREFIX} || encode(sha256(convert_to(${identity}::text, 'UTF8')), 'hex')`;
}

const liveBrand = and(eq(vendor.id, product.brandId), notDeleted(vendor));
const recentCatalog = orderCatalogChecks();
const unwaivedGap = (
  check:
    | "product_brand"
    | "product_external_id"
    | "product_category"
    | "product_nutrition",
) =>
  sql`${recentCatalog[check]} = ${gap} AND NOT ${liveWaiver(productKind, check, product)}`;

/** A Product fact writer consumes the identity it just produced. This must
 * commit with the fact so the scheduler never sees it as new outside evidence. */
export async function recordProductResearchEvidenceKey(
  tx: DrizzleTransaction,
  productId: ProductId,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO ${observabilitySnapshot} ("key", "payload")
    SELECT ${RESEARCH_WRITE_PREFIX} || ${researchEvidenceKey()}, '{}'::jsonb
    FROM ${product} LEFT JOIN ${vendor} ON ${liveBrand}
    WHERE ${product.id} = ${productId} AND ${notDeleted(product)}
    ON CONFLICT ("key") DO NOTHING
  `);
}

function candidateRows(
  db: Database,
  member: CaptureMember,
  { only, after }: { only?: ProductId; after?: string },
) {
  return repositoryQueries(db).execute<Candidate>(sql`
    SELECT ${product.id} AS id, ${product.shortcode} AS shortcode,
      ${product.name} AS name, ${vendor.name} AS brand, ${product.model} AS model,
      ${product.size} AS size, ${product.color} AS color, research.key AS "clientKey"
    FROM ${product}
    LEFT JOIN ${vendor} ON ${liveBrand}
    LEFT JOIN "QualitySnapshot" quality
      ON quality."entityId" = ${product.id} AND quality.kind = ${productKind}
      AND quality."rulesVersion" = ${storedEntryFor("product").rulesVersion}
    CROSS JOIN LATERAL (
      SELECT count(*) > 0 AS owned,
        max(${expense.createdAt}) FILTER (
          WHERE ${expense.lineKind} = ${expenseLineKindSchema.enum.principal}
            AND ${expense.lineBasis} = ${expenseLineBasisSchema.enum.item_line}
        ) AS "latestItemization"
      FROM ${expense}
      JOIN ${purchase} ON ${purchase.id} = ${expense.purchaseId}
      WHERE ${expense.productId} = ${product.id}
        AND ${notDeleted(expense)} AND ${notDeleted(purchase)}
        AND ${actualExpense()} AND ${sql.raw(expenseAcquisitionSql('"Expense"'))}
        AND ${ownedByReceipt(member)}
    ) acquisition
    CROSS JOIN LATERAL (
      SELECT ${researchEvidenceKey()} AS key
    ) research
    WHERE ${notDeleted(product)}
      AND ${only ? sql`${product.id} = ${only}` : sql`true`}
      AND ${after ? sql`${product.id} > ${after}` : sql`true`}
      AND NOT (${catalogResearchDoesNotApply(product)})
      AND char_length(${product.name}) <= 120
      AND acquisition.owned
      AND NOT EXISTS (
        SELECT FROM ${observabilitySnapshot} written
        WHERE written.key = ${RESEARCH_WRITE_PREFIX} || research.key
      )
      AND (
        CASE WHEN quality.checks->>'product_brand' = ${gap}
          THEN ${liveQualityGap(productKind, "product_brand", product) ?? sql`false`} ELSE false END
        OR CASE WHEN quality.checks->>'product_external_id' = ${gap}
          THEN ${liveQualityGap(productKind, "product_external_id", product) ?? sql`false`} ELSE false END
        OR CASE WHEN quality.checks->>'product_category' = ${gap}
          THEN ${liveQualityGap(productKind, "product_category", product) ?? sql`false`} ELSE false END
        OR CASE WHEN quality.checks->>'product_nutrition' = ${gap}
          THEN ${unwaivedGap("product_nutrition")} ELSE false END
        OR (
          acquisition."latestItemization" >= now() - interval '7 days'
          AND (
            (${unwaivedGap("product_brand")})
            OR (${unwaivedGap("product_category")})
            OR (${unwaivedGap("product_external_id")})
          )
        )
      )
      ${
        only
          ? sql``
          : sql`
        -- includes-deleted: removing a Run does not restore the Product's search allowance.
        AND NOT EXISTS (SELECT 1 FROM ${run} WHERE ${run.clientKey} = research.key)
      `
      }
    ORDER BY ${product.id}
    LIMIT ${only ? 1 : PAGE_SIZE}
  `);
}

export async function nextUnattendedProductResearch(
  db: Database,
  member: CaptureMember,
  only?: ProductId,
) {
  if (only) {
    const { rows } = await candidateRows(db, member, { only });
    return rows.find((row) => cleanPublicProductTerms(row)) ?? null;
  }
  const q = repositoryQueries(db);
  const key = `product-research-scan:${member.ledgerPartyId}`;
  const [stored] = await q
    .select({ payload: observabilitySnapshot.payload })
    .from(observabilitySnapshot)
    .where(eq(observabilitySnapshot.key, key));
  const after = scanPosition.safeParse(stored?.payload).data?.after;
  const { rows } = await candidateRows(db, member, { after });
  const candidate = rows.find((row) => cleanPublicProductTerms(row));
  if (candidate) return candidate;
  // Move past a full page of private-looking names without creating Runs or
  // sending those terms. Wrap on the following poll so new evidence can enter.
  const last = rows.length === PAGE_SIZE ? rows.at(-1) : undefined;
  if (last || after) {
    const payload = last ? { after: last.id } : {};
    await q
      .insert(observabilitySnapshot)
      .values({ key, payload })
      .onConflictDoUpdate({
        target: observabilitySnapshot.key,
        set: { payload },
      });
  }
  return null;
}

/**
 * Run admission already identified the grant. Recheck it, member consent and
 * Product ownership under the writer's transaction before spending or saving.
 */
export async function scheduledProductResearchAllowed(
  db: Database,
  member: CaptureMember,
  scope: { productId: ProductId; grantId: string; clientKey: string | null },
) {
  if (quietHoursEnd() || !scope.clientKey?.startsWith(PRODUCT_RESEARCH_PREFIX))
    return false;
  return withTransactionDatabase(db, async (tx) => {
    if (
      (await lockLiveGrant(tx, member, scope.grantId)) ||
      !(await unattendedEnabled(tx, member.ledgerPartyId)) ||
      !(await findActivePurchaseAgentGrant(tx, member.userId, undefined, {
        lock: true,
      }))
    )
      return false;
    const [target] = await repositoryQueries(tx)
      .select({ id: product.id })
      .from(product)
      .where(and(eq(product.id, scope.productId), notDeleted(product)))
      .for("no key update");
    if (!target) return false;
    const selected = await nextUnattendedProductResearch(
      tx,
      member,
      scope.productId,
    );
    return selected?.clientKey === scope.clientKey;
  });
}
