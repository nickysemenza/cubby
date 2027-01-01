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
  productResearchOriginApproval,
  type CaptureLineBinding,
  type ProductCaptureInput,
  type ProductResearchOriginApproval,
} from "@cubby/schemas/product-capture-research";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { SIZE_LABEL_MAX } from "@cubby/schemas/size";
import { browserHostMatchesDomain } from "@cubby/schemas/values/browser-domains";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { purchaseOrderUrl } from "@cubby/schemas/vendor";
import {
  priorityScore,
  workOutcomeKey,
  type WorkOutcome,
} from "@cubby/schemas/work-priority";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import { readProductResearchTarget } from "~/domains/product/server/repo/product-research-facts";
import { completedPublicResearchResultForRun } from "~/domains/product/server/repo/public-product-research";
import {
  advanceUuidCursor,
  PRODUCT_RESEARCH_CHECKS,
  PRODUCT_RESEARCH_PREFIX,
  readProductOpenResearchChecks,
  readUuidCursor,
  reserveCaptureForOrder,
  unattendedResearchCandidates,
} from "~/domains/product/server/repo/unattended-product-research";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { acceptedOrderLinesBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  boostedWorkRecordIdsSql,
  readWorkPriorities,
} from "~/domains/work/server/repo/work-priority";
import { householdLocalDate } from "~/lib/household-date";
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
import { memberAccounts, type AccountRow, type CaptureMember } from "./grants";
import {
  proveOrderPaymentPage,
  provingOrder,
  readOrderProofPurchase,
} from "./history-walk";
import { memberOwnsPurchase } from "./purchase-scope";
import { recordedPayments } from "./recorded-payments";
import { isAccountInRedirectBackoff } from "./redirect-backoff";
import { resolveStoreVendor } from "./store-resolver";
import { latestProductCaptureStoreStop, stoppedAccounts } from "./store-stops";
import {
  blocksDirectWholeFoodsCapture,
  possibleWholeFoodsPurchaseSql,
  wholeFoodsAmazonAuthorityReader,
} from "./whole-foods-amazon";

const CAPTURE_PRODUCT_KEY = "product-capture-research:";
export const CAPTURE_PRODUCT_EVIDENCE = "product_capture_evidence";

const readyResearch = (revision?: string) =>
  and(
    eq(run.purpose, runPurpose.enum.purchase_repair),
    eq(run.trigger, runTrigger.enum.scheduled),
    eq(run.cause, "scheduled"),
    eq(run.status, runStatus.enum.completed),
    notDeleted(run),
    isNull(run.retiredAt),
    isNotNull(run.endedAt),
    sql`starts_with(${run.clientKey}, ${PRODUCT_RESEARCH_PREFIX})`,
    completedPublicResearchResultForRun(revision),
  );

const recentCaptureRun = sql`starts_with(${run.clientKey}, ${CAPTURE_PRODUCT_KEY})`;
const PAGE_SIZE = 24;
const captureFinishedResults = [
  productCaptureResult.enum.verified,
  productCaptureResult.enum.unresolved,
  productCaptureResult.enum.timeout,
];
const captureRevision = sql<string>`${run.input}->>'revision'`;
const captureEvidenceKey = sql<string>`${run.input}->>'evidenceKey'`;
const captureWasStopped = eq(run.status, runStatus.enum.cancelled);
const captureWasFinished = and(
  eq(run.status, runStatus.enum.completed),
  inArray(sql`${run.input}->>'result'`, captureFinishedResults),
);
const capturesForProduct = (member: CaptureMember, productId: string) =>
  and(
    recentCaptureRun,
    eq(run.ledgerPartyId, member.ledgerPartyId),
    eq(run.actorUserId, member.userId),
    sql`${run.input}->>'productId' = ${productId}`,
  );
const CAPTURE_RETRY_DELAY_MS = 5 * 60_000;
const RESUME_PAGE_SIZE = 12;

const rawCandidateLine = captureProductLineBinding.extend({
  productId: z.uuid(),
  productShortcode: z.string(),
  purchaseShortcode: z.string(),
  sellerVendorId: z.uuid(),
  observationVendorId: z.uuid(),
  purchaseAccountId: z.uuid().nullable(),
  merchant: z.string().nullable(),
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
  size: z.string().trim().max(SIZE_LABEL_MAX).nullable(),
  sku: z.string().trim().max(120).nullable(),
  weighted: z.boolean(),
  siblings: z.array(z.string()),
});
type RawCaptureLine = z.infer<typeof rawCandidateLine>;

type CaptureLine = Omit<
  RawCaptureLine,
  "purchaseAccountId" | "observationVendorId" | "merchant"
> & {
  /** Storefront Vendor where Chrome opens the order (equals `sellerVendorId` except verified Whole Foods via Amazon). */
  vendorId: string;
  /** Storefront VendorAccount used to access the order page. */
  accountId: string;
};

const CAPTURE_LINE_BATCH = 12;

async function* captureProductLineBatches(
  db: Database,
  member: CaptureMember,
  productId: ProductId,
  exact?: CaptureLineBinding,
): AsyncGenerator<CaptureLine[]> {
  type Cursor = {
    observationCreatedAt: string;
    observationId: string;
    lineKey: string;
  };
  type RawCaptureQueryRow = Record<string, unknown> & Cursor;
  let cursor: Cursor | null = null;
  const wholeFoodsAuthority = wholeFoodsAmazonAuthorityReader(db, member);
  while (true) {
    const batch: { rows: RawCaptureQueryRow[] } = await repositoryQueries(db)
      .execute<RawCaptureQueryRow>(sql`
      SELECT ${purchase.id} AS "purchaseId", ${expense.id} AS "expenseId",
        ${sourceOrderObservation.id} AS "observationId", ln."lineKey",
        ${sourceOrderObservation.createdAt}::text AS "observationCreatedAt",
        ${product.id} AS "productId", ${product.shortcode} AS "productShortcode",
        ${purchase.shortcode} AS "purchaseShortcode",
        ${purchase.vendorId} AS "sellerVendorId",
        ${sourceOrderObservation.vendorId} AS "observationVendorId",
        ${purchase.vendorAccountId} AS "purchaseAccountId",
        ln.extraction->'candidate'->>'merchant' AS merchant,
        ${purchase.orderId} AS "knownOrderNumber",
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
        (${expense.productQuantityUnit} IS NOT NULL OR item->>'quantityUnit' IS NOT NULL) AS weighted,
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
        AND (
          (${sourceOrderObservation.vendorId} = ${purchase.vendorId} AND ${purchase.vendorAccountId} IS NOT NULL)
          OR ${possibleWholeFoodsPurchaseSql}
        )
        AND (ln."productId" IS NULL OR ln."productId" = ${product.id})
        ${
          exact
            ? sql`AND ${expense.id} = ${exact.expenseId} AND ${purchase.id} = ${exact.purchaseId}
          AND ${sourceOrderObservation.id} = ${exact.observationId} AND ln."lineKey" = ${exact.lineKey}`
            : cursor
              ? sql`AND (
                  ${sourceOrderObservation.createdAt} < ${cursor.observationCreatedAt}::timestamp
                  OR (
                    ${sourceOrderObservation.createdAt} = ${cursor.observationCreatedAt}::timestamp
                    AND (${sourceOrderObservation.id} > ${cursor.observationId}
                      OR (${sourceOrderObservation.id} = ${cursor.observationId} AND ln."lineKey" > ${cursor.lineKey}))
                  )
                )`
              : sql``
        }
      ORDER BY ${sourceOrderObservation.createdAt} DESC, ${sourceOrderObservation.id}, ln."lineKey"
      LIMIT ${exact ? 1 : CAPTURE_LINE_BATCH}
    `);
    const { rows } = batch;
    if (!rows.length) break;

    const parsed = rows.flatMap((entry) => {
      const row: Record<string, unknown> = { ...entry };
      delete row.observationCreatedAt;
      const found = rawCandidateLine.safeParse(row).data;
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
    const lines = await Promise.all(
      parsed.map(async (row): Promise<CaptureLine | null> => {
        const { purchaseAccountId, observationVendorId, merchant, ...base } =
          row;
        const wfm = await wholeFoodsAuthority({
          purchaseId: parseEntityId("purchase", row.purchaseId),
          sellerVendorId: parseEntityId("vendor", row.sellerVendorId),
          purchaseAccountId,
          observationVendorId: parseEntityId("vendor", observationVendorId),
          merchant,
          orderNumber: row.orderNumber,
        });
        if (wfm.kind === "authorized") {
          return {
            ...base,
            vendorId: wfm.storefrontVendorId,
            accountId: wfm.storefrontAccount.vendorAccountId,
            savedUrl: wfm.detailUrl ?? base.savedUrl,
          };
        }
        if (blocksDirectWholeFoodsCapture(wfm)) return null;
        return observationVendorId === row.sellerVendorId && purchaseAccountId
          ? {
              ...base,
              vendorId: row.sellerVendorId,
              accountId: purchaseAccountId,
            }
          : null;
      }),
    );
    yield lines.filter((line) => line !== null);
    if (exact || rows.length < CAPTURE_LINE_BATCH) return;
    cursor = rows.at(-1)!;
  }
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
  const crossStorefront = line.sellerVendorId !== line.vendorId;
  const target = await readOrderProofPurchase(
    db,
    {
      purchaseId: line.purchaseId,
      vendorId: line.sellerVendorId,
      vendorAccountId: crossStorefront ? undefined : account.vendorAccountId,
    },
    memberOwnsPurchase(member),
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
    const proof = await proveOrderPaymentPage(
      db,
      member,
      target,
      page.finalUrl,
      page,
      paid,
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

/** Retain the exact path and read-only selectors while changing an authorized origin. */
export function approvedCaptureAddress(
  address: string,
  approvals: readonly ProductResearchOriginApproval[],
) {
  const source = new URL(address);
  const approval = approvals.find(({ from }) => source.origin === from);
  if (!approval) return address;
  const destination = new URL(approval.to);
  destination.pathname = source.pathname;
  destination.search = source.search;
  return destination.href;
}

/** A member-approved alias is effective after the device requests fresh proof. */
export async function productCaptureOriginApprovals(
  db: Database,
  member: CaptureMember,
  account: AccountRow,
) {
  const rows = await repositoryQueries(db)
    .select({
      address: sql<string>`${run.input}->'visit'->>'url'`,
      origin: sql<string>`${run.input}->'handoff'->>'approvedOrigin'`,
    })
    .from(run)
    .where(
      and(
        recentCaptureRun,
        notDeleted(run),
        isNull(run.retiredAt),
        eq(run.status, runStatus.enum.completed),
        eq(run.actorUserId, member.userId),
        eq(run.ledgerPartyId, member.ledgerPartyId),
        eq(
          run.vendorAccountId,
          parseEntityId("vendorAccount", account.vendorAccountId),
        ),
        sql`${run.input}->'handoff'->>'approvedOrigin' IS NOT NULL`,
        sql`${run.input}->>'resumeRequestedAt' IS NOT NULL AND ${run.input}->>'resumeDismissed' IS NULL`,
      ),
    )
    .orderBy(desc(run.updatedAt), desc(run.id));
  const approved = new Map<string, ProductResearchOriginApproval>();
  for (const row of rows) {
    const pair = productResearchOriginApproval.safeParse({
      from: URL.parse(row.address)?.origin,
      to: row.origin,
    }).data;
    if (!pair || approved.has(pair.from)) continue;
    if (
      !(await captureStoreAllows(
        db,
        member,
        account,
        new URL(pair.from).href,
      )) ||
      !(await captureStoreAllows(db, member, account, new URL(pair.to).href))
    )
      continue;
    approved.set(pair.from, pair);
    if (approved.size >= 8) break;
  }
  return [...approved.values()];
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
    ...(line.sellerVendorId !== line.vendorId
      ? [line.sellerVendorId, "wholefoods_via_amazon"]
      : []),
  ]);

export async function liveProductCaptureSource(
  db: Database,
  member: CaptureMember,
  scope: ProductCaptureInput,
  checks?: {
    accounts(accountId: string): Promise<AccountRow[]>;
    storeAllows(account: AccountRow, address: string): Promise<boolean>;
  },
) {
  const id = parseEntityId("product", scope.productId);
  const [{ value: lines }, [account], prior] = await Promise.all([
    captureProductLineBatches(db, member, id, scope.binding).next(),
    checks?.accounts(scope.accountId) ??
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
  const line = lines?.[0];
  return line &&
    account &&
    prior &&
    account.vendorId === scope.vendorId &&
    account.vendorId === line.vendorId &&
    account.vendorAccountId === line.accountId &&
    scope.evidenceKey === (await captureLineKey(line)) &&
    (await (checks?.storeAllows(account, scope.visit.url) ??
      captureStoreAllows(db, member, account, scope.visit.url)))
    ? { line, account }
    : null;
}

export async function currentPublicCapturePrior(
  db: Database,
  member: CaptureMember,
  publicRunId: string | null,
  productId: string,
  revision: string,
) {
  const [latest] = await repositoryQueries(db)
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        readyResearch(revision),
        eq(run.actorUserId, member.userId),
        eq(run.ledgerPartyId, member.ledgerPartyId),
        sql`${run.input}->>'productId' = ${productId}`,
      ),
    )
    .orderBy(desc(run.endedAt), desc(run.id))
    .limit(1);
  if (publicRunId !== null) return latest?.id === publicRunId;
  // A current public result also carries any explicit field disagreements.
  // If it exists, Capture must keep that result as part of its authority.
  if (latest) return false;
  for await (const candidate of unattendedResearchCandidates(
    db,
    member,
    "order",
    parseEntityId("product", productId),
  )) {
    if (candidate.id === productId) return true;
  }
  return false;
}

type Plan = {
  line: CaptureLine;
  account: AccountRow;
  publicRunId: RunId | null;
  evidenceKey: string;
  orderNumber: string;
  historyUrl: string | null;
  directUrl: string | null;
  knownOrder?: { purchaseId: string; url: string };
  restoredBy?: string;
  recoveryOf?: string;
  retryOf?: string;
  recent?: boolean;
  tryPurchaseGapFirst?: true;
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
  account: AccountRow,
  { member, grantId }: { member: CaptureMember; grantId: string },
  publicRunId: RunId | null,
  options?: {
    recoveryOf?: string;
    retryOf?: string;
    memberResume?: true;
    recent?: boolean;
  },
  now = new Date(),
): Promise<Plan | null> {
  if (
    account.vendorId !== line.vendorId ||
    !(account.historyBookmark || account.orderUrlTemplate || line.savedUrl)
  )
    return null;
  if (
    !options?.memberResume &&
    (await isAccountInRedirectBackoff(
      db,
      {
        vendorAccountId: account.vendorAccountId,
        ledgerPartyId: member.ledgerPartyId,
      },
      now,
    ))
  )
    return null;
  const stopped = await latestProductCaptureStoreStop(
    db,
    member,
    account.vendorId,
    account.vendorAccountId,
  );
  const recovering =
    options?.recoveryOf && stopped?.id === options.recoveryOf
      ? options.recoveryOf
      : undefined;
  if (options?.recoveryOf && !recovering) return null;
  const restoration =
    stopped &&
    !recovering &&
    (await provingOrder(db, member, account, { grantId, at: stopped.at }));
  const activeStops = stoppedAccounts(true, {
    ledgerPartyId: member.ledgerPartyId,
    accountId: account.vendorAccountId,
  });
  const bypass = recovering ?? (restoration ? stopped?.id : undefined);
  const {
    rows: [availability],
  } = await repositoryQueries(db).execute<{ eligible: boolean }>(
    sql`SELECT NOT EXISTS (
      SELECT 1 FROM ${activeStops} stop
      WHERE stop."runId" IS DISTINCT FROM ${bypass ?? null}::uuid
    ) AS eligible`,
  );
  if (!availability?.eligible) return null;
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
  const historyIndex = history ? new URL(history) : null;
  const orderRef = {
    orderNumber,
    ...(historyIndex && {
      history: {
        origin: historyIndex.origin,
        key: await sha256Hex(historyIndex.origin + historyIndex.pathname),
      },
    }),
  };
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
      (await namesOrder(new URL(url), orderRef, history))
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
    ...(options?.retryOf && { retryOf: options.retryOf }),
    recent: options?.recent,
  };
}

type CapturePlanRequest = {
  productId?: string;
  publicRunId: RunId | null;
  binding: CaptureLineBinding;
  recoveryOf?: string;
  retryOf?: string;
  memberResume?: true;
  expectedRevision?: string;
  expectedEvidenceKey?: string;
};

type CapturePlanOptions = {
  /** Set false for read-only previews so cursors are never advanced. */
  advanceCursor?: boolean;
  /** Yield only explicitly or inherited-boosted plans without advancing cursors. */
  boostedOnly?: boolean;
};

const DAY_MS = 86_400_000;

async function rankCapturePlans(
  db: Database,
  member: CaptureMember,
  entries: readonly { plan: Plan; waitingSinceMs: number }[],
  now: Date,
  options?: { boostedOnly?: boolean },
): Promise<Plan[]> {
  if (!entries.length) return [];
  const productIds = [
    ...new Set(
      entries.map(({ plan }) => parseEntityId("product", plan.line.productId)),
    ),
  ];
  const openByProduct = await readProductOpenResearchChecks(
    db,
    member,
    productIds,
  );
  const outcomes: WorkOutcome[] = [];
  for (const { plan } of entries) {
    const id = parseEntityId("product", plan.line.productId);
    const checks = openByProduct.get(id) ?? PRODUCT_RESEARCH_CHECKS;
    for (const check of checks) {
      outcomes.push({ id: plan.line.productShortcode, check });
    }
    outcomes.push({
      id: plan.line.purchaseShortcode,
      check: "purchase_itemization",
    });
  }
  const priorities = await readWorkPriorities(
    db,
    member.ledgerPartyId,
    outcomes,
    {
      now,
    },
  );
  const todayMs = Date.parse(householdLocalDate(now));
  const ranked: Array<{ plan: Plan; score: number }> = [];
  for (const { plan, waitingSinceMs } of entries) {
    const id = parseEntityId("product", plan.line.productId);
    const openChecks = openByProduct.get(id);
    const checks = openChecks?.length ? openChecks : PRODUCT_RESEARCH_CHECKS;
    const unsnoozed = checks.filter(
      (check) =>
        priorities.get(
          workOutcomeKey({ id: plan.line.productShortcode, check }),
        )?.mode !== "snooze",
    );
    if (openChecks?.length && !unsnoozed.length) continue;
    const directOrInheritedBoost = unsnoozed.some(
      (check) =>
        priorities.get(
          workOutcomeKey({ id: plan.line.productShortcode, check }),
        )?.mode === "boost",
    );
    const purchaseBoost =
      priorities.get(
        workOutcomeKey({
          id: plan.line.purchaseShortcode,
          check: "purchase_itemization",
        }),
      )?.mode === "boost";
    const boosted = directOrInheritedBoost || purchaseBoost;
    if (options?.boostedOnly && !boosted) continue;
    const waitingDays = Math.max(
      0,
      Math.floor((now.getTime() - waitingSinceMs) / DAY_MS),
    );
    const acceptedMs = plan.line.acceptedDay
      ? Date.parse(plan.line.acceptedDay)
      : Number.NaN;
    const ageDays = Number.isFinite(acceptedMs)
      ? Math.max(0, (todayMs - acceptedMs) / DAY_MS)
      : null;
    const score = priorityScore({
      urgent: false,
      waitingDays,
      ageDays,
      amount: plan.line.acceptedTotal,
      fixableWeight: Math.max(1, unsnoozed.length),
      boosted,
    });
    ranked.push({ plan, score });
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      a.plan.line.productShortcode.localeCompare(b.plan.line.productShortcode),
  );
  return ranked.map(({ plan }) => plan);
}

/** Keep paging past held lines, unusable storefronts and spent attempts.
 * Stop after the first page with viable plans so ranking stays bounded. */
async function capturePlansForProduct(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
  productId: ProductId,
  publicRunId: RunId | null,
  only: CapturePlanRequest | undefined,
  now: Date,
  recent?: boolean,
): Promise<Plan[]> {
  const { member } = grant;
  for await (const lines of captureProductLineBatches(
    db,
    member,
    productId,
    only?.binding,
  )) {
    const pending =
      only || publicRunId
        ? lines
        : await unfinishedOrderLines(db, member, productId, lines);
    if (!pending.length) continue;
    const accounts = await memberAccounts(db, member, {
      vendorAccountIds: [
        ...new Set(
          pending.map(({ accountId }) =>
            parseEntityId("vendorAccount", accountId),
          ),
        ),
      ],
    });
    const byId = new Map(
      accounts.map((account) => [account.vendorAccountId, account]),
    );
    const plans: Plan[] = [];
    for (const line of pending) {
      const account = byId.get(line.accountId);
      if (!account) continue;
      const plan = await planLine(
        db,
        line,
        account,
        grant,
        publicRunId,
        { ...only, recent },
        now,
      );
      if (
        !plan ||
        (!only && (await staleCaptureAlreadyTried(db, member, plan)))
      )
        continue;
      plans.push(plan);
    }
    if (plans.length) return plans;
  }
  return [];
}

async function buildProvenPlans(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
  rows: readonly { id: RunId; productId: string; endedAt: Date | null }[],
  only: CapturePlanRequest | undefined,
  now: Date,
) {
  const built: Array<{ plan: Plan; waitingSinceMs: number }> = [];
  for (const prior of rows) {
    const plans = await capturePlansForProduct(
      db,
      grant,
      parseEntityId("product", prior.productId),
      prior.id,
      only,
      now,
    );
    for (const plan of plans) {
      built.push({
        plan,
        waitingSinceMs: prior.endedAt?.getTime() ?? now.getTime(),
      });
    }
  }
  return built;
}

function uncapturedProvenWhere(member: CaptureMember) {
  return sql`NOT EXISTS (
    SELECT 1 FROM "Run" captured
    WHERE captured."ledgerPartyId" = ${member.ledgerPartyId}
      AND captured.input->>'publicRunId' = ${run.id}::text
      AND starts_with(captured."clientKey", ${CAPTURE_PRODUCT_KEY})
      AND ${notDeleted("captured")}
      AND ${inArray(sql`captured.input->>'result'`, captureFinishedResults)}
  )`;
}

function readProvenRuns(
  db: Database,
  member: CaptureMember,
  filters: readonly (SQL | undefined)[],
  limit: number,
) {
  return repositoryQueries(db)
    .select({
      id: run.id,
      productId: sql<string>`${run.input}->>'productId'`,
      endedAt: run.endedAt,
    })
    .from(run)
    .where(
      and(
        readyResearch(),
        eq(run.actorUserId, member.userId),
        eq(run.ledgerPartyId, member.ledgerPartyId),
        ...filters,
      ),
    )
    .orderBy(desc(run.endedAt), desc(run.id))
    .limit(limit);
}

export async function* productCapturePlans(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
  only?: CapturePlanRequest,
  scan?: { after: RunId | null; next?: RunId | null },
  now = new Date(),
  options?: CapturePlanOptions,
) {
  const { member } = grant;
  const advanceCursor = options?.advanceCursor ?? true;
  const boostedOnly = options?.boostedOnly ?? false;
  if (only?.publicRunId === null) {
    yield* orderOnlyCapturePlans(db, grant, only, now, { advanceCursor });
    return;
  }
  if (only) {
    const proven = await readProvenRuns(
      db,
      member,
      [eq(run.id, only.publicRunId)],
      1,
    );
    for (const { plan } of await buildProvenPlans(db, grant, proven, only, now))
      yield plan;
    return;
  }

  const orderFirst = await reserveCaptureForOrder(db, member);
  const seen = new Set<string>();
  const keyOf = (plan: Plan) =>
    `${plan.publicRunId ?? "order"}:${plan.evidenceKey}`;

  const boostedProvenEntries = async () => {
    const entries: Awaited<ReturnType<typeof buildProvenPlans>> = [];
    let after: RunId | undefined;
    while (true) {
      const rows = await readProvenRuns(
        db,
        member,
        [
          uncapturedProvenWhere(member),
          after
            ? sql`(${run.endedAt}, ${run.id}) < (
                SELECT cursor."endedAt", cursor.id FROM "Run" cursor WHERE cursor.id = ${after}
              )`
            : undefined,
          sql`${run.input}->>'productId' IN (
            SELECT ${product.id}::text FROM ${product}
            WHERE ${notDeleted(product)}
              AND ${product.shortcode} IN (${boostedWorkRecordIdsSql(member.ledgerPartyId)})
          )`,
        ],
        PAGE_SIZE,
      );
      entries.push(
        ...(await buildProvenPlans(db, grant, rows, undefined, now)),
      );
      if (rows.length < PAGE_SIZE) return entries;
      after = rows.at(-1)!.id;
    }
  };

  const yieldProvenPage = async function* () {
    const proven = await readProvenRuns(
      db,
      member,
      [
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
        uncapturedProvenWhere(member),
      ],
      PAGE_SIZE,
    );
    const built = await buildProvenPlans(db, grant, proven, undefined, now);
    for (const plan of await rankCapturePlans(db, member, built, now)) {
      const k = keyOf(plan);
      if (seen.has(k)) continue;
      seen.add(k);
      // Give moved-up purchase repairs a chance when the reserved turn goes unused.
      yield orderFirst ? { ...plan, tryPurchaseGapFirst: true as const } : plan;
    }
    if (scan && advanceCursor) {
      scan.next =
        proven.length < PAGE_SIZE ? null : (proven.at(-1)?.id ?? null);
    }
  };

  if (orderFirst) {
    // Protect the reserved order-only turn before serving public-result captures.
    for await (const plan of orderOnlyCapturePlans(db, grant, undefined, now, {
      advanceCursor: boostedOnly ? false : advanceCursor,
      boostedOnly,
    })) {
      const k = keyOf(plan);
      if (seen.has(k)) continue;
      seen.add(k);
      yield plan;
    }
    if (boostedOnly) {
      const nextOrderOnly = await orderOnlyCapturePlans(
        db,
        grant,
        undefined,
        now,
        { advanceCursor: false },
      ).next();
      if (!nextOrderOnly.done) return;
    }
    for (const plan of await rankCapturePlans(
      db,
      member,
      await boostedProvenEntries(),
      now,
      { boostedOnly: true },
    )) {
      const k = keyOf(plan);
      if (seen.has(k)) continue;
      seen.add(k);
      yield plan;
    }
    if (!boostedOnly) yield* yieldProvenPage();
    return;
  }

  // Non-reserved turn: evaluate boosted public-result and order-only captures
  // together before normal unboosted work, without advancing cursors.
  const boostedEntries = await boostedProvenEntries();
  for await (const plan of orderOnlyCapturePlans(db, grant, undefined, now, {
    advanceCursor: false,
    boostedOnly: true,
  })) {
    boostedEntries.push({ plan, waitingSinceMs: now.getTime() });
  }
  for (const plan of await rankCapturePlans(db, member, boostedEntries, now, {
    boostedOnly: true,
  })) {
    const k = keyOf(plan);
    if (seen.has(k)) continue;
    seen.add(k);
    yield plan;
  }
  if (boostedOnly) return;

  yield* yieldProvenPage();
  for await (const plan of orderOnlyCapturePlans(db, grant, undefined, now, {
    advanceCursor,
  })) {
    const k = keyOf(plan);
    if (seen.has(k)) continue;
    seen.add(k);
    yield { ...plan, tryPurchaseGapFirst: true as const };
  }
}

/** Pure read-only preview of eligible private Chrome Product capture plans; never advances cursors. */
export async function peekProductCapturePlans(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
  now = new Date(),
  limit = 10,
): Promise<Plan[]> {
  const plans: Plan[] = [];
  for await (const plan of productCapturePlans(
    db,
    grant,
    undefined,
    undefined,
    now,
    { advanceCursor: false },
  )) {
    plans.push(plan);
    if (plans.length >= limit) break;
  }
  return plans;
}

/** Settled work follows the accepted line and the Product revision. A newer
 * order used only to prove login does not give that line another attempt. */
async function unfinishedOrderLines(
  db: Database,
  member: CaptureMember,
  productId: ProductId,
  lines: CaptureLine[],
) {
  if (!lines.length) return lines;
  const candidates = await Promise.all(
    lines.map(async (line) => ({
      line,
      evidenceKey: await captureLineKey(line),
    })),
  );
  // includes-deleted: removing the Run doesn't restore its attempt.
  const past = await repositoryQueries(db)
    .select({
      revision: captureRevision,
      evidenceKey: captureEvidenceKey,
      stopped: sql<boolean>`${captureWasStopped}`,
    })
    .from(run)
    .where(
      and(
        capturesForProduct(member, productId),
        or(
          captureWasStopped,
          and(
            captureWasFinished,
            inArray(
              captureEvidenceKey,
              candidates.map(({ evidenceKey }) => evidenceKey),
            ),
          ),
        ),
      ),
    );
  if (!past.length) return lines;

  const target = await readProductResearchTarget(db, productId);
  if (!target) return [];
  const current = past.filter(({ revision }) => revision === target.revision);
  if (current.some(({ stopped }) => stopped)) return [];
  const spent = new Set(current.map(({ evidenceKey }) => evidenceKey));
  return candidates
    .filter(({ evidenceKey }) => !spent.has(evidenceKey))
    .map(({ line }) => line);
}

async function* orderOnlyCapturePlans(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
  only?: CapturePlanRequest,
  now = new Date(),
  options?: CapturePlanOptions,
) {
  if (only && !only.productId) return;
  for await (const candidate of unattendedResearchCandidates(
    db,
    grant.member,
    "order",
    only?.productId ? parseEntityId("product", only.productId) : undefined,
    only
      ? undefined
      : {
          advanceCursor: options?.advanceCursor,
          boostedOnly: options?.boostedOnly,
          now,
        },
  )) {
    yield* await capturePlansForProduct(
      db,
      grant,
      candidate.id,
      null,
      only,
      now,
      candidate.recent,
    );
  }
}

async function readProductCaptureResumes(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
  now: Date,
  { only, after }: { only?: string; after?: string },
) {
  const { member, grantId } = grant;
  return repositoryQueries(db)
    .select({ id: run.id, input: run.input })
    .from(run)
    .where(
      and(
        recentCaptureRun,
        eq(run.actorUserId, member.userId),
        eq(run.ledgerPartyId, member.ledgerPartyId),
        notDeleted(run),
        sql`${run.input}->>'targetGrantId' = ${grantId}`,
        isNull(run.retiredAt),
        eq(run.status, runStatus.enum.completed),
        only ? sql`${run.id} = ${only}` : undefined,
        after
          ? sql`NOT EXISTS (
              SELECT 1 FROM "Run" cursor
              WHERE cursor.id = ${after}
                AND cursor."ledgerPartyId" = ${member.ledgerPartyId}
                AND ${notDeleted("cursor")}
                AND (cursor."endedAt", cursor.id) >= (${run.endedAt}, ${run.id})
            )`
          : undefined,
        or(
          and(
            sql`${run.input}->>'resumeRequestedAt' IS NOT NULL`,
            sql`${run.input}->>'resumeDismissed' IS NULL`,
            inArray(sql`${run.input}->>'result'`, [
              productCaptureResult.enum.sign_in,
              productCaptureResult.enum.challenge,
              productCaptureResult.enum.unresolved,
            ]),
          ),
          and(
            sql`${run.input}->>'result' = ${productCaptureResult.enum.timeout}`,
            sql`${run.input}->>'retryOf' IS NULL`,
            lte(run.endedAt, new Date(now.getTime() - CAPTURE_RETRY_DELAY_MS)),
          ),
        ),
        // includes-deleted: a discarded continuation still consumed its retry.
        sql`NOT EXISTS (
          SELECT 1 FROM "Run" recovery
          WHERE starts_with(recovery."clientKey", ${CAPTURE_PRODUCT_KEY})
            AND (recovery.input->>'recoveryOf' = ${run.id}::text
              OR recovery.input->>'retryOf' = ${run.id}::text)
        )`,
      ),
    )
    .orderBy(asc(run.endedAt), asc(run.id))
    .limit(only ? 1 : RESUME_PAGE_SIZE);
}

function resumeProductCapture({
  id,
  input,
}: {
  id: RunId;
  input: unknown;
}): CapturePlanRequest | null {
  const saved = productCaptureInput.safeParse(input).data;
  if (!saved) return null;
  return {
    publicRunId: saved.publicRunId
      ? parseEntityId("run", saved.publicRunId)
      : null,
    productId: saved.productId,
    binding: saved.binding,
    expectedRevision: saved.revision,
    expectedEvidenceKey: saved.evidenceKey,
    ...(saved.resumeRequestedAt && { memberResume: true as const }),
    ...(saved.result === productCaptureResult.enum.timeout ||
    saved.result === productCaptureResult.enum.unresolved
      ? { retryOf: id, recoveryOf: saved.recoveryOf }
      : { recoveryOf: id }),
  };
}

export async function findProductCaptureResume(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
  now: Date,
  only: string,
) {
  const [candidate] = await readProductCaptureResumes(db, grant, now, { only });
  return candidate ? resumeProductCapture(candidate) : null;
}

export async function* pendingProductCaptureResumes(
  db: Database,
  grant: { member: CaptureMember; grantId: string },
  now: Date,
  options?: { advanceCursor?: boolean },
) {
  const key = `product-capture-resumes:${grant.grantId}`;
  const after = await readUuidCursor(db, key);
  const rows = await readProductCaptureResumes(db, grant, now, { after });
  for (const row of rows) {
    const resume = resumeProductCapture(row);
    if (resume) yield resume;
  }
  if (options?.advanceCursor === false) return;
  // A stale source or an edited Product can exhaust the page. Advance on
  // the next poll so later due work cannot sit behind this page indefinitely.
  await advanceUuidCursor(db, key, rows, RESUME_PAGE_SIZE, after);
}

/** Recheck under the admission lock. A member stop covers the whole revision.
 * A finished order-only attempt covers the exact accepted line, except when
 * admission carries an independently verified continuation. */
export async function productCaptureAlreadySettled(
  db: Database,
  member: CaptureMember,
  productId: string,
  revision: string,
  orderEvidenceKey?: string,
) {
  // includes-deleted: removing the Run doesn't restore its attempt.
  return Boolean(
    await repositoryQueries(db).$count(
      run,
      and(
        capturesForProduct(member, productId),
        eq(captureRevision, revision),
        or(
          captureWasStopped,
          orderEvidenceKey
            ? and(captureWasFinished, eq(captureEvidenceKey, orderEvidenceKey))
            : undefined,
        ),
      ),
    ),
  );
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
    ...(plan.retryOf ? [plan.retryOf] : []),
  ]).then((hash) => CAPTURE_PRODUCT_KEY + hash);

/** A stale source consumes one plan, including its access proof. New evidence
 * or a different proof gets a new key and can still enter normal admission. */
async function staleCaptureAlreadyTried(
  db: Database,
  member: CaptureMember,
  plan: Plan,
) {
  const { productId } = plan.line;
  // includes-deleted: the admission key remains spent when a Run is removed.
  const stale = await repositoryQueries(db)
    .select({ key: run.clientKey })
    .from(run)
    .where(
      and(
        capturesForProduct(member, productId),
        eq(captureEvidenceKey, plan.evidenceKey),
        eq(run.status, runStatus.enum.completed),
        sql`${run.input}->>'result' = ${productCaptureResult.enum.stale_source}`,
      ),
    );
  if (!stale.length) return false;
  const target = await readProductResearchTarget(
    db,
    parseEntityId("product", productId),
  );
  if (!target) return true;
  const key = await productCaptureKey(plan, target.revision);
  return stale.some((attempt) => attempt.key === key);
}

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
