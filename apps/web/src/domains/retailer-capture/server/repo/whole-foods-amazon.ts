import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import {
  parseEntityId,
  type ExpenseShortcode,
  type PurchaseId,
  type PurchaseShortcode,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { vendorHasDomain } from "@cubby/schemas/retailer-intake";
import { browserHostMatchesDomain } from "@cubby/schemas/values/browser-domains";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { sql } from "drizzle-orm";

import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import {
  hasExplicitAmazonSubstoreMerchant,
  isMoreSpecificSiblingVendor,
  siblingDomainFromMerchantName,
} from "~/domains/purchase-money/server/policy/sibling-retailers";
import { acceptedOrderLinesBoundToSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import {
  loadSiblingVendorIds,
  loadVendorDomains,
} from "~/domains/purchase-money/server/repo/sibling-vendors";
import type { Database } from "~/server/db";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  product,
  purchase,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";

import { namesOrder } from "../policy/unattended-repair";
import { memberAccounts, type AccountRow, type CaptureMember } from "./grants";
import { memberOwnsPurchase } from "./purchase-scope";

const WHOLE_FOODS_DOMAIN = "wholefoodsmarket.com";
const AMAZON_DOMAIN = "amazon.com";
const AMAZON_FRESH_MERCHANT_SQL_PATTERN =
  "^[[:space:]]*amazon[[:space:]]+fresh\\y";
const WHOLE_FOODS_EXPLANATION_LIMIT = 12;

/** Accepted order-line joins shared by product capture and Whole Foods proof explanations. */
export const acceptedCaptureOrderLineFromSql = sql`
  FROM ${expense}
  JOIN ${product} ON ${product.id} = ${expense.productId} AND ${notDeleted(product)}
  JOIN ${purchase} ON ${purchase.id} = ${expense.purchaseId} AND ${notDeleted(purchase)}
  JOIN LATERAL ${acceptedOrderLinesBoundToSql((id) => sql`${id} = ${purchase.id}`)} ln
    ON ln."expenseId" = ${expense.id} AND ln."purchaseId" = ${purchase.id}
  JOIN ${sourceOrderObservation} ON ${sourceOrderObservation.id} = ln."sourceOrderId"
`;

/** Member-scoped principal item-line predicates shared by capture and Whole Foods proof. */
export function visibleAcceptedCaptureLineWhereSql(member: CaptureMember) {
  return sql`${notDeleted(expense)}
    AND NOT ${expense.future}
    AND ${expense.lineKind} = ${expenseLineKindSchema.enum.principal}
    AND ${expense.lineBasis} = ${expenseLineBasisSchema.enum.item_line}
    AND ${memberOwnsPurchase(member)}
    AND ${sourceOrderObservation.ledgerPartyId} = ${member.ledgerPartyId}
    AND (ln."productId" IS NULL OR ln."productId" = ${product.id})`;
}

/** SQL prefilter. The authority reader validates the Seller's recorded domains. */
export const possibleWholeFoodsPurchaseSql = sql`EXISTS (
  SELECT 1 FROM "Vendor" pv
  WHERE pv.id = ${purchase.vendorId}
    AND ${notDeleted("pv")}
    AND (
      lower(coalesce(pv.website, '')) LIKE '%wholefoodsmarket.com%'
      OR EXISTS (
        SELECT 1 FROM unnest(pv."browserDomains") d
        WHERE lower(d) LIKE '%wholefoodsmarket.com%'
      )
    )
)`;

export type WholeFoodsAmazonHoldReason =
  | "missing_amazon_storefront"
  | "ambiguous_amazon_storefront"
  | "missing_amazon_account"
  | "ambiguous_amazon_account"
  | "other_member_purchase_account"
  | "unavailable_purchase_account"
  | "missing_order_number"
  | "seller_conflict"
  | "missing_seller_proof"
  | "missing_amazon_storefront_proof";

type WholeFoodsAmazonDecision =
  | {
      kind: "authorized";
      storefrontVendorId: VendorId;
      storefrontAccount: AccountRow;
      proof: "amazon_observation" | "amazon_locator";
      detailUrl: string | null;
    }
  | {
      kind: "held";
      reason: WholeFoodsAmazonHoldReason;
      message: string;
      missingProof: string[];
    }
  | { kind: "not_applicable" };

async function resolveAmazonStorefront(db: Database, sellerVendorId: VendorId) {
  const seller = (await loadVendorDomains(db, [sellerVendorId])).get(
    sellerVendorId,
  );
  if (!seller || !vendorHasDomain(seller, WHOLE_FOODS_DOMAIN)) {
    return { kind: "not_applicable" as const };
  }
  const siblingIds = await loadSiblingVendorIds(db, seller);
  if (!siblingIds.length) return { kind: "missing" as const };
  const siblingDomains = await loadVendorDomains(db, siblingIds);
  const matches = [...siblingDomains.values()].filter(
    (candidate) =>
      vendorHasDomain(candidate, AMAZON_DOMAIN) &&
      isMoreSpecificSiblingVendor(seller, candidate),
  );
  if (matches.length === 0) return { kind: "missing" as const };
  if (matches.length > 1) return { kind: "ambiguous" as const };
  return { kind: "resolved" as const, storefront: matches[0]! };
}

type WholeFoodsAmazonInput = {
  purchaseId: PurchaseId;
  sellerVendorId: VendorId;
  purchaseAccountId: string | null;
  observationVendorId: VendorId | null;
  merchant: string | null;
  orderNumber: string | null;
};

function blocksDirectWholeFoodsCapture(decision: WholeFoodsAmazonDecision) {
  return (
    decision.kind === "held" &&
    (decision.reason === "seller_conflict" ||
      decision.reason === "other_member_purchase_account" ||
      decision.reason === "unavailable_purchase_account")
  );
}

/**
 * The seller-owned account that can capture this line directly without Amazon
 * storefront proof, or null when direct capture is ineligible or superseded by
 * an authorized Amazon storefront decision.
 */
export function directWholeFoodsCaptureAccountId(
  input: Pick<
    WholeFoodsAmazonInput,
    "sellerVendorId" | "observationVendorId" | "purchaseAccountId"
  >,
  decision: WholeFoodsAmazonDecision,
): string | null {
  if (
    decision.kind === "authorized" ||
    blocksDirectWholeFoodsCapture(decision)
  ) {
    return null;
  }
  return input.observationVendorId === input.sellerVendorId
    ? input.purchaseAccountId
    : null;
}

async function verifiedAmazonOrderUrl(
  address: string | null | undefined,
  orderNumber: string,
  account: AccountRow,
) {
  const url = address && verifiedPageUrl(address);
  if (!url) return null;
  const page = new URL(url);
  if (!browserHostMatchesDomain(page.hostname, AMAZON_DOMAIN)) return null;
  const historyUrl =
    account.historyBookmark && verifiedPageUrl(account.historyBookmark);
  const historyIndex = historyUrl ? new URL(historyUrl) : null;
  const orderRef = {
    orderNumber,
    ...(historyIndex && {
      history: {
        origin: historyIndex.origin,
        key: await sha256Hex(historyIndex.origin + historyIndex.pathname),
      },
    }),
  };
  return (await namesOrder(page, orderRef, historyUrl ?? null)) ? url : null;
}

type WholeFoodsPurchaseEvidence = {
  freshConflict: boolean;
  purchaseAccountOwner: string | null;
  detailUrl: string | null;
};

type WholeFoodsEvidenceTarget = {
  purchaseId: PurchaseId;
  purchaseAccountId: string | null;
  amazonVendorId: VendorId | null;
};

const EMPTY_EVIDENCE: WholeFoodsPurchaseEvidence = {
  freshConflict: false,
  purchaseAccountOwner: null,
  detailUrl: null,
};

const evidenceKey = (target: WholeFoodsEvidenceTarget) =>
  `${target.purchaseId}:${target.purchaseAccountId ?? ""}:${target.amazonVendorId ?? ""}`;

async function loadWholeFoodsEvidence(
  db: Database,
  member: CaptureMember,
  targets: readonly WholeFoodsEvidenceTarget[],
): Promise<Map<string, WholeFoodsPurchaseEvidence>> {
  if (!targets.length) return new Map();
  const unique = new Map<string, WholeFoodsEvidenceTarget>();
  for (const target of targets) {
    unique.set(evidenceKey(target), target);
  }
  const payload = JSON.stringify(
    [...unique.entries()].map(([key, target]) => ({ key, ...target })),
  );
  const { rows } = await repositoryQueries(db).execute<
    WholeFoodsPurchaseEvidence & { key: string }
  >(sql`
    SELECT
      req.key,
      EXISTS (
        SELECT 1 FROM ${sourceOrderObservation}
        WHERE ${sourceOrderObservation.purchaseId} = req."purchaseId"
          AND ${sourceOrderObservation.ledgerPartyId} = ${member.ledgerPartyId}
          AND coalesce(${sourceOrderObservation.extraction}->'candidate'->>'merchant', '') ~*
            ${AMAZON_FRESH_MERCHANT_SQL_PATTERN}
      ) AS "freshConflict",
      (
        SELECT ${vendorAccount.ledgerPartyId} FROM ${vendorAccount}
        WHERE ${vendorAccount.id} = req."purchaseAccountId" AND ${notDeleted(vendorAccount)}
      ) AS "purchaseAccountOwner",
      (
        SELECT ${browserOrderLocator.detailUrl} FROM ${browserOrderLocator}
        WHERE ${browserOrderLocator.purchaseId} = req."purchaseId"
          AND ${browserOrderLocator.ledgerPartyId} = ${member.ledgerPartyId}
          AND ${browserOrderLocator.vendorId} = req."amazonVendorId"
          AND ${browserOrderLocator.detailUrl} IS NOT NULL
        ORDER BY ${browserOrderLocator.updatedAt} DESC LIMIT 1
      ) AS "detailUrl"
    FROM jsonb_to_recordset(${payload}::jsonb) AS req(
      key text,
      "purchaseId" uuid,
      "purchaseAccountId" uuid,
      "amazonVendorId" uuid
    )
  `);
  return new Map(
    rows.map((row) => [
      row.key,
      {
        freshConflict: row.freshConflict,
        purchaseAccountOwner: row.purchaseAccountOwner,
        detailUrl: row.detailUrl,
      },
    ]),
  );
}

function wholeFoodsAuthoritySession(db: Database, member: CaptureMember) {
  const storefronts = new Map<
    VendorId,
    ReturnType<typeof resolveAmazonStorefront>
  >();
  const accounts = new Map<VendorId, Promise<AccountRow[]>>();
  const evidenceCache = new Map<string, Promise<WholeFoodsPurchaseEvidence>>();

  const storefrontFor = (sellerVendorId: VendorId) => {
    const lookup =
      storefronts.get(sellerVendorId) ??
      resolveAmazonStorefront(db, sellerVendorId);
    storefronts.set(sellerVendorId, lookup);
    return lookup;
  };

  const evidenceFor = (target: WholeFoodsEvidenceTarget) => {
    const key = evidenceKey(target);
    const cached = evidenceCache.get(key);
    if (cached) return cached;
    const lookup = loadWholeFoodsEvidence(db, member, [target]).then(
      (rows) => rows.get(key) ?? EMPTY_EVIDENCE,
    );
    evidenceCache.set(key, lookup);
    return lookup;
  };

  async function preload(inputs: readonly WholeFoodsAmazonInput[]) {
    await Promise.all(
      [...new Set(inputs.map((input) => input.sellerVendorId))].map(
        storefrontFor,
      ),
    );
    const missing = new Map<string, WholeFoodsEvidenceTarget>();
    for (const input of inputs) {
      const resolved = await storefrontFor(input.sellerVendorId);
      if (resolved.kind === "not_applicable") continue;
      const target: WholeFoodsEvidenceTarget = {
        purchaseId: input.purchaseId,
        purchaseAccountId: input.purchaseAccountId,
        amazonVendorId:
          resolved.kind === "resolved"
            ? parseEntityId("vendor", resolved.storefront.id)
            : null,
      };
      const key = evidenceKey(target);
      if (!evidenceCache.has(key)) missing.set(key, target);
    }
    if (!missing.size) return;
    const batch = loadWholeFoodsEvidence(db, member, [...missing.values()]);
    for (const key of missing.keys()) {
      evidenceCache.set(
        key,
        batch.then((rows) => rows.get(key) ?? EMPTY_EVIDENCE),
      );
    }
    await batch;
  }

  async function read(
    input: WholeFoodsAmazonInput,
  ): Promise<WholeFoodsAmazonDecision> {
    const resolved = await storefrontFor(input.sellerVendorId);
    if (resolved.kind === "not_applicable") return { kind: "not_applicable" };

    const amazonVendorId =
      resolved.kind === "resolved"
        ? parseEntityId("vendor", resolved.storefront.id)
        : null;
    const evidence = await evidenceFor({
      purchaseId: input.purchaseId,
      purchaseAccountId: input.purchaseAccountId,
      amazonVendorId,
    });
    if (
      hasExplicitAmazonSubstoreMerchant(input.merchant) ||
      evidence.freshConflict
    ) {
      return {
        kind: "held",
        reason: "seller_conflict",
        message:
          "Order evidence names Amazon Fresh rather than Whole Foods Market.",
        missingProof: ["unambiguous_whole_foods_seller"],
      };
    }
    if (input.purchaseAccountId && !evidence.purchaseAccountOwner) {
      return {
        kind: "held",
        reason: "unavailable_purchase_account",
        message: "The linked Whole Foods purchase account is unavailable.",
        missingProof: ["live_purchase_account"],
      };
    }
    if (
      input.purchaseAccountId &&
      evidence.purchaseAccountOwner !== member.ledgerPartyId
    ) {
      return {
        kind: "held",
        reason: "other_member_purchase_account",
        message:
          "The Whole Foods purchase account belongs to another household member.",
        missingProof: ["member_purchase_account"],
      };
    }
    if (resolved.kind !== "resolved" || !amazonVendorId) {
      return resolved.kind === "missing"
        ? {
            kind: "held",
            reason: "missing_amazon_storefront",
            message:
              "No live Amazon storefront Vendor is linked to Whole Foods Market.",
            missingProof: ["amazon_storefront_vendor"],
          }
        : {
            kind: "held",
            reason: "ambiguous_amazon_storefront",
            message:
              "Multiple Amazon storefront Vendors match; cross-storefront capture is held.",
            missingProof: ["unique_amazon_storefront_vendor"],
          };
    }

    const amazonVendor = resolved.storefront;
    const normalizedOrder = normalizeOrderKey(input.orderNumber ?? "");
    if (!normalizedOrder) {
      return {
        kind: "held",
        reason: "missing_order_number",
        message:
          "Whole Foods order has no verified order number for Amazon lookup.",
        missingProof: ["order_number"],
      };
    }
    const accountLookup =
      accounts.get(amazonVendorId) ??
      memberAccounts(db, member, { vendorIds: [amazonVendorId] });
    accounts.set(amazonVendorId, accountLookup);
    const amazonAccounts = await accountLookup;
    if (amazonAccounts.length === 0) {
      return {
        kind: "held",
        reason: "missing_amazon_account",
        message:
          "Link an Amazon account for this member before using Amazon evidence for a Whole Foods order.",
        missingProof: ["amazon_vendor_account"],
      };
    }
    if (amazonAccounts.length > 1) {
      return {
        kind: "held",
        reason: "ambiguous_amazon_account",
        message:
          "Multiple Amazon accounts exist for this member; Cubby cannot prove which Amazon account placed this Whole Foods order.",
        missingProof: ["unique_amazon_vendor_account"],
      };
    }
    const storefrontAccount = amazonAccounts[0]!;
    const detailUrl = await verifiedAmazonOrderUrl(
      evidence.detailUrl,
      normalizedOrder,
      storefrontAccount,
    );

    if (input.observationVendorId === amazonVendorId) {
      if (
        siblingDomainFromMerchantName(input.merchant, amazonVendor) !==
        WHOLE_FOODS_DOMAIN
      ) {
        return {
          kind: "held",
          reason: "missing_seller_proof",
          message:
            "The Amazon observation does not prove Whole Foods Market as the seller.",
          missingProof: ["whole_foods_seller_proof"],
        };
      }
      return {
        kind: "authorized",
        storefrontVendorId: amazonVendorId,
        storefrontAccount,
        proof: "amazon_observation",
        detailUrl,
      };
    }

    if (input.observationVendorId === input.sellerVendorId && detailUrl) {
      return {
        kind: "authorized",
        storefrontVendorId: amazonVendorId,
        storefrontAccount,
        proof: "amazon_locator",
        detailUrl,
      };
    }

    return {
      kind: "held",
      reason: "missing_amazon_storefront_proof",
      message:
        "No verified Amazon order observation or saved Amazon order URL links this Whole Foods order to Amazon.",
      missingProof: ["verified_amazon_order_evidence"],
    };
  }

  return { read, preload };
}

/** Reuse storefront, Amazon account and per-purchase evidence reads for one scan.
 * Purchase evidence is scoped to this member and checked separately per order. */
export function wholeFoodsAmazonAuthorityReader(
  db: Database,
  member: CaptureMember,
) {
  return wholeFoodsAuthoritySession(db, member).read;
}

type WholeFoodsLineExplanation = {
  purchaseShortcode: PurchaseShortcode;
  expenseShortcode: ExpenseShortcode;
  decision: Exclude<WholeFoodsAmazonDecision, { kind: "not_applicable" }>;
};

/**
 * Explain the newest accepted observation for each visible Whole Foods line
 * that is not eligible for direct seller-account capture.
 */
export async function explainWholeFoodsCaptureAuthority(
  db: Database,
  member: CaptureMember,
  record: { kind: "purchase" | "product"; shortcode: string },
): Promise<WholeFoodsLineExplanation[]> {
  const scope =
    record.kind === "purchase" ? purchase.shortcode : product.shortcode;
  const acceptedOrderNumber = sql`(ln.extraction->'candidate'->>'orderId')`;
  const authority = wholeFoodsAuthoritySession(db, member);
  const explanations: WholeFoodsLineExplanation[] = [];
  type WholeFoodsExplanationRow = {
    purchaseId: PurchaseId;
    purchaseShortcode: PurchaseShortcode;
    expenseShortcode: ExpenseShortcode;
    sellerVendorId: VendorId;
    purchaseAccountId: string | null;
    observationVendorId: VendorId;
    merchant: string | null;
    orderNumber: string | null;
    observedAtText: string;
  };
  let cursor: { observedAtText: string; expenseShortcode: string } | null =
    null;

  while (explanations.length < WHOLE_FOODS_EXPLANATION_LIMIT) {
    const batch: { rows: WholeFoodsExplanationRow[] } = await repositoryQueries(
      db,
    ).execute<WholeFoodsExplanationRow>(sql`
      SELECT
        ranked."purchaseId",
        ranked."purchaseShortcode",
        ranked."expenseShortcode",
        ranked."sellerVendorId",
        ranked."purchaseAccountId",
        ranked."observationVendorId",
        ranked.merchant,
        ranked."orderNumber",
        ranked."observedAt"::text AS "observedAtText"
      FROM (
        SELECT DISTINCT ON (${expense.id})
          ${purchase.id} AS "purchaseId",
          ${purchase.shortcode} AS "purchaseShortcode",
          ${expense.shortcode} AS "expenseShortcode",
          ${purchase.vendorId} AS "sellerVendorId",
          ${purchase.vendorAccountId} AS "purchaseAccountId",
          ${sourceOrderObservation.vendorId} AS "observationVendorId",
          ln.extraction->'candidate'->>'merchant' AS merchant,
          coalesce(${purchase.orderId}, ${acceptedOrderNumber}) AS "orderNumber",
          ${sourceOrderObservation.createdAt} AS "observedAt"
        ${acceptedCaptureOrderLineFromSql}
        WHERE ${scope} = ${record.shortcode}
          AND ${visibleAcceptedCaptureLineWhereSql(member)}
          AND ln.extraction->>'status' = ${"ready"}
          AND (
            nullif(${purchase.orderId}, '') IS NULL
            OR nullif(${acceptedOrderNumber}, '') IS NULL
            OR ${normalizedOrderIdSql(purchase.orderId)} = ${normalizedOrderIdSql(acceptedOrderNumber)}
          )
          AND ${possibleWholeFoodsPurchaseSql}
        ORDER BY ${expense.id}, ${sourceOrderObservation.createdAt} DESC, ${sourceOrderObservation.id}, ln."lineKey"
      ) ranked
      ${
        cursor
          ? sql`WHERE (
              ranked."observedAt" < ${cursor.observedAtText}::timestamp
              OR (
                ranked."observedAt" = ${cursor.observedAtText}::timestamp
                AND ranked."expenseShortcode" > ${cursor.expenseShortcode}
              )
            )`
          : sql``
      }
      ORDER BY ranked."observedAt" DESC, ranked."expenseShortcode"
      LIMIT ${WHOLE_FOODS_EXPLANATION_LIMIT}
    `);

    const { rows } = batch;
    if (!rows.length) break;
    await authority.preload(rows);
    for (const row of rows) {
      const decision = await authority.read(row);
      if (decision.kind === "not_applicable") continue;
      // A direct receipt with an eligible account doesn't need Amazon proof.
      if (directWholeFoodsCaptureAccountId(row, decision)) continue;
      explanations.push({
        purchaseShortcode: row.purchaseShortcode,
        expenseShortcode: row.expenseShortcode,
        decision,
      });
      if (explanations.length >= WHOLE_FOODS_EXPLANATION_LIMIT) break;
    }
    if (rows.length < WHOLE_FOODS_EXPLANATION_LIMIT) break;
    const last = rows.at(-1)!;
    cursor = {
      observedAtText: last.observedAtText,
      expenseShortcode: last.expenseShortcode,
    };
  }
  return explanations;
}
