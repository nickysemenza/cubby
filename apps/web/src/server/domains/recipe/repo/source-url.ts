import {
  parseEntityId,
  parseShortcodeFor,
  type RecipeId,
  type RecipeShortcode,
} from "@cubby/schemas/identifiers";
import { recipeSourceValues } from "@cubby/schemas/recipe-shared";
import { and, asc, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { recipe } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import type { RecipeMetaColumns } from "~/server/domains/recipe/repo/meta";
import { displayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";

const recipeSourceType = z.enum(recipeSourceValues);
const websiteSource = sqlEnumConstant(
  recipeSourceType,
  recipeSourceType.enum.Website,
);
const bookSource = sqlEnumConstant(
  recipeSourceType,
  recipeSourceType.enum.Book,
);

const RECIPE_TRACKING_PARAM =
  /^(?:utm_[a-z0-9_]+|fbclid|gclid|msclkid|mc_cid|mc_eid|ref|smid|print)$/iu;

const PAGE_SIZE = 100;

/**
 * Canonical comparison key for a recipe URL: lowercase host without `www.`,
 * path without trailing slashes, non-tracking query parameters sorted, and no
 * fragment. Preserves meaningful query parameters such as `?id=42`.
 */
export function normalizeRecipeSourceUrl(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase().replace(/^www\./u, "");
    if (!host) return null;
    const path = url.pathname.replace(/\/+$/u, "");
    const kept = [...url.searchParams.entries()]
      .filter(([key]) => !RECIPE_TRACKING_PARAM.test(key))
      .sort(([aKey, aVal], [bKey, bVal]) =>
        aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey),
      );
    const search = kept.length
      ? "?" + new URLSearchParams(kept).toString()
      : "";
    return `${host}${path}${search}`;
  } catch {
    return null;
  }
}

const escapeLike = (value: string) => value.replaceAll(/[\\%_]/gu, "\\$&");

export const recipeHasDisplayableImageSql = (
  recipeId: ReturnType<typeof sql.raw>,
) =>
  sql`EXISTS (
    SELECT 1 FROM "EntityAttachment" rimg_att
    JOIN "Image" rimg_img
      ON rimg_img."id" = rimg_att."imageId" AND ${notDeleted("rimg_img")}
    WHERE rimg_att."entityId" = ${recipeId}
      AND rimg_att."entityKind" = ${"recipe"}
      AND ${notDeleted("rimg_att")}
      AND ${displayableImageSql("rimg_img")}
  )`;

type MatchedRecipe = {
  id: RecipeId;
  shortcode: RecipeShortcode;
  title: string;
  hasCover: boolean;
};

export type RecipeUrlMatchResult =
  | { kind: "none" }
  | { kind: "matched"; recipe: MatchedRecipe }
  | { kind: "ambiguous"; count: number };

/**
 * Match live Website Recipes (excluding cookbook-linked rows) against one or
 * more candidate URLs using `normalizeRecipeSourceUrl`. Pages by immutable
 * primary-key `id` until exhausted or two distinct live recipes match, so
 * large query-param collections never truncate or skip rows across boundaries.
 */
export async function findLiveRecipesBySourceUrls(
  db: Database,
  urls: readonly (string | null | undefined)[],
): Promise<RecipeUrlMatchResult> {
  const keys = new Set<string>();
  const prefixes = new Set<string>();
  for (const raw of urls) {
    const normalized = normalizeRecipeSourceUrl(raw);
    if (!normalized) continue;
    keys.add(normalized);
    const qMark = normalized.indexOf("?");
    const hostPath = qMark >= 0 ? normalized.slice(0, qMark) : normalized;
    if (hostPath) prefixes.add(hostPath);
  }
  if (!keys.size || !prefixes.size) return { kind: "none" };

  const filters = [...prefixes].map(
    (prefix) =>
      sql`lower(${recipe.sourceUrl}) LIKE ${`%${escapeLike(prefix.toLowerCase())}%`} ESCAPE '\\'`,
  );

  const matches: MatchedRecipe[] = [];
  let lastId: string | null = null;

  for (;;) {
    const batch = await repositoryQueries(db)
      .select({
        id: recipe.id,
        shortcode: recipe.shortcode,
        name: recipe.name,
        sourceUrl: recipe.sourceUrl,
        hasCover: recipeHasDisplayableImageSql(sql.raw('"Recipe"."id"')),
      })
      .from(recipe)
      .where(
        and(
          isNull(recipe.deletedAt),
          sql`${recipe.sourceType} = ${websiteSource}`,
          isNull(recipe.cookbookId),
          isNotNull(recipe.sourceUrl),
          or(...filters),
          ...(lastId ? [gt(recipe.id, lastId as never)] : []),
        ),
      )
      .orderBy(asc(recipe.id))
      .limit(PAGE_SIZE);

    if (!batch.length) break;

    for (const row of batch) {
      const key = normalizeRecipeSourceUrl(row.sourceUrl);
      if (key === null || !keys.has(key)) continue;
      matches.push({
        id: parseEntityId("recipe", row.id),
        shortcode: parseShortcodeFor("recipe", row.shortcode),
        title: row.name,
        hasCover: !!row.hasCover,
      });
      if (matches.length >= 2) {
        return { kind: "ambiguous", count: matches.length };
      }
    }

    if (batch.length < PAGE_SIZE) break;
    lastId = batch[batch.length - 1]!.id;
  }

  return matches.length === 1
    ? { kind: "matched", recipe: matches[0]! }
    : { kind: "none" };
}

/**
 * Look up a single live non-deleted, non-book Recipe by shortcode (excluding
 * both cookbook-linked rows and legacy Book recipes without a cookbookId).
 */
export async function findLiveRecipeByShortcode(
  db: Database,
  shortcode: string,
): Promise<(MatchedRecipe & { metaColumns: RecipeMetaColumns }) | null> {
  const [row] = await repositoryQueries(db)
    .select({
      id: recipe.id,
      shortcode: recipe.shortcode,
      name: recipe.name,
      activeMinutes: recipe.activeMinutes,
      totalMinutes: recipe.totalMinutes,
      meta: recipe.meta,
      hasCover: recipeHasDisplayableImageSql(sql.raw('"Recipe"."id"')),
    })
    .from(recipe)
    .where(
      and(
        eq(recipe.shortcode, shortcode),
        isNull(recipe.deletedAt),
        isNull(recipe.cookbookId),
        sql`${recipe.sourceType} IS DISTINCT FROM ${bookSource}`,
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    id: parseEntityId("recipe", row.id),
    shortcode: parseShortcodeFor("recipe", row.shortcode),
    title: row.name,
    hasCover: !!row.hasCover,
    metaColumns: {
      activeMinutes: row.activeMinutes,
      totalMinutes: row.totalMinutes,
      meta: row.meta,
    },
  };
}
