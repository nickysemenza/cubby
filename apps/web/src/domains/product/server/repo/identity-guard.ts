import type { ProductId } from "@cubby/schemas/identifiers";
import { and, sql } from "drizzle-orm";

import {
  externalIdKey,
  findProductsByExternalIds,
  type ExternalIdPair,
  type ProductHit,
} from "~/domains/product/server/repo/find-by-external-ids";
import {
  isSeparatePackage,
  isSeparatePhotoVariant,
  normalizeTitle,
  titleNamesBrand,
  type PackageFields,
  type PhotoVariantFields,
} from "~/domains/product/server/repo/separate-package";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  productBrandNameSql,
  productBrandCodeSql,
} from "~/server/db/computed/product-brand-sql";
import { hasTextSql } from "~/server/db/computed/text-whitespace";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam, uuidArrayParam } from "~/server/db/helpers/query";
import { product, productCategory } from "~/server/db/schema";
import { resolveNames } from "~/server/entity-kernel/resolve";
import { createAppError } from "~/server/errors/app-error";
import { hierarchyDescendantsSql } from "~/server/generic/list/repo/hierarchy";

/** Batched name/alias candidates with exact and lexical results kept separate. */
async function readProductNameMatches(
  db: Database | DrizzleTransaction,
  names: readonly string[],
  includeLexical: boolean,
) {
  const queried = [...new Set(names)].filter((name) => name.trim());
  const matches = queried.length
    ? await resolveNames(
        db,
        "product",
        queried.map((name) => ({ name })),
        { create: false },
      )
    : [];
  const idsByName = new Map(
    queried.map((name, index) => {
      const match = matches[index];
      return [
        name,
        {
          exact: Boolean(match?.row),
          ids: [
            ...(match?.row ? [match.row.id] : []),
            ...(match?.row || includeLexical
              ? (match?.candidates.map(({ id }) => id) ?? [])
              : []),
          ],
        },
      ];
    }),
  );
  const ids = [...new Set([...idsByName.values()].flatMap(({ ids }) => ids))];
  const rows = ids.length
    ? await unwrapDb(db)
        .select({
          id: product.id,
          shortcode: product.shortcode,
          name: product.name,
          brandCode: productBrandCodeSql(product.brandId),
          brandName: productBrandNameSql(product.brandId),
          model: product.model,
        })
        .from(product)
        .where(
          and(
            notDeleted(product),
            sql`${product.id} = ANY(${uuidArrayParam(ids)})`,
          ),
        )
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  return new Map(
    names.map((name) => {
      const match = idsByName.get(name);
      const candidates = (match?.ids ?? []).flatMap((id) => {
        const row = byId.get(id);
        return row ? [row] : [];
      });
      return [name, { candidates, exact: match?.exact ? candidates : [] }];
    }),
  );
}

export const findProductNameCandidatesByName = (
  db: Database | DrizzleTransaction,
  names: readonly string[],
) => readProductNameMatches(db, names, true);

/** Live exact name or alias matches, keyed by each supplied name. */
export const findExactProductNameMatchesByName = async (
  db: Database | DrizzleTransaction,
  names: readonly string[],
) =>
  new Map(
    [...(await readProductNameMatches(db, names, false))].map(
      ([name, { exact }]) => [name, exact],
    ),
  );

/**
 * Live lexical review fence, one candidate list per entry in order. Photo
 * approval can use structured distinctions in addition to package quantities.
 */
export async function findProductIdentityReviewCandidates(
  db: Database | DrizzleTransaction,
  entries: readonly (PackageFields & PhotoVariantFields)[],
  kind?: "photo",
) {
  const titles = [...new Set(entries.map(({ name }) => normalizeTitle(name)))];
  const brandToken = sql<string>`trim(regexp_replace(lower(${productBrandNameSql(product.brandId)}), '[^a-z0-9]+', ' ', 'g'))`;
  const rows = titles.length
    ? await unwrapDb(db)
        .select({
          id: product.id,
          shortcode: product.shortcode,
          name: product.name,
          brandCode: productBrandCodeSql(product.brandId),
          brandName: productBrandNameSql(product.brandId),
          model: product.model,
          aliases: product.aliases,
          size: product.size,
          ...(kind === "photo"
            ? {
                sizeSystem: product.sizeSystem,
                color: product.color,
                categoryId: product.categoryId,
              }
            : {}),
        })
        .from(product)
        .where(
          and(
            notDeleted(product),
            hasTextSql(productBrandNameSql(product.brandId)),
            sql`EXISTS (SELECT 1 FROM unnest(${textArrayParam(titles)}) AS review_title(title)
              WHERE strpos(' ' || review_title.title || ' ', ' ' || ${brandToken} || ' ') > 0)`,
          ),
        )
    : [];
  const candidatesFor = async (entry: PackageFields & PhotoVariantFields) => {
    const { name } = entry;
    const similar = rows.filter((row) => {
      if (!titleNamesBrand(name, row.brandName)) return false;
      const brand = new Set(normalizeTitle(row.brandName ?? "").split(" "));
      const words = (value: string) =>
        new Set(
          normalizeTitle(value)
            .split(" ")
            .filter(
              (word) =>
                word.length > 2 &&
                !brand.has(word) &&
                !["with", "the", "for", "size", "style"].includes(word),
            ),
        );
      const wanted = words(name);
      const resembles = [row.name, ...row.aliases].some((value) => {
        const candidate = words(value);
        const shared = [...candidate].filter((word) => wanted.has(word)).length;
        return (
          shared >= 2 && shared / Math.min(candidate.size, wanted.size) >= 0.6
        );
      });
      return (
        resembles &&
        !isSeparatePackage(entry, row) &&
        (kind !== "photo" || !isSeparatePhotoVariant(entry, row))
      );
    });
    const otherCategories =
      kind === "photo" && entry.categoryId
        ? await findSeparateCategories(
            db,
            entry.categoryId,
            similar.flatMap(({ categoryId }) =>
              categoryId ? [categoryId] : [],
            ),
          )
        : new Set<string>();
    return similar
      .filter(
        ({ categoryId }) => !categoryId || !otherCategories.has(categoryId),
      )
      .map(({ id, shortcode, name, brandCode, brandName, model }) => ({
        id,
        shortcode,
        name,
        brandCode,
        brandName,
        model,
      }));
  };
  return Promise.all(entries.map(candidatesFor));
}

/** A category and its descendants can describe the same item at different depths. */
async function findSeparateCategories(
  db: Database | DrizzleTransaction,
  categoryId: string,
  candidates: readonly string[],
): Promise<Set<string>> {
  const otherIds = [...new Set(candidates)].filter((id) => id !== categoryId);
  if (!otherIds.length) return new Set();
  const main = sql`(SELECT id FROM "ProductCategory" c WHERE c.id = ${categoryId}::uuid AND ${notDeleted("c")})`;
  const rows = await unwrapDb(db)
    .select({ id: productCategory.id })
    .from(productCategory)
    .where(
      and(
        notDeleted(productCategory),
        sql`EXISTS ${main}`,
        sql`${productCategory.id} = ANY(${uuidArrayParam(otherIds)})`,
        sql`${productCategory.id} NOT IN ${hierarchyDescendantsSql("productCategory", main)}`,
        sql`${categoryId}::uuid NOT IN ${hierarchyDescendantsSql("productCategory", sql`(SELECT ${productCategory.id})`)}`,
      ),
    );
  return new Set(rows.map(({ id }) => id));
}

export class PhotoProductIdentityConflict extends Error {
  constructor(readonly existingProductIds: string[]) {
    super(`Photo Product identity matches ${existingProductIds.join(", ")}.`);
  }
}

export async function assertPhotoIdentifierOwnership(
  tx: DrizzleTransaction,
  identifiers: readonly ExternalIdPair[],
  selectedId: string,
) {
  const owners = await findProductsByExternalIds(tx, identifiers);
  const conflicts = [
    ...new Set(
      [...owners.values()].flatMap((rows) =>
        rows.filter((row) => row.id !== selectedId).map((row) => row.shortcode),
      ),
    ),
  ];
  if (conflicts.length) throw new PhotoProductIdentityConflict(conflicts);
}

export type IdentityGuardFacts = {
  owners: Awaited<ReturnType<typeof findProductsByExternalIds>>;
  exact: ProductHit[];
  review: ProductHit[];
};
export type ProductCreationEntry = PackageFields &
  PhotoVariantFields & {
    identifiers: readonly ExternalIdPair[];
  };
export type PendingOwner = { request: ExternalIdPair; shortcode: string };

/** Batch the identity guard reads for created lines. */
export async function loadProductCreationFacts<T extends ProductCreationEntry>(
  tx: DrizzleTransaction,
  entries: readonly T[],
  kind?: "photo",
): Promise<Map<T, IdentityGuardFacts>> {
  if (!entries.length) return new Map();
  const owners = await findProductsByExternalIds(
    tx,
    entries.flatMap((entry) => entry.identifiers),
  );
  const titles = entries.map((entry) => entry.name);
  const exact = await findExactProductNameMatchesByName(tx, titles);
  const review = await findProductIdentityReviewCandidates(tx, entries, kind);
  return new Map(
    entries.map((entry, index) => [
      entry,
      {
        owners,
        exact: exact.get(entry.name) ?? [],
        review: review[index] ?? [],
      },
    ]),
  );
}

export type ObservedProductCreationProof =
  | { kind: "vision" }
  | { kind: "photo"; vetoedProductIds?: readonly ProductId[] };

export async function assertObservedProductCreationProof(
  tx: DrizzleTransaction,
  entry: ProductCreationEntry,
  proof: ObservedProductCreationProof,
) {
  const photo = proof.kind === "photo";
  const facts = await loadProductCreationFacts(
    tx,
    [entry],
    photo ? "photo" : undefined,
  );
  assertProductCreationProof(
    entry,
    facts.get(entry)!,
    photo
      ? (proof.vetoedProductIds ?? []).map((productId) => ({ productId }))
      : [],
    [],
    proof.kind,
  );
}

/**
 * A created Product must not fork an Exact identity match (terminology). An
 * identifier another Product owns always refuses; exact names and strong live
 * brand/item candidates require a sourced Distinct-from decision. A distinct Product still
 * cannot take the identical name, which the (name, brandName) index holds.
 * `pending` holds identifiers this commit learned but has not written yet.
 */
export function assertProductCreationProof(
  entry: { name: string; identifiers: readonly ExternalIdPair[] },
  facts: IdentityGuardFacts,
  distinctFrom: readonly { productId: string }[],
  pending: readonly PendingOwner[] = [],
  kind: "order" | "photo" | "vision" = "order",
) {
  for (const request of entry.identifiers) {
    const owner =
      facts.owners.get(externalIdKey(request))?.[0] ??
      pending.find(
        (held) =>
          held.request.source === request.source &&
          held.request.externalId === request.externalId &&
          (request.kind === undefined || request.kind === held.request.kind),
      );
    if (owner) {
      if (kind === "photo")
        throw new PhotoProductIdentityConflict([owner.shortcode]);
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Line "${entry.name}" carries ${request.kind} ${request.externalId}, which ${owner.shortcode} already owns; resolve the line to ${owner.shortcode} or merge instead of creating another Product.`,
      );
    }
  }
  const cleared = new Set(distinctFrom.map(({ productId }) => productId));
  for (const match of new Map(
    [...facts.exact, ...facts.review].map((row) => [row.id, row]),
  ).values()) {
    if (!cleared.has(match.id)) {
      if (kind === "photo")
        throw new PhotoProductIdentityConflict([
          ...new Set(
            [...facts.exact, ...facts.review]
              .filter((row) => !cleared.has(row.id))
              .map((row) => row.shortcode),
          ),
        ]);
      if (kind === "vision")
        throw createAppError(
          "DUPLICATE_RECORD",
          `“${entry.name}” matches an existing Product ${match.shortcode}; select the intended Product.`,
        );
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Line "${entry.name}" matches or resembles ${match.shortcode} ("${match.name}"); resolve the line to ${match.shortcode}, or mark it distinctFrom ${match.shortcode} with a Source showing the difference.`,
      );
    }
    if (match.name === entry.name && match.brandName === null)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `A distinct Product cannot take the identical name of ${match.shortcode} ("${match.name}"); give ${match.shortcode} its brandName or a distinguishing name first.`,
      );
  }
}
