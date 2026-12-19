import {
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type RankingComparisonId,
  type RecipeId,
  outingSetId as outingSetIdSchema,
  parseShortcodeFor,
  recipeShortcode as recipeShortcodeSchema,
} from "@cubby/schemas/identifiers";
import type {
  RankingComparisonOut,
  RankingRecordComparisonInput,
  RankingScope,
  RankingUndoComparisonInput,
} from "@cubby/schemas/ranking";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";

import type { StoredComparison } from "~/domains/ranking/lib/compute-ranking";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  ledgerParty,
  outing,
  outingSet,
  rankingComparison,
  recipe,
} from "~/server/db/schema";
import { assertNotFuture, createAppError } from "~/server/errors/app-error";

type Db = Database | DrizzleTransaction;
type ComparisonRow = typeof rankingComparison.$inferSelect;

export type RankingMember = {
  id: LedgerPartyId;
  shortcode: LedgerPartyShortcode;
  name: string;
};

export type RankingActor = {
  /** The signed-in member's LedgerParty, or null for a login with no claimed party. */
  actorLedgerPartyShortcode: LedgerPartyShortcode | null;
};

/**
 * Resolve the member a personal ranking belongs to: the requested party, else
 * the signed-in member's. The household party has no taste of its own, so it
 * is refused; household views go through `consensus`.
 */
export async function resolveRankingMember(
  db: Db,
  requested: LedgerPartyShortcode | undefined,
  actor: RankingActor,
  options: { membersOnly?: boolean } = {},
): Promise<RankingMember> {
  const membersOnly = options.membersOnly ?? true;
  const shortcode = requested ?? actor.actorLedgerPartyShortcode;
  if (!shortcode)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Link this login to a household member in Settings, or pass ledgerPartyId.",
    );
  const [row] = await repositoryQueries(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
      kind: ledgerParty.kind,
    })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.shortcode, shortcode), notDeleted(ledgerParty)))
    .limit(1);
  if (!row)
    throw createAppError(
      "LEDGER_PARTY_NOT_FOUND",
      `Ledger party not found: ${shortcode}`,
    );
  if (membersOnly ? row.kind !== "member" : row.kind === "household")
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      membersOnly
        ? "Rankings are personal to household members: pass a member's ledger party, not the household or a guest. Use ranking.consensus for the household view."
        : "Rankings are personal: pass a person's ledger party, not the household. Use ranking.consensus for the household view.",
    );
  return {
    id: row.id,
    shortcode: parseShortcodeFor("ledgerParty", row.shortcode),
    name: row.name,
  };
}

function storedComparison(row: ComparisonRow): StoredComparison | null {
  const aId = row.scope === "recipes" ? row.recipeAId : row.outingSetAId;
  const bId = row.scope === "recipes" ? row.recipeBId : row.outingSetBId;
  if (aId === null || bId === null) return null;
  return {
    id: row.id,
    aId,
    bId,
    outcome: row.outcome,
    isRecheck: row.isRecheck,
    idempotencyKey: row.idempotencyKey,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    voidedAt: row.voidedAt,
  };
}

/** Every stored comparison (voided included) for these members in a scope. */
export async function loadComparisonRows(
  db: Db,
  memberIds: readonly LedgerPartyId[],
  scope: RankingScope,
): Promise<(StoredComparison & { ledgerPartyId: LedgerPartyId })[]> {
  if (memberIds.length === 0) return [];
  const rows = await repositoryQueries(db)
    .select()
    .from(rankingComparison)
    .where(
      and(
        inArray(rankingComparison.ledgerPartyId, [...memberIds]),
        eq(rankingComparison.scope, scope),
      ),
    )
    .orderBy(asc(rankingComparison.createdAt), asc(rankingComparison.id));
  return rows.flatMap((row) => {
    const stored = storedComparison(row);
    return stored ? [{ ...stored, ledgerPartyId: row.ledgerPartyId }] : [];
  });
}

async function recipeShortcodesById(
  db: Db,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  // includes-deleted: a historical comparison still names its endpoint after the Recipe is deleted.
  const rows = await repositoryQueries(db)
    .select({ id: recipe.id, shortcode: recipe.shortcode })
    .from(recipe)
    .where(inArray(recipe.id, ids as RecipeId[]));
  return new Map(rows.map((row) => [row.id, row.shortcode]));
}

async function comparisonOut(
  db: Db,
  row: ComparisonRow,
  member: RankingMember,
): Promise<RankingComparisonOut> {
  const stored = storedComparison(row);
  if (!stored) throw new Error(`ranking comparison ${row.id} has no endpoints`);
  let targetAId = stored.aId;
  let targetBId = stored.bId;
  if (row.scope === "recipes") {
    const shortcodes = await recipeShortcodesById(db, [stored.aId, stored.bId]);
    targetAId = shortcodes.get(stored.aId) ?? stored.aId;
    targetBId = shortcodes.get(stored.bId) ?? stored.bId;
  }
  return {
    id: row.id,
    scope: row.scope,
    ledgerPartyId: member.shortcode,
    targetAId,
    targetBId,
    outcome: row.outcome,
    isRecheck: row.isRecheck,
    idempotencyKey: row.idempotencyKey,
    createdAt: row.createdAt,
    voidedAt: row.voidedAt,
  };
}

/** Resolve both boundary ids to live stored endpoints, in input order. */
async function resolveComparisonEndpoints(
  db: Db,
  scope: RankingScope,
  targetAId: string,
  targetBId: string,
): Promise<{ a: string; b: string }> {
  if (scope === "outing_sets:shows") {
    const a = outingSetIdSchema.safeParse(targetAId);
    const b = outingSetIdSchema.safeParse(targetBId);
    if (!a.success || !b.success)
      throw createAppError(
        "INVALID_INPUT",
        "Show targets are OutingSet UUIDs.",
      );
    const rows = await repositoryQueries(db)
      .select({ id: outingSet.id })
      .from(outingSet)
      .innerJoin(
        outing,
        and(eq(outing.id, outingSet.outingId), notDeleted(outing)),
      )
      .where(
        and(
          inArray(outingSet.id, [a.data, b.data]),
          notDeleted(outingSet),
          isNull(outingSet.placeholderLabel),
        ),
      );
    if (rows.length !== 2)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Both targets must be live, non-placeholder OutingSets on live Outings.",
      );
    return { a: a.data, b: b.data };
  }
  const a = recipeShortcodeSchema.safeParse(targetAId);
  const b = recipeShortcodeSchema.safeParse(targetBId);
  if (!a.success || !b.success)
    throw createAppError(
      "INVALID_INPUT",
      "Recipe targets are RCP- shortcodes.",
    );
  const rows = await repositoryQueries(db)
    .select({ id: recipe.id, shortcode: recipe.shortcode })
    .from(recipe)
    .where(
      and(inArray(recipe.shortcode, [a.data, b.data]), notDeleted(recipe)),
    );
  const idByShortcode = new Map(rows.map((row) => [row.shortcode, row.id]));
  const aId = idByShortcode.get(a.data);
  const bId = idByShortcode.get(b.data);
  if (!aId || !bId)
    throw createAppError(
      "RECIPE_NOT_FOUND",
      "Both targets must be live Recipes.",
    );
  return { a: aId, b: bId };
}

async function findByIdempotencyKey(
  db: Db,
  memberId: LedgerPartyId,
  idempotencyKey: string,
): Promise<ComparisonRow | undefined> {
  const [row] = await repositoryQueries(db)
    .select()
    .from(rankingComparison)
    .where(
      and(
        eq(rankingComparison.ledgerPartyId, memberId),
        eq(rankingComparison.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);
  return row;
}

export async function recordRankingComparison(
  db: Db,
  input: RankingRecordComparisonInput,
  actor: RankingActor,
  now: Date = new Date(),
): Promise<RankingComparisonOut> {
  const member = await resolveRankingMember(db, input.ledgerPartyId, actor, {
    membersOnly: false,
  });
  const existing = await findByIdempotencyKey(
    db,
    member.id,
    input.idempotencyKey,
  );
  if (existing) return comparisonOut(db, existing, member);

  if (input.targetAId === input.targetBId)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A comparison needs two different targets.",
    );
  const createdAt = input.createdAt ?? now;
  assertNotFuture("createdAt", createdAt, now);
  const voidedAt = input.voidedAt ?? null;
  if (voidedAt !== null && voidedAt.getTime() < createdAt.getTime())
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "voidedAt cannot precede createdAt.",
    );
  const endpoints = await resolveComparisonEndpoints(
    db,
    input.scope,
    input.targetAId,
    input.targetBId,
  );
  const shows = input.scope === "outing_sets:shows";
  const [inserted] = await repositoryQueries(db)
    .insert(rankingComparison)
    .values({
      ledgerPartyId: member.id,
      scope: input.scope,
      outingSetAId: shows ? outingSetIdSchema.parse(endpoints.a) : null,
      outingSetBId: shows ? outingSetIdSchema.parse(endpoints.b) : null,
      recipeAId: shows ? null : (endpoints.a as RecipeId),
      recipeBId: shows ? null : (endpoints.b as RecipeId),
      outcome: input.outcome,
      isRecheck: input.isRecheck,
      idempotencyKey: input.idempotencyKey,
      createdAt,
      updatedAt: now,
      voidedAt,
    })
    .onConflictDoNothing({
      target: [
        rankingComparison.ledgerPartyId,
        rankingComparison.idempotencyKey,
      ],
    })
    .returning();
  // A concurrent retry with the same key won the insert; answer with its row.
  const row =
    inserted ??
    (await findByIdempotencyKey(db, member.id, input.idempotencyKey));
  if (!row) throw new Error("ranking comparison insert returned no row");
  return comparisonOut(db, row, member);
}

export async function undoRankingComparison(
  db: Db,
  input: RankingUndoComparisonInput,
  actor: RankingActor,
  now: Date = new Date(),
): Promise<RankingComparisonOut> {
  const member = await resolveRankingMember(db, input.ledgerPartyId, actor, {
    membersOnly: false,
  });
  let target: ComparisonRow | undefined;
  if (input.comparisonId) {
    [target] = await repositoryQueries(db)
      .select()
      .from(rankingComparison)
      .where(
        and(
          eq(rankingComparison.id, input.comparisonId as RankingComparisonId),
          eq(rankingComparison.ledgerPartyId, member.id),
        ),
      )
      .limit(1);
    if (!target || (input.scope && target.scope !== input.scope))
      throw createAppError(
        "INVALID_INPUT",
        "No comparison with that id belongs to this member in this scope.",
      );
    if (target.voidedAt !== null)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "That comparison is already voided.",
      );
  } else {
    [target] = await repositoryQueries(db)
      .select()
      .from(rankingComparison)
      .where(
        and(
          eq(rankingComparison.ledgerPartyId, member.id),
          isNull(rankingComparison.voidedAt),
          ...(input.scope ? [eq(rankingComparison.scope, input.scope)] : []),
        ),
      )
      .orderBy(desc(rankingComparison.createdAt), desc(rankingComparison.id))
      .limit(1);
    if (!target)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "There is no active comparison to undo.",
      );
  }
  const [voided] = await repositoryQueries(db)
    .update(rankingComparison)
    .set({ voidedAt: now, updatedAt: now })
    .where(
      and(
        eq(rankingComparison.id, target.id),
        isNull(rankingComparison.voidedAt),
      ),
    )
    .returning();
  if (!voided)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "That comparison was voided by a concurrent request.",
    );
  return comparisonOut(db, voided, member);
}
