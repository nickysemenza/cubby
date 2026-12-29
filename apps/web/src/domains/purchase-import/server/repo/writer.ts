import type { ActorContext } from "@cubby/schemas/context";
import {
  GTIN_KIND,
  GTIN_SOURCE,
  normalizeGtin,
} from "@cubby/schemas/external-id";
import {
  parseEntityId,
  parseShortcodeFor,
  type ProductId,
  type VendorId,
  type VendorShortcode,
} from "@cubby/schemas/identifiers";
import type { ProductAttributes } from "@cubby/schemas/product-rating-profiles";
import {
  type ExtractedPurchaseLine,
  type ImportWriterInput,
  type CommitPurchaseImportInput,
} from "@cubby/schemas/purchase-import";
import { and, eq, or, sql, desc } from "drizzle-orm";

import { convergeOpenPhotoProposalsForProductsAfterCommit } from "~/domains/photo-import/server/repo/run/converge-open-proposals";
import {
  createProvenProduct,
  updateProduct,
} from "~/domains/product/server/repo/crud";
import {
  externalIdKey,
  findProductsByExternalIds,
  type ExternalIdPair,
} from "~/domains/product/server/repo/find-by-external-ids";
import { lockProductIdentifierParents } from "~/domains/product/server/repo/identifier-locks";
import {
  assertProductCreationProof,
  findExactProductNameMatchesByName,
  loadProductCreationFacts,
  type IdentityGuardFacts,
  type PendingOwner,
} from "~/domains/product/server/repo/identity-guard";
import { findProductIdentityPeer } from "~/domains/product/server/repo/identity-peer";
import {
  lookupProductIdentifierSources,
  resolveProductIdentifierSource,
} from "~/domains/product/server/repo/product-identifier-source";
import {
  extractOrderLineStructuredIdentity,
  findUnstatedVariants,
  type OrderLineStructuredIdentity,
  type SellerVendorRef,
} from "~/domains/product/server/repo/proven-identity";
import {
  canBindReceiptProduct,
  canCreateReceiptProduct,
  hasGoodsEvidence,
} from "~/domains/purchase-import/server/policy/receipt-product";
import { planLineMatch } from "~/domains/purchase-money/server/policy/accepted-source";
import { type ExistingExpenseSnapshot } from "~/domains/purchase-money/server/policy/import-lines";
import { importLineWritePolicy } from "~/domains/purchase-money/server/policy/import-plan";
import {
  lineIdentifiers,
  lineIdentifierRequests,
  lineExternalIdentity,
  type ExplicitDistinctFrom,
  type LineIdentityDecision,
} from "~/domains/purchase-money/server/repo/writer-decisions";
import { assignmentsInForce } from "~/server/ai/fields/repo/field-decisions";
import type { Database, DrizzleTransaction } from "~/server/db";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import {
  withTransaction,
  databaseForTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  columnArrayParam,
  textArrayParam,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import {
  entityExternalId,
  expense,
  ledgerSourceClaim,
  product,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";
import { resolveEntityIdentityById } from "~/server/entity-kernel/repo/entity-identity";
import { createAppError } from "~/server/errors/app-error";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import {
  learnPurchaseProductExternalId,
  PurchaseProductExternalIdCollisionError,
} from "./external-id-learning";
import { loadSellerVendor, proveOrderLine } from "./order-line-proof";
import { reconsiderRetainedImportProductsAfterCommit } from "./retained-product-reconsideration-runner";

async function existingExpenses(
  tx: DrizzleTransaction,
  purchaseId: ReturnType<typeof parseEntityId<"purchase">>,
): Promise<ExistingExpenseSnapshot[]> {
  const rows = await tx
    .select({
      id: expense.id,
      title: expense.name,
      amount: expenseCostDollarsSql(),
      lineKind: expense.lineKind,
      lineBasis: expense.lineBasis,
      productQuantity: expense.productQuantity,
      productId: expense.productId,
      tradeId: expense.trade,
      projectId: expense.projectId,
      costType: expense.costType,
      sourceClaimId: ledgerSourceClaim.id,
    })
    .from(expense)
    .leftJoin(
      ledgerSourceClaim,
      and(
        eq(ledgerSourceClaim.expenseId, expense.id),
        notDeleted(ledgerSourceClaim),
      ),
    )
    .where(
      and(
        eq(expense.purchaseId, purchaseId),
        eq(expense.economicRole, "vendor"),
        notDeleted(expense),
      ),
    );
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    amount: row.amount,
    lineKind: row.lineKind,
    lineBasis: row.lineBasis,
    productQuantity: row.productQuantity,
    productId: row.productId,
    tradeId: row.tradeId,
    projectId: row.projectId,
    costType: row.costType,
    sourceClaimed: row.sourceClaimId !== null,
  }));
}

function identityConflict(
  line: ExtractedPurchaseLine,
  request: ExternalIdPair,
  owner: string,
) {
  return createAppError(
    "CONSTRAINT_VIOLATION",
    `Line "${line.title}" carries ${request.kind} ${request.externalId}, which ${owner} already owns. Review the Product identity before importing.`,
  );
}

const lineProof = (line: ExtractedPurchaseLine, source: string) => ({
  line,
  name: line.title,
  size: line.size,
  identifiers: lineIdentifierRequests(source, line),
});

/** Load a batch once while keeping the proof keyed by its extracted line. */
async function loadOrderProductProof(
  tx: DrizzleTransaction,
  entries: readonly { line: ExtractedPurchaseLine; source: string }[],
) {
  return new Map(
    Array.from(
      await loadProductCreationFacts(
        tx,
        entries.map(({ line, source }) => lineProof(line, source)),
      ),
      ([entry, facts]) => [entry.line, facts],
    ),
  );
}

const lineIdentifierSource = (
  tx: DrizzleTransaction,
  line: ExtractedPurchaseLine,
  vendorId: string,
) =>
  resolveProductIdentifierSource(tx, {
    url: line.productUrl,
    vendorId: parseEntityId("vendor", vendorId),
  });

/** Preview the same creation guard commit enforces against current identities. */
export async function assertNewLineProductIdentity(
  tx: DrizzleTransaction,
  line: ExtractedPurchaseLine,
  vendorId: string,
  distinctFrom: readonly ExplicitDistinctFrom[],
) {
  const source = lineIdentifiers(line).length
    ? await lineIdentifierSource(tx, line, vendorId)
    : "";
  const facts = await loadOrderProductProof(tx, [{ line, source }]);
  assertProductCreationProof(
    lineProof(line, source),
    facts.get(line)!,
    distinctFrom,
  );
}

type LearnedIdentifier = {
  source: string;
  kind: ReturnType<typeof lineIdentifiers>[number]["kind"] | typeof GTIN_KIND;
  externalId: string;
};
type IdentifierSlot = Pick<LearnedIdentifier, "source" | "externalId"> & {
  kind: string;
};
const learnedKey = ({ source, kind, externalId }: IdentifierSlot) =>
  `${source}\0${kind}\0${externalId}`;
const primarySlotKey = (productId: string, identifier: IdentifierSlot) =>
  `${productId}\0${identifier.source}\0${identifier.kind}`;

/**
 * Live owners of `identifiers`, of any entity kind, and the primary slots
 * `primaryOf` holds for their (source, kind), in one statement.
 */
async function readLearnedIdentifiers(
  tx: DrizzleTransaction,
  identifiers: readonly LearnedIdentifier[],
  primaryOf?: ProductId,
) {
  const owners = new Map<string, string>();
  const primaries = new Set<string>();
  if (!identifiers.length) return { owners, primaries };
  const rows = await tx
    .select({
      entityId: entityExternalId.entityId,
      source: entityExternalId.source,
      kind: entityExternalId.kind,
      externalId: entityExternalId.externalId,
      isPrimary: entityExternalId.isPrimary,
    })
    .from(entityExternalId)
    .where(
      and(
        notDeleted(entityExternalId),
        sql`${entityExternalId.source} = ANY(${textArrayParam(identifiers.map(({ source }) => source))})`,
        sql`${entityExternalId.kind} = ANY(${columnArrayParam(identifiers.map(({ kind }) => kind))})`,
        or(
          sql`${entityExternalId.externalId} = ANY(${textArrayParam(identifiers.map(({ externalId }) => externalId))})`,
          primaryOf
            ? and(
                eq(entityExternalId.entityId, primaryOf),
                eq(entityExternalId.isPrimary, true),
              )
            : undefined,
        ),
      ),
    );
  const wanted = new Set(identifiers.map(learnedKey));
  for (const row of rows) {
    const key = learnedKey(row);
    if (wanted.has(key) && !owners.has(key)) owners.set(key, row.entityId);
    if (primaryOf && row.entityId === primaryOf && row.isPrimary)
      primaries.add(primarySlotKey(primaryOf, row));
  }
  return { owners, primaries };
}

export type ProductApparelFields = {
  size?: string | null;
  sizeSystem?: string | null;
  color?: string | null;
  fit?: string | null;
  materialComposition?: string | null;
};

const APPAREL_FIELD_KEYS = [
  "size",
  "sizeSystem",
  "color",
  "fit",
  "materialComposition",
] as const;

/** Extract non-empty trimmed apparel fields from an incoming line or photo group. */
export function extractApparelFields(
  input: ProductApparelFields,
): Partial<Record<(typeof APPAREL_FIELD_KEYS)[number], string>> {
  const fields: Partial<Record<(typeof APPAREL_FIELD_KEYS)[number], string>> =
    {};
  for (const key of APPAREL_FIELD_KEYS) {
    const trimmed = input[key]?.trim();
    if (trimmed) fields[key] = trimmed;
  }
  return fields;
}

const IDENTITY_FIELD_KEYS = [
  "brandId",
  "model",
  ...APPAREL_FIELD_KEYS,
] as const;
type IdentityFieldKey = (typeof IDENTITY_FIELD_KEYS)[number];
type ProductIdentityFields = Partial<Record<IdentityFieldKey, string | null>>;
type ProductIdentityPatch = Partial<Record<IdentityFieldKey, string>>;

/**
 * The Product fields an order line states explicitly. Never writes title-regex
 * guesses for model, color, or size onto catalog Products; verified `brandId`
 * (unique live Vendor or DTC seller phrase) rides along.
 */
export function orderLineProductFields(
  line: ExtractedPurchaseLine,
  identity: Pick<OrderLineStructuredIdentity, "brandId">,
): ProductIdentityPatch {
  const fields: ProductIdentityPatch = { ...extractApparelFields(line) };
  if (identity.brandId) fields.brandId = identity.brandId;
  const model = line.model?.trim();
  if (model) fields.model = model;
  return fields;
}

/** Only the identity fields the Product lacks; recorded values always win. */
function missingIdentityFieldsPatch(
  existing: ProductIdentityFields,
  incoming: ProductIdentityPatch,
): ProductIdentityPatch {
  const patch: ProductIdentityPatch = {};
  for (const key of IDENTITY_FIELD_KEYS) {
    const next = incoming[key]?.trim();
    if (!existing[key]?.trim() && next) patch[key] = next;
  }
  return patch;
}

/**
 * The Brand reference this Product may take: null when the Vendor is gone or
 * another live Product already is this name, size and attributes under that
 * Brand, which would abort the money commit on `Product_name_brandId_key`.
 */
export async function writableBrand(
  tx: DrizzleTransaction,
  identity: {
    name: string;
    size?: string | null;
    attributes?: ProductAttributes;
  },
  brandId: string,
  exceptProductId?: ProductId,
): Promise<VendorShortcode | null> {
  const id = parseEntityId("vendor", brandId);
  const [brand] = await tx
    .select({ shortcode: vendor.shortcode })
    .from(vendor)
    .where(and(eq(vendor.id, id), notDeleted(vendor)))
    .limit(1);
  if (!brand) return null;
  const peer = await findProductIdentityPeer(
    tx,
    {
      name: identity.name,
      brandId: id,
      size: identity.size ?? null,
      attributes: identity.attributes ?? {},
    },
    exceptProductId && [exceptProductId],
  );
  return peer ? null : parseShortcodeFor("vendor", brand.shortcode);
}

const identityColumns = {
  shortcode: product.shortcode,
  name: product.name,
  brandId: product.brandId,
  model: product.model,
  size: product.size,
  sizeSystem: product.sizeSystem,
  color: product.color,
  fit: product.fit,
  materialComposition: product.materialComposition,
  attributes: product.attributes,
};

export type ResolverDecision = LineIdentityDecision;

/**
 * Resolves each line's Product in line order, as a per-line resolve would,
 * from reads batched across the lines in `requests`. A line whose SKU an
 * earlier line uniquely resolved reuses that Product when variant evidence
 * permits; repeated `new` lines with the same title and identity evidence
 * reuse the Product this commit just created. Prepared existing choices check live identity evidence
 * and refuse conflicting owners. New Products commit with their unshared
 * identifiers. `flush` writes the identifiers learned for reviewed existing
 * Products, locked at the first line that needs one.
 */
export function lineProductResolver(
  tx: DrizzleTransaction,
  vendorId: string,
  requests: readonly {
    line: ExtractedPurchaseLine;
    decision: ResolverDecision;
  }[],
  options: {
    actor: ActorContext;
    /** False when the commit only observes: bound Products stay untouched. */
    backfillIdentity?: boolean;
    /** Booking may bind existing Products while their catalog stays untouched. */
    bindingOnly?: boolean;
    verifyReceiptProduct?: boolean;
  },
) {
  const resolving = requests.filter(
    ({ decision }) =>
      decision.productId || decision.promote || decision.unresolvedReason,
  );
  const creating = resolving.flatMap(({ line, decision }) =>
    !decision.productId && decision.lineKind === "principal" && decision.promote
      ? [line]
      : [],
  );
  const sources = new Map<ExtractedPurchaseLine, string>();
  const guards = new Map<ExtractedPurchaseLine, IdentityGuardFacts>();
  let liveReviewed = new Map<string, string>();
  const liveIdentity = new Map<
    string,
    ProductIdentityFields & { name: string; attributes: ProductAttributes }
  >();
  let seller: Promise<SellerVendorRef | null> | null = null;
  let started = false;
  let registered = false;
  const byIdentity = new Map<string, ProductId[]>();
  const createdByLineEvidence = new Map<string, ProductId>();
  const createdIdentityEvidence = new Map<ProductId, ProductIdentityPatch>();
  const seenIdentifierOwners = new Map<string, Set<ProductId>>();
  const shortcodes = new Map<string, string>();
  const locked = new Set<string>();
  const pendingOwners = new Map<string, ProductId>();
  const createdClaims: PendingOwner[] = [];
  const pendingPrimaries = new Set<string>();
  const pending: (LearnedIdentifier & {
    productId: ProductId;
    line: ExtractedPurchaseLine;
    isPrimary: boolean;
    automatic: boolean;
    reviewedExisting: boolean;
  })[] = [];

  const learnedIdentifiers = (
    line: ExtractedPurchaseLine,
    source: string,
  ): LearnedIdentifier[] => {
    const normalized = source.trim().toLowerCase();
    const out: LearnedIdentifier[] = (
      normalized ? lineIdentifiers(line) : []
    ).map(({ kind, externalId }) => ({
      source: normalized,
      kind,
      externalId,
    }));
    const gtin = line.sku ? normalizeGtin(line.sku.trim()) : null;
    if (gtin) {
      out.push({ source: GTIN_SOURCE, kind: GTIN_KIND, externalId: gtin });
    }
    return out;
  };
  // Reads that need no issuer, after the caller's locks.
  const start = async () => {
    started = true;
    // A malformed id fails at its own line, as a per-line resolve would.
    const reviewed = [
      ...new Set(resolving.flatMap(({ decision }) => decision.productId ?? [])),
    ].flatMap((id) => {
      try {
        return [parseEntityId("product", id)];
      } catch {
        return [];
      }
    });
    if (reviewed.length) {
      const rows = await tx
        .select({ ...identityColumns, id: product.id })
        .from(product)
        .where(
          and(
            notDeleted(product),
            sql`${product.id} = ANY(${uuidArrayParam(reviewed)})`,
          ),
        );
      liveReviewed = new Map(rows.map((row) => [row.id, row.shortcode]));
      for (const { id, shortcode: _shortcode, ...fields } of rows)
        liveIdentity.set(id, fields);
    }
    const plain = creating.filter((line) => !lineIdentifiers(line).length);
    for (const [line, facts] of await loadOrderProductProof(
      tx,
      plain.map((line) => ({ line, source: "" })),
    ))
      guards.set(line, facts);
  };

  const sellerFor = async (source: string): Promise<SellerVendorRef | null> => {
    seller ??= loadSellerVendor(databaseForTransaction(tx), vendorId);
    const loaded = await seller;
    return loaded ? { ...loaded, issuerSource: source || null } : null;
  };
  const identityOf = async (line: ExtractedPurchaseLine, source: string) =>
    extractOrderLineStructuredIdentity(
      databaseForTransaction(tx),
      line,
      await sellerFor(source),
    );

  /** Live proof (zero LLM) that this line is exactly `productId`. */
  const provenBinds = async (
    productId: ProductId,
    line: ExtractedPurchaseLine,
    source: string,
  ) => {
    const { lookup } = await proveOrderLine(
      databaseForTransaction(tx),
      line,
      await sellerFor(source),
    );
    return lookup.status === "unique" && lookup.winner?.productId === productId;
  };

  /**
   * Backfill only the identity fields the bound Product lacks. A field a
   * person set or cleared stays theirs, and a Brand or size that would make it
   * the same as another live Product is skipped rather than aborting the commit.
   */
  const fillMissingIdentityFields = async (
    productId: ProductId,
    line: ExtractedPurchaseLine,
    source: string,
  ) => {
    if (options.backfillIdentity === false) return;
    const incoming = orderLineProductFields(
      line,
      await identityOf(line, source),
    );
    if (!Object.keys(incoming).length) return;
    let current = liveIdentity.get(productId);
    if (!current) {
      const [row] = await tx
        .select(identityColumns)
        .from(product)
        .where(and(eq(product.id, productId), notDeleted(product)));
      if (!row) return;
      const { shortcode: _shortcode, ...fields } = row;
      current = fields;
      liveIdentity.set(productId, current);
    }
    const patch = missingIdentityFieldsPatch(current, incoming);
    const keys = IDENTITY_FIELD_KEYS.filter((key) => key in patch);
    if (!keys.length) return;
    const held = await assignmentsInForce(
      databaseForTransaction(tx),
      "product",
      productId,
      keys,
    );
    for (const key of keys) if (held.has(key)) delete patch[key];
    const identity = {
      name: current.name,
      size: patch.size ?? current.size ?? null,
      attributes: current.attributes,
    };
    const brand = patch.brandId
      ? await writableBrand(tx, identity, patch.brandId, productId)
      : null;
    if (!brand) delete patch.brandId;
    if (
      patch.size &&
      current.brandId &&
      (await findProductIdentityPeer(
        tx,
        { ...identity, brandId: parseEntityId("vendor", current.brandId) },
        [productId],
      ))
    ) {
      delete patch.size;
      delete patch.sizeSystem;
    }
    const { brandId: _brandId, ...columns } = patch;
    if (!Object.keys(patch).length) return;
    await updateProduct(
      databaseForTransaction(tx),
      productId,
      { ...columns, ...(brand ? { brandId: brand } : {}) },
      options.actor,
      (_tx, row) => Promise.resolve(row),
    );
    liveIdentity.set(productId, { ...current, ...patch });
  };

  // The issuer registers at the first line that needs it; the rest read the
  // registry it leaves. A line that registry cannot answer registers itself
  // and fails there with its own error.
  const sourceFor = async (line: ExtractedPurchaseLine) => {
    if (!lineIdentifiers(line).length) return "";
    const known = sources.get(line);
    if (known !== undefined) return known;
    const source = options.bindingOnly
      ? ((
          await lookupProductIdentifierSources(tx, [
            {
              url: line.productUrl,
              vendorId: parseEntityId("vendor", vendorId),
            },
          ])
        )[0]?.source ?? "")
      : await lineIdentifierSource(tx, line, vendorId);
    sources.set(line, source);
    if (registered) return source;
    registered = true;
    const rest = resolving.filter(
      (request) =>
        !sources.has(request.line) && lineIdentifiers(request.line).length,
    );
    const looked = await lookupProductIdentifierSources(
      tx,
      rest.map((request) => ({
        url: request.line.productUrl,
        vendorId: parseEntityId("vendor", vendorId),
      })),
    );
    rest.forEach((request, index) => {
      const lookup = looked[index];
      if (lookup?.source) sources.set(request.line, lookup.source);
    });
    const identified = creating.flatMap((created) => {
      const known = sources.get(created);
      return known === undefined || guards.has(created)
        ? []
        : [{ line: created, source: known }];
    });
    for (const [created, facts] of await loadOrderProductProof(tx, identified))
      guards.set(created, facts);
    return source;
  };

  const checkExactOwners = async (
    productId: ProductId,
    line: ExtractedPurchaseLine,
    source: string,
    knownOwners?: IdentityGuardFacts["owners"],
  ) => {
    const requests = lineIdentifierRequests(source, line);
    const hits = knownOwners ?? (await findProductsByExternalIds(tx, requests));
    let corroborated = false;
    for (const request of requests) {
      for (const hit of hits.get(externalIdKey(request)) ?? []) {
        if (hit.id !== productId)
          throw identityConflict(line, request, hit.shortcode);
        corroborated = true;
      }
      if (request.kind) {
        const pendingOwner = pendingOwners.get(
          learnedKey({ ...request, kind: request.kind }),
        );
        if (pendingOwner && pendingOwner !== productId)
          throw identityConflict(line, request, shortcodes.get(pendingOwner)!);
      }
    }
    return corroborated;
  };

  const recordResolved = (
    productId: ProductId,
    externalIdentity: string | null,
    identifiers: readonly LearnedIdentifier[],
  ) => {
    if (externalIdentity) {
      const resolved = byIdentity.get(externalIdentity);
      if (!resolved) byIdentity.set(externalIdentity, [productId]);
      else if (!resolved.includes(productId)) resolved.push(productId);
    }
    for (const identifier of identifiers) {
      const key = learnedKey(identifier);
      let seen = seenIdentifierOwners.get(key);
      if (!seen) {
        seen = new Set();
        seenIdentifierOwners.set(key, seen);
      }
      seen.add(productId);
    }
  };

  const isSharedIdentifier = (
    identifier: LearnedIdentifier,
    productId?: ProductId,
  ) => {
    const seen = seenIdentifierOwners.get(learnedKey(identifier));
    if (!seen?.size) return false;
    return productId ? seen.size > (seen.has(productId) ? 1 : 0) : true;
  };

  const eligibleSameOrderReuse = async (
    line: ExtractedPurchaseLine,
    decision: ResolverDecision,
    resolvedEarlier: readonly ProductId[] | undefined,
    source: string,
  ): Promise<ProductId | null> => {
    if (!resolvedEarlier || resolvedEarlier.length !== 1) return null;
    const candidate = resolvedEarlier[0]!;
    if (decision.distinctFrom?.some(({ productId }) => productId === candidate))
      return null;
    const existing =
      createdIdentityEvidence.get(candidate) ?? liveIdentity.get(candidate);
    const incoming = orderLineProductFields(
      line,
      await identityOf(line, source),
    );
    if (
      existing &&
      IDENTITY_FIELD_KEYS.some((key) => {
        const previous = existing[key]?.trim().toLowerCase();
        const next = incoming[key]?.trim().toLowerCase();
        return previous && next && previous !== next;
      })
    )
      return null;
    // A shared SKU does not establish that both lines name the same variant.
    if (
      (
        await findUnstatedVariants(
          databaseForTransaction(tx),
          { name: line.title },
          [candidate],
        )
      ).size
    )
      return null;
    return candidate;
  };

  const learn = async (
    productId: ProductId,
    line: ExtractedPurchaseLine,
    source: string,
    automatic: boolean,
    reviewedExisting?: LineIdentityDecision["reviewedExisting"],
  ) => {
    const identifiers = learnedIdentifiers(line, source);
    if (!identifiers.length) return;
    if (options.bindingOnly) {
      await checkExactOwners(productId, line, source);
      return;
    }
    if (!locked.has(productId)) {
      await lockProductIdentifierParents(tx, [
        { entityId: productId, entityKind: "product" },
      ]);
      locked.add(productId);
    }
    const { owners, primaries } = await readLearnedIdentifiers(
      tx,
      identifiers,
      productId,
    );
    const identified = await checkExactOwners(productId, line, source);
    // A reviewed binding teaches an unclaimed identifier only when evidence
    // backs it: a retained match, an owned identifier, the exact name, or a
    // live proven brand + model + color + size (or GTIN) match.
    if (
      reviewedExisting &&
      !reviewedExisting.retainedMatch &&
      !identified &&
      identifiers.some((identifier) => !owners.has(learnedKey(identifier))) &&
      !(await findExactProductNameMatchesByName(tx, [line.title]))
        .get(line.title)
        ?.some((match) => match.id === productId) &&
      !(await provenBinds(productId, line, source))
    )
      return;
    for (const identifier of identifiers) {
      const key = learnedKey(identifier);
      const owner = pendingOwners.get(key) ?? owners.get(key);
      if (owner) {
        if (owner !== productId && (automatic || reviewedExisting))
          throw new PurchaseProductExternalIdCollisionError({
            ...identifier,
            ownerProductId: parseEntityId("product", owner),
          });
        continue;
      }
      if (isSharedIdentifier(identifier, productId)) continue;
      const slot = primarySlotKey(productId, identifier);
      const isPrimary = !primaries.has(slot) && !pendingPrimaries.has(slot);
      pendingOwners.set(key, productId);
      if (isPrimary) pendingPrimaries.add(slot);
      pending.push({
        ...identifier,
        productId,
        line,
        isPrimary,
        automatic,
        reviewedExisting: Boolean(reviewedExisting),
      });
    }
  };

  const pendingGuardOwners = (): PendingOwner[] => [
    ...createdClaims,
    ...pending.map(({ source, kind, externalId, productId }) => ({
      request: { source, kind, externalId },
      shortcode: shortcodes.get(productId) ?? productId,
    })),
  ];

  return {
    async resolve(
      line: ExtractedPurchaseLine,
      decision: ResolverDecision,
      onCreated?: (productId: ProductId) => void,
    ): Promise<ProductId | null> {
      // A line decided to carry no Product (expense-only, or coarse-only)
      // keeps none, even when an earlier line with the same SKU resolved one.
      if (
        !decision.productId &&
        !decision.promote &&
        !decision.unresolvedReason
      )
        return null;
      if (!started) await start();
      const source = await sourceFor(line);
      const identifiers = learnedIdentifiers(line, source);
      const externalIdentity = lineExternalIdentity(line, source);
      const resolvedEarlier = externalIdentity
        ? byIdentity.get(externalIdentity)
        : undefined;
      if (!decision.productId) {
        const reusable = await eligibleSameOrderReuse(
          line,
          decision,
          resolvedEarlier,
          source,
        );
        if (reusable) {
          await checkExactOwners(
            reusable,
            line,
            source,
            guards.get(line)?.owners,
          );
          await fillMissingIdentityFields(reusable, line, source);
          recordResolved(reusable, externalIdentity, identifiers);
          return reusable;
        }
      }
      if (decision.productId) {
        const reviewedId = parseEntityId("product", decision.productId);
        let shortcode = liveReviewed.get(reviewedId);
        if (!shortcode) {
          const [row] = await tx
            .select(identityColumns)
            .from(product)
            .where(and(eq(product.id, reviewedId), notDeleted(product)));
          shortcode = row?.shortcode;
          if (row) {
            const { shortcode: _shortcode, ...fields } = row;
            liveIdentity.set(reviewedId, fields);
          }
        }
        if (!shortcode)
          throw new Error("The reviewed Product no longer exists.");
        shortcodes.set(reviewedId, shortcode);
        if (
          resolvedEarlier?.length === 1 &&
          resolvedEarlier[0] !== reviewedId &&
          !(
            await findUnstatedVariants(
              databaseForTransaction(tx),
              { name: line.title },
              resolvedEarlier,
            )
          ).size
        )
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            `Line "${line.title}" shares an identifier with an earlier line resolved to ${shortcodes.get(resolvedEarlier[0]!)}.`,
          );
        if (
          options.verifyReceiptProduct &&
          !decision.reviewedExisting?.retainedMatch &&
          !(await provenBinds(reviewedId, line, source))
        ) {
          const { exact, review } = (
            await loadOrderProductProof(tx, [{ line, source }])
          ).get(line)!;
          if (
            exact.length !== 1 ||
            exact[0]?.id !== reviewedId ||
            review.some(({ id }) => id !== reviewedId) ||
            (
              await findUnstatedVariants(
                databaseForTransaction(tx),
                { name: line.title },
                [reviewedId],
              )
            ).size
          )
            throw createAppError(
              "CONSTRAINT_VIOLATION",
              `The receipt does not uniquely identify ${shortcode} for "${line.title}". Leave the item unresolved or verify the variant.`,
            );
        }
        await learn(
          reviewedId,
          line,
          source,
          decision.automatic ?? false,
          decision.reviewedExisting,
        );
        await fillMissingIdentityFields(reviewedId, line, source);
        recordResolved(reviewedId, externalIdentity, identifiers);
        return reviewedId;
      }
      if (decision.lineKind !== "principal" || !decision.promote) return null;
      const lineFields = orderLineProductFields(
        line,
        await identityOf(line, source),
      );
      const lineKey = JSON.stringify([
        line.title.trim().toLowerCase(),
        IDENTITY_FIELD_KEYS.map((key) => lineFields[key]?.trim().toLowerCase()),
        identifiers.map(learnedKey).sort(),
      ]);
      const createdEarlier = createdByLineEvidence.get(lineKey);
      if (
        createdEarlier &&
        !decision.distinctFrom?.some(
          ({ productId }) => productId === createdEarlier,
        )
      ) {
        await checkExactOwners(
          createdEarlier,
          line,
          source,
          guards.get(line)?.owners,
        );
        await fillMissingIdentityFields(createdEarlier, line, source);
        recordResolved(createdEarlier, externalIdentity, identifiers);
        return createdEarlier;
      }
      let facts = guards.get(line);
      if (!facts) {
        facts = (await loadOrderProductProof(tx, [{ line, source }])).get(
          line,
        )!;
        guards.set(line, facts);
      }
      const seenSlots = new Set<string>();
      const externalIds = (
        options.bindingOnly
          ? []
          : identifiers.filter((identifier) => !isSharedIdentifier(identifier))
      ).map((identifier) => {
        const slot = `${identifier.source}/${identifier.kind}`;
        const isPrimary = !seenSlots.has(slot);
        seenSlots.add(slot);
        return { ...identifier, isPrimary, url: line.productUrl };
      });
      const { brandId: lineBrandId, ...identityFields }: ProductIdentityPatch =
        options.bindingOnly ? {} : lineFields;
      // A peer that already is this Product keeps the new one unbranded
      // rather than aborting the money commit on Product_name_brandId_key.
      const brand = lineBrandId
        ? await writableBrand(
            tx,
            { name: line.title, size: identityFields.size },
            lineBrandId,
          )
        : null;
      const created = await createProvenProduct(
        tx,
        {
          name: line.title,
          brandId: brand,
          externalIds,
          ...identityFields,
          notes:
            decision.distinctFrom
              ?.map(({ url, quote }) => [quote, url].filter(Boolean).join("\n"))
              .join("\n\n") || null,
        },
        {
          kind: "order",
          entry: lineProof(line, source),
          facts,
          pending: pendingGuardOwners(),
          distinctFrom: decision.distinctFrom ?? [],
        },
        options.actor,
      );
      liveIdentity.set(created.id, {
        ...identityFields,
        brandId: created.brandId,
        name: line.title,
        attributes: created.attributes,
      });
      onCreated?.(created.id);
      shortcodes.set(created.id, created.shortcode);
      for (const identifier of externalIds) {
        pendingOwners.set(learnedKey(identifier), created.id);
        createdClaims.push({
          request: identifier,
          shortcode: created.shortcode,
        });
      }
      recordResolved(created.id, externalIdentity, identifiers);
      createdByLineEvidence.set(lineKey, created.id);
      createdIdentityEvidence.set(created.id, lineFields);
      return created.id;
    },

    /** Writes the identifiers `resolve` learned. A write another transaction
     * raced takes the single-identifier path, which settles it. */
    async flush() {
      const rows = pending.splice(0);
      if (!rows.length) return;
      await ensureExternalSources(
        tx,
        rows.map(({ source }) => source),
      );
      const inserted = await tx
        .insert(entityExternalId)
        .values(
          rows.map((row) => ({
            entityId: row.productId,
            entityKind: "product" as const,
            source: row.source,
            kind: row.kind,
            externalId: row.externalId,
            url: row.line.productUrl ?? null,
            isPrimary: row.isPrimary,
          })),
        )
        .onConflictDoNothing()
        .returning({
          source: entityExternalId.source,
          kind: entityExternalId.kind,
          externalId: entityExternalId.externalId,
        });
      const written = new Set(inserted.map(learnedKey));
      for (const row of rows) {
        if (written.has(learnedKey(row))) continue;
        try {
          const result = await learnPurchaseProductExternalId(tx, {
            productId: row.productId,
            source: row.source,
            kind: row.kind,
            externalId: row.externalId,
            url: row.line.productUrl,
          });
          if (result === "learned") written.add(learnedKey(row));
        } catch (error) {
          if (!(error instanceof PurchaseProductExternalIdCollisionError))
            throw error;
          if (row.reviewedExisting) {
            const [owner] = await tx
              .select({ shortcode: product.shortcode })
              .from(product)
              .where(
                and(eq(product.id, error.ownerProductId), notDeleted(product)),
              );
            throw identityConflict(
              row.line,
              row,
              owner?.shortcode ?? "another Product",
            );
          }
          if (row.automatic) throw error;
        }
      }
      const learnedProducts = [
        ...new Set(
          rows
            .filter((row) => written.has(learnedKey(row)))
            .map(({ productId }) => productId),
        ),
      ];
      if (learnedProducts.length)
        await convergeOpenPhotoProposalsForProductsAfterCommit(
          tx,
          learnedProducts,
        );
      const skus = rows
        .filter(
          (row) => row.kind === "retailer_sku" && written.has(learnedKey(row)),
        )
        .map(({ productId, source, externalId }) => ({
          productId,
          source,
          externalId,
        }));
      if (skus.length)
        await reconsiderRetainedImportProductsAfterCommit(
          tx,
          options.actor,
          skus,
        );
    },
  };
}

async function resolveReusedOriginalProduct(
  tx: DrizzleTransaction,
  originalId: string | null | undefined,
  distinctFrom: readonly ExplicitDistinctFrom[],
): Promise<ProductId | null> {
  if (!originalId) return null;
  const originalProduct = await resolveEntityIdentityById(tx, originalId);
  if (
    (originalProduct.state !== "live" &&
      originalProduct.state !== "redirected") ||
    originalProduct.kind !== "product"
  )
    return null;
  const resolvedId =
    originalProduct.state === "live"
      ? originalProduct.id
      : originalProduct.canonicalId;
  return distinctFrom.some((row) => row.productId === resolvedId)
    ? null
    : parseEntityId("product", resolvedId);
}

type PreparedProductChoice = {
  lineIndex: number;
  line: ExtractedPurchaseLine;
  resolution: CommitPurchaseImportInput["resolutions"][number]["resolution"];
  automatic?: boolean;
};

function assertReceiptProductChoice(
  { resolution, line, automatic }: PreparedProductChoice,
  canCreate: boolean,
) {
  if (resolution.kind === "existing" && !canBindReceiptProduct(line, automatic))
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "Only goods lines can be linked to Products.",
    );
  if (resolution.kind !== "new") return;
  if (
    !canCreate ||
    automatic ||
    !canCreateReceiptProduct(line) ||
    resolution.distinctFrom?.length
  )
    throw createAppError(
      "MAIL_REQUEST_REFUSED",
      "A new Product needs an explicit choice for a verified goods line. Use the accepted receipt to link a line already booked.",
    );
}

/** Prepared member choices use the same identity locks and identifier learning as reviewed source repair. */
export async function resolvePreparedImportProducts(
  db: Database,
  vendorId: string,
  choices: readonly PreparedProductChoice[],
  allowNew: boolean,
  actor: ActorContext,
  target: {
    purchaseId: import("@cubby/schemas/identifiers").PurchaseId | null;
    capture: { orderKey: string; input: ImportWriterInput };
    bindingOnly?: boolean;
    receiptProducts?: { bookedFill: boolean };
  },
) {
  return withTransaction(db, async (tx) => {
    const capture = target.capture.input;
    const originals = allowNew
      ? []
      : await tx
          .select()
          .from(sourceOrderObservation)
          .where(
            and(
              eq(
                sourceOrderObservation.ledgerPartyId,
                parseEntityId("ledgerParty", capture.ledgerPartyId),
              ),
              eq(
                sourceOrderObservation.vendorId,
                parseEntityId("vendor", capture.vendorId),
              ),
              eq(sourceOrderObservation.sourceKind, capture.source.kind),
              eq(
                sourceOrderObservation.sourceExternalKey,
                capture.source.externalKey,
              ),
              eq(sourceOrderObservation.orderKey, target.capture.orderKey),
              eq(sourceOrderObservation.checksum, capture.source.checksum),
            ),
          )
          .orderBy(
            desc(sourceOrderObservation.createdAt),
            desc(sourceOrderObservation.id),
          );
    const original = originals.find(
      (row) =>
        row.primaryDocumentImageId === capture.primaryDocumentImageId &&
        row.screenshotImageId === capture.screenshotImageId &&
        canonicalJson(jsonSnapshot.parse(row.extraction)) ===
          canonicalJson(jsonSnapshot.parse(capture.extraction)),
    );
    const current = target.purchaseId
      ? await existingExpenses(tx, target.purchaseId)
      : [];
    const policy = importLineWritePolicy(capture.extraction);
    const candidate = capture.extraction.candidate;
    const matchedExpenses = new Map<number, ExistingExpenseSnapshot>();
    if (
      allowNew &&
      candidate?.currency === "USD" &&
      !policy.unpriced &&
      current.length &&
      current.every((row) => !row.sourceClaimed)
    ) {
      const match = planLineMatch(
        candidate,
        current,
        policy.unpriced,
        policy.valuation,
        { sources: [], bindings: [] },
      );
      if (match.decision.kind === "no_op") {
        for (const choice of choices) {
          const matches = match.matchingExpenses(choice.line, choice.lineIndex);
          if (matches.length === 1)
            matchedExpenses.set(choice.lineIndex, matches[0]!);
        }
        if (
          matchedExpenses.size !== choices.length ||
          new Set([...matchedExpenses.values()].map((row) => row.id)).size !==
            matchedExpenses.size
        )
          matchedExpenses.clear();
      }
    }
    const createAllowed =
      allowNew && (!current.length || matchedExpenses.size === choices.length);
    const originalProducts = new Map<number, ProductId>();
    const requests: {
      lineIndex: number;
      line: ExtractedPurchaseLine;
      decision: LineIdentityDecision;
    }[] = [];
    for (const choice of choices) {
      const resolution = choice.resolution;
      if (target.bindingOnly)
        assertReceiptProductChoice(
          choice,
          Boolean(
            target.receiptProducts &&
            (!current.length || target.receiptProducts.bookedFill),
          ),
        );
      if (resolution.kind === "expense_only" && hasGoodsEvidence(choice.line))
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Goods line "${choice.line.title}" requires a Product resolution.`,
        );
      if (resolution.kind !== "existing" && resolution.kind !== "new") continue;
      const distinctFrom: ExplicitDistinctFrom[] = [];
      if (resolution.kind === "new")
        for (const distinct of resolution.distinctFrom ?? [])
          distinctFrom.push({
            ...distinct,
            productId: await resolveOrThrow(db, "product", distinct.productId),
          });
      const originalId =
        resolution.kind === "new"
          ? original?.productBindings.find(
              (row) => row.lineIndex === choice.lineIndex,
            )?.productId
          : null;
      const reused = await resolveReusedOriginalProduct(
        tx,
        originalId,
        distinctFrom,
      );
      if (
        resolution.kind === "new" &&
        !target.receiptProducts &&
        !createAllowed &&
        !reused
      )
        continue;
      if (reused && originalId)
        originalProducts.set(
          choice.lineIndex,
          parseEntityId("product", originalId),
        );
      const selected =
        resolution.kind === "existing"
          ? await resolveOrThrow(db, "product", resolution.productId)
          : reused;
      requests.push({
        lineIndex: choice.lineIndex,
        line: choice.line,
        decision: {
          productId: selected,
          promote: resolution.kind === "new" && !reused,
          automatic: choice.automatic,
          ...(resolution.kind === "existing" && !choice.automatic
            ? {
                reviewedExisting: {
                  retainedMatch:
                    matchedExpenses.get(choice.lineIndex)?.productId ===
                      selected ||
                    original?.productBindings.some(
                      (binding) =>
                        binding.lineIndex === choice.lineIndex &&
                        binding.productId === selected,
                    ) === true,
                },
              }
            : {}),
          distinctFrom,
          probability: 1,
          variantDoubt: false,
          unresolvedReason: null,
          lineKind: choice.line.lineKind,
          kitKind: "single",
          reversalKind: null,
        },
      });
    }
    // A conflicting capture is only observed, so it backfills nothing.
    const resolver = lineProductResolver(tx, vendorId, requests, {
      actor,
      backfillIdentity: createAllowed && !target.bindingOnly,
      bindingOnly: target.bindingOnly,
      verifyReceiptProduct: Boolean(target.receiptProducts),
    });
    const products = new Map<number, ProductId>();
    const createdProductIds: ProductId[] = [];
    for (const request of requests) {
      const id = await resolver.resolve(request.line, request.decision, (id) =>
        createdProductIds.push(id),
      );
      if (!id)
        throw new Error("The reviewed Product identity was not resolved");
      products.set(request.lineIndex, id);
    }
    await resolver.flush();
    const sourceProducts = new Map(
      [...products].map(([index, id]) => [
        index,
        originalProducts.get(index) ?? id,
      ]),
    );
    return { products, sourceProducts, createdProductIds, matchedExpenses };
  });
}

/** Resolve an already accepted line through the same guarded receipt catalog writer. */
export function resolveAcceptedReceiptProduct(
  db: Database,
  actor: ActorContext,
  vendorId: VendorId,
  line: ExtractedPurchaseLine,
  resolution: Extract<
    PreparedProductChoice["resolution"],
    { kind: "new" | "existing" }
  >,
) {
  return withTransaction(db, async (tx) => {
    assertReceiptProductChoice({ lineIndex: 0, line, resolution }, true);
    const decision: ResolverDecision = {
      productId:
        resolution.kind === "existing"
          ? await resolveOrThrow(db, "product", resolution.productId)
          : null,
      promote: resolution.kind === "new",
      probability: 1,
      variantDoubt: false,
      unresolvedReason: null,
      lineKind: line.lineKind,
      kitKind: "single",
      reversalKind: null,
    };
    const resolver = lineProductResolver(tx, vendorId, [{ line, decision }], {
      actor,
      bindingOnly: true,
      backfillIdentity: false,
      verifyReceiptProduct: true,
    });
    const id = await resolver.resolve(line, decision);
    if (!id) throw new Error("The verified receipt Product was not resolved");
    await resolver.flush();
    const [saved] = await tx
      .select({ shortcode: product.shortcode })
      .from(product)
      .where(eq(product.id, id));
    return saved!.shortcode;
  });
}

/** Accepted source facts dirty one economic event; only the kernel writes its ledger. */
