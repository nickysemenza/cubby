import type { ActorContext } from "@cubby/schemas/context";
import { dataCheck } from "@cubby/schemas/data-quality";
import { entitySchema } from "@cubby/schemas/entity";
import { costTypeSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { externalIdKind } from "@cubby/schemas/external-id";
import { parseShortcodeFor, type ProductId } from "@cubby/schemas/identifiers";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/kernel/stage";
import {
  extractedPurchaseLine,
  type ExtractedPurchaseLine,
  type preparedProductResolution,
} from "@cubby/schemas/purchase-import";
import { createLogger } from "@cubby/worker-tracing";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { scrubErrorMessage } from "~/lib/error-diagnostics";
import type { Database, DrizzleTransaction } from "~/server/db";
import { runAfterCommit, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityExternalId,
  externalSource,
  product,
  vendor,
} from "~/server/db/schema";
import { convergePhysicalCopyAcquisitionLinks } from "~/server/domains/inventory/repo/acquisition-convergence";
import {
  externalIdKey,
  findProductsByExternalIds,
} from "~/server/domains/product/repo/find-by-external-ids";
import {
  acceptedOrderLinesForObservationsSql,
  orderScopeFactSql,
} from "~/server/domains/purchase-import/repo/accepted-order-read";
import { commitAcceptedSourceOrderReconciliation } from "~/server/domains/purchase-import/repo/reconciliation";
import { lineIdentifierRequests } from "~/server/domains/purchase-import/repo/writer-decisions";
import { expenseProductExpectedSql } from "~/server/domains/purchase/repo/purchase-evidence-policy";
import { householdWrite } from "~/server/kernel/api";

const log = createLogger("retained-product-reconsideration");

const unboundAcceptedLine = z.object({
  sourceOrderId: z.uuid(),
  lineIndex: z.number().int().nonnegative(),
  vendorId: z.uuid(),
  issuerSource: z.string().nullable(),
  expenseCode: z.string(),
  retainedLine: extractedPurchaseLine,
});
type UnboundAcceptedLine = z.infer<typeof unboundAcceptedLine>;

type LearnedSku = { productId: ProductId; source: string; externalId: string };

type TargetProductProfile = {
  id: ProductId;
  shortcode: string;
  name: string;
  aliases: string[];
  brandId: string | null;
  brandName: string | null;
  model: string | null;
  size: string | null;
  sizeSystem: string | null;
  color: string | null;
  fit: string | null;
  skus: Array<{ source: string; externalId: string; vendorId: string | null }>;
  asins: string[];
  gtins: string[];
};

const normalizeToken = (value: string): string =>
  value.trim().toLowerCase().replace(/\s+/g, " ");

const normalizeDigits = (value: string): string =>
  value.replace(/\D+/g, "").replace(/^0+(?=\d{8,}$)/, "");

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsWholeToken(haystack: string, needle: string): boolean {
  const cleaned = normalizeToken(needle);
  if (!cleaned) return false;
  const pattern = new RegExp(
    `(?:^|[^a-z0-9])${escapeRegex(cleaned)}(?:$|[^a-z0-9])`,
    "i",
  );
  return pattern.test(haystack);
}

const KNOWN_ALPHA_SIZES = [
  "xxs",
  "xs",
  "s",
  "m",
  "l",
  "xl",
  "xxl",
  "2xl",
  "3xl",
];
const KNOWN_COLORS = [
  "black",
  "white",
  "navy",
  "blue",
  "slate",
  "gray",
  "grey",
  "heather",
  "charcoal",
  "green",
  "olive",
  "sage",
  "red",
  "burgundy",
  "maroon",
  "brown",
  "tan",
  "khaki",
  "beige",
  "cream",
  "ivory",
  "yellow",
  "orange",
  "pink",
  "purple",
];

function extractExplicitSizeToken(text: string): string | null {
  const labeled = text.match(
    /\bsize\s*[:#-]?\s*(xxs|xs|s|m|l|xl|xxl|2xl|3xl|\d{1,2}(?:\.\d)?)\b/i,
  );
  if (labeled?.[1]) return normalizeToken(labeled[1]);
  return null;
}

function extractExplicitColorToken(text: string): string | null {
  const labeled = text.match(
    /\b(?:color|colour|colorway)\s*[:#-]?\s*([a-z]+)\b/i,
  );
  if (labeled?.[1]) return normalizeToken(labeled[1]);
  return null;
}

/**
 * Guard against auto-binding conflicting apparel variants: if the line
 * explicitly names a different size or color than the Product, refuse.
 */
export function hasConflictingApparelVariant(
  lineTitle: string,
  profile: Pick<TargetProductProfile, "size" | "color">,
): boolean {
  const lineSize = extractExplicitSizeToken(lineTitle);
  if (lineSize && profile.size) {
    const prodSize = normalizeToken(profile.size);
    if (lineSize !== prodSize) return true;
  }
  const lineColor = extractExplicitColorToken(lineTitle);
  if (lineColor && profile.color) {
    const prodColor = normalizeToken(profile.color);
    if (lineColor !== prodColor) return true;
  }
  // Check standalone conflicting color words when product has an explicit known color
  if (profile.color) {
    const prodColor = normalizeToken(profile.color);
    if (
      KNOWN_COLORS.includes(prodColor) &&
      !containsWholeToken(lineTitle, prodColor)
    ) {
      const otherColor = KNOWN_COLORS.find(
        (candidate) =>
          candidate !== prodColor && containsWholeToken(lineTitle, candidate),
      );
      if (otherColor) return true;
    }
  }
  // Check standalone conflicting size marker like "(L)" or "- XL"
  if (profile.size) {
    const prodSize = normalizeToken(profile.size);
    if (
      KNOWN_ALPHA_SIZES.includes(prodSize) &&
      !containsWholeToken(lineTitle, prodSize)
    ) {
      const bracketed = lineTitle.match(
        /(?:\(|-\s*|,\s*)(xxs|xs|s|m|l|xl|xxl|2xl|3xl)(?:\)|\s*$)/i,
      );
      if (bracketed?.[1] && normalizeToken(bracketed[1]) !== prodSize)
        return true;
    }
  }
  return false;
}

/**
 * Evaluate whether one retained unbound purchase line unambiguously matches
 * a target Product profile via:
 * 1. Exact issuer SKU, ASIN, or canonical GTIN (barcode)
 * 2. Exact trimmed case-insensitive Product name or alias (without variant conflict)
 * 3. Structured apparel variant match: brand or model + all non-null size/color tokens
 */
export function matchLineToProductProfile(
  line: ExtractedPurchaseLine,
  vendorId: string,
  issuerSource: string | null,
  profile: TargetProductProfile,
): "exact_id" | "exact_name_or_alias" | "structured_apparel" | null {
  if (hasConflictingApparelVariant(line.title, profile)) return null;

  const lineSku = line.sku ? line.sku.trim() : null;
  if (lineSku) {
    const skuMatch = profile.skus.some(
      (sku) =>
        sku.externalId === lineSku &&
        (sku.vendorId === vendorId ||
          (issuerSource !== null && sku.source === issuerSource)),
    );
    if (skuMatch) return "exact_id";

    // Also check if line.sku actually carries a GTIN/barcode matching a Product GTIN.
    const skuDigits = normalizeDigits(lineSku);
    if (
      skuDigits.length >= 8 &&
      profile.gtins.some((gtin) => normalizeDigits(gtin) === skuDigits)
    ) {
      return "exact_id";
    }
  }

  // Check ASIN or GTIN from lineIdentifierRequests
  const requests = issuerSource
    ? lineIdentifierRequests(issuerSource, line)
    : [];
  for (const request of requests) {
    if (
      request.kind === externalIdKind.enum.asin &&
      profile.asins.includes(request.externalId)
    ) {
      return "exact_id";
    }
    if (
      request.kind === externalIdKind.enum.gtin_14 &&
      profile.gtins.some(
        (gtin) => normalizeDigits(gtin) === normalizeDigits(request.externalId),
      )
    ) {
      return "exact_id";
    }
  }

  // Check exact name or alias match
  const normalizedTitle = normalizeToken(line.title);
  if (
    normalizedTitle === normalizeToken(profile.name) ||
    profile.aliases.some((alias) => normalizeToken(alias) === normalizedTitle)
  ) {
    return "exact_name_or_alias";
  }

  // Structured apparel variant match: requires brand (or model) PLUS at least
  // one structured variant fact (size or color), and EVERY present structured
  // fact must appear as a whole token in the line title.
  const hasBrand =
    profile.brandName !== null &&
    containsWholeToken(line.title, profile.brandName);
  const hasModel =
    profile.model !== null && containsWholeToken(line.title, profile.model);
  const variantTokens = [profile.size, profile.color].filter(
    (token): token is string => Boolean(token?.trim()),
  );
  if (
    (hasBrand || hasModel) &&
    variantTokens.length > 0 &&
    variantTokens.every((token) => containsWholeToken(line.title, token))
  ) {
    // Also require at least one distinctive product name word (beyond brand/size/color)
    // when matching without model, so two different jackets from the same brand in the
    // same size and color never collide.
    if (hasModel) return "structured_apparel";
    const excluded = new Set(
      [
        profile.brandName,
        profile.size,
        profile.color,
        profile.fit,
        profile.sizeSystem,
      ]
        .filter((item): item is string => Boolean(item))
        .flatMap((item) => normalizeToken(item).split(" ")),
    );
    const distinctiveNameTokens = normalizeToken(profile.name)
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 3 && !excluded.has(token));
    if (
      distinctiveNameTokens.length > 0 &&
      distinctiveNameTokens.every((token) =>
        containsWholeToken(line.title, token),
      )
    ) {
      return "structured_apparel";
    }
  }

  return null;
}

async function loadTargetProductProfiles(
  db: Database,
  productIds: readonly ProductId[],
): Promise<TargetProductProfile[]> {
  const uniqueIds = [...new Set(productIds)];
  if (uniqueIds.length === 0) return [];
  const client = unwrapDb(db);
  const [products, identifiers] = await Promise.all([
    client
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        aliases: product.aliases,
        brandId: product.brandId,
        brandName: vendor.name,
        model: product.model,
        size: product.size,
        sizeSystem: product.sizeSystem,
        color: product.color,
        fit: product.fit,
      })
      .from(product)
      .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
      .where(and(inArray(product.id, uniqueIds), notDeleted(product))),
    client
      .select({
        entityId: entityExternalId.entityId,
        source: entityExternalId.source,
        kind: entityExternalId.kind,
        externalId: entityExternalId.externalId,
        vendorId: externalSource.vendorId,
      })
      .from(entityExternalId)
      .leftJoin(
        externalSource,
        and(
          eq(externalSource.slug, entityExternalId.source),
          eq(externalSource.issuer, true),
        ),
      )
      .where(
        and(
          eq(entityExternalId.entityKind, entitySchema.enum.product),
          inArray(entityExternalId.entityId, uniqueIds),
          notDeleted(entityExternalId),
        ),
      ),
  ]);

  const idsByProduct = new Map<string, typeof identifiers>();
  for (const row of identifiers) {
    const list = idsByProduct.get(row.entityId) ?? [];
    list.push(row);
    idsByProduct.set(row.entityId, list);
  }

  return products.map((row) => {
    const ext = idsByProduct.get(row.id) ?? [];
    return {
      id: row.id,
      shortcode: row.shortcode,
      name: row.name,
      aliases: row.aliases ?? [],
      brandId: row.brandId,
      brandName: row.brandName,
      model: row.model,
      size: row.size,
      sizeSystem: row.sizeSystem,
      color: row.color,
      fit: row.fit,
      skus: ext
        .filter((e) => e.kind === externalIdKind.enum.retailer_sku)
        .map((e) => ({
          source: e.source,
          externalId: e.externalId,
          vendorId: e.vendorId,
        })),
      asins: ext
        .filter((e) => e.kind === externalIdKind.enum.asin)
        .map((e) => e.externalId),
      gtins: ext
        .filter((e) => e.kind === externalIdKind.enum.gtin_14)
        .map((e) => e.externalId),
    };
  });
}

/** Load eligible unbound accepted retained order lines owned by the actor. */
async function loadEligibleUnboundLines(
  db: Database,
  actor: ActorContext,
): Promise<UnboundAcceptedLine[]> {
  const acceptedLines = acceptedOrderLinesForObservationsSql(sql`
    observation."ledgerPartyId" IN (SELECT id FROM "LedgerParty" party
      WHERE party."userId"=${actor.userId} AND ${notDeleted("party")})
  `);
  const { rows } = await repositoryQueries(db).execute<UnboundAcceptedLine>(sql`
    SELECT DISTINCT
      line."sourceOrderId",
      line."lineIndex",
      observation."vendorId",
      issuer.slug AS "issuerSource",
      expense.shortcode AS "expenseCode",
      line.extraction->'candidate'->'lines'->line."lineIndex" AS "retainedLine"
    FROM ${acceptedLines} line
    JOIN "SourceOrderObservation" observation ON observation.id=line."sourceOrderId"
    JOIN "Purchase" target ON target.id=line."purchaseId"
      AND target."vendorId"=observation."vendorId"
      AND ${notDeleted("target")}
    JOIN "Expense" expense ON expense.id=line."expenseId"
      AND expense."purchaseId"=line."purchaseId"
      AND expense."productId" IS NULL
      AND ${notDeleted("expense")}
      AND ${expenseProductExpectedSql("expense")}
    JOIN "RecordKey" purchase_owner ON purchase_owner."entityId"=line."purchaseId"
      AND purchase_owner.entity=${entitySchema.enum.purchase}
      AND purchase_owner."scopeKind"='purchaseEvent'
      AND purchase_owner."mergedAt" IS NULL
      AND purchase_owner."rejectedAt" IS NULL
    LEFT JOIN "ExternalSource" issuer ON issuer."vendorId"=observation."vendorId" AND issuer.issuer = true
    JOIN LATERAL (
      SELECT d."actorKind", d.kind, d.value FROM "Decision" d
      WHERE d.channel=${decisionChannel.enum.assignment}
        AND (d.subject='purchaseEvent:'||purchase_owner."scopeKey" OR d.subject IN (
          SELECT 'purchaseEvent:'||f.key FROM "FactKey" f WHERE f."factKind"='orderObservation'
            AND f."factId"=observation.id::text
            AND ${orderScopeFactSql}
        ))
        AND d.field='line:'||line."lineKey"
      ORDER BY d.at DESC, d.id DESC LIMIT 1
    ) choice ON choice."actorKind" IN (
        ${decisionActorKind.enum.system},
        ${decisionActorKind.enum.agent},
        ${decisionActorKind.enum.member}
      )
      AND choice.kind=${decisionKind.enum.set}
      AND choice.value->>'kind'=${"unresolved" satisfies z.infer<typeof preparedProductResolution>["kind"]}
    WHERE line."productId" IS NULL
      AND line.extraction->'candidate'->'lines'->line."lineIndex"->>'lineKind'=${expenseLineKindSchema.enum.principal}
      AND line.extraction->'candidate'->'lines'->line."lineIndex"->>'costType' IN (${costTypeSchema.enum.tools},${costTypeSchema.enum.materials})
      AND coalesce((line.extraction->'candidate'->'lines'->line."lineIndex"->>'amount')::numeric,0) >= 0
      AND NOT EXISTS (
        SELECT 1 FROM "DataException" waiver WHERE waiver."entityId"=expense.id
          AND waiver."check"=${dataCheck.enum.expense_product_resolution}
      )
      AND NOT EXISTS (
        SELECT 1 FROM "Decision" held
        WHERE held.subject='expense:'||expense.id::text
          AND held.channel=${decisionChannel.enum.assignment}
          AND held.field='productId'
          AND held."actorKind"=${decisionActorKind.enum.member}
      )
    LIMIT 100
  `);
  return z.array(unboundAcceptedLine).parse(rows);
}

/**
 * Re-evaluate eligible unbound accepted order lines against newly created/enriched
 * Products (matching exact issuer SKU, ASIN, GTIN, name/alias, or structured
 * apparel variant facts), binding unique unambiguous matches via `attach_only`
 * and converging durable physical-copy acquisition links.
 */
export async function reconsiderRetainedImportProductsForProducts(
  db: Database,
  actor: ActorContext,
  productIds: readonly ProductId[],
): Promise<{ boundCount: number; linkedCopyCount: number }> {
  const uniqueIds = [...new Set(productIds)];
  if (uniqueIds.length === 0) return { boundCount: 0, linkedCopyCount: 0 };

  let boundCount = 0;
  let linkedCopyCount = 0;

  await householdWrite(db, async (database) => {
    const [targetProfiles, lines] = await Promise.all([
      loadTargetProductProfiles(database, uniqueIds),
      loadEligibleUnboundLines(database, actor),
    ]);
    if (targetProfiles.length === 0 || lines.length === 0) return;

    // Load competing catalog candidates by name/brand to enforce strict uniqueness.
    const client = unwrapDb(database);
    const catalogRows = await client
      .select({
        id: product.id,
        shortcode: product.shortcode,
        name: product.name,
        aliases: product.aliases,
        brandId: product.brandId,
        brandName: vendor.name,
        model: product.model,
        size: product.size,
        sizeSystem: product.sizeSystem,
        color: product.color,
        fit: product.fit,
      })
      .from(product)
      .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
      .where(notDeleted(product))
      .limit(500);

    const targetById = new Map(targetProfiles.map((p) => [p.id, p]));
    const allProfiles: TargetProductProfile[] = catalogRows.map((row) => {
      const hydrated = targetById.get(row.id);
      if (hydrated) return hydrated;
      return {
        id: row.id,
        shortcode: row.shortcode,
        name: row.name,
        aliases: row.aliases ?? [],
        brandId: row.brandId,
        brandName: row.brandName,
        model: row.model,
        size: row.size,
        sizeSystem: row.sizeSystem,
        color: row.color,
        fit: row.fit,
        skus: [],
        asins: [],
        gtins: [],
      };
    });

    const identifierRequests = lines.flatMap((line) =>
      line.issuerSource
        ? lineIdentifierRequests(line.issuerSource, line.retainedLine)
        : [],
    );
    const owners = await findProductsByExternalIds(
      database,
      identifierRequests,
    );

    const newlyBoundProducts: ProductId[] = [];

    for (const line of lines) {
      const targetMatches = targetProfiles.filter(
        (profile) =>
          matchLineToProductProfile(
            line.retainedLine,
            line.vendorId,
            line.issuerSource,
            profile,
          ) !== null,
      );
      if (targetMatches.length !== 1) continue;
      const [winner] = targetMatches;
      if (!winner) continue;

      // Verify zero competing live Products match the same line!
      const competing = allProfiles.some(
        (other) =>
          other.id !== winner.id &&
          matchLineToProductProfile(
            line.retainedLine,
            line.vendorId,
            line.issuerSource,
            other,
          ) !== null,
      );
      if (competing) continue;

      // Verify zero competing external-ID owners!
      const lineReqs = line.issuerSource
        ? lineIdentifierRequests(line.issuerSource, line.retainedLine)
        : [];
      if (
        lineReqs.some((request) =>
          owners
            .get(externalIdKey(request))
            ?.some((owner) => owner.id !== winner.id),
        )
      ) {
        continue;
      }

      try {
        await commitAcceptedSourceOrderReconciliation(
          database,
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
          { ...actor, channel: "system" },
        );
        boundCount += 1;
        newlyBoundProducts.push(winner.id);
      } catch (error) {
        log.warn("Accepted source refused automatic Product binding", {
          sourceOrderId: line.sourceOrderId,
          lineIndex: line.lineIndex,
          error: scrubErrorMessage(String(error)),
        });
      }
    }

    if (newlyBoundProducts.length > 0) {
      const converged = await convergePhysicalCopyAcquisitionLinks(
        database,
        newlyBoundProducts,
        { ...actor, channel: "system" },
      );
      linkedCopyCount += converged.linkedCount;
    }
  });

  return { boundCount, linkedCopyCount };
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

/** Backwards-compatible wrapper for LearnedSku callers. */
export async function reconsiderRetainedImportProductsAfterCommit(
  tx: DrizzleTransaction,
  actor: ActorContext,
  targets: LearnedSku[],
) {
  await reconsiderRetainedImportProductsForProductsAfterCommit(
    tx,
    actor,
    targets.map((target) => target.productId),
  );
}
