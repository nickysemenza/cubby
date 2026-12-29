import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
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
  productCaptureInput,
  productCaptureResult,
  type CaptureLineBinding,
  type ProductCaptureInput,
} from "@cubby/schemas/product-capture-research";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { browserHostMatchesDomain } from "@cubby/schemas/values/browser-domains";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { purchaseOrderUrl } from "@cubby/schemas/vendor";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { completedPublicResearchResultForRun } from "~/domains/product/server/repo/public-product-research";
import { PRODUCT_RESEARCH_PREFIX } from "~/domains/product/server/repo/unattended-product-research";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { acceptedOrderLinesBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import type { Database } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  ledgerParty,
  product,
  purchase,
  run,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";

import { isForbiddenBrowserHost } from "../policy/browser-policy";
import {
  claimedDayIsInferred,
  ItemizationRefused,
  provesTotal,
} from "../policy/printed-order";
import { namesOrder } from "../policy/unattended-repair";
import { signedInSince } from "./browser-evidence";
import { memberAccounts, type AccountRow, type CaptureMember } from "./grants";
import { proveAccountOrderPage, provingOrder } from "./history-walk";
import { memberOwnsPurchase } from "./purchase-scope";
import { recordedPayments } from "./recorded-payments";
import { resolveStoreVendor } from "./store-resolver";

const CAPTURE_PRODUCT_KEY = "product-capture-research:";
export const CAPTURE_PRODUCT_EVIDENCE = "product_capture_evidence";

const readyResearch = and(
  eq(run.purpose, runPurpose.enum.purchase_repair),
  eq(run.trigger, runTrigger.enum.scheduled),
  eq(run.cause, "scheduled"),
  eq(run.status, runStatus.enum.completed),
  notDeleted(run),
  isNull(run.retiredAt),
  isNotNull(run.endedAt),
  sql`starts_with(${run.clientKey}, ${PRODUCT_RESEARCH_PREFIX})`,
  completedPublicResearchResultForRun(),
);

const recentCaptureRun = sql`starts_with(${run.clientKey}, ${CAPTURE_PRODUCT_KEY})`;
const PAGE_SIZE = 24;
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
  acceptedDay: z.iso.date().nullable(),
  acceptedTotal: z.number().finite().nullable(),
  acceptedCurrency: z.string().nullable(),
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
      ln.extraction->'candidate'->>'orderedAt' AS "acceptedDay",
      ln.extraction->'candidate'->'printedGrandTotal' AS "acceptedTotal",
      ln.extraction->'candidate'->>'currency' AS "acceptedCurrency",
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

/** Account contact labels are identity evidence; receipt, delivery and billing
 * addresses are not. Compare inside the Worker and retain no address. */
export async function productOrderAccountProof(
  db: Database,
  member: CaptureMember,
  { account, line }: { account: AccountRow; line: CaptureLine },
  page: BrowserCommandObservation,
  priorLoginProof: boolean,
) {
  const [target] = await repositoryQueries(db)
    .select()
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", line.purchaseId)),
        eq(
          purchase.vendorAccountId,
          parseEntityId("vendorAccount", account.vendorAccountId),
        ),
        memberOwnsPurchase(member),
        notDeleted(purchase),
      ),
    );
  if (!target) return "unproven";
  const emails = new Set(
    [
      ...page.text.split("\n"),
      ...page.tables.flatMap(({ rows }) => rows.map((row) => row.join(": "))),
    ].flatMap((row) => {
      const match =
        /^\s*(?:account e-?mail(?: address)?|signed in as)\s*:\s*([\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+\.[a-z]{2,})\s*$/iu.exec(
          row,
        );
      return match?.[1] ? [match[1].toLowerCase()] : [];
    }),
  );
  const [printedEmail] = emails;
  const accounts =
    emails.size === 1 && printedEmail
      ? await repositoryQueries(db)
          .select({ actorUserId: user.id })
          .from(user)
          .innerJoin(ledgerParty, eq(ledgerParty.userId, user.id))
          .where(
            and(
              eq(user.emailVerified, true),
              sql`lower(${user.email}) = ${printedEmail}`,
              notDeleted(ledgerParty),
            ),
          )
      : [];
  if (accounts.some(({ actorUserId }) => actorUserId !== member.userId))
    return "wrong_member";
  if (emails.size > 1 || (printedEmail && !accounts.length)) return "unproven";

  const paid = await recordedPayments(db, target.id);
  if (paid.length) {
    const proof = await proveAccountOrderPage(
      db,
      member,
      account,
      { purchaseId: target.id, url: page.finalUrl },
      page,
    );
    return proof ? "proved" : "unproven";
  }
  if (priorLoginProof) return "proved";
  const acceptedTotal =
    line.acceptedCurrency === "USD" && line.acceptedTotal !== null
      ? moneyToMinor(line.acceptedTotal)
      : null;
  const orderedAt = line.acceptedDay ?? target.date;
  if (
    !accounts.some(({ actorUserId }) => actorUserId === member.userId) ||
    !orderedAt ||
    (target.date && target.date !== orderedAt) ||
    (target.statedTotal !== null && target.statedTotal !== acceptedTotal) ||
    !provesTotal([page], acceptedTotal)
  )
    return "unproven";
  try {
    return claimedDayIsInferred(page, { orderedAt }) ? "unproven" : "proved";
  } catch (error) {
    if (error instanceof ItemizationRefused) return "unproven";
    throw error;
  }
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
    store.kind === "resolved" && store.vendor.vendorId === account.vendorId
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
  const [[line], [account], prior] = await Promise.all([
    captureProductLines(db, member, id, scope.binding),
    memberAccounts(db, member, {
      vendorAccountIds: [parseEntityId("vendorAccount", scope.accountId)],
    }),
    currentPublicCapturePrior(
      db,
      member,
      scope.publicRunId,
      scope.productId,
      scope.revision,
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

export async function currentPublicCapturePrior(
  db: Database,
  member: CaptureMember,
  publicRunId: string,
  productId: string,
  revision: string,
) {
  const [latest] = await repositoryQueries(db)
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        readyResearch,
        eq(run.actorUserId, member.userId),
        eq(run.ledgerPartyId, member.ledgerPartyId),
        sql`${run.input}->>'productId' = ${productId}`,
        completedPublicResearchResultForRun(revision),
      ),
    )
    .orderBy(desc(run.endedAt), desc(run.id))
    .limit(1);
  return latest?.id === publicRunId;
}

export async function latestProductCaptureStoreStop(
  db: Database,
  member: CaptureMember,
  vendorId: string,
) {
  const [stopped] = await repositoryQueries(db)
    .select({ id: run.id, at: run.endedAt, input: run.input })
    .from(run)
    .where(
      and(
        recentCaptureRun,
        eq(run.vendorId, parseEntityId("vendor", vendorId)),
        eq(run.ledgerPartyId, member.ledgerPartyId),
        eq(run.actorUserId, member.userId),
        notDeleted(run),
        inArray(sql`${run.input}->>'result'`, captureAccessStops),
      ),
    )
    .orderBy(desc(run.endedAt), desc(run.id))
    .limit(1);
  return stopped?.at ? { ...stopped, at: stopped.at } : null;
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
  recoveryOf?: string;
};

/** Only the canonical parent of a configured terminal order segment can
 * shorten a Store template to a history address. */
function templateHistoryUrl(template: string | null) {
  const parent =
    /^(https:\/\/[^?#]+\/(?:orders|purchases))\/\{orderId\}\/?$/iu.exec(
      template?.trim() ?? "",
    )?.[1];
  return parent ? verifiedPageUrl(parent) : null;
}

async function planLine(
  db: Database,
  line: CaptureLine,
  { member, grantId }: { member: CaptureMember; grantId: string },
  publicRunId: RunId,
  recoveryOf?: string,
): Promise<Plan | null> {
  const [account] = await memberAccounts(db, member, {
    vendorAccountIds: [parseEntityId("vendorAccount", line.accountId)],
  });
  if (!account || account.vendorId !== line.vendorId) return null;
  const stopped = await latestProductCaptureStoreStop(
    db,
    member,
    account.vendorId,
  );
  const restoration =
    stopped &&
    !recoveryOf &&
    (await provingOrder(db, member, account, { grantId, at: stopped.at }));
  const recovering =
    stopped && recoveryOf === stopped.id && recoveryOf ? recoveryOf : undefined;
  if (recoveryOf && !recovering) return null;
  if (stopped && !restoration && !recovering) {
    const [proved] = await repositoryQueries(db)
      .select({ id: run.id })
      .from(run)
      .where(
        and(
          recentCaptureRun,
          eq(run.vendorId, parseEntityId("vendor", account.vendorId)),
          eq(run.ledgerPartyId, member.ledgerPartyId),
          eq(run.actorUserId, member.userId),
          notDeleted(run),
          isNull(run.retiredAt),
          sql`(${run.input}->>'recoveryOf' = ${stopped.id} OR ${run.createdAt} > ${stopped.at})`,
          sql`${run.input}->>'targetGrantId' = ${grantId}`,
          sql`${run.input}->>'loginProvedBy' IS NOT NULL`,
        ),
      )
      .limit(1);
    if (!proved) return null;
  }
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
  const bookmark =
    account.historyBookmark && verifiedPageUrl(account.historyBookmark);
  const historyUrl = bookmark ?? templateHistoryUrl(account.orderUrlTemplate);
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
    known && (await captureStoreAllows(db, member, account, known.url))
      ? { purchaseId: known.purchaseId, url: known.url }
      : undefined;
  if (!directUrl && !history) return null;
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
    ...(recovering && { recoveryOf: recovering }),
  };
}

export async function* productCapturePlans(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
  only?: {
    publicRunId: RunId;
    binding: CaptureLineBinding;
    recoveryOf?: string;
  },
  scan?: { after: RunId | null; next?: RunId | null },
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
        scan?.after
          ? sql`NOT EXISTS (
              SELECT 1 FROM "Run" cursor
              WHERE cursor.id = ${scan.after}
                AND cursor."actorUserId" = ${member.userId}
                AND cursor."ledgerPartyId" = ${member.ledgerPartyId}
                AND starts_with(cursor."clientKey", ${PRODUCT_RESEARCH_PREFIX})
                AND ${notDeleted("cursor")}
                AND (cursor."endedAt", cursor.id) <= (${run.endedAt}, ${run.id})
            )`
          : undefined,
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
    .limit(only ? 1 : PAGE_SIZE);
  for (const prior of proven) {
    if (scan) scan.next = prior.id;
    const productId = parseEntityId("product", prior.productId);
    const lines = await captureProductLines(
      db,
      member,
      productId,
      only?.binding,
    );
    for (const line of lines) {
      const plan = await planLine(db, line, grant, prior.id, only?.recoveryOf);
      if (plan) yield plan;
    }
  }
  if (scan && proven.length < PAGE_SIZE) scan.next = null;
}

export async function pendingProductCaptureResumes(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
) {
  const { member, grantId } = grant;
  const requests = await repositoryQueries(db)
    .select({ id: run.id, input: run.input })
    .from(run)
    .where(
      and(
        recentCaptureRun,
        eq(run.actorUserId, member.userId),
        eq(run.ledgerPartyId, member.ledgerPartyId),
        notDeleted(run),
        sql`${run.input}->>'targetGrantId' = ${grantId}`,
        sql`${run.input}->>'resumeRequestedAt' IS NOT NULL`,
        // includes-deleted: A discarded recovery still consumed the sign-in signal.
        sql`NOT EXISTS (
          SELECT 1 FROM "Run" recovery
          WHERE starts_with(recovery."clientKey", ${CAPTURE_PRODUCT_KEY})
            AND recovery.input->>'recoveryOf' = ${run.id}::text
        )`,
      ),
    )
    .orderBy(desc(run.endedAt), desc(run.id))
    .limit(12);
  return requests.flatMap(({ id, input }) => {
    const saved = productCaptureInput.safeParse(input).data;
    return saved
      ? [
          {
            publicRunId: parseEntityId("run", saved.publicRunId),
            binding: saved.binding,
            recoveryOf: id,
          },
        ]
      : [];
  });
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
    plan.recoveryOf ?? null,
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
