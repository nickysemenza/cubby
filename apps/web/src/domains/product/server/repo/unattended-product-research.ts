import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { entitySchema } from "@cubby/schemas/entity";
import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import { GTIN_KIND, GTIN_SOURCE } from "@cubby/schemas/external-id";
import type { ProductId } from "@cubby/schemas/identifiers";
import { cleanPublicProductTerms } from "@cubby/schemas/values/public-product-terms";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import {
  lockLiveGrant,
  type CaptureMember,
} from "~/domains/retailer-capture/server/repo/grants";
import { unattendedEnabled } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { ownedByReceipt } from "~/domains/retailer-capture/server/repo/purchase-scope";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db";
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
import { catalogResearchDoesNotApply } from "~/server/generic/data-quality/repo/checks/product";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";

export const PRODUCT_RESEARCH_PREFIX = "product-research:";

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
const { gap, waived } = entityQualityCheckState.enum;
const productKind = entitySchema.enum.product;

/**
 * Product data makes one durable admission key. Changes to the Run, cover,
 * quantity or settlement don't authorize another public search. Owner
 * access and the quality gate are checked separately on every admission.
 */
function candidateRows(
  db: Database,
  member: CaptureMember,
  { only, after }: { only?: ProductId; after?: string },
) {
  const identity = sql`jsonb_build_array(1, ${product.id}, ${product.name}, ${vendor.name},
    ${product.model}, ${product.size}, ${product.color}, (
      SELECT array_agg(DISTINCT code."externalId" ORDER BY code."externalId")
      FROM ${entityExternalId} code
      WHERE code."entityId" = ${product.id} AND code."entityKind" = ${productKind}
        AND (code.kind = ${GTIN_KIND} OR code.source = ${GTIN_SOURCE})
        AND ${notDeleted("code")}
    ))`;
  return repositoryQueries(db).execute<Candidate>(sql`
    SELECT ${product.id} AS id, ${product.shortcode} AS shortcode,
      ${product.name} AS name, ${vendor.name} AS brand, ${product.model} AS model,
      ${product.size} AS size, ${product.color} AS color, research.key AS "clientKey"
    FROM ${product}
    LEFT JOIN ${vendor} ON ${vendor.id} = ${product.brandId} AND ${notDeleted(vendor)}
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
      SELECT ${PRODUCT_RESEARCH_PREFIX} || encode(sha256(convert_to(${identity}::text, 'UTF8')), 'hex') AS key
    ) research
    WHERE ${notDeleted(product)}
      AND ${only ? sql`${product.id} = ${only}` : sql`true`}
      AND ${after ? sql`${product.id} > ${after}` : sql`true`}
      AND NOT (${catalogResearchDoesNotApply(product)})
      AND char_length(${product.name}) <= 120
      AND acquisition.owned
      AND (
        quality.checks->>'product_brand' = ${gap}
        OR quality.checks->>'product_external_id' = ${gap}
        OR quality.checks->>'product_category' = ${gap}
        OR quality.checks->>'product_nutrition' = ${gap}
        OR (
          acquisition."latestItemization" >= now() - interval '7 days'
          AND (
            (${product.brandId} IS NULL AND quality.checks->>'product_brand' IS DISTINCT FROM ${waived})
            OR (${product.categoryId} IS NULL AND quality.checks->>'product_category' IS DISTINCT FROM ${waived})
            OR (
              ${product.model} IS NULL
              AND quality.checks->>'product_external_id' IS DISTINCT FROM ${waived}
              AND NOT EXISTS (
                SELECT 1 FROM ${entityExternalId} identifier
                WHERE identifier."entityId" = ${product.id} AND identifier."entityKind" = ${productKind}
                  AND ${notDeleted("identifier")}
              )
            )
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
      !(await findActivePurchaseAgentGrant(tx, member.userId))
    )
      return false;
    const selected = await nextUnattendedProductResearch(
      tx,
      member,
      scope.productId,
    );
    return selected?.clientKey === scope.clientKey;
  });
}
