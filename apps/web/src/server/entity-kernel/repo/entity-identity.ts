/**
 * Durable identity reads over `Entity` (ADR 0006): what an old code means
 * after a merge or delete, and which codes were merged into a live entity.
 *
 * Reads follow a merge redirect to the canonical entity. Mutations never do —
 * `describeUnresolvableCode` only explains why a code cannot be written
 * through, so a caller holding a merged-away code learns the survivor's code
 * instead of silently writing to it.
 */

import {
  type ShortcodeEntity,
  entityMembership,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import { ENTITY_LABEL } from "@cubby/schemas/identifiers";
import { parseShortcode } from "@cubby/shared";
import { eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { householdLocalDate } from "~/lib/household-date";
import { type Database } from "~/server/db/database";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { entityIdentity } from "~/server/db/retained-tables";
import { syncWorkItemsForEntities } from "~/server/kernel/work-item-projection";

export type EntityIdentityResolution =
  | { state: "live"; kind: ShortcodeEntity; id: string; shortcode: string }
  | {
      state: "redirected";
      kind: ShortcodeEntity;
      requested: string;
      /** The survivor; `canonicalDeletedAt` is set when it was deleted later. */
      canonicalId: string;
      canonicalShortcode: string;
      canonicalDeletedAt: Date | null;
    }
  | {
      state: "deleted";
      kind: ShortcodeEntity;
      id: string;
      shortcode: string;
      deletedAt: Date;
    }
  | { state: "missing" };

const shortcodeEntitySet = entityMembership(shortcodeEntities);

export const isShortcodeEntity = (entity: string): entity is ShortcodeEntity =>
  shortcodeEntitySet.has(entity);

const canonical = alias(entityIdentity, "canonical");

const identityRow = (db: Database | DrizzleTransaction) =>
  unwrapDb(db)
    .select({
      id: entityIdentity.id,
      kind: entityIdentity.kind,
      shortcode: entityIdentity.shortcode,
      deletedAt: entityIdentity.deletedAt,
      canonicalId: canonical.id,
      canonicalShortcode: canonical.shortcode,
      canonicalDeletedAt: canonical.deletedAt,
    })
    .from(entityIdentity)
    .leftJoin(canonical, eq(canonical.id, entityIdentity.mergedIntoId));

type IdentityRow = Awaited<ReturnType<typeof identityRow>>[number];

export type EntityIdentityByIdResolution =
  | Exclude<EntityIdentityResolution, { state: "redirected" }>
  | (Omit<
      Extract<EntityIdentityResolution, { state: "redirected" }>,
      "requested"
    > & {
      requested: string | null;
    });

function identityResolutionById(
  row: IdentityRow | undefined,
): EntityIdentityByIdResolution {
  if (!row) return { state: "missing" as const };
  const kind = row.kind;
  if (row.canonicalId !== null && row.canonicalShortcode !== null) {
    return {
      state: "redirected" as const,
      kind,
      requested: row.shortcode,
      canonicalId: row.canonicalId,
      canonicalShortcode: row.canonicalShortcode,
      canonicalDeletedAt: row.canonicalDeletedAt,
    };
  }
  if (row.shortcode === null) return { state: "missing" as const };
  if (row.deletedAt !== null) {
    return {
      state: "deleted" as const,
      kind,
      id: row.id,
      shortcode: row.shortcode,
      deletedAt: row.deletedAt,
    };
  }
  return {
    state: "live" as const,
    kind,
    id: row.id,
    shortcode: row.shortcode,
  };
}

/** Resolve a public code through `Entity`, following at most one redirect. */
export async function resolveEntityIdentity(
  db: Database | DrizzleTransaction,
  code: string,
): Promise<EntityIdentityResolution> {
  const parsed = parseShortcode(code);
  if (!parsed) return { state: "missing" };
  const [row] = await identityRow(db)
    .where(eq(entityIdentity.shortcode, parsed.shortcode))
    .limit(1);
  if (!row || row.shortcode === null) return { state: "missing" };
  const resolved = identityResolutionById(row);
  return resolved.state === "redirected"
    ? { ...resolved, requested: row.shortcode }
    : resolved;
}

/** Resolve an identity id through `Entity`, following redirects even when the absorbed row has no shortcode. */
export async function resolveEntityIdentityById(
  db: Database | DrizzleTransaction,
  id: string,
): Promise<EntityIdentityByIdResolution> {
  const [row] = await identityRow(db).where(eq(entityIdentity.id, id)).limit(1);
  return identityResolutionById(row);
}

/**
 * Each identity's own code (kept even after a hard delete removed its
 * payload) and, when it was merged away, its survivor's code.
 */
export async function identityShortcodes(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<
  Map<
    string,
    {
      kind: ShortcodeEntity;
      shortcode: string | null;
      canonicalShortcode: string | null;
    }
  >
> {
  if (ids.length === 0) return new Map();
  const rows = await unwrapDb(db)
    .select({
      id: entityIdentity.id,
      kind: entityIdentity.kind,
      shortcode: entityIdentity.shortcode,
      canonicalShortcode: canonical.shortcode,
    })
    .from(entityIdentity)
    .leftJoin(canonical, eq(canonical.id, entityIdentity.mergedIntoId))
    .where(inArray(entityIdentity.id, [...ids]));
  return new Map(
    rows.map((row) => [
      row.id,
      {
        kind: row.kind,
        shortcode: row.shortcode,
        canonicalShortcode: row.canonicalShortcode,
      },
    ]),
  );
}

/**
 * Why a code does not name a live entity of `entity`, for a not-found error.
 * Returns null when `Entity` knows nothing more than "missing".
 */
export async function describeUnresolvableCode(
  db: Database | DrizzleTransaction,
  entity: ShortcodeEntity,
  code: string,
): Promise<string | null> {
  const resolved = await resolveEntityIdentity(db, code);
  if (resolved.state === "missing" || resolved.kind !== entity) return null;
  const notFound = `${ENTITY_LABEL[entity]} not found: ${code}`;
  switch (resolved.state) {
    case "redirected":
      return resolved.canonicalDeletedAt === null
        ? `${notFound} — it was merged into ${resolved.canonicalShortcode}; use ${resolved.canonicalShortcode}.`
        : `${notFound} — it was merged into ${resolved.canonicalShortcode}, which was deleted on ${householdLocalDate(resolved.canonicalDeletedAt)}.`;
    case "deleted":
      return `${notFound} — it was deleted on ${householdLocalDate(resolved.deletedAt)}.`;
    case "live":
      return null;
  }
}

/**
 * Point each loser identity at the survivor and path-compress any older
 * redirect that targeted a loser, so every redirect stays one hop. Tombstone
 * and redirect are written together after the losers' payload removal.
 */
export async function recordMergeRedirects(
  tx: DrizzleTransaction,
  keepId: string,
  loserIds: readonly string[],
): Promise<{ id: string; kind: string; shortcode: string | null }[]> {
  if (loserIds.length === 0) return [];
  const redirected = await tx
    .update(entityIdentity)
    .set({
      mergedIntoId: keepId,
      deletedAt: sql`coalesce(${entityIdentity.deletedAt}, now())`,
    })
    .where(
      or(
        inArray(entityIdentity.id, [...loserIds]),
        inArray(entityIdentity.mergedIntoId, [...loserIds]),
      ),
    )
    .returning({
      id: entityIdentity.id,
      kind: entityIdentity.kind,
      shortcode: entityIdentity.shortcode,
    });
  if (redirected.length)
    await syncWorkItemsForEntities(tx, [
      keepId,
      ...redirected.map((row) => row.id),
    ]);
  return redirected;
}
