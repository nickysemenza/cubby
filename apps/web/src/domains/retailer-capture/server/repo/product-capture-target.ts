import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import {
  parseEntityId,
  type ProductId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  captureProductLineBinding,
  productCaptureResult,
  type CaptureLineBinding,
  type ProductCaptureInput,
} from "@cubby/schemas/product-capture-research";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { browserHostMatchesDomain } from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { purchaseOrderUrl } from "@cubby/schemas/vendor";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { completedPublicResearchResultForRun } from "~/domains/product/server/repo/public-product-research";
import { PRODUCT_RESEARCH_PREFIX } from "~/domains/product/server/repo/unattended-product-research";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { acceptedOrderLinesBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  product,
  purchase,
  run,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

import { isForbiddenBrowserHost } from "../policy/browser-policy";
import { namesOrder } from "../policy/unattended-repair";
import { signedInSince } from "./browser-evidence";
import { memberAccounts, type AccountRow, type CaptureMember } from "./grants";
import { provingOrder } from "./history-walk";
import { memberOwnsPurchase } from "./purchase-scope";
import { resolveStoreVendor } from "./store-resolver";

const CAPTURE_PRODUCT_KEY = "product-capture-research:";
export const CAPTURE_PRODUCT_EVIDENCE = "product_capture_evidence";

const readyResearch = and(
  eq(run.purpose, runPurpose.enum.purchase_repair),
  eq(run.trigger, runTrigger.enum.scheduled),
  eq(run.status, runStatus.enum.completed),
  notDeleted(run),
  isNull(run.retiredAt),
  sql`starts_with(${run.clientKey}, ${PRODUCT_RESEARCH_PREFIX})`,
  completedPublicResearchResultForRun,
);

const recentCaptureRun = sql`starts_with(${run.clientKey}, ${CAPTURE_PRODUCT_KEY})`;
const captureAccessStops = [
  productCaptureResult.enum.sign_in,
  productCaptureResult.enum.challenge,
  productCaptureResult.enum.identity,
];
const captureFinishedResults = [
  productCaptureResult.enum.verified,
  productCaptureResult.enum.unresolved,
  productCaptureResult.enum.timeout,
];

const candidateLine = captureProductLineBinding.extend({
  productId: z.uuid(),
  vendorId: z.uuid(),
  accountId: z.uuid(),
  orderNumber: z.string(),
  knownOrderNumber: z.string().nullable(),
  acceptedOrderNumber: z.string().nullable(),
  checksum: z.string(),
  savedUrl: z.string().nullable(),
  title: z.string().trim().min(1).max(300),
  color: z.string().trim().max(100).nullable(),
  size: z.string().trim().max(100).nullable(),
  sku: z.string().trim().max(120).nullable(),
  siblings: z.array(z.string()),
});
type CaptureLine = z.infer<typeof candidateLine>;

async function captureProductLines(
  db: Database,
  member: CaptureMember,
  productId: ProductId,
  exact?: CaptureLineBinding,
) {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT ${purchase.id} AS "purchaseId", ${expense.id} AS "expenseId",
      ${sourceOrderObservation.id} AS "observationId", ln."lineKey",
      ${product.id} AS "productId", ${purchase.vendorId} AS "vendorId",
      ${purchase.vendorAccountId} AS "accountId", ${purchase.orderId} AS "knownOrderNumber",
      ln.extraction->'candidate'->>'orderId' AS "acceptedOrderNumber",
      coalesce(${purchase.orderId}, ln.extraction->'candidate'->>'orderId') AS "orderNumber",
      ${sourceOrderObservation.checksum}, (
        SELECT locator."detailUrl" FROM "BrowserOrderLocator" locator
        WHERE locator."purchaseId" = ${purchase.id}
          AND locator."ledgerPartyId" = ${member.ledgerPartyId}
          AND locator."vendorId" = ${purchase.vendorId}
          AND locator."detailUrl" IS NOT NULL
        ORDER BY locator."updatedAt" DESC LIMIT 1
      ) AS "savedUrl",
      item->>'title' AS title, item->>'color' AS color, item->>'size' AS size, item->>'sku' AS sku,
      ARRAY(
        SELECT sibling->>'title'
        FROM jsonb_array_elements(ln.extraction->'candidate'->'lines') WITH ORDINALITY AS siblings(sibling, position)
        WHERE position - 1 <> ln."lineIndex" AND sibling->>'title' IS NOT NULL
      ) AS siblings
    FROM ${expense}
    JOIN ${product} ON ${product.id} = ${expense.productId} AND ${notDeleted(product)}
    JOIN ${purchase} ON ${purchase.id} = ${expense.purchaseId} AND ${notDeleted(purchase)}
    JOIN LATERAL ${acceptedOrderLinesBoundToSql((id) => sql`${id} = ${purchase.id}`)} ln
      ON ln."expenseId" = ${expense.id} AND ln."purchaseId" = ${purchase.id}
    JOIN ${sourceOrderObservation} ON ${sourceOrderObservation.id} = ln."sourceOrderId"
    CROSS JOIN LATERAL (
      SELECT ln.extraction->'candidate'->'lines'->ln."lineIndex" AS item
    ) source
    WHERE ${expense.productId} = ${productId} AND ${notDeleted(expense)} AND NOT ${expense.future}
      AND ${expense.lineKind} = ${expenseLineKindSchema.enum.principal}
      AND ${expense.lineBasis} = ${expenseLineBasisSchema.enum.item_line}
      AND ${memberOwnsPurchase(member)}
      AND ${sourceOrderObservation.ledgerPartyId} = ${member.ledgerPartyId}
      AND ${sourceOrderObservation.vendorId} = ${purchase.vendorId}
      AND ${purchase.vendorAccountId} IS NOT NULL
      ${
        exact
          ? sql`AND ${expense.id} = ${exact.expenseId} AND ${purchase.id} = ${exact.purchaseId}
        AND ${sourceOrderObservation.id} = ${exact.observationId} AND ln."lineKey" = ${exact.lineKey}`
          : sql``
      }
    ORDER BY ${sourceOrderObservation.createdAt} DESC, ${sourceOrderObservation.id}, ln."lineKey"
    LIMIT ${exact ? 1 : 12}
  `);
  return rows.flatMap((row) => {
    const found = candidateLine.safeParse(row).data;
    if (!found) return [];
    if (
      found.knownOrderNumber &&
      found.acceptedOrderNumber &&
      normalizeOrderKey(found.knownOrderNumber) !==
        normalizeOrderKey(found.acceptedOrderNumber)
    )
      return [];
    return [found];
  });
}

export async function captureOrderTitles(db: Database, line: CaptureLine) {
  const rows = await repositoryQueries(db)
    .select({ title: expense.name })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, parseEntityId("purchase", line.purchaseId)),
        eq(expense.lineKind, expenseLineKindSchema.enum.principal),
        notDeleted(expense),
        sql`${expense.id} <> ${line.expenseId}`,
      ),
    );
  return [...line.siblings, ...rows.map(({ title }) => title)];
}

export async function captureStoreAllows(
  db: Database,
  member: CaptureMember,
  account: AccountRow,
  address: string,
) {
  const allowed = verifiedPageUrl(address);
  if (allowed !== address) return false;
  const host = new URL(address).hostname;
  if (isForbiddenBrowserHost(host)) return false;
  const homeHost = URL.parse(account.website ?? "")?.hostname;
  if (
    ![...account.browserDomains, ...(homeHost ? [homeHost] : [])].some(
      (domain) => browserHostMatchesDomain(host, domain),
    )
  )
    return false;
  const store = await resolveStoreVendor(db, member, host);
  return (
    store.kind === "resolved" &&
    store.account?.vendorAccountId === account.vendorAccountId
  );
}

const captureLineKey = (line: CaptureLine) =>
  sha256CanonicalJson([
    1,
    line.purchaseId,
    line.expenseId,
    line.observationId,
    line.lineKey,
    line.checksum,
    line.vendorId,
    line.accountId,
    line.orderNumber,
    line.title,
    line.color,
    line.size,
    line.sku,
    line.siblings,
  ]);

export async function liveProductCaptureSource(
  db: Database,
  member: CaptureMember,
  scope: ProductCaptureInput,
) {
  const id = parseEntityId("product", scope.productId);
  const [[line], [account], [prior]] = await Promise.all([
    captureProductLines(db, member, id, scope.binding),
    memberAccounts(db, member, {
      vendorAccountIds: [parseEntityId("vendorAccount", scope.accountId)],
    }),
    repositoryQueries(db)
      .select({ id: run.id })
      .from(run)
      .where(
        and(
          readyResearch,
          eq(run.id, parseEntityId("run", scope.publicRunId)),
          eq(run.actorUserId, member.userId),
          eq(run.ledgerPartyId, member.ledgerPartyId),
          sql`${run.input}->>'productId' = ${scope.productId}`,
        ),
      ),
  ]);
  return line &&
    account &&
    prior &&
    account.vendorId === scope.vendorId &&
    account.vendorId === line.vendorId &&
    account.vendorAccountId === line.accountId &&
    scope.evidenceKey === (await captureLineKey(line)) &&
    (await captureStoreAllows(db, member, account, scope.visit.url))
    ? { line, account }
    : null;
}

async function latestStoreStop(
  db: Database,
  member: CaptureMember,
  account: AccountRow,
) {
  const [stopped] = await repositoryQueries(db)
    .select({ at: run.endedAt })
    .from(run)
    .where(
      and(
        recentCaptureRun,
        eq(
          run.vendorAccountId,
          parseEntityId("vendorAccount", account.vendorAccountId),
        ),
        eq(run.ledgerPartyId, member.ledgerPartyId),
        eq(run.actorUserId, member.userId),
        notDeleted(run),
        inArray(sql`${run.input}->>'result'`, captureAccessStops),
      ),
    )
    .orderBy(desc(run.endedAt), desc(run.id))
    .limit(1);
  return stopped?.at ?? null;
}

type Plan = {
  line: CaptureLine;
  account: AccountRow;
  publicRunId: RunId;
  evidenceKey: string;
  orderNumber: string;
  historyUrl: string | null;
  directUrl: string | null;
  knownOrder?: { purchaseId: string; url: string };
  restoredBy?: string;
};

async function planLine(
  db: Database,
  line: CaptureLine,
  { member, grantId }: { member: CaptureMember; grantId: string },
  publicRunId: RunId,
): Promise<Plan | null> {
  const [account] = await memberAccounts(db, member, {
    vendorAccountIds: [parseEntityId("vendorAccount", line.accountId)],
  });
  if (!account || account.vendorId !== line.vendorId) return null;
  const stopped = await latestStoreStop(db, member, account);
  const restoration =
    stopped &&
    (await provingOrder(db, member, account, { grantId, at: stopped }));
  if (stopped && !restoration) return null;
  if (
    !stopped &&
    !(
      await repositoryQueries(db).execute<{ eligible: boolean }>(
        sql`SELECT ${signedInSince(account, true)} AS eligible`,
      )
    ).rows[0]?.eligible
  )
    return null;
  const orderNumber = normalizeOrderKey(line.orderNumber);
  if (!orderNumber) return null;
  const historyUrl =
    account.historyBookmark && verifiedPageUrl(account.historyBookmark);
  const history =
    historyUrl &&
    !/[?#]/u.test(historyUrl) &&
    (await captureStoreAllows(db, member, account, historyUrl))
      ? historyUrl
      : null;
  let directUrl: string | null = null;
  for (const start of line.knownOrderNumber
    ? [
        line.savedUrl,
        purchaseOrderUrl({ ...account, orderId: line.knownOrderNumber }),
      ]
    : []) {
    const url = start && verifiedPageUrl(start);
    if (
      url &&
      (await captureStoreAllows(db, member, account, url)) &&
      (await namesOrder(new URL(url), { orderNumber }, history))
    ) {
      directUrl = url;
      break;
    }
  }
  const known =
    restoration || (history && (await provingOrder(db, member, account)));
  const knownOrder =
    known &&
    !directUrl &&
    (await captureStoreAllows(db, member, account, known.url))
      ? { purchaseId: known.purchaseId, url: known.url }
      : undefined;
  if (!directUrl && (!history || !knownOrder)) return null;
  return {
    line,
    account,
    publicRunId,
    evidenceKey: await captureLineKey(line),
    orderNumber,
    historyUrl: history,
    directUrl,
    knownOrder,
    ...(restoration && { restoredBy: restoration.commandId }),
  };
}

export async function* productCapturePlans(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
  only?: { publicRunId: RunId; binding: CaptureLineBinding },
) {
  const { member } = grant;
  const proven = await repositoryQueries(db)
    .select({
      id: run.id,
      productId: sql<string>`${run.input}->>'productId'`,
    })
    .from(run)
    .where(
      and(
        readyResearch,
        eq(run.actorUserId, member.userId),
        eq(run.ledgerPartyId, member.ledgerPartyId),
        only
          ? eq(run.id, only.publicRunId)
          : sql`NOT EXISTS (
      SELECT 1 FROM "Run" captured
      WHERE captured."ledgerPartyId" = ${member.ledgerPartyId}
        AND captured.input->>'publicRunId' = ${run.id}::text
        AND starts_with(captured."clientKey", ${CAPTURE_PRODUCT_KEY})
        AND ${notDeleted("captured")}
        AND ${inArray(sql`captured.input->>'result'`, captureFinishedResults)}
    )`,
      ),
    )
    .orderBy(desc(run.endedAt), desc(run.id))
    .limit(only ? 1 : 24);
  for (const prior of proven) {
    const productId = parseEntityId("product", prior.productId);
    const lines = await captureProductLines(
      db,
      member,
      productId,
      only?.binding,
    );
    for (const line of lines) {
      const plan = await planLine(db, line, grant, prior.id);
      if (plan) yield plan;
    }
  }
}

export const productCaptureKey = (plan: Plan, revision: string) =>
  sha256CanonicalJson([
    plan.line.productId,
    plan.evidenceKey,
    plan.directUrl,
    plan.historyUrl,
    plan.knownOrder ?? null,
    revision,
    plan.restoredBy ?? null,
  ]).then((hash) => CAPTURE_PRODUCT_KEY + hash);

export function productCaptureBusy(db: Database, member: CaptureMember) {
  return repositoryQueries(db).$count(
    run,
    and(
      eq(run.ledgerPartyId, member.ledgerPartyId),
      recentCaptureRun,
      inArray(run.status, [runStatus.enum.running]),
      notDeleted(run),
      isNull(run.retiredAt),
    ),
  );
}
