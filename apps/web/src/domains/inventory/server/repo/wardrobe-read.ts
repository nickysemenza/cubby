import type { ProductColorFact } from "@cubby/schemas/color";
import type { ActorContext } from "@cubby/schemas/context";
import {
  parseShortcodeFor,
  type LedgerPartyShortcode,
  type ProductId,
} from "@cubby/schemas/identifiers";
import { familySwatch } from "@cubby/schemas/product-color";
import type * as wardrobe from "@cubby/schemas/wardrobe";
import { and, asc, desc, eq, gte, gt, inArray, lte, sql } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import type { z } from "zod";

import {
  mainColorName,
  resolveProductColor,
  type ProductColorInputs,
} from "~/domains/color/server/policy/resolve-color";
import { loadColorBook } from "~/domains/color/server/repo/color";
import {
  loadNoColor,
  productColorColumns,
} from "~/domains/color/server/repo/color-inputs";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { categoryFeatureSql } from "~/domains/product-category/server/repo/category-feature";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityLink,
  image,
  inventoryEntry,
  inventorySet,
  inventoryStockCare,
  ledgerParty,
  location,
  product,
  productFit,
  productUse,
  vendor,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";

import { loadEffectiveInventoryOwnership } from "./ownership";

export const wardrobeConflict = (message: string) =>
  createAppError("CONSTRAINT_VIOLATION", message);

async function memberScope(db: Database, actor: ActorContext) {
  const viewer = await currentMemberLedgerParty(db, actor);
  const rows = await unwrapDb(db)
    .select({ id: ledgerParty.shortcode, name: ledgerParty.name })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.kind, "member"), notDeleted(ledgerParty)))
    .orderBy(asc(ledgerParty.name), asc(ledgerParty.id));
  return {
    members: rows.map(({ id, name }) => ({
      id: parseShortcodeFor("ledgerParty", id),
      name,
    })),
    viewerMemberId: viewer?.shortcode ?? null,
  };
}

export async function requireWardrobeMember(
  tx: DrizzleTransaction,
  actor: ActorContext,
) {
  const [member] = await tx
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
    })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.userId, actor.userId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .for("share");
  if (!member)
    throw wardrobeConflict(
      "Link your login to a household member to use Wardrobe.",
    );
  return {
    ...member,
    shortcode: parseShortcodeFor("ledgerParty", member.shortcode),
  };
}

const garmentFields = {
  id: product.id,
  productCode: product.shortcode,
  name: product.name,
  vendorCode: vendor.shortcode,
  brand: vendor.name,
  garmentType: product.garmentType,
  ...productColorColumns,
  cut: product.fit,
  size: product.size,
};

export async function readOwnedWardrobeStock(
  db: Database | DrizzleTransaction,
  members: readonly LedgerPartyShortcode[],
  options: { productIds?: ProductId[]; productCodes?: string[] } = {},
) {
  if (
    members.length === 0 ||
    options.productIds?.length === 0 ||
    options.productCodes?.length === 0
  )
    return [];
  const entries = await unwrapDb(db)
    .select({
      ...garmentFields,
      productId: product.id,
      id: inventoryEntry.id,
      amount: inventoryEntry.amountValue,
      unit: inventoryEntry.amountUnit,
      ownershipMode: inventoryEntry.ownershipMode,
      ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
    })
    .from(inventoryEntry)
    .innerJoin(
      product,
      and(eq(product.id, inventoryEntry.productId), notDeleted(product)),
    )
    .innerJoin(
      location,
      and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
    )
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .where(
      and(
        notDeleted(inventoryEntry),
        eq(inventoryEntry.placement, "stock"),
        gt(inventoryEntry.amountValue, 0),
        categoryFeatureSql(sql`${product.categoryId}`, "apparel"),
        options.productIds
          ? inArray(product.id, options.productIds)
          : undefined,
        options.productCodes
          ? inArray(product.shortcode, options.productCodes)
          : undefined,
      ),
    )
    .orderBy(asc(product.shortcode), asc(inventoryEntry.id));
  const owners = await loadEffectiveInventoryOwnership(db, entries);
  return entries.flatMap((entry) => {
    const owner = owners.get(entry.id)?.effectiveOwner?.id;
    return owner && members.includes(owner) ? [{ ...entry, owner }] : [];
  });
}

export async function readAvailableWardrobeStock(
  db: Database | DrizzleTransaction,
  members: readonly LedgerPartyShortcode[],
  options: { productIds?: ProductId[]; productCodes?: string[] } = {},
) {
  const stock = await readOwnedWardrobeStock(db, members, options);
  if (!stock.length) return stock;
  const care = await unwrapDb(db)
    .select({
      id: inventoryStockCare.inventoryEntryId,
      groups: inventoryStockCare.groups,
    })
    .from(inventoryStockCare)
    .where(
      inArray(
        inventoryStockCare.inventoryEntryId,
        stock.map(({ id }) => id),
      ),
    );
  const groupsByEntry = new Map(care.map(({ id, groups }) => [id, groups]));

  return stock.filter((row) => {
    const reserved = (groupsByEntry.get(row.id) ?? []).reduce(
      (quantity, group) =>
        group.tags.some((tag) =>
          ["needs tailoring", "to discard"].includes(tag.trim().toLowerCase()),
        )
          ? quantity + group.quantity
          : quantity,
      0,
    );
    return row.amount > reserved;
  });
}

/** How a piece's color reads to a stylist: its own name and what that is. */
function colorWords({ name, families }: ProductColorFact, own: boolean) {
  const listed = families.join(" and ");
  if (!listed) return name;
  if (own || !name) return listed;
  return families.every((family) =>
    name.toLowerCase().includes(family.toLowerCase()),
  )
    ? name
    : `${name} (${listed})`;
}

/** Each piece's resolved main family, and its color in words. */
export async function readWardrobeColors(
  db: Database,
  rows: readonly (ProductColorInputs & { productId: ProductId })[],
) {
  const [book, noColor] = await Promise.all([
    loadColorBook(db),
    loadNoColor(db, [
      ...new Set(
        rows.flatMap((row) => (row.colorFamily ? [] : [row.productId])),
      ),
    ]),
  ]);
  return new Map(
    rows.map((row) => {
      const held = noColor.get(row.productId);
      const fact = resolveProductColor(book, { ...row, ...held });
      return [
        row.productId,
        {
          family: fact.families[0] ?? null,
          words: held?.noColor
            ? fact.families.join(" and ") || null
            : colorWords(
                held?.noSecondColor
                  ? { ...fact, name: mainColorName(book, row) }
                  : fact,
                row.colorFamily !== null,
              ),
        },
      ] as const;
    }),
  );
}

function fitQuery(
  db: Database,
  memberId?: LedgerPartyShortcode,
  productId?: string,
) {
  return unwrapDb(db)
    .select({
      ...garmentFields,
      memberCode: ledgerParty.shortcode,
      memberName: ledgerParty.name,
      authorUserId: productFit.authorUserId,
      verdict: productFit.verdict,
      updatedAt: productFit.updatedAt,
    })
    .from(productFit)
    .innerJoin(
      product,
      and(eq(product.id, productFit.productId), notDeleted(product)),
    )
    .innerJoin(
      ledgerParty,
      and(eq(ledgerParty.id, productFit.memberId), notDeleted(ledgerParty)),
    )
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .where(
      and(
        notDeleted(productFit),
        memberId ? eq(ledgerParty.shortcode, memberId) : undefined,
        productId ? eq(product.shortcode, productId) : undefined,
      ),
    )
    .orderBy(
      asc(vendor.name),
      asc(product.garmentType),
      asc(product.fit),
      asc(product.size),
      asc(product.shortcode),
      asc(ledgerParty.shortcode),
    );
}

export function publicWardrobeFit(row: {
  productCode: string;
  memberCode: string;
  memberName: string;
  verdict: wardrobe.ProductFitVerdict;
  updatedAt: Date;
  canEdit: boolean;
}) {
  return {
    productId: parseShortcodeFor("product", row.productCode),
    memberId: parseShortcodeFor("ledgerParty", row.memberCode),
    memberName: row.memberName,
    verdict: row.verdict,
    updatedAt: row.updatedAt,
    canEdit: row.canEdit,
  };
}

export async function readWardrobeFits(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof wardrobe.wardrobeFitsInput>,
) {
  const scope = await memberScope(db, actor);
  const fits = await fitQuery(db, input.memberId, input.productId);
  return {
    ...scope,
    fits: fits.map((row) =>
      publicWardrobeFit({
        ...row,
        canEdit:
          row.authorUserId === actor.userId &&
          row.memberCode === scope.viewerMemberId,
      }),
    ),
  };
}

export async function readWardrobeFitComparison(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof wardrobe.wardrobeFitComparisonInput>,
) {
  const member =
    input.memberId ?? (await currentMemberLedgerParty(db, actor))?.shortcode;
  const result: z.output<typeof wardrobe.wardrobeFitComparisonOut> = {
    confirmed: [],
    altered: [],
    otherJudgments: [],
    unconfirmed: [],
  };
  if (!member) return result;
  const [fits, stock, candidate] = await Promise.all([
    fitQuery(db, member),
    readOwnedWardrobeStock(db, [member]),
    input.productId
      ? unwrapDb(db)
          .select(garmentFields)
          .from(product)
          .leftJoin(
            vendor,
            and(eq(vendor.id, product.brandId), notDeleted(vendor)),
          )
          .where(
            and(eq(product.shortcode, input.productId), notDeleted(product)),
          )
          .then(([row]) => row)
      : undefined,
  ]);
  const vendorFilter = input.vendorId ?? candidate?.vendorCode;
  const garmentFilter = input.garmentType ?? candidate?.garmentType;
  const cutFilter = input.cut ?? candidate?.cut;
  const sizePreference = input.size ?? candidate?.size;
  const judgedProducts = new Set(fits.map(({ id }) => id));
  const candidates = [
    ...fits,
    ...new Map(
      stock
        .filter((row) => !judgedProducts.has(row.productId))
        .map((row) => [row.productId, { ...row, verdict: null }]),
    ).values(),
  ];
  candidates
    .filter(
      (row) =>
        (!vendorFilter || row.vendorCode === vendorFilter) &&
        (!garmentFilter || row.garmentType === garmentFilter),
    )
    .sort(
      (a, b) =>
        Number(b.cut === cutFilter) - Number(a.cut === cutFilter) ||
        Number(b.size === sizePreference) - Number(a.size === sizePreference) ||
        (a.brand ?? "").localeCompare(b.brand ?? "") ||
        (a.garmentType ?? "").localeCompare(b.garmentType ?? "") ||
        (a.cut ?? "").localeCompare(b.cut ?? "") ||
        (a.size ?? "").localeCompare(b.size ?? "", undefined, {
          numeric: true,
        }) ||
        a.name.localeCompare(b.name),
    )
    .forEach((row) => {
      const bucket =
        row.verdict === "fits"
          ? result.confirmed
          : row.verdict === "afterAlterations"
            ? result.altered
            : row.verdict
              ? result.otherJudgments
              : result.unconfirmed;
      bucket.push({
        productId: parseShortcodeFor("product", row.productCode),
        name: row.name,
        vendorId: row.vendorCode
          ? parseShortcodeFor("vendor", row.vendorCode)
          : null,
        brand: row.brand,
        garmentType: row.garmentType,
        cut: row.cut,
        size: row.size,
        verdict: row.verdict,
      });
    });
  return result;
}

export async function readWardrobeLooks(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof wardrobe.wardrobeLooksInput>,
  onlyId?: string,
) {
  const scope = await memberScope(db, actor);
  const rows = await unwrapDb(db)
    .select({
      id: inventorySet.id,
      shortcode: inventorySet.shortcode,
      name: inventorySet.name,
      authorUserId: inventorySet.authorUserId,
      updatedAt: inventorySet.updatedAt,
      memberCode: ledgerParty.shortcode,
      memberName: ledgerParty.name,
      imageCode: image.shortcode,
    })
    .from(inventorySet)
    .innerJoin(ledgerParty, eq(ledgerParty.id, inventorySet.authorMemberId))
    .leftJoin(
      image,
      and(
        eq(image.id, inventorySet.inspirationImageId),
        eq(image.status, "UPLOADED"),
        notDeleted(image),
      ),
    )
    .where(
      and(
        notDeleted(inventorySet),
        input.memberId ? eq(ledgerParty.shortcode, input.memberId) : undefined,
        onlyId ? eq(inventorySet.shortcode, onlyId) : undefined,
      ),
    )
    .orderBy(desc(inventorySet.updatedAt), asc(inventorySet.id));
  if (!rows.length) return { ...scope, looks: [] };
  const pieces = await unwrapDb(db)
    .select({
      setId: entityLink.fromEntityId,
      id: product.id,
      productCode: product.shortcode,
      name: product.name,
    })
    .from(entityLink)
    .innerJoin(product, eq(product.id, entityLink.toEntityId))
    .where(
      and(
        liveLinks("inventorySetProduct"),
        inArray(
          entityLink.fromEntityId,
          rows.map(({ id }) => id),
        ),
      ),
    )
    .orderBy(asc(entityLink.createdAt), asc(entityLink.id));
  const stock = await readAvailableWardrobeStock(
    db,
    rows.map(({ memberCode }) => parseShortcodeFor("ledgerParty", memberCode)),
    { productIds: [...new Set(pieces.map(({ id }) => id))] },
  );
  const available = new Set(
    stock.map(({ owner, productId }) => `${owner}/${productId}`),
  );
  const piecesBySet = groupBy(pieces, (piece) => piece.setId);
  return {
    ...scope,
    looks: rows.map((row) => ({
      id: parseShortcodeFor("inventorySet", row.shortcode),
      authorMemberId: parseShortcodeFor("ledgerParty", row.memberCode),
      authorName: row.memberName,
      canEdit:
        row.authorUserId === actor.userId &&
        row.memberCode === scope.viewerMemberId,
      name: row.name,
      inspirationImageId: row.imageCode
        ? parseShortcodeFor("image", row.imageCode)
        : null,
      updatedAt: row.updatedAt,
      pieces: (piecesBySet[row.id] ?? []).map((piece) => ({
        productId: parseShortcodeFor("product", piece.productCode),
        name: piece.name,
        available: available.has(`${row.memberCode}/${piece.id}`),
      })),
    })),
  };
}

export async function readWardrobeInsights(
  db: Database,
  actor: ActorContext,
  input: z.output<typeof wardrobe.wardrobeInsightsInput>,
) {
  const scope = await memberScope(db, actor);
  const member = input.memberId ?? scope.viewerMemberId;
  if (!member) return { ...scope, brands: [], colors: [], wear: [] };
  const [stock, use] = await Promise.all([
    readOwnedWardrobeStock(db, [member]),
    unwrapDb(db)
      .select({
        productId: product.shortcode,
        name: product.name,
        loggedDays: sql<number>`count(*)::int`,
      })
      .from(productUse)
      .innerJoin(
        product,
        and(eq(product.id, productUse.productId), notDeleted(product)),
      )
      .innerJoin(ledgerParty, eq(ledgerParty.id, productUse.memberId))
      .where(
        and(
          notDeleted(productUse),
          eq(ledgerParty.shortcode, member),
          input.startDate
            ? gte(productUse.localDate, input.startDate)
            : undefined,
          input.endDate ? lte(productUse.localDate, input.endDate) : undefined,
        ),
      )
      .groupBy(product.shortcode, product.name)
      .orderBy(desc(sql`count(*)`), asc(product.name), asc(product.shortcode)),
  ]);
  const colors = await readWardrobeColors(db, stock);
  const summarize = (
    select: (row: (typeof stock)[number]) => string,
    hexOf: (label: string) => string | null = () => null,
  ) =>
    Object.entries(groupBy(stock, select))
      .map(([label, rows]) => ({
        label,
        hex: hexOf(label),
        count: rows.reduce((sum, row) => sum + row.amount, 0),
        productIds: [
          ...new Set(
            rows.map(({ productCode }) =>
              parseShortcodeFor("product", productCode),
            ),
          ),
        ],
      }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  return {
    ...scope,
    brands: summarize((row) => row.brand ?? "Unknown brand"),
    colors: summarize((row) => {
      const color = colors.get(row.productId);
      return color?.family ?? color?.words ?? "Unknown color";
    }, familySwatch),
    wear: use.map((row) => ({
      ...row,
      productId: parseShortcodeFor("product", row.productId),
    })),
  };
}
