/**
 * Observed Products from verified receipt lines.
 *
 * A structured retailer receipt (a vendor export or Shop order) states each
 * item's title, its retailer identifiers and photo. When no live Product is
 * proven to be a line, settlement creates one from those facts so the line
 * books with a Product, and the existing line enrichment (cover and catalog
 * lookups, queued after commit) fills it in. Every gate abstains rather than
 * failing settlement: a line that is not plainly one stocked item, carries no
 * identifier, or resembles any existing Product stays unbound for review.
 */
import type { ActorContext } from "@cubby/schemas/context";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  GTIN_KIND,
  GTIN_SOURCE,
  normalizeGtin,
} from "@cubby/schemas/external-id";
import type {
  ProductId,
  PurchaseId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { productExpectation } from "@cubby/schemas/purchase-evidence-policy";
import type { importSourceKind } from "@cubby/schemas/purchase-import";
import { sql } from "drizzle-orm";
import { ZodError, type z } from "zod";

import { decidedExpenseSpendingCategorySql } from "~/domains/expense/server/repo/expense-category-resolution";
import { createProvenProduct } from "~/domains/product/server/repo/crud";
import { externalIdKey } from "~/domains/product/server/repo/find-by-external-ids";
import {
  loadProductCreationFacts,
  type ProductCreationEntry,
} from "~/domains/product/server/repo/identity-guard";
import { resolveProductIdentifierSource } from "~/domains/product/server/repo/product-identifier-source";
import { extractOrderLineStructuredIdentity } from "~/domains/product/server/repo/proven-identity";
import type { orderBookingInput } from "~/domains/purchase-money/server/policy/order-booking";
import {
  lineIdentifierRequests,
  lineIdentifiers,
} from "~/domains/purchase-money/server/repo/writer-decisions";
import type { Database } from "~/server/db/database";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { AppError } from "~/server/errors/app-error";
import { findPgError, isUniqueViolation } from "~/server/errors/db-errors";

import { lineProductName, namesStock } from "../policy/receipt-product";
import { PurchaseProductExternalIdCollisionError } from "./external-id-learning";
import { loadSellerVendor, provenOrderLineProducts } from "./order-line-proof";
import { orderLineProductFields, writableBrand } from "./writer";

type Booking = ReturnType<typeof orderBookingInput>;
type BookingLine = Booking["lines"][number];

/** Structured retailer sources whose lines name one stocked item each. */
const AUTO_CREATE_SOURCE_KINDS: ReadonlySet<string> = new Set<
  z.infer<typeof importSourceKind>
>(["vendor_export"]);

/** A line identifier any replay of this order states again. */
const hasStructuredIdentifier = (line: BookingLine) =>
  lineIdentifiers(line).length > 0 ||
  Boolean(line.sku && normalizeGtin(line.sku.trim()));

const stableLineOf = (line: BookingLine) =>
  line.binding?.stableLineId ?? String(line.lineIndex);

/**
 * Whether an unlinked principal line of this Purchase expects a Product: its
 * effective spending category (by Purchase, then merchant) is not exempt.
 */
async function unlinkedLinesExpectProducts(
  tx: Database,
  purchaseId: PurchaseId,
): Promise<boolean> {
  const principal = sqlEnumConstant(
    expenseLineKindSchema,
    expenseLineKindSchema.enum.principal,
  );
  const result = await repositoryQueries(tx).execute<{
    expectation: string | null;
  }>(sql`
    WITH candidate AS (
      SELECT NULL::uuid AS id, ${principal}::text AS "lineKind",
        NULL::uuid AS "productId", ${purchaseId}::uuid AS "purchaseId",
        NULL::uuid AS "spendingCategoryId"
    )
    SELECT category."productExpectation" AS expectation
    FROM candidate
    LEFT JOIN "SpendingCategory" category
      ON category.id = ${decidedExpenseSpendingCategorySql("candidate")}
      AND ${notDeleted("category")}`);
  const expectation = result.rows[0]?.expectation ?? null;
  return (
    expectation !== productExpectation.enum.not_expected &&
    expectation !== productExpectation.enum.not_allowed
  );
}

/** Errors a lost or refused identity race raises; anything else propagates. */
const isIdentityRace = (error: unknown) =>
  isUniqueViolation(error) ||
  error instanceof PurchaseProductExternalIdCollisionError ||
  (error instanceof AppError &&
    (error.reason === "PRODUCT_ALREADY_EXISTS" ||
      error.reason === "CONSTRAINT_VIOLATION"));

function hasHttpPageHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * Expected issuer refusals from `resolveProductIdentifierSource` (domain-level
 * validation/ownership refusals, not Postgres/driver or programming errors).
 */
const isIdentifierSourceRefusal = (error: unknown): boolean =>
  error instanceof ZodError ||
  (error instanceof Error &&
    findPgError(error) === null &&
    error.message.startsWith("Identifier issuer "));

async function resolveLineIdentifierSource(
  tx: Database,
  input: { url?: string; vendorId: VendorId },
): Promise<string | null> {
  if (input.url && !hasHttpPageHost(input.url)) return null;
  const attempt = () =>
    withTransaction(tx, (savepoint) =>
      resolveProductIdentifierSource(savepoint, input),
    );
  try {
    return await attempt();
  } catch (error) {
    if (isUniqueViolation(error, "ExternalSource_vendor_issuer_key")) {
      try {
        return await attempt();
      } catch (retryError) {
        if (isIdentifierSourceRefusal(retryError)) return null;
        throw retryError;
      }
    }
    if (isIdentifierSourceRefusal(error)) return null;
    throw error;
  }
}

/**
 * Creates and returns a Product for each remaining qualifying principal line
 * of a verified structured receipt, by line index. Lines already bound (a
 * Product, a member choice, a reviewed create, a proven match) or blocked by
 * an ambiguous or contested proof are never touched. Lines of one order that
 * share an identifier share one Product, and a replay finds the Product the
 * first booking created through its identifiers, so it never creates twice.
 */
export async function ensureReceiptLineProducts(
  tx: Database,
  input: {
    purchaseId: PurchaseId;
    vendorId: VendorId;
    booking: Booking;
    lineChoices?: ReadonlyMap<string, unknown>;
    existingMatches: ReadonlyMap<number, ProductId>;
    blockedLineIndexes: ReadonlySet<number>;
    actor: ActorContext;
  },
): Promise<Map<number, ProductId>> {
  const created = new Map<number, ProductId>();
  const { booking } = input;
  const { observation } = booking;
  if (
    !AUTO_CREATE_SOURCE_KINDS.has(observation.sourceKind) ||
    observation.extraction.status !== "ready" ||
    booking.refund ||
    booking.cancelled ||
    booking.policy.unpriced
  )
    return created;
  const lines = booking.lines.filter((line) => {
    const title = line.title.trim();
    return (
      line.lineKind === "principal" &&
      line.amountMinor !== null &&
      line.amountMinor >= 0n &&
      line.costType !== "services" &&
      !line.productId &&
      !line.binding?.createProduct &&
      !input.lineChoices?.has(stableLineOf(line)) &&
      !input.existingMatches.has(line.lineIndex) &&
      !input.blockedLineIndexes.has(line.lineIndex) &&
      lineProductName(title).length > 0 &&
      namesStock(title) &&
      hasStructuredIdentifier(line)
    );
  });
  if (!lines.length) return created;
  if (!(await unlinkedLinesExpectProducts(tx, input.purchaseId)))
    return created;

  // The issuer each line's identifiers belong to. Registering one writes, so
  // each runs in its own savepoint; a refusal leaves only that line unbound.
  const sourceByUrl = new Map<string, string | null>();
  const prepared: {
    line: BookingLine;
    source: string;
    name: string;
    entry: ProductCreationEntry;
  }[] = [];
  for (const line of lines) {
    const urlKey = line.productUrl ?? "";
    if (!sourceByUrl.has(urlKey)) {
      sourceByUrl.set(
        urlKey,
        await resolveLineIdentifierSource(tx, {
          url: line.productUrl,
          vendorId: input.vendorId,
        }),
      );
    }
    const source = sourceByUrl.get(urlKey);
    if (!source) continue;
    const name = lineProductName(line.title);
    prepared.push({
      line,
      source,
      name,
      entry: {
        name,
        size: line.size,
        identifiers: lineIdentifierRequests(source, line),
      },
    });
  }
  if (!prepared.length) return created;

  const facts = await withTransaction(tx, (savepoint) =>
    loadProductCreationFacts(
      savepoint,
      prepared.map(({ entry }) => entry),
    ),
  );
  const sellers = new Map<
    string,
    Awaited<ReturnType<typeof loadSellerVendor>>
  >();
  const sellerFor = async (source: string) => {
    if (!sellers.has(source))
      sellers.set(source, await loadSellerVendor(tx, input.vendorId, source));
    return sellers.get(source) ?? null;
  };

  // Every identifier of a Product created here, so a later line of the same
  // order that proves the same Product (without bridging two Products or
  // conflicting on variants) reuses it instead of creating a second.
  type CreatedProductRecord = {
    id: ProductId;
    nameLower: string;
    strongKeys: Set<string>;
    variants: {
      size: string | null;
      sizeSystem: string | null;
      color: string | null;
      fit: string | null;
      model: string | null;
    };
  };
  const createdByIdentity = new Map<string, CreatedProductRecord>();
  const createdNames = new Set<string>();
  const variantsCompatible = (
    a: CreatedProductRecord["variants"],
    b: CreatedProductRecord["variants"],
  ) =>
    (a.size === null || b.size === null || a.size === b.size) &&
    (a.sizeSystem === null ||
      b.sizeSystem === null ||
      a.sizeSystem === b.sizeSystem) &&
    (a.color === null || b.color === null || a.color === b.color) &&
    (a.fit === null || b.fit === null || a.fit === b.fit) &&
    (a.model === null || b.model === null || a.model === b.model);
  const isStrongKind = (kind: string) => kind === "asin" || kind === GTIN_KIND;

  for (const { line, source, name, entry } of prepared) {
    const guard = facts.get(entry);
    if (
      !guard ||
      guard.exact.length > 0 ||
      guard.review.length > 0 ||
      entry.identifiers.some(
        (request) =>
          (guard.owners.get(externalIdKey(request))?.length ?? 0) > 0,
      )
    )
      continue;

    const identifiers = [
      ...lineIdentifiers(line).map(({ kind, externalId }) => ({
        source,
        kind,
        externalId,
      })),
      ...(line.sku && normalizeGtin(line.sku.trim())
        ? [
            {
              source: GTIN_SOURCE,
              kind: GTIN_KIND as typeof GTIN_KIND,
              externalId: normalizeGtin(line.sku.trim())!,
            },
          ]
        : []),
    ];
    const keys = identifiers.map(externalIdKey);
    const strongKeys = new Set(
      identifiers
        .filter((identifier) => isStrongKind(identifier.kind))
        .map(externalIdKey),
    );
    const seller = await sellerFor(source);
    const { brandId: lineBrandId, ...identityFields } = orderLineProductFields(
      line,
      await extractOrderLineStructuredIdentity(tx, line, seller),
    );
    const lineVariants: CreatedProductRecord["variants"] = {
      size: identityFields.size ?? null,
      sizeSystem: identityFields.sizeSystem ?? null,
      color: identityFields.color ?? null,
      fit: identityFields.fit ?? null,
      model: identityFields.model ?? null,
    };

    const matchedRecords = new Map<ProductId, CreatedProductRecord>();
    for (const key of keys) {
      const record = createdByIdentity.get(key);
      if (record) matchedRecords.set(record.id, record);
    }
    if (matchedRecords.size > 1) continue;
    if (matchedRecords.size === 1) {
      const [earlier] = matchedRecords.values();
      const sharesStrongKey = [...strongKeys].some((key) =>
        earlier!.strongKeys.has(key),
      );
      if (
        variantsCompatible(earlier!.variants, lineVariants) &&
        (sharesStrongKey || earlier!.nameLower === name.toLowerCase())
      ) {
        // Accumulate newly observed variant facets onto the reused Product so a
        // subsequent conflicting variant (e.g. unsized -> S -> L) is caught.
        earlier!.variants.size ??= lineVariants.size;
        earlier!.variants.sizeSystem ??= lineVariants.sizeSystem;
        earlier!.variants.color ??= lineVariants.color;
        earlier!.variants.fit ??= lineVariants.fit;
        earlier!.variants.model ??= lineVariants.model;
        for (const key of keys) createdByIdentity.set(key, earlier!);
        for (const key of strongKeys) earlier!.strongKeys.add(key);
        created.set(line.lineIndex, earlier!.id);
      }
      continue;
    }
    // Two distinct items of one order never take one name.
    if (createdNames.has(name.toLowerCase())) continue;

    const seenSlots = new Set<string>();
    const externalIds = identifiers.map((identifier) => {
      const slot = `${identifier.source}/${identifier.kind}`;
      const isPrimary = !seenSlots.has(slot);
      seenSlots.add(slot);
      return { ...identifier, isPrimary, url: line.productUrl };
    });
    let productId: ProductId | null;
    try {
      productId = await withTransaction(tx, async (savepoint) => {
        // A peer that already is this Product keeps the new one unbranded.
        const brand = lineBrandId
          ? await writableBrand(
              savepoint,
              { name, size: identityFields.size },
              lineBrandId,
            )
          : null;
        const product = await createProvenProduct(
          savepoint,
          {
            name,
            brandId: brand,
            acquisitionOrigin: "purchased",
            externalIds,
            ...identityFields,
          },
          {
            kind: "order",
            entry,
            facts: guard,
            pending: [],
            distinctFrom: [],
          },
          input.actor,
        );
        return product.id;
      });
    } catch (error) {
      if (!isIdentityRace(error)) throw error;
      // Another writer may have created this item meanwhile: bind its winner.
      productId =
        (
          await provenOrderLineProducts(
            tx,
            [{ lineIndex: line.lineIndex, line }],
            seller,
          )
        ).get(line.lineIndex) ?? null;
      if (!productId) continue;
    }
    created.set(line.lineIndex, productId);
    const record: CreatedProductRecord = {
      id: productId,
      nameLower: name.toLowerCase(),
      strongKeys,
      variants: lineVariants,
    };
    createdNames.add(record.nameLower);
    for (const key of keys) createdByIdentity.set(key, record);
  }
  return created;
}
