import {
  countProgress,
  fractionProgress,
  vendorAccountOverview,
  type VendorAccountGoalEntry,
  type VendorAccountOverview,
  type VendorAccountRunSummary,
} from "@cubby/schemas/background-overview";
import type { ActorContext } from "@cubby/schemas/context";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction-fields";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type VendorAccountShortcode,
} from "@cubby/schemas/identifiers";
import { mailboxClassification } from "@cubby/schemas/mailbox-research";
import { runPurpose } from "@cubby/schemas/run-fields";
import {
  compactStatementMerchantKey,
  statementMerchantKey,
} from "@cubby/schemas/statement-answers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  WORK_GOAL_LABEL,
  type WorkGoalId,
} from "@cubby/schemas/values/work-goals";
import { and, eq, sql } from "drizzle-orm";

import {
  IMPORT_ORDER_EMAIL_UNLINKED_SQL,
  UNLINKED_EMAIL_STATES,
} from "~/domains/email/server/repo/import-order-email-sql";
import { loadGmailCursor } from "~/domains/purchase-import/server/repo/gmail/persistence";
import {
  loadMailImportBucketContext,
  mailEmailImportBucketSql,
  readyOrderMailJoin,
} from "~/domains/purchase-import/server/repo/mail-import-run";
import { readMailImportSettings } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { readAccountRedirectBackoff } from "~/domains/retailer-capture/server/repo/redirect-backoff";
import { stoppedAccounts } from "~/domains/retailer-capture/server/repo/store-stops";
import { workRunVisibleTo } from "~/domains/run/server/repo/work-owners";
import { account as authAccount } from "~/server/db/auth.schema";
import type { Database } from "~/server/db/database";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  compactStatementMerchantKeySql,
  statementMerchantKeySql,
} from "~/server/db/helpers/merchant-key";
import { notDeleted } from "~/server/db/helpers/predicates";
import { isoTimestampSql } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  email as emailTable,
  ledgerParty,
  vendor,
  vendorAccount,
} from "~/server/db/retained-tables";
import { AppError } from "~/server/errors/app-error";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { waitingQualitySql } from "~/server/generic/data-quality/repo/exception-reasons";
import { isDirectMember } from "~/server/lib/member-actor";

import {
  describeOverviewRun,
  GOAL_META,
  goalStateLabel,
  loadVerifiedVendorMailTargets,
  OVERVIEW_RUN_PHRASE_COLUMNS_SQL,
  OVERVIEW_RUN_PHRASE_JOINS_SQL,
  PRODUCT_COMPLETE_SQL,
  PRODUCT_RESEARCH_GAP_SQL,
  safeRunCode,
  sumMailSearchProgress,
  type OverviewRunPhraseRow,
} from "./overview-shared";

const RECENT_ACCOUNT_RUN_LIMIT = 25;
const MAIL_IMPORT_RUN_LOOKBACK_DAYS = 180;
const checkState = entityQualityCheckState.enum;

type AccountIdentityRow = {
  id: string;
  shortcode: string;
  vendorId: string;
  vendorShortcode: string;
  vendorName: string;
  website: string | null;
  browserDomains: string[];
  orderEmailSenders: string[];
  ledgerPartyId: LedgerPartyId;
  memberShortcode: string;
  memberName: string;
  ownerUserId: string | null;
};

type AccountRunRow = OverviewRunPhraseRow & {
  id: string;
  shortcode: string;
  startedAt: string | null;
  endedAt: string | null;
  vendorAccountId: string | null;
};

const accountGoal = (
  goalId: WorkGoalId,
  params: Omit<
    VendorAccountGoalEntry,
    "goalId" | "goalLabel" | "nextItemRule" | "blocker" | "countsShared"
  > & {
    blocker?: string | null;
    countsShared?: boolean;
  },
): VendorAccountGoalEntry => ({
  goalId,
  goalLabel: WORK_GOAL_LABEL[goalId],
  nextItemRule: GOAL_META[goalId].nextItemRule,
  blocker: params.blocker ?? null,
  countsShared: params.countsShared ?? false,
  ...params,
});

async function loadVendorAccountIdentity(
  q: ReturnType<typeof repositoryQueries>,
  accountCode: VendorAccountShortcode,
): Promise<AccountIdentityRow> {
  const [accountRow] = await q
    .select({
      id: vendorAccount.id,
      shortcode: vendorAccount.shortcode,
      vendorId: vendor.id,
      vendorShortcode: vendor.shortcode,
      vendorName: vendor.name,
      website: vendor.website,
      browserDomains: vendor.browserDomains,
      orderEmailSenders: vendor.orderEmailSenders,
      ledgerPartyId: ledgerParty.id,
      memberShortcode: ledgerParty.shortcode,
      memberName: ledgerParty.name,
      ownerUserId: ledgerParty.userId,
    })
    .from(vendorAccount)
    .innerJoin(
      vendor,
      and(eq(vendor.id, vendorAccount.vendorId), notDeleted(vendor)),
    )
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, vendorAccount.ledgerPartyId),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(eq(vendorAccount.shortcode, accountCode), notDeleted(vendorAccount)),
    )
    .limit(1);

  if (!accountRow) {
    throw new AppError({
      code: "NOT_FOUND",
      reason: "VENDOR_ACCOUNT_NOT_FOUND",
      message: `VendorAccount ${accountCode} was not found.`,
    });
  }
  return {
    ...accountRow,
    browserDomains: accountRow.browserDomains ?? [],
    orderEmailSenders: accountRow.orderEmailSenders ?? [],
  };
}

async function loadSharedBrandCount(
  q: ReturnType<typeof repositoryQueries>,
  identity: AccountIdentityRow,
  allSenders: readonly string[],
) {
  if (!allSenders.length) return 1;
  const count =
    (
      await q.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM "Vendor" v
        WHERE ${notDeleted("v")} AND (
          v.id = ${identity.vendorId}::uuid
          OR EXISTS (SELECT 1 FROM unnest(v."orderEmailSenders") s WHERE lower(btrim(s)) = ANY(${textArrayParam(allSenders)}))
        )
      `)
    ).rows[0]?.count ?? 1;
  return Math.max(1, count);
}

async function loadAccountPurchaseProgress(
  q: ReturnType<typeof repositoryQueries>,
  identity: AccountIdentityRow,
) {
  const purchaseRulesVersion = storedEntryFor("purchase").rulesVersion;
  const purchaseStats = (
    await q.execute<{
      totalCount: number;
      checkedItemizationCount: number;
      needsItemizationCount: number;
      unassessedCount: number;
      missingAccountForVendorCount: number;
    }>(sql`
      SELECT
        count(*) FILTER (WHERE p."vendorAccountId" = ${identity.id}::uuid)::int AS "totalCount",
        count(*) FILTER (WHERE p."vendorAccountId" = ${identity.id}::uuid AND q.checks->>'purchase_itemization' IS DISTINCT FROM ${checkState.not_applicable} AND q.checks->>'purchase_itemization' IS NOT NULL)::int AS "checkedItemizationCount",
        count(*) FILTER (WHERE p."vendorAccountId" = ${identity.id}::uuid AND q.checks->>'purchase_itemization' = ${checkState.gap})::int AS "needsItemizationCount",
        count(*) FILTER (WHERE p."vendorAccountId" = ${identity.id}::uuid AND (q.checks IS NULL OR NOT (q.checks ? 'purchase_itemization')))::int AS "unassessedCount",
        count(*) FILTER (WHERE p."vendorAccountId" IS NULL)::int AS "missingAccountForVendorCount"
      FROM "Purchase" p
      LEFT JOIN "QualitySnapshot" q ON q."entityId" = p.id AND q.kind = ${"purchase"} AND q."rulesVersion" = ${purchaseRulesVersion}
      WHERE ${notDeleted("p")} AND (p."vendorAccountId" = ${identity.id}::uuid OR (p."vendorId" = ${identity.vendorId}::uuid AND p."vendorAccountId" IS NULL))
    `)
  ).rows[0] ?? {
    totalCount: 0,
    checkedItemizationCount: 0,
    needsItemizationCount: 0,
    unassessedCount: 0,
    missingAccountForVendorCount: 0,
  };
  const detailParts = [
    ...(purchaseStats.unassessedCount > 0
      ? [`${purchaseStats.unassessedCount} unassessed`]
      : []),
    ...(purchaseStats.missingAccountForVendorCount > 0
      ? [
          `${purchaseStats.missingAccountForVendorCount} ${identity.vendorName} purchase${purchaseStats.missingAccountForVendorCount === 1 ? "" : "s"} still have no confirmed account`,
        ]
      : []),
  ];
  const purchaseProgress = fractionProgress(
    Math.max(
      0,
      purchaseStats.checkedItemizationCount -
        purchaseStats.needsItemizationCount,
    ),
    purchaseStats.checkedItemizationCount,
    "purchases itemized",
    { detail: detailParts.length ? detailParts.join(" · ") : null },
  );
  return { purchaseStats, purchaseProgress };
}

async function loadAccountPaymentProgress(
  q: ReturnType<typeof repositoryQueries>,
  identity: AccountIdentityRow,
) {
  const merchantKey = statementMerchantKey(identity.vendorName);
  const compactMerchantKey = compactStatementMerchantKey(identity.vendorName);
  const chargeRows = (
    await q.execute<{
      merchant: string;
      unmatchedChargeCount: number;
      unmatchedTotalCents: number;
    }>(sql`
      SELECT t.merchant, count(*)::int AS "unmatchedChargeCount", coalesce(sum(abs(t."amountMinor")), 0)::float8 AS "unmatchedTotalCents"
      FROM "FinancialTransaction" t
      LEFT JOIN "FinancialAccount" fa ON fa.id = t."accountId" AND ${notDeleted("fa")}
      WHERE ${notDeleted("t")} AND t.kind = ${financialTransactionKind.enum.purchase}
        AND t.status NOT IN (${financialTransactionStatus.enum.void}, ${financialTransactionStatus.enum.expected})
        AND (fa."ledgerPartyId" IS NULL OR fa."ledgerPartyId" = ${identity.ledgerPartyId}::uuid)
        AND t.merchant IS NOT NULL
        AND ((${merchantKey !== ""} AND ${statementMerchantKeySql(sql`t.merchant`)} = ${merchantKey})
          OR (${compactMerchantKey !== ""} AND ${compactStatementMerchantKeySql(sql`t.merchant`)} = ${compactStatementMerchantKeySql(sql`${identity.vendorName}::text`)}))
        AND NOT EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" a WHERE a."transactionId" = t.id AND ${notDeleted("a")})
        AND NOT EXISTS (SELECT 1 FROM "Expense" e WHERE e."bookingTransactionCode" = t.shortcode AND ${notDeleted("e")})
      GROUP BY t.merchant
    `)
  ).rows.filter(
    (row) => compactStatementMerchantKey(row.merchant) === compactMerchantKey,
  );
  const paymentStats = {
    unmatchedChargeCount: chargeRows.reduce(
      (total, row) => total + row.unmatchedChargeCount,
      0,
    ),
    unmatchedTotalCents: Math.round(
      chargeRows.reduce((total, row) => total + row.unmatchedTotalCents, 0),
    ),
  };
  const paymentsProgress = countProgress(
    paymentStats.unmatchedChargeCount,
    paymentStats.unmatchedChargeCount === 1
      ? "unmatched charge"
      : "unmatched charges",
    {
      detail:
        paymentStats.unmatchedChargeCount > 0
          ? "Bank charges without a linked order"
          : "No unmatched charges",
    },
  );
  return { paymentStats, paymentsProgress };
}

async function loadAccountProductProgress(
  q: ReturnType<typeof repositoryQueries>,
  identity: AccountIdentityRow,
) {
  const productRulesVersion = storedEntryFor("product").rulesVersion;
  const productStats = (
    await q.execute<{
      totalCount: number;
      completeCount: number;
      researchGapCount: number;
      waitingEvidenceCount: number;
      unassessedCount: number;
      countsShared: boolean;
    }>(sql`
      WITH account_products AS MATERIALIZED (
        SELECT DISTINCT e."productId" AS id FROM "Expense" e
        JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
        JOIN "Product" pr ON pr.id = e."productId" AND ${notDeleted("pr")}
        WHERE ${notDeleted("e")} AND p."vendorAccountId" = ${identity.id}::uuid AND e."productId" IS NOT NULL
      ),
      waits AS MATERIALIZED (
        SELECT w."entityId", to_jsonb(array_agg(w."check")) AS checks FROM "DataException" w
        JOIN account_products ap ON ap.id = w."entityId" WHERE ${waitingQualitySql(sql`w`)} GROUP BY w."entityId"
      )
      SELECT count(ap.id)::int AS "totalCount",
        count(ap.id) FILTER (WHERE ${PRODUCT_COMPLETE_SQL})::int AS "completeCount",
        count(ap.id) FILTER (WHERE ${PRODUCT_RESEARCH_GAP_SQL})::int AS "researchGapCount",
        count(ap.id) FILTER (WHERE w.checks IS NOT NULL AND jsonb_array_length(w.checks) > 0)::int AS "waitingEvidenceCount",
        count(ap.id) FILTER (WHERE q.checks IS NULL)::int AS "unassessedCount",
        coalesce(bool_or(EXISTS (
          SELECT 1 FROM "Expense" e2 JOIN "Purchase" p2 ON p2.id = e2."purchaseId" AND ${notDeleted("p2")}
          WHERE ${notDeleted("e2")} AND e2."productId" = ap.id AND p2."vendorAccountId" IS NOT NULL AND p2."vendorAccountId" <> ${identity.id}::uuid
        )), false) AS "countsShared"
      FROM account_products ap
      LEFT JOIN "QualitySnapshot" q ON q."entityId" = ap.id AND q.kind = ${"product"} AND q."rulesVersion" = ${productRulesVersion}
      LEFT JOIN waits w ON w."entityId" = ap.id
    `)
  ).rows[0] ?? {
    totalCount: 0,
    completeCount: 0,
    researchGapCount: 0,
    waitingEvidenceCount: 0,
    unassessedCount: 0,
    countsShared: false,
  };
  const productsIncomplete =
    productStats.researchGapCount > 0 ||
    productStats.waitingEvidenceCount > 0 ||
    productStats.unassessedCount > 0 ||
    productStats.completeCount < productStats.totalCount;
  const detailParts = productsIncomplete
    ? [
        countLabel(productStats.researchGapCount, "research gap"),
        `${productStats.waitingEvidenceCount} waiting for evidence`,
        ...(productStats.unassessedCount > 0
          ? [`${productStats.unassessedCount} unassessed`]
          : []),
        ...(productStats.countsShared ? ["shared across accounts"] : []),
      ]
    : productStats.countsShared
      ? ["Shared across accounts"]
      : [];
  const productsProgress = fractionProgress(
    productStats.completeCount,
    productStats.totalCount,
    "products complete",
    { detail: detailParts.length ? detailParts.join(" · ") : null },
  );
  return { productStats, productsProgress, productsIncomplete };
}

/**
 * Live, on-demand cross-goal overview for a single `VendorAccount` (outside the
 * night-snapshot guarantee). Restricted views (other members and delegated
 * agents) get no private mail, Chrome details, or private Runs.
 */
export async function readVendorAccountOverview(
  db: Database,
  viewer: ActorContext,
  accountCode: VendorAccountShortcode,
  now: Date = new Date(),
): Promise<VendorAccountOverview> {
  const q = repositoryQueries(db);
  const identity = await loadVendorAccountIdentity(q, accountCode);
  const isOwner =
    isDirectMember(viewer) &&
    identity.ownerUserId !== null &&
    identity.ownerUserId === viewer.userId;

  const { queries: discoveryQueries } = await loadVerifiedVendorMailTargets(
    db,
    {
      id: identity.vendorId,
      shortcode: identity.vendorShortcode,
      website: identity.website,
      orderEmailSenders: identity.orderEmailSenders,
    },
  );

  const allSenders = [
    ...new Set(
      identity.orderEmailSenders
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const sharedBrandCount = await loadSharedBrandCount(q, identity, allSenders);
  const mailCountsShared = sharedBrandCount > 1;
  const sharedBrandNote = mailCountsShared
    ? `${sharedBrandCount} brands share order email senders with ${identity.vendorName}. Mail counts below include emails from those brands too.`
    : null;

  const { purchaseStats, purchaseProgress } = await loadAccountPurchaseProgress(
    q,
    identity,
  );
  const { paymentStats, paymentsProgress } = await loadAccountPaymentProgress(
    q,
    identity,
  );
  const { productStats, productsProgress, productsIncomplete } =
    await loadAccountProductProgress(q, identity);

  const ownerUserId = isDirectMember(viewer) ? identity.ownerUserId : null;
  const { mail, mailBuckets, chromeStatus, runs } =
    ownerUserId !== null && ownerUserId === viewer.userId
      ? await readOwnerPrivateDetails(
          db,
          viewer,
          identity,
          ownerUserId,
          allSenders,
          discoveryQueries,
          mailCountsShared,
          sharedBrandCount,
          now,
        )
      : { mail: null, mailBuckets: null, chromeStatus: null, runs: [] };

  const goals = buildVendorAccountGoals({
    mail,
    mailBuckets,
    runs,
    chromeStatus,
    purchaseStats,
    purchaseProgress,
    paymentStats,
    paymentsProgress,
    productStats,
    productsProgress,
    productsIncomplete,
  });

  return vendorAccountOverview.parse({
    observedAt: now.toISOString(),
    accessScope: isOwner ? "owner" : "restricted",
    account: {
      id: parseShortcodeFor("vendorAccount", identity.shortcode),
      label: `${identity.vendorName} · ${identity.memberName}`,
      vendorId: parseShortcodeFor("vendor", identity.vendorShortcode),
      vendorName: identity.vendorName,
      website: identity.website,
      browserDomains: identity.browserDomains,
      memberShortcode: parseShortcodeFor(
        "ledgerParty",
        identity.memberShortcode,
      ),
      memberName: identity.memberName,
    },
    sharedBrandNote,
    mail,
    purchases: { ...purchaseStats, progress: purchaseProgress },
    payments: { ...paymentStats, progress: paymentsProgress },
    products: { ...productStats, progress: productsProgress },
    chromeStatus,
    runs,
    goals,
  });
}

type AccountMailBuckets = {
  waiting: number;
  triedNoOrder: number;
  failed: number;
  notImportable: number;
};

function buildVendorAccountGoals(params: {
  mail: VendorAccountOverview["mail"];
  mailBuckets: AccountMailBuckets | null;
  runs: VendorAccountRunSummary[];
  chromeStatus: VendorAccountOverview["chromeStatus"];
  purchaseStats: {
    checkedItemizationCount: number;
    needsItemizationCount: number;
    unassessedCount: number;
  };
  purchaseProgress: VendorAccountGoalEntry["progress"];
  paymentStats: { unmatchedChargeCount: number };
  paymentsProgress: VendorAccountGoalEntry["progress"];
  productStats: {
    totalCount: number;
    completeCount: number;
    researchGapCount: number;
    waitingEvidenceCount: number;
    unassessedCount: number;
    countsShared: boolean;
  };
  productsProgress: VendorAccountGoalEntry["progress"];
  productsIncomplete: boolean;
}): VendorAccountGoalEntry[] {
  const {
    mail,
    mailBuckets,
    runs,
    chromeStatus,
    purchaseStats,
    purchaseProgress,
    paymentStats,
    paymentsProgress,
    productStats,
    productsProgress,
    productsIncomplete,
  } = params;
  const redirectBlocker = chromeStatus?.redirectBackoffActive
    ? chromeStatus.redirectOrigin
      ? `Unattended Chrome back-off after redirect to ${chromeStatus.redirectOrigin}`
      : "Unattended Chrome redirect back-off"
    : null;
  // Product-only store stops never pause purchase repair (store-stops.ts:71).
  const purchaseBlocker =
    chromeStatus?.storeStopActive && chromeStatus.storeStopKind === "purchase"
      ? "Store sign-in stop"
      : redirectBlocker;
  const productBlocker = chromeStatus?.storeStopActive
    ? chromeStatus.storeStopKind === "product"
      ? "Product listing sign-in stop"
      : "Store sign-in stop"
    : redirectBlocker;

  const purchaseState = purchaseBlocker
    ? "paused"
    : purchaseStats.needsItemizationCount > 0 ||
        purchaseStats.unassessedCount > 0
      ? "waiting"
      : "done";
  const paymentState =
    paymentStats.unmatchedChargeCount > 0 ? "waiting" : "done";
  const productState = productBlocker
    ? "paused"
    : productsIncomplete
      ? "waiting"
      : "done";

  const onlyUnassessedProducts =
    productStats.researchGapCount === 0 &&
    productStats.waitingEvidenceCount === 0 &&
    productStats.unassessedCount > 0;

  return [
    ...(mail && mailBuckets
      ? buildAccountMailGoals(mail, mailBuckets, runs)
      : []),
    accountGoal("itemize_purchases", {
      progress: purchaseProgress,
      state: purchaseState,
      stateLabel: goalStateLabel(purchaseState, {
        paused: "Backed off",
        waiting:
          purchaseStats.needsItemizationCount > 0
            ? "Needs items"
            : "Unassessed",
      }),
      reason:
        purchaseStats.needsItemizationCount > 0
          ? `${purchaseStats.needsItemizationCount} of ${purchaseStats.checkedItemizationCount} checked purchases still need line items${purchaseStats.unassessedCount > 0 ? ` (${purchaseStats.unassessedCount} unassessed)` : ""}.`
          : purchaseStats.unassessedCount > 0
            ? `${countLabel(purchaseStats.unassessedCount, "purchase")} on this account ${purchaseStats.unassessedCount === 1 ? "has" : "have"} not been assessed yet.`
            : "No checked purchases on this account need line items.",
      blocker: purchaseBlocker,
    }),
    accountGoal("match_payments", {
      progress: paymentsProgress,
      state: paymentState,
      stateLabel: goalStateLabel(paymentState, { waiting: "Unmatched" }),
      reason:
        paymentStats.unmatchedChargeCount > 0
          ? `${countLabel(paymentStats.unmatchedChargeCount, "bank charge")} without a linked order.`
          : "No unmatched bank charges for this merchant.",
    }),
    accountGoal("research_products", {
      progress: productsProgress,
      state: productState,
      stateLabel: goalStateLabel(productState, {
        paused: "Backed off",
        waiting: onlyUnassessedProducts ? "Unassessed" : "Open gaps",
      }),
      reason: productsIncomplete
        ? onlyUnassessedProducts
          ? `${countLabel(productStats.unassessedCount, "product")} bought on this account ${productStats.unassessedCount === 1 ? "has" : "have"} not been assessed yet.`
          : `${countLabel(productStats.researchGapCount, "research gap")}, ${productStats.waitingEvidenceCount} waiting for evidence${productStats.unassessedCount > 0 ? `, ${productStats.unassessedCount} unassessed` : ""}, ${Math.max(0, productStats.totalCount - productStats.completeCount)} incomplete.`
        : "All products bought on this account are complete.",
      blocker: productBlocker,
      countsShared: productStats.countsShared,
    }),
  ];
}

function buildAccountMailGoals(
  mail: NonNullable<VendorAccountOverview["mail"]>,
  mailBuckets: AccountMailBuckets,
  runs: VendorAccountRunSummary[],
): VendorAccountGoalEntry[] {
  const searched =
    mail.searches.kind === "fraction" &&
    mail.searches.total > 0 &&
    mail.searches.done >= mail.searches.total;
  const findState = !mail.historicalSearchEnabled
    ? "off"
    : searched
      ? "done"
      : "waiting";
  const sortState = mail.undecidedCount > 0 ? "waiting" : "done";
  const importRunning = runs.some(
    (r) => r.goalId === "import_order_email" && r.status === "running",
  );
  const importState: VendorAccountGoalEntry["state"] = importRunning
    ? "running"
    : mailBuckets.waiting > 0
      ? "waiting"
      : mailBuckets.failed > 0
        ? "failed"
        : "done";
  const importStateLabel = importRunning
    ? "Importing"
    : mailBuckets.waiting > 0
      ? "Queued"
      : mailBuckets.failed > 0
        ? "Failed"
        : mailBuckets.triedNoOrder > 0
          ? "Tried"
          : mailBuckets.notImportable > 0
            ? "Not importable"
            : goalStateLabel("done");
  const importReason = importRunning
    ? "Importing saved order emails now."
    : mailBuckets.waiting > 0
      ? `${countLabel(mailBuckets.waiting, "email", { formatted: true })} waiting for import.`
      : mailBuckets.failed > 0
        ? `${countLabel(mailBuckets.failed, "failed email import", { formatted: true })}; none waiting.`
        : mailBuckets.triedNoOrder > 0
          ? `${countLabel(mailBuckets.triedNoOrder, "email", { formatted: true })} tried with no order found; none waiting.`
          : mailBuckets.notImportable > 0
            ? `${countLabel(mailBuckets.notImportable, "email", { formatted: true })} cannot be imported; none waiting.`
            : "All related order emails for this store are linked.";
  return [
    accountGoal("find_old_order_email", {
      progress: mail.searches,
      state: findState,
      stateLabel: goalStateLabel(findState, {
        done: "Searched",
        waiting: "Pending",
      }),
      reason: mail.historicalSearchEnabled
        ? "Searches verified vendor senders for older receipts."
        : "Household Gmail historical search is turned off.",
      blocker: mail.historicalSearchEnabled ? null : "Historical search is off",
    }),
    accountGoal("sort_retained_mail", {
      progress: countProgress(
        mail.undecidedCount,
        mail.undecidedCount === 1 ? "undecided email" : "undecided emails",
        { shared: mail.shared },
      ),
      state: sortState,
      stateLabel: goalStateLabel(sortState),
      reason:
        mail.undecidedCount > 0
          ? `${countLabel(mail.undecidedCount, "saved email")} awaiting classification.`
          : "No undecided saved emails for this store.",
      countsShared: mail.shared,
    }),
    accountGoal("import_order_email", {
      progress: countProgress(
        mail.unlinkedRelatedCount,
        mail.unlinkedRelatedCount === 1
          ? "unlinked order email"
          : "unlinked order emails",
        {
          shared: mail.shared,
          detail: `${countLabel(mail.linkedOrderCount, "linked order")}${mail.shared ? " · shared across sibling brands" : ""}`,
        },
      ),
      state: importState,
      stateLabel: importStateLabel,
      reason: importReason,
      countsShared: mail.shared,
    }),
  ];
}

function unattributedSenderFallbackSql(
  tableAlias: string,
  senders: readonly string[],
) {
  return sql`(${sql.raw(tableAlias)}."attributedVendorId" IS NULL AND ${senderAddressSql(sql`${sql.raw(tableAlias)}.sender`)} = ANY(${textArrayParam([...senders])}))`;
}

async function readOwnerPrivateDetails(
  db: Database,
  viewer: ActorContext,
  identity: AccountIdentityRow,
  ownerUserId: string,
  allSenders: string[],
  discoveryQueries: Awaited<
    ReturnType<typeof loadVerifiedVendorMailTargets>
  >["queries"],
  mailCountsShared: boolean,
  sharedBrandCount: number,
  now: Date,
): Promise<{
  mail: NonNullable<VendorAccountOverview["mail"]>;
  mailBuckets: AccountMailBuckets;
  chromeStatus: NonNullable<VendorAccountOverview["chromeStatus"]>;
  runs: VendorAccountRunSummary[];
}> {
  const q = repositoryQueries(db);
  const mailSettings = await readMailImportSettings(db);
  const historicalSearchEnabled = mailSettings.historyEnabledAt !== null;
  const mailboxes = await q
    .select({ mailboxId: authAccount.accountId })
    .from(authAccount)
    .where(
      and(
        eq(authAccount.userId, ownerUserId),
        eq(authAccount.providerId, "google"),
      ),
    );

  let searchesDone = 0;
  let searchesTotal = 0;
  for (const mb of mailboxes) {
    const { coverage } = await loadGmailCursor(db, {
      ledgerPartyId: identity.ledgerPartyId,
      mailboxId: mb.mailboxId,
    });
    const sums = sumMailSearchProgress(coverage, discoveryQueries);
    searchesDone += sums.completed;
    searchesTotal += sums.total;
  }

  // Explicit attribution wins over shared senders; sender fallback only when attributedVendorId IS NULL.
  const unattributedSenderFilter =
    allSenders.length > 0
      ? unattributedSenderFallbackSql('"Email"', allSenders)
      : sql`false`;

  const bucketContext = await loadMailImportBucketContext(
    db,
    UNLINKED_EMAIL_STATES,
    { ledgerPartyId: identity.ledgerPartyId },
  );
  const bucketExpr = mailEmailImportBucketSql(bucketContext);

  const mailCounts = (
    await q.execute<{
      undecidedCount: number;
      unlinkedRelatedCount: number;
      waiting: number;
      triedNoOrder: number;
      failed: number;
      notImportable: number;
      linkedOrderCount: number;
    }>(sql`
      WITH linked_mail AS MATERIALIZED (
        SELECT epl."emailId", epl."purchaseId"
        FROM "EmailPurchaseLink" epl
        JOIN "Purchase" p ON p.id = epl."purchaseId" AND ${notDeleted("p")}
        JOIN "Email" e ON e.id = epl."emailId" AND ${notDeleted("e")}
        WHERE e."ledgerPartyId" = ${identity.ledgerPartyId}::uuid AND p."vendorId" = ${identity.vendorId}::uuid
          AND epl.kind IN (${emailLinkEvidenceKind.enum.accepted}, ${emailLinkEvidenceKind.enum.linked})
      ),
      scoped_mail AS (
        SELECT
          "Email".id,
          "Email".classification,
          CASE
            WHEN "Email".classification = ${mailboxClassification.enum.related}
              AND ${IMPORT_ORDER_EMAIL_UNLINKED_SQL}
              AND NOT EXISTS (SELECT 1 FROM linked_mail lm WHERE lm."emailId" = "Email".id)
            THEN (${bucketExpr})
          END AS bucket
        FROM "Email"
        LEFT JOIN "OrderMail" ON ${readyOrderMailJoin}
        LEFT JOIN "Run" ON "Run".id = "Email"."runId"
        WHERE ${notDeleted(emailTable)} AND "Email"."ledgerPartyId" = ${identity.ledgerPartyId}::uuid
          AND ("Email"."attributedVendorId" = ${identity.vendorId}::uuid OR ${unattributedSenderFilter} OR EXISTS (SELECT 1 FROM linked_mail lm WHERE lm."emailId" = "Email".id))
      )
      SELECT
        count(*) FILTER (WHERE classification IS NULL OR classification = ${mailboxClassification.enum.uncertain})::int AS "undecidedCount",
        count(*) FILTER (WHERE bucket IS NOT NULL)::int AS "unlinkedRelatedCount",
        count(*) FILTER (WHERE bucket = ${"waiting"})::int AS waiting,
        count(*) FILTER (WHERE bucket = ${"triedNoOrder"})::int AS "triedNoOrder",
        count(*) FILTER (WHERE bucket = ${"failed"})::int AS failed,
        count(*) FILTER (WHERE bucket = ${"notImportable"})::int AS "notImportable",
        (SELECT count(DISTINCT "purchaseId")::int FROM linked_mail) AS "linkedOrderCount"
      FROM scoped_mail
    `)
  ).rows[0] ?? {
    undecidedCount: 0,
    unlinkedRelatedCount: 0,
    waiting: 0,
    triedNoOrder: 0,
    failed: 0,
    notImportable: 0,
    linkedOrderCount: 0,
  };

  const mail: NonNullable<VendorAccountOverview["mail"]> = {
    searches: fractionProgress(searchesDone, searchesTotal, "searches", {
      detail: historicalSearchEnabled ? null : "Historical search is off",
    }),
    undecidedCount: mailCounts.undecidedCount,
    unlinkedRelatedCount: mailCounts.unlinkedRelatedCount,
    linkedOrderCount: mailCounts.linkedOrderCount,
    shared: mailCountsShared,
    sharedBrandCount,
    historicalSearchEnabled,
  };
  const mailBuckets: AccountMailBuckets = {
    waiting: mailCounts.waiting,
    triedNoOrder: mailCounts.triedNoOrder,
    failed: mailCounts.failed,
    notImportable: mailCounts.notImportable,
  };

  const redirectBackoff = await readAccountRedirectBackoff(
    db,
    { vendorAccountId: identity.id, ledgerPartyId: identity.ledgerPartyId },
    now,
  );
  // Decide purchase eligibility with stoppedAccounts(false) independently of
  // listing eligibility so product-targeted purchase_repair stops never pause
  // purchase repair.
  const stopScope = {
    accountId: identity.id,
    ledgerPartyId: identity.ledgerPartyId,
  };
  const purchaseStopSql = stoppedAccounts(false, stopScope);
  const listingStopSql = stoppedAccounts(true, stopScope);
  const stop = (
    await q.execute<{
      purchaseStopRunShortcode: string | null;
      purchaseStopAt: string | null;
      listingStopRunShortcode: string | null;
      listingStopAt: string | null;
    }>(sql`
      SELECT
        (SELECT r.shortcode FROM ${purchaseStopSql} s JOIN "Run" r ON r.id = s."runId" ORDER BY s.at DESC LIMIT 1) AS "purchaseStopRunShortcode",
        (SELECT ${isoTimestampSql(sql`s.at`)} FROM ${purchaseStopSql} s ORDER BY s.at DESC LIMIT 1) AS "purchaseStopAt",
        (SELECT r.shortcode FROM ${listingStopSql} s JOIN "Run" r ON r.id = s."runId" ORDER BY s.product ASC, s.at DESC LIMIT 1) AS "listingStopRunShortcode",
        (SELECT ${isoTimestampSql(sql`s.at`)} FROM ${listingStopSql} s ORDER BY s.product ASC, s.at DESC LIMIT 1) AS "listingStopAt"
    `)
  ).rows[0];
  const hasPurchaseStop = Boolean(stop?.purchaseStopRunShortcode);
  const hasListingStop = Boolean(stop?.listingStopRunShortcode);
  const chromeStatus: NonNullable<VendorAccountOverview["chromeStatus"]> = {
    redirectBackoffActive: redirectBackoff.active,
    redirectBackoffUntil: redirectBackoff.untilAt,
    redirectOrigin: redirectBackoff.origin,
    redirectRunId: safeRunCode(redirectBackoff.runShortcode),
    storeStopActive: hasPurchaseStop || hasListingStop,
    storeStopKind: hasPurchaseStop
      ? "purchase"
      : hasListingStop
        ? "product"
        : null,
    storeStopAt: hasPurchaseStop
      ? (stop?.purchaseStopAt ?? null)
      : (stop?.listingStopAt ?? null),
    storeStopRunId: safeRunCode(
      hasPurchaseStop
        ? stop?.purchaseStopRunShortcode
        : stop?.listingStopRunShortcode,
    ),
  };

  const mailCutoff = new Date(
    now.getTime() - MAIL_IMPORT_RUN_LOOKBACK_DAYS * 86_400_000,
  ).toISOString();

  const runsRes = await q.execute<AccountRunRow>(
    buildVendorAccountRunsSql({
      accountId: identity.id,
      accountShortcode: identity.shortcode,
      vendorId: identity.vendorId,
      ledgerPartyId: identity.ledgerPartyId,
      viewerUserId: viewer.userId,
      mailCutoff,
      fallbackSenders: allSenders,
    }),
  );

  const runs = runsRes.rows.map((row) => {
    const desc = describeOverviewRun(
      {
        ...row,
        vendorName: identity.vendorName,
        partyName: identity.memberName,
      },
      viewer,
      identity.ledgerPartyId,
    );
    const parsedPurpose = runPurpose.safeParse(row.purpose);
    return {
      runId: parseShortcodeFor("run", row.shortcode),
      purpose: parsedPurpose.success ? parsedPurpose.data : "background",
      goalId: desc.goalId,
      goalLabel: desc.goalLabel,
      subject: desc.subject,
      reason: desc.reason,
      outcome: desc.outcome,
      status: row.status,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      predecessorRunId: safeRunCode(row.predecessorShortcode),
      matchedWithoutVendorAccountId: row.vendorAccountId === null,
    };
  });
  return { mail, mailBuckets, chromeStatus, runs };
}

/** Real VendorAccount recent-Runs query (exported for EXPLAIN index tests). */
export function buildVendorAccountRunsSql(params: {
  accountId: string;
  accountShortcode: string;
  vendorId: string;
  ledgerPartyId: string;
  viewerUserId: string;
  mailCutoff: string;
  fallbackSenders: readonly string[];
  limit?: number;
}) {
  const limit = params.limit ?? RECENT_ACCOUNT_RUN_LIMIT;
  const emMatchSql =
    params.fallbackSenders.length > 0
      ? sql`(em."attributedVendorId" = ${params.vendorId}::uuid OR ${unattributedSenderFallbackSql("em", params.fallbackSenders)})`
      : sql`em."attributedVendorId" = ${params.vendorId}::uuid`;

  return sql`
    WITH candidate_run_ids AS (
      (
        SELECT r.id FROM "Run" r
        WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL AND r."vendorAccountId" = ${params.accountId}::uuid AND ${workRunVisibleTo(sql`r`, params.viewerUserId)}
        ORDER BY r."createdAt" DESC, r.id DESC LIMIT ${limit}
      )
      UNION
      (
        SELECT r.id FROM "Run" r
        WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL AND r."vendorId" = ${params.vendorId}::uuid AND r."ledgerPartyId" = ${params.ledgerPartyId}::uuid AND ${workRunVisibleTo(sql`r`, params.viewerUserId)}
        ORDER BY r."createdAt" DESC, r.id DESC LIMIT ${limit}
      )
      UNION
      (
        SELECT r.id FROM "Run" r
        WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL AND r."ledgerPartyId" = ${params.ledgerPartyId}::uuid AND r."startedAt" >= ${params.mailCutoff}::timestamp
          AND (r.input->'admission'->>'vendorAccount' = ${params.accountShortcode} OR r.input->'approval'->>'vendorAccount' = ${params.accountShortcode})
          AND ${workRunVisibleTo(sql`r`, params.viewerUserId)}
        ORDER BY r."createdAt" DESC, r.id DESC LIMIT ${limit}
      )
      UNION
      (
        SELECT r.id FROM "Run" r
        WHERE ${notDeleted("r")} AND r."retiredAt" IS NULL AND r.purpose = ${runPurpose.enum.mail_import}
          AND r."ledgerPartyId" = ${params.ledgerPartyId}::uuid AND r."vendorAccountId" IS NULL AND r."createdAt" >= ${params.mailCutoff}::timestamp
          AND ${workRunVisibleTo(sql`r`, params.viewerUserId)}
          AND (
            EXISTS (SELECT 1 FROM "Email" em WHERE em."runId" = r.id AND ${notDeleted("em")} AND em."ledgerPartyId" = ${params.ledgerPartyId}::uuid AND ${emMatchSql})
            OR (jsonb_typeof(r.input->'sources') = 'array' AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(r.input->'sources') s
              JOIN "Email" em ON em."orderMailId" = (CASE WHEN pg_input_is_valid(s->>'orderMailId', 'uuid') THEN (s->>'orderMailId')::uuid END)
                AND ${notDeleted("em")} AND em."ledgerPartyId" = ${params.ledgerPartyId}::uuid AND ${emMatchSql}
            ))
          )
        ORDER BY r."createdAt" DESC, r.id DESC LIMIT ${limit}
      )
    )
    SELECT r.id::text AS id, r.shortcode, ${OVERVIEW_RUN_PHRASE_COLUMNS_SQL},
      r."vendorAccountId"::text AS "vendorAccountId",
      ${isoTimestampSql(sql`r."startedAt"`)} AS "startedAt", ${isoTimestampSql(sql`r."endedAt"`)} AS "endedAt"
    FROM candidate_run_ids c JOIN "Run" r ON r.id = c.id ${OVERVIEW_RUN_PHRASE_JOINS_SQL}
    ORDER BY r."createdAt" DESC, r.id DESC LIMIT ${limit}
  `;
}
