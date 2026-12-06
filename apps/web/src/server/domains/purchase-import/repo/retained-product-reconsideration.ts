import type { ActorContext } from "@cubby/schemas/context";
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
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { scrubErrorMessage } from "~/lib/error-diagnostics";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { runAfterCommit, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { requestedRows } from "~/server/db/helpers/requested";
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

const affectedSkuLine = z.object({
  sourceOrderId: z.uuid(),
  lineIndex: z.number().int().nonnegative(),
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
 * 1. Exact issuer SKU (with title matching Product name/alias), ASIN, or canonical GTIN (barcode)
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

  const normalizedTitle = normalizeToken(line.title);
  const titleMatchesNameOrAlias =
    normalizedTitle === normalizeToken(profile.name) ||
    profile.aliases.some((alias) => normalizeToken(alias) === normalizedTitle);

  const lineSku = line.sku ? line.sku.trim() : null;
  if (lineSku) {
    // Keep title match guard on vendor-local SKU matches so reused or
    // mismatched vendor SKUs never bind lines with unrelated titles.
    const skuMatch =
      titleMatchesNameOrAlias &&
      profile.skus.some(
        (sku) =>
          sku.externalId === lineSku &&
          (sku.vendorId === vendorId ||
            (issuerSource !== null && sku.source === issuerSource)),
      );
    if (skuMatch) return "exact_id";

    // Also check if line.sku carries a globally unique GTIN/barcode matching a Product GTIN.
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
  if (titleMatchesNameOrAlias) {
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

function buildLinePrefilterSql(
  lineExpr: SQL,
  profiles: readonly TargetProductProfile[],
): SQL {
  const predicates: SQL[] = [];

  const normalizedNames = [
    ...new Set(
      profiles.flatMap((profile) => [
        normalizeToken(profile.name),
        ...profile.aliases.map(normalizeToken),
      ]),
    ),
  ].filter(Boolean);
  if (normalizedNames.length > 0) {
    predicates.push(
      sql`lower(regexp_replace(trim(coalesce(${lineExpr}->>'title', '')), '\\s+', ' ', 'g')) = ANY(${textArrayParam(normalizedNames)})`,
    );
  }

  const gtinDigits = [
    ...new Set(
      profiles
        .flatMap((profile) => profile.gtins.map(normalizeDigits))
        .filter((digits) => digits.length >= 8),
    ),
  ];
  if (gtinDigits.length > 0) {
    predicates.push(
      sql`(length(regexp_replace(coalesce(${lineExpr}->>'sku', ''), '\\D+', '', 'g')) >= 8 AND regexp_replace(regexp_replace(coalesce(${lineExpr}->>'sku', ''), '\\D+', '', 'g'), '^0+(?=\\d{8,}$)', '') = ANY(${textArrayParam(gtinDigits)}))`,
    );
  }

  const asins = [
    ...new Set(
      profiles
        .flatMap((profile) =>
          profile.asins.map((asin) => asin.trim().toUpperCase()),
        )
        .filter(Boolean),
    ),
  ];
  if (asins.length > 0) {
    predicates.push(
      sql`(upper(trim(coalesce(${lineExpr}->>'sku', ''))) = ANY(${textArrayParam(asins)}) OR EXISTS (SELECT 1 FROM unnest(${textArrayParam(asins)}) asin WHERE strpos(upper(coalesce(${lineExpr}->>'productUrl', '')), asin) > 0))`,
    );
  }

  for (const profile of profiles) {
    const variantTokens = [profile.size, profile.color]
      .map((token) => (token ? normalizeToken(token) : ""))
      .filter(Boolean);
    if (variantTokens.length === 0) continue;
    const anchors = [profile.brandName, profile.model]
      .map((token) => (token ? normalizeToken(token) : ""))
      .filter(Boolean);
    if (anchors.length === 0) continue;

    const anchorClause = sql`(${sql.join(
      anchors.map(
        (anchor) =>
          sql`strpos(lower(coalesce(${lineExpr}->>'title', '')), ${anchor}) > 0`,
      ),
      sql` OR `,
    )})`;
    const variantClause = sql.join(
      variantTokens.map(
        (token) =>
          sql`strpos(lower(coalesce(${lineExpr}->>'title', '')), ${token}) > 0`,
      ),
      sql` AND `,
    );
    predicates.push(sql`(${anchorClause} AND ${variantClause})`);
  }

  if (predicates.length === 0) return sql`false`;
  return sql`(${sql.join(predicates, sql` OR `)})`;
}

/**
 * Load eligible unbound accepted retained order lines owned by the actor that
 * pass the SQL prefilter for at least one target Product profile. Never overrides
 * member-authored `unresolved` decisions and applies no arbitrary row limit.
 */
async function loadCandidateUnboundLines(
  db: Database,
  actor: ActorContext,
  profiles: readonly TargetProductProfile[],
): Promise<UnboundAcceptedLine[]> {
  if (profiles.length === 0) return [];
  const lineExpr = sql`line.extraction->'candidate'->'lines'->line."lineIndex"`;
  const prefilter = buildLinePrefilterSql(lineExpr, profiles);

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
      ${lineExpr} AS "retainedLine"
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
        ${decisionActorKind.enum.agent}
      )
      AND choice.kind=${decisionKind.enum.set}
      AND choice.value->>'kind'=${"unresolved" satisfies z.infer<typeof preparedProductResolution>["kind"]}
    WHERE line."productId" IS NULL
      AND ${lineExpr}->>'lineKind'=${expenseLineKindSchema.enum.principal}
      AND ${lineExpr}->>'costType' IN (${costTypeSchema.enum.tools},${costTypeSchema.enum.materials})
      AND coalesce((${lineExpr}->>'amount')::numeric,0) >= 0
      AND ${prefilter}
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
  `);
  return z.array(unboundAcceptedLine).parse(rows);
}

/**
 * Check across the ENTIRE live Product catalog (no arbitrary row sample) whether
 * any other live Product could also match `line`.
 */
async function hasCompetingLiveProduct(
  db: Database,
  line: UnboundAcceptedLine,
  winnerId: ProductId,
): Promise<boolean> {
  const normalizedTitle = normalizeToken(line.retainedLine.title);
  const lowerTitle = line.retainedLine.title.toLowerCase();
  const lineSku = line.retainedLine.sku ? line.retainedLine.sku.trim() : null;
  const skuDigits = lineSku ? normalizeDigits(lineSku) : "";
  const lineReqs = line.issuerSource
    ? lineIdentifierRequests(line.issuerSource, line.retainedLine)
    : [];
  const reqAsins = [
    ...new Set(
      lineReqs
        .filter((req) => req.kind === externalIdKind.enum.asin)
        .map((req) => req.externalId),
    ),
  ];
  const reqGtinDigits = [
    ...new Set(
      [
        ...(skuDigits.length >= 8 ? [skuDigits] : []),
        ...lineReqs
          .filter((req) => req.kind === externalIdKind.enum.gtin_14)
          .map((req) => normalizeDigits(req.externalId)),
      ].filter((digits) => digits.length >= 8),
    ),
  ];

  const externalIdPredicates: SQL[] = [];
  if (lineSku) {
    externalIdPredicates.push(
      sql`(ext.kind = ${externalIdKind.enum.retailer_sku} AND ext."externalId" = ${lineSku})`,
    );
  }
  if (reqAsins.length > 0) {
    externalIdPredicates.push(
      sql`(ext.kind = ${externalIdKind.enum.asin} AND ext."externalId" = ANY(${textArrayParam(reqAsins)}))`,
    );
  }
  if (reqGtinDigits.length > 0) {
    externalIdPredicates.push(
      sql`(ext.kind = ${externalIdKind.enum.gtin_14} AND regexp_replace(regexp_replace(ext."externalId", '\\D+', '', 'g'), '^0+(?=\\d{8,}$)', '') = ANY(${textArrayParam(reqGtinDigits)}))`,
    );
  }

  const externalIdCondition =
    externalIdPredicates.length > 0
      ? sql`OR EXISTS (
          SELECT 1 FROM "EntityExternalId" ext
          WHERE ext."entityKind" = ${entitySchema.enum.product}
            AND ext."entityId" = p.id
            AND ${notDeleted("ext")}
            AND (${sql.join(externalIdPredicates, sql` OR `)})
        )`
      : sql``;

  const { rows } = await repositoryQueries(db).execute<{ id: ProductId }>(sql`
    SELECT p.id
    FROM "Product" p
    LEFT JOIN "Vendor" v ON v.id = p."brandId" AND ${notDeleted("v")}
    WHERE ${notDeleted("p")}
      AND p.id <> ${winnerId}
      AND (
        lower(regexp_replace(trim(p.name), '\\s+', ' ', 'g')) = ${normalizedTitle}
        OR EXISTS (
          SELECT 1
          FROM unnest(coalesce(p.aliases, ARRAY[]::text[])) alias
          WHERE lower(regexp_replace(trim(alias), '\\s+', ' ', 'g')) = ${normalizedTitle}
        )
        OR (
          (p.size IS NOT NULL OR p.color IS NOT NULL)
          AND (
            (v.name IS NOT NULL AND trim(v.name) <> '' AND strpos(${lowerTitle}, lower(trim(v.name))) > 0)
            OR (p.model IS NOT NULL AND trim(p.model) <> '' AND strpos(${lowerTitle}, lower(trim(p.model))) > 0)
          )
        )
        ${externalIdCondition}
      )
  `);

  if (rows.length === 0) return false;
  const candidateProfiles = await loadTargetProductProfiles(
    db,
    rows.map((row) => row.id),
  );
  return candidateProfiles.some(
    (other) =>
      matchLineToProductProfile(
        line.retainedLine,
        line.vendorId,
        line.issuerSource,
        other,
      ) !== null,
  );
}

/**
 * Re-evaluate eligible unbound accepted order lines against newly created/enriched
 * Products (matching exact issuer SKU + title, ASIN, GTIN, name/alias, or structured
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

  // Read-only SQL prefilter BEFORE acquiring the money-lane write gate so
  // ordinary Product creates/edits and photo commits never serialize on it.
  const precheckProfiles = await loadTargetProductProfiles(db, uniqueIds);
  if (precheckProfiles.length === 0) {
    return { boundCount: 0, linkedCopyCount: 0 };
  }
  const precheckLines = await loadCandidateUnboundLines(
    db,
    actor,
    precheckProfiles,
  );
  const hasAnyCandidate = precheckLines.some((line) =>
    precheckProfiles.some(
      (profile) =>
        matchLineToProductProfile(
          line.retainedLine,
          line.vendorId,
          line.issuerSource,
          profile,
        ) !== null,
    ),
  );
  if (!hasAnyCandidate) return { boundCount: 0, linkedCopyCount: 0 };

  let boundCount = 0;
  let linkedCopyCount = 0;

  await householdWrite(db, async (database) => {
    const targetProfiles = await loadTargetProductProfiles(database, uniqueIds);
    if (targetProfiles.length === 0) return;
    const lines = await loadCandidateUnboundLines(
      database,
      actor,
      targetProfiles,
    );
    if (lines.length === 0) return;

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

      // Verify zero competing external-ID owners across the entire catalog.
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

      // Verify zero competing live Products across the entire catalog.
      if (await hasCompetingLiveProduct(database, line, winner.id)) {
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
    SELECT DISTINCT line."sourceOrderId", line."lineIndex", item.shortcode AS "productCode",
      item.id AS "productId", item.source, expense.shortcode AS "expenseCode",
      line.extraction->'candidate'->'lines'->line."lineIndex" AS "retainedLine"
    FROM ${acceptedLines} line
    JOIN "SourceOrderObservation" observation ON observation.id=line."sourceOrderId"
    JOIN "Purchase" target ON target.id=line."purchaseId" AND target."vendorId"=observation."vendorId" AND ${notDeleted("target")}
    JOIN "Expense" expense ON expense.id=line."expenseId" AND expense."purchaseId"=line."purchaseId"
      AND expense."productId" IS NULL AND ${notDeleted("expense")}
      AND ${expenseProductExpectedSql("expense")}
    JOIN "RecordKey" purchase_owner ON purchase_owner."entityId"=line."purchaseId"
      AND purchase_owner.entity=${entitySchema.enum.purchase} AND purchase_owner."scopeKind"='purchaseEvent'
      AND purchase_owner."mergedAt" IS NULL AND purchase_owner."rejectedAt" IS NULL
    JOIN identifiers item ON item."vendorId"=observation."vendorId"
      AND item."externalId"=line.extraction->'candidate'->'lines'->line."lineIndex"->>'sku'
    JOIN LATERAL (
      SELECT d."actorKind",d.kind,d.value FROM "Decision" d
      WHERE d.channel=${decisionChannel.enum.assignment}
        AND (d.subject='purchaseEvent:'||purchase_owner."scopeKey" OR d.subject IN (
          SELECT 'purchaseEvent:'||f.key FROM "FactKey" f WHERE f."factKind"='orderObservation'
            AND f."factId"=observation.id::text
            AND ${orderScopeFactSql}
        ))
        AND d.field='line:'||line."lineKey"
      ORDER BY d.at DESC,d.id DESC LIMIT 1
    ) choice ON choice."actorKind" IN (
        ${decisionActorKind.enum.system},
        ${decisionActorKind.enum.agent}
      )
      AND choice.kind=${decisionKind.enum.set}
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
      AND NOT EXISTS (
        SELECT 1 FROM "Decision" held
        WHERE held.subject='expense:'||expense.id::text AND held.channel=${decisionChannel.enum.assignment}
          AND held.field='productId' AND held."actorKind"=${decisionActorKind.enum.member}
      )
  `);
  return z.array(affectedSkuLine).parse(rows);
}

async function reconsiderRetainedImportProducts(
  db: Database,
  actor: ActorContext,
  targets: readonly LearnedSku[],
) {
  if (targets.length === 0) return;
  // Read-only SQL precheck before taking the money-lane write gate.
  const precheck = await affectedLinesForLearnedSkus(db, actor, targets);
  if (precheck.length === 0) return;

  await householdWrite(db, async (database) => {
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
                  productId: parseShortcodeFor("product", line.productCode),
                },
              ],
            },
          },
          { ...actor, channel: "system" },
        );
        newlyBoundProducts.push(line.productId);
      } catch (error) {
        log.warn("Accepted source refused automatic Product binding", {
          sourceOrderId: line.sourceOrderId,
          lineIndex: line.lineIndex,
          error: scrubErrorMessage(String(error)),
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
