import {
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type OutingShortcode,
  type RankingComparisonId,
  type RecipeId,
  type RecipeShortcode,
  outingSetId as outingSetIdSchema,
  parseShortcodeFor,
  recipeShortcode as recipeShortcodeSchema,
} from "@cubby/schemas/identifiers";
import type { OutingSetType } from "@cubby/schemas/outing-fields";
import type {
  RankingComparisonOut,
  RankingConsensusInput,
  RankingConsensusOut,
  RankingCoverageStatsOut,
  RankingLeaderboardEntryOut,
  RankingLeaderboardInput,
  RankingLeaderboardOut,
  RankingNextMatchInput,
  RankingNextMatchOut,
  RankingOutcome,
  RankingRecipePool,
  RankingRecordComparisonInput,
  RankingScope,
  RankingTargetSummaryOut,
  RankingUndoComparisonInput,
} from "@cubby/schemas/ranking";
import { and, asc, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";

import {
  fitBradleyTerry,
  outcomesFromComparisons,
  type BradleyTerryFit,
} from "~/domains/ranking/lib/bradley-terry";
import { fitConsensus } from "~/domains/ranking/lib/consensus";
import {
  concertSortKey,
  headToHead,
  ranksFromFit,
  splitSessions,
  thetaSortKey,
  type HeadToHeadRecord,
  type RankSortKey,
  type TimedComparison,
} from "~/domains/ranking/lib/insights";
import { pairKey, selectNextMatch } from "~/domains/ranking/lib/matchmaking";
import {
  applyRecencyToStars,
  seedThetaFromRating,
  starsFromTheta,
} from "~/domains/ranking/lib/scale";
import {
  countsAsActualIntake,
  createIntakeClock,
  resolveMealIntake,
  type IntakeClock,
} from "~/lib/meal-intake";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  artist,
  ledgerParty,
  meal,
  mealRecipe,
  mealRecipePortion,
  outing,
  outingAttendance,
  outingSet,
  outingSetArtist,
  outingSetAttendance,
  place,
  rankingComparison,
  recipe,
} from "~/server/db/schema";
import { assertNotFuture, createAppError } from "~/server/errors/app-error";

type Db = Database | DrizzleTransaction;

/** Concert sets keep the legacy ranker's prior strength so fitted thetas match it exactly. */
export const SHOW_PRIOR_ALPHA = 2;
/** Recipes have no gut rating to anchor them, so a looser prior lets judgements move them further. */
export const RECIPE_PRIOR_ALPHA = 0.5;
/** Bounded so a long-lived isolate never grows without limit across members and scopes. */
const RANKING_FIT_CACHE_MAX_ENTRIES = 128;
/** Comparisons per item considered enough for the ordering to settle (matches matchmaking). */
const TARGET_COMPARISONS_PER_ITEM = 10;
const RECENT_COMPARISON_LIMIT = 10;

type RankingMember = {
  id: LedgerPartyId;
  shortcode: LedgerPartyShortcode;
  name: string;
};

export type RankingActor = {
  /** The signed-in member's LedgerParty, or null for a login with no claimed party. */
  actorLedgerPartyShortcode: LedgerPartyShortcode | null;
};

export interface RankingTarget {
  /** Boundary id: OutingSet UUID (`outing_sets:shows`) or Recipe shortcode (`recipes`). */
  id: string;
  /** Stored comparison endpoint: OutingSetId or RecipeId. */
  internalId: string;
  /**
   * Fit and tie-break key. Concerts freeze it to `publicSlug ?? id` so the fit
   * accumulates in the legacy ranker's order and ties break identically.
   */
  fitId: string;
  label: string;
  subtitle: string | null;
  date: string | null;
  entityRef: OutingShortcode | RecipeShortcode | null;
  entityKind: "outing" | "recipe";
  setType: OutingSetType | null;
  seedRating: number | null;
  seedTheta: number;
  alpha: number;
}

export interface StoredComparison {
  id: RankingComparisonId;
  /** Internal endpoint ids (OutingSetId or RecipeId). */
  aId: string;
  bId: string;
  outcome: RankingOutcome;
  isRecheck: boolean;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
  voidedAt: Date | null;
}

// ---------------------------------------------------------------------------
// Revision key and fit cache
// ---------------------------------------------------------------------------

/** 64-bit string hash (cyrb53 family); two seeds give the 128-bit revision. */
function hash64(input: string, seed: number): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let index = 0; index < input.length; index++) {
    const code = input.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2_654_435_761);
    h2 = Math.imul(h2 ^ code, 1_597_334_677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2_246_822_507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3_266_489_909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2_246_822_507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3_266_489_909);
  return (
    (h2 >>> 0).toString(16).padStart(8, "0") +
    (h1 >>> 0).toString(16).padStart(8, "0")
  );
}

const timeOf = (value: Date | null): string =>
  value === null ? "-" : String(value.getTime());

export interface RankingRevisionInput {
  scope: RankingScope;
  ledgerPartyId: string;
  targets: readonly Pick<
    RankingTarget,
    "fitId" | "internalId" | "seedRating" | "alpha" | "setType"
  >[];
  /** Every stored row for the member and scope, voided ones included. */
  comparisons: readonly StoredComparison[];
  /** `YYYY-MM-DD` of `asOf` when concert recency feeds the result, else null. */
  recencyDay?: string | null;
  /** View flags that change the output but not the fit. */
  view?: string;
}

/**
 * Deterministic revision over everything a fit reads: scope, member, the
 * eligible targets with their priors and set types, and every comparison row
 * with its outcome and create/update/void instants. A vote, a void, a seed
 * rating edit, or a target gaining or losing liveness or eligibility changes
 * it, which is what keys the fit cache.
 */
export function rankingRevision(input: RankingRevisionInput): string {
  const targets = input.targets
    .map(
      (target) =>
        `${target.fitId}=${target.internalId}:${target.seedRating ?? "-"}:${target.alpha}:${target.setType ?? "-"}`,
    )
    .toSorted();
  const comparisons = input.comparisons
    .map(
      (row) =>
        `${row.id}:${row.aId}:${row.bId}:${row.outcome}:${row.isRecheck ? 1 : 0}:${timeOf(row.createdAt)}:${timeOf(row.updatedAt)}:${timeOf(row.voidedAt)}`,
    )
    .toSorted();
  let maxChange = 0;
  let active = 0;
  for (const row of input.comparisons) {
    if (row.voidedAt === null) active++;
    for (const instant of [row.createdAt, row.updatedAt, row.voidedAt]) {
      if (instant && instant.getTime() > maxChange)
        maxChange = instant.getTime();
    }
  }
  const material = [
    `scope=${input.scope}`,
    `party=${input.ledgerPartyId}`,
    `targets=${targets.length}`,
    ...targets,
    `comparisons=${comparisons.length}:active=${active}:max=${maxChange}`,
    ...comparisons,
    `recency=${input.recencyDay ?? "-"}`,
    `view=${input.view ?? "-"}`,
  ].join("\n");
  return `r1-${hash64(material, 0)}${hash64(material, 1)}`;
}

interface CachedRankingFit {
  /** Fit of every active judgement. */
  afterFit: BradleyTerryFit;
  /** Fit without the latest session; null when there is no earlier session. */
  beforeFit: BradleyTerryFit | null;
}

export interface RankingFitCache {
  get(key: string): CachedRankingFit | undefined;
  set(key: string, value: CachedRankingFit): void;
  readonly size: number;
  clear(): void;
}

/** Least-recently-used fit cache. Fits are clock-free, so a revision fully determines one. */
export function createRankingFitCache(
  maxEntries = RANKING_FIT_CACHE_MAX_ENTRIES,
): RankingFitCache {
  const entries = new Map<string, CachedRankingFit>();
  return {
    get(key) {
      const value = entries.get(key);
      if (value !== undefined) {
        entries.delete(key);
        entries.set(key, value);
      }
      return value;
    },
    set(key, value) {
      entries.delete(key);
      entries.set(key, value);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    get size() {
      return entries.size;
    },
    clear() {
      entries.clear();
    },
  };
}

const defaultFitCache = createRankingFitCache();

// ---------------------------------------------------------------------------
// Pure ranking computation
// ---------------------------------------------------------------------------

/** A concert's calendar day as the recency clock reads it (UTC midnight). */
function concertInstant(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

export interface RankingComputationInput {
  targets: readonly RankingTarget[];
  /** Every stored row for the member and scope; voided rows and skips are filtered here. */
  comparisons: readonly StoredComparison[];
  /** Fit ids ranked against each other (the fit itself always covers every target). */
  rankedFitIds: readonly string[];
  sortKey: RankSortKey;
  /** Revision of the fit inputs; enables the cache when present. */
  fitKey?: string;
  cache?: RankingFitCache;
}

export interface RankingComputation {
  fit: BradleyTerryFit;
  hasPreviousSession: boolean;
  ranks: Map<string, number>;
  /** Places gained (+) or lost (−) in the latest session, by fit id; absent = unmoved. */
  movement: Map<string, number>;
  records: Map<string, HeadToHeadRecord>;
  /** Active, non-skip judgements between two targets, oldest first, by fit id. */
  judged: (TimedComparison & { row: StoredComparison })[];
  /** Active rows (skips included) between two targets. */
  activeRows: StoredComparison[];
  skips: number;
}

export function computeRanking(
  input: RankingComputationInput,
): RankingComputation {
  const fitIdByInternal = new Map(
    input.targets.map((target) => [target.internalId, target.fitId]),
  );
  const activeRows: StoredComparison[] = [];
  const judged: (TimedComparison & { row: StoredComparison })[] = [];
  let skips = 0;
  const ordered = input.comparisons.toSorted(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (const row of ordered) {
    if (row.voidedAt !== null) continue;
    const a = fitIdByInternal.get(row.aId);
    const b = fitIdByInternal.get(row.bId);
    if (a === undefined || b === undefined || a === b) continue;
    activeRows.push(row);
    if (row.outcome === "skip") {
      skips++;
      continue;
    }
    judged.push({
      a,
      b,
      winner: row.outcome === "a" ? a : row.outcome === "b" ? b : null,
      timestamp: row.createdAt.getTime(),
      row,
    });
  }

  const fitItems = input.targets.map((target) => ({
    id: target.fitId,
    seedTheta: target.seedTheta,
    alpha: target.alpha,
  }));
  const known = new Set(fitItems.map((item) => item.id));
  const fitUnder = (comparisons: readonly TimedComparison[]) =>
    fitBradleyTerry(
      fitItems,
      outcomesFromComparisons(comparisons, known).outcomes,
    );

  let cached =
    input.fitKey !== undefined ? input.cache?.get(input.fitKey) : undefined;
  if (cached === undefined) {
    const sessions = splitSessions(judged);
    cached = {
      afterFit: fitUnder(judged),
      beforeFit:
        sessions.length >= 2 ? fitUnder(sessions.slice(0, -1).flat()) : null,
    };
    if (input.fitKey !== undefined) input.cache?.set(input.fitKey, cached);
  }

  const ranks = ranksFromFit(
    cached.afterFit,
    input.rankedFitIds,
    input.sortKey,
  );
  const movement = new Map<string, number>();
  if (cached.beforeFit !== null) {
    const before = ranksFromFit(
      cached.beforeFit,
      input.rankedFitIds,
      input.sortKey,
    );
    for (const [id, rank] of ranks) {
      const previous = before.get(id);
      if (previous !== undefined && previous !== rank)
        movement.set(id, previous - rank);
    }
  }

  return {
    fit: cached.afterFit,
    hasPreviousSession: cached.beforeFit !== null,
    ranks,
    movement,
    records: headToHead(judged),
    judged,
    activeRows,
    skips,
  };
}

/** The concert leaderboard sort: stars plus the recency offset, or plain stars. */
function showSortKey(
  targets: readonly RankingTarget[],
  asOf: Date,
  includeRecency: boolean,
): RankSortKey {
  if (!includeRecency) return (_id, theta) => starsFromTheta(theta);
  const dates = new Map<string, Date>();
  for (const target of targets) {
    if (target.date !== null)
      dates.set(target.fitId, concertInstant(target.date));
  }
  return concertSortKey(dates, asOf);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function coverageStats(
  ranked: readonly RankingTarget[],
  computation: RankingComputation,
): RankingCoverageStatsOut {
  const counts = ranked.map(
    (target) => computation.fit.items.get(target.fitId)?.comparisons ?? 0,
  );
  const compared = counts.filter((count) => count > 0).length;
  return {
    totalItems: ranked.length,
    totalComparisons: computation.activeRows.length,
    activeComparisons: computation.judged.length,
    skips: computation.skips,
    uncomparedCount: ranked.length - compared,
    minComparisons: counts.length === 0 ? 0 : Math.min(...counts),
    medianComparisons: median(counts),
    targetComparisonsPerItem: TARGET_COMPARISONS_PER_ITEM,
    coverageRatio: ranked.length === 0 ? 0 : compared / ranked.length,
  };
}

function targetSummary(target: RankingTarget): RankingTargetSummaryOut {
  return {
    id: target.id,
    label: target.label,
    subtitle: target.subtitle,
    date: target.date,
    entityRef: target.entityRef,
    entityKind: target.entityKind,
    setType: target.setType,
    seedRating: target.seedRating,
  };
}

/** Targets a member sees ranked: comedy sets only when asked for (they stay in the fit regardless). */
export function rankedTargetsFor(
  scope: RankingScope,
  targets: readonly RankingTarget[],
  includeComedy: boolean,
): RankingTarget[] {
  if (scope !== "outing_sets:shows" || includeComedy) return [...targets];
  return targets.filter((target) => target.setType !== "comedy");
}

// ---------------------------------------------------------------------------
// Target builders (pure)
// ---------------------------------------------------------------------------

export interface ShowSetRow {
  setId: string;
  date: string;
  setType: OutingSetType;
  publicSlug: string | null;
  outingName: string;
  outingShortcode: string;
  /** Set place override name, else the outing's place name; null when neither is live. */
  placeName: string | null;
}

export function buildShowTargets(
  sets: readonly ShowSetRow[],
  artistNamesBySet: ReadonlyMap<string, readonly string[]>,
  ratingBySet: ReadonlyMap<string, number | null>,
): RankingTarget[] {
  return sets.map((set) => {
    const names = artistNamesBySet.get(set.setId) ?? [];
    const seedRating = ratingBySet.get(set.setId) ?? null;
    return {
      id: set.setId,
      internalId: set.setId,
      fitId: set.publicSlug ?? set.setId,
      label: names.length > 0 ? names.join(", ") : set.outingName,
      subtitle: set.placeName
        ? `${set.outingName} · ${set.placeName}`
        : set.outingName,
      date: set.date,
      entityRef: parseShortcodeFor("outing", set.outingShortcode),
      entityKind: "outing",
      setType: set.setType,
      seedRating,
      seedTheta: seedThetaFromRating(seedRating ?? undefined),
      alpha: SHOW_PRIOR_ALPHA,
    };
  });
}

export interface RecipePortionRow {
  recipeId: RecipeId;
  recipeShortcode: string;
  recipeName: string;
  mealDate: string;
  mealType: Parameters<typeof resolveMealIntake>[0]["mealType"];
  intakeIntent: Parameters<typeof resolveMealIntake>[0]["intakeIntent"];
  confirmedAt: Date | null;
}

export interface RecipePoolEntry {
  recipeId: RecipeId;
  shortcode: string;
  name: string;
  /** Latest meal date the member actually ate it, or null in the `all` pool. */
  lastEatenDate: string | null;
}

/**
 * The member's "tried" pool: recipes with at least one portion that counts as
 * actual intake at the clock (logged, or a planned portion whose mealtime has
 * passed). Skipped and still-future planned portions never qualify.
 */
export function selectTriedRecipes(
  portions: readonly RecipePortionRow[],
  clock: IntakeClock,
): RecipePoolEntry[] {
  const pool = new Map<RecipeId, RecipePoolEntry>();
  for (const portion of portions) {
    const resolved = resolveMealIntake({
      mealDate: portion.mealDate,
      mealType: portion.mealType,
      intakeIntent: portion.intakeIntent,
      confirmedAt: portion.confirmedAt,
      asOf: clock.asOf,
      today: clock.today,
    });
    if (!countsAsActualIntake(resolved.state)) continue;
    const existing = pool.get(portion.recipeId);
    if (!existing || (existing.lastEatenDate ?? "") < portion.mealDate) {
      pool.set(portion.recipeId, {
        recipeId: portion.recipeId,
        shortcode: portion.recipeShortcode,
        name: portion.recipeName,
        lastEatenDate: portion.mealDate,
      });
    }
  }
  return [...pool.values()].toSorted((a, b) =>
    a.shortcode < b.shortcode ? -1 : a.shortcode > b.shortcode ? 1 : 0,
  );
}

export function buildRecipeTargets(
  recipes: readonly RecipePoolEntry[],
): RankingTarget[] {
  return recipes.map((entry) => {
    const shortcode = parseShortcodeFor("recipe", entry.shortcode);
    return {
      id: shortcode,
      internalId: entry.recipeId,
      fitId: shortcode,
      label: entry.name,
      subtitle: null,
      date: entry.lastEatenDate,
      entityRef: shortcode,
      entityKind: "recipe",
      setType: null,
      seedRating: null,
      seedTheta: 0,
      alpha: RECIPE_PRIOR_ALPHA,
    };
  });
}

// ---------------------------------------------------------------------------
// Loaders
// ---------------------------------------------------------------------------

const ratingNumber = (value: string | null): number | null =>
  value === null ? null : Number(value);

/**
 * Resolve the member a personal ranking belongs to: the requested party, else
 * the signed-in member's. The household party has no taste of its own, so it
 * is refused; household views go through `consensus`.
 */
async function resolveRankingMember(
  db: Db,
  requested: LedgerPartyShortcode | undefined,
  actor: RankingActor,
): Promise<RankingMember> {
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
  if (row.kind === "household")
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Rankings are personal: pass a member's ledger party, not the household. Use ranking.consensus for the household view.",
    );
  return {
    id: row.id,
    shortcode: parseShortcodeFor("ledgerParty", row.shortcode),
    name: row.name,
  };
}

/**
 * A member's eligible shows: live non-placeholder sets on live Outings the
 * member attended (Outing attendance, or attendance of the set itself), seeded
 * from the member's own set rating.
 */
async function loadShowTargets(
  db: Db,
  memberId: LedgerPartyId,
  options: { publishedOnly?: boolean } = {},
): Promise<RankingTarget[]> {
  const publishedOnly = options.publishedOnly === true;
  const [attendedOutings, setAttendances] = await Promise.all([
    repositoryQueries(db)
      .select({ outingId: outingAttendance.outingId })
      .from(outingAttendance)
      .where(
        and(
          eq(outingAttendance.ledgerPartyId, memberId),
          ...(publishedOnly ? [eq(outingAttendance.publishToSite, true)] : []),
          notDeleted(outingAttendance),
        ),
      ),
    repositoryQueries(db)
      .select({
        outingSetId: outingSetAttendance.outingSetId,
        rating: outingSetAttendance.rating,
      })
      .from(outingSetAttendance)
      .where(
        and(
          eq(outingSetAttendance.ledgerPartyId, memberId),
          notDeleted(outingSetAttendance),
        ),
      ),
  ]);
  const outingIds = attendedOutings.map((row) => row.outingId);
  const attendedSetIds = publishedOnly
    ? []
    : setAttendances.map((row) => row.outingSetId);
  if (outingIds.length === 0 && attendedSetIds.length === 0) return [];

  const eligibility = [
    ...(outingIds.length > 0 ? [inArray(outingSet.outingId, outingIds)] : []),
    ...(attendedSetIds.length > 0
      ? [inArray(outingSet.id, attendedSetIds)]
      : []),
  ];
  const sets = await repositoryQueries(db)
    .select({
      setId: outingSet.id,
      date: outingSet.date,
      setType: outingSet.setType,
      publicSlug: outingSet.publicSlug,
      placeOverrideId: outingSet.placeOverrideId,
      outingName: outing.name,
      outingShortcode: outing.shortcode,
      outingPlaceId: outing.placeId,
    })
    .from(outingSet)
    .innerJoin(
      outing,
      and(eq(outing.id, outingSet.outingId), notDeleted(outing)),
    )
    .where(
      and(
        notDeleted(outingSet),
        isNull(outingSet.placeholderLabel),
        or(...eligibility),
      ),
    );
  if (sets.length === 0) return [];

  const setIds = sets.map((set) => set.setId);
  const placeIds = [
    ...new Set(
      sets.flatMap((set) =>
        [set.placeOverrideId, set.outingPlaceId].filter(
          (id): id is NonNullable<typeof id> => id !== null,
        ),
      ),
    ),
  ];
  const [credits, places] = await Promise.all([
    repositoryQueries(db)
      .select({
        outingSetId: outingSetArtist.outingSetId,
        position: outingSetArtist.position,
        name: artist.name,
      })
      .from(outingSetArtist)
      .innerJoin(
        artist,
        and(eq(artist.id, outingSetArtist.artistId), notDeleted(artist)),
      )
      .where(
        and(
          inArray(outingSetArtist.outingSetId, setIds),
          notDeleted(outingSetArtist),
        ),
      )
      .orderBy(asc(outingSetArtist.outingSetId), asc(outingSetArtist.position)),
    placeIds.length > 0
      ? repositoryQueries(db)
          .select({ id: place.id, name: place.name })
          .from(place)
          .where(and(inArray(place.id, placeIds), notDeleted(place)))
      : Promise.resolve([]),
  ]);

  const placeNames = new Map<string, string>(
    places.map((row) => [row.id, row.name]),
  );
  const artistNamesBySet = new Map<string, string[]>();
  for (const credit of credits) {
    const names = artistNamesBySet.get(credit.outingSetId) ?? [];
    names.push(credit.name);
    artistNamesBySet.set(credit.outingSetId, names);
  }
  const ratingBySet = new Map<string, number | null>(
    setAttendances.map((row) => [row.outingSetId, ratingNumber(row.rating)]),
  );

  return buildShowTargets(
    sets.map((set) => ({
      setId: set.setId,
      date: set.date,
      setType: set.setType,
      publicSlug: set.publicSlug,
      outingName: set.outingName,
      outingShortcode: set.outingShortcode,
      placeName:
        (set.placeOverrideId && placeNames.get(set.placeOverrideId)) ??
        (set.outingPlaceId && placeNames.get(set.outingPlaceId)) ??
        null,
    })),
    artistNamesBySet,
    ratingBySet,
  );
}

/** A member's recipe pool: tried (eater-scoped intake) or every live Recipe. */
async function loadRecipeTargets(
  db: Db,
  memberId: LedgerPartyId,
  pool: RankingRecipePool,
  clock: IntakeClock,
): Promise<RankingTarget[]> {
  if (pool === "all") {
    const rows = await repositoryQueries(db)
      .select({ id: recipe.id, shortcode: recipe.shortcode, name: recipe.name })
      .from(recipe)
      .where(notDeleted(recipe));
    return buildRecipeTargets(
      rows
        .map((row) => ({
          recipeId: row.id,
          shortcode: row.shortcode,
          name: row.name,
          lastEatenDate: null,
        }))
        .toSorted((a, b) =>
          a.shortcode < b.shortcode ? -1 : a.shortcode > b.shortcode ? 1 : 0,
        ),
    );
  }
  const portions = await repositoryQueries(db)
    .select({
      recipeId: recipe.id,
      recipeShortcode: recipe.shortcode,
      recipeName: recipe.name,
      mealDate: meal.date,
      mealType: meal.mealType,
      intakeIntent: mealRecipePortion.intakeIntent,
      confirmedAt: mealRecipePortion.confirmedAt,
    })
    .from(mealRecipePortion)
    .innerJoin(
      mealRecipe,
      and(
        eq(mealRecipe.id, mealRecipePortion.mealRecipeId),
        notDeleted(mealRecipe),
      ),
    )
    .innerJoin(
      meal,
      and(eq(meal.id, mealRecipePortion.mealId), notDeleted(meal)),
    )
    .innerJoin(
      recipe,
      and(eq(recipe.id, mealRecipe.recipeId), notDeleted(recipe)),
    )
    .where(
      and(
        eq(mealRecipePortion.ledgerPartyId, memberId),
        notDeleted(mealRecipePortion),
      ),
    );
  return buildRecipeTargets(selectTriedRecipes(portions, clock));
}

async function loadRankingTargets(
  db: Db,
  scope: RankingScope,
  memberId: LedgerPartyId,
  pool: RankingRecipePool,
  clock: IntakeClock,
  options: { publishedOnly?: boolean } = {},
): Promise<RankingTarget[]> {
  return scope === "outing_sets:shows"
    ? loadShowTargets(db, memberId, options)
    : loadRecipeTargets(db, memberId, pool, clock);
}

type ComparisonRow = typeof rankingComparison.$inferSelect;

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
async function loadComparisonRows(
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
    );
  return rows.flatMap((row) => {
    const stored = storedComparison(row);
    return stored ? [{ ...stored, ledgerPartyId: row.ledgerPartyId }] : [];
  });
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface RankingReadOptions {
  cache?: RankingFitCache;
  /** Injectable clock; defaults to now. */
  now?: Date;
  /** Injectable for deterministic match selection. */
  random?: () => number;
}

interface RankingState {
  member: RankingMember;
  targets: RankingTarget[];
  ranked: RankingTarget[];
  comparisons: StoredComparison[];
  computation: RankingComputation;
  revision: string;
  asOf: Date;
}

async function loadRankingState(
  db: Db,
  params: {
    scope: RankingScope;
    ledgerPartyId: LedgerPartyShortcode | undefined;
    recipePool: RankingRecipePool;
    includeComedy: boolean;
    includeRecency: boolean;
    publishedOnly: boolean;
    asOf: Date;
  },
  actor: RankingActor,
  options: RankingReadOptions,
): Promise<RankingState> {
  const member = await resolveRankingMember(db, params.ledgerPartyId, actor);
  const clock = createIntakeClock(params.asOf);
  const [targets, comparisons] = await Promise.all([
    loadRankingTargets(db, params.scope, member.id, params.recipePool, clock, {
      publishedOnly: params.publishedOnly,
    }),
    loadComparisonRows(db, [member.id], params.scope),
  ]);
  const concert = params.scope === "outing_sets:shows";
  const ranked = rankedTargetsFor(params.scope, targets, params.includeComedy);
  const revisionBase = {
    scope: params.scope,
    ledgerPartyId: member.id,
    targets,
    comparisons,
  };
  const fitKey = rankingRevision(revisionBase);
  const recencyDay =
    concert && params.includeRecency
      ? params.asOf.toISOString().slice(0, 10)
      : null;
  const revision = rankingRevision({
    ...revisionBase,
    recencyDay,
    view: `comedy=${concert && params.includeComedy ? 1 : 0}:recency=${concert && params.includeRecency ? 1 : 0}:published=${concert && params.publishedOnly ? 1 : 0}`,
  });
  const computation = computeRanking({
    targets,
    comparisons,
    rankedFitIds: ranked.map((target) => target.fitId),
    sortKey: concert
      ? showSortKey(targets, params.asOf, params.includeRecency)
      : thetaSortKey,
    fitKey,
    cache: options.cache ?? defaultFitCache,
  });
  return {
    member,
    targets,
    ranked,
    comparisons,
    computation,
    revision,
    asOf: params.asOf,
  };
}

export async function rankingLeaderboard(
  db: Db,
  input: RankingLeaderboardInput,
  actor: RankingActor,
  options: RankingReadOptions = {},
): Promise<RankingLeaderboardOut> {
  const asOf = input.asOf ?? options.now ?? new Date();
  const state = await loadRankingState(
    db,
    {
      scope: input.scope,
      ledgerPartyId: input.ledgerPartyId,
      recipePool: input.recipePool,
      includeComedy: input.includeComedy,
      includeRecency: input.includeRecency,
      publishedOnly: input.publishedOnly,
      asOf,
    },
    actor,
    options,
  );
  const concert = input.scope === "outing_sets:shows";
  const { computation } = state;

  const entries: RankingLeaderboardEntryOut[] = state.ranked
    .map((target) => {
      const itemFit = computation.fit.items.get(target.fitId);
      const theta = itemFit?.theta ?? target.seedTheta;
      const record = computation.records.get(target.fitId) ?? {
        wins: 0,
        losses: 0,
        draws: 0,
      };
      const stars = concert ? starsFromTheta(theta) : null;
      const displayStars =
        stars === null
          ? null
          : input.includeRecency && target.date !== null
            ? applyRecencyToStars(stars, concertInstant(target.date), asOf)
            : stars;
      return {
        rank: computation.ranks.get(target.fitId) ?? 1,
        target: targetSummary(target),
        theta,
        se: itemFit?.se ?? 0,
        wins: record.wins,
        losses: record.losses,
        draws: record.draws,
        comparisons: itemFit?.comparisons ?? 0,
        stars,
        displayStars,
        movement: computation.hasPreviousSession
          ? (computation.movement.get(target.fitId) ?? 0)
          : null,
      };
    })
    .toSorted((a, b) => a.rank - b.rank);

  const byFitId = new Map(
    state.targets.map((target) => [target.fitId, target]),
  );
  const byInternal = new Map(
    state.targets.map((target) => [target.internalId, target]),
  );
  const recentComparisons = computation.activeRows
    .toSorted(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    )
    .slice(0, RECENT_COMPARISON_LIMIT)
    .flatMap((row) => {
      const a = byInternal.get(row.aId);
      const b = byInternal.get(row.bId);
      if (!a || !b || !byFitId.has(a.fitId) || !byFitId.has(b.fitId)) return [];
      return [
        {
          id: row.id,
          targetALabel: a.label,
          targetBLabel: b.label,
          outcome: row.outcome,
          isRecheck: row.isRecheck,
          createdAt: row.createdAt,
        },
      ];
    });

  return {
    scope: input.scope,
    ledgerPartyId: state.member.shortcode,
    revision: state.revision,
    stats: coverageStats(state.ranked, computation),
    entries,
    recentComparisons,
  };
}

export async function rankingNextMatch(
  db: Db,
  input: RankingNextMatchInput,
  actor: RankingActor,
  options: RankingReadOptions = {},
): Promise<RankingNextMatchOut> {
  const asOf = options.now ?? new Date();
  const state = await loadRankingState(
    db,
    {
      scope: input.scope,
      ledgerPartyId: input.ledgerPartyId,
      recipePool: input.recipePool,
      includeComedy: input.includeComedy,
      includeRecency: true,
      publishedOnly: false,
      asOf,
    },
    actor,
    options,
  );
  const { computation } = state;
  const match = chooseMatch(state.ranked, computation, {
    excludePairKeys: input.excludePairKeys,
    focusTargetIds: input.focusTargetIds,
    random: options.random,
  });
  const score = (target: RankingTarget) => {
    const itemFit = computation.fit.items.get(target.fitId);
    return {
      theta: itemFit?.theta ?? target.seedTheta,
      comparisons: itemFit?.comparisons ?? 0,
      rank: computation.ranks.get(target.fitId) ?? null,
    };
  };
  return {
    scope: input.scope,
    ledgerPartyId: state.member.shortcode,
    revision: state.revision,
    stats: coverageStats(state.ranked, computation),
    match: match
      ? {
          pairKey: pairKey(match.a.id, match.b.id),
          targetA: targetSummary(match.a),
          targetB: targetSummary(match.b),
          isRecheck: match.isRecheck,
          reason: match.reason,
          aScore: score(match.a),
          bScore: score(match.b),
        }
      : null,
  };
}

export interface ChosenMatch {
  a: RankingTarget;
  b: RankingTarget;
  isRecheck: boolean;
  reason: string;
}

/**
 * A fresh pair first (never-judged and never-skipped, outside the caller's
 * exclusions), favouring under-compared targets against near-equals. Once
 * every pair has been judged, re-ask the oldest judgement so stale opinions
 * get refreshed.
 */
export function chooseMatch(
  ranked: readonly RankingTarget[],
  computation: RankingComputation,
  options: {
    excludePairKeys: readonly string[];
    focusTargetIds: readonly string[];
    random?: () => number;
  },
): ChosenMatch | null {
  const byFitId = new Map(ranked.map((target) => [target.fitId, target]));
  const byInternal = new Map(
    ranked.map((target) => [target.internalId, target]),
  );
  const callerExcluded = new Set(options.excludePairKeys);
  const excluded = new Set(callerExcluded);
  for (const row of computation.activeRows) {
    const a = byInternal.get(row.aId);
    const b = byInternal.get(row.bId);
    if (a && b) excluded.add(pairKey(a.id, b.id));
  }
  const focus =
    options.focusTargetIds.length > 0
      ? new Set(options.focusTargetIds)
      : undefined;
  const items = ranked.map((target) => ({
    id: target.id,
    theta: computation.fit.items.get(target.fitId)?.theta ?? target.seedTheta,
    comparisons: computation.fit.items.get(target.fitId)?.comparisons ?? 0,
    target,
  }));
  const fresh = selectNextMatch(items, {
    excludedPairs: excluded,
    focusIds: focus,
    random: options.random,
  });
  if (fresh) {
    return {
      a: fresh[0].target,
      b: fresh[1].target,
      isRecheck: false,
      reason: focus
        ? "Focus target paired with a near-equal it has not met yet."
        : "Least-compared target paired with a near-equal it has not met yet.",
    };
  }
  for (const comparison of computation.judged) {
    const a = byFitId.get(comparison.a);
    const b = byFitId.get(comparison.b);
    if (!a || !b) continue;
    if (callerExcluded.has(pairKey(a.id, b.id))) continue;
    if (focus && !focus.has(a.id) && !focus.has(b.id)) continue;
    return {
      a,
      b,
      isRecheck: true,
      reason: "Every pair has been judged; rechecking the oldest judgement.",
    };
  }
  return null;
}

export async function rankingConsensus(
  db: Db,
  input: RankingConsensusInput,
  options: RankingReadOptions = {},
): Promise<RankingConsensusOut> {
  const clock = createIntakeClock(options.now ?? new Date());
  const parties = await repositoryQueries(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
    })
    .from(ledgerParty)
    .where(and(ne(ledgerParty.kind, "household"), notDeleted(ledgerParty)));
  const rows = await loadComparisonRows(
    db,
    parties.map((party) => party.id),
    input.scope,
  );
  const activeByMember = new Map<LedgerPartyId, StoredComparison[]>();
  for (const row of rows) {
    if (row.voidedAt !== null || row.outcome === "skip") continue;
    const list = activeByMember.get(row.ledgerPartyId) ?? [];
    list.push(row);
    activeByMember.set(row.ledgerPartyId, list);
  }
  const voters = parties
    .filter((party) => activeByMember.has(party.id))
    .map((party) => ({
      id: party.id,
      shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
      name: party.name,
    }))
    .toSorted((a, b) =>
      a.shortcode < b.shortcode ? -1 : a.shortcode > b.shortcode ? 1 : 0,
    );

  const targetsByMember = await Promise.all(
    voters.map((voter) =>
      loadRankingTargets(db, input.scope, voter.id, input.recipePool, clock),
    ),
  );
  const targetByFitId = new Map<string, RankingTarget>();
  const memberInputs = voters.map((voter, index) => {
    const targets = targetsByMember[index] ?? [];
    const fitIdByInternal = new Map<string, string>();
    for (const target of targets) {
      fitIdByInternal.set(target.internalId, target.fitId);
      if (!targetByFitId.has(target.fitId))
        targetByFitId.set(target.fitId, target);
    }
    const comparisons = (activeByMember.get(voter.id) ?? []).flatMap((row) => {
      const a = fitIdByInternal.get(row.aId);
      const b = fitIdByInternal.get(row.bId);
      if (a === undefined || b === undefined || a === b) return [];
      return [
        {
          a,
          b,
          winner: row.outcome === "a" ? a : row.outcome === "b" ? b : null,
        },
      ];
    });
    return {
      memberId: voter.shortcode,
      items: targets.map((target) => ({
        id: target.fitId,
        seedTheta: target.seedTheta,
      })),
      comparisons,
    };
  });

  const result = fitConsensus({
    members: memberInputs,
    minComparisonsPerMember: input.minComparisonsPerMember,
  });
  const participants = voters.filter((voter) =>
    result.members.some(
      (summary) =>
        summary.memberId === voter.shortcode && summary.participating,
    ),
  );
  const summaryOf = (shortcode: string) =>
    result.members.find((summary) => summary.memberId === shortcode);

  const visible = result.entries.filter((entry) => {
    const target = targetByFitId.get(entry.id);
    return (
      target !== undefined &&
      (input.scope !== "outing_sets:shows" ||
        input.includeComedy ||
        target.setType !== "comedy")
    );
  });
  const entries = visible.flatMap((entry, index) => {
    const target = targetByFitId.get(entry.id);
    if (!target) return [];
    return [
      {
        rank: index + 1,
        target: targetSummary(target),
        theta: entry.theta,
        se: entry.se,
        sufficient: entry.sufficient,
        perMemberComparisons: participants.map((voter) => ({
          ledgerPartyId: voter.shortcode,
          ledgerPartyName: voter.name,
          comparisons: entry.memberComparisons[voter.shortcode] ?? 0,
        })),
      },
    ];
  });

  return {
    scope: input.scope,
    participatingMembers: participants.map((voter) => ({
      ledgerPartyId: voter.shortcode,
      ledgerPartyName: voter.name,
      activeComparisons: summaryOf(voter.shortcode)?.comparisons ?? 0,
    })),
    sharedTargetCount: entries.length,
    minComparisonsPerMember: input.minComparisonsPerMember,
    sufficient:
      participants.length >= 2 &&
      entries.length > 0 &&
      entries.every((entry) => entry.sufficient),
    entries,
  };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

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
  const member = await resolveRankingMember(db, input.ledgerPartyId, actor);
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
  const member = await resolveRankingMember(db, input.ledgerPartyId, actor);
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
