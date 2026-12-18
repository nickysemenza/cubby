import {
  type LedgerPartyId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { OutingSetType } from "@cubby/schemas/outing-fields";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";

import type { RankingTarget } from "~/domains/ranking/lib/compute-ranking";
import { seedThetaFromRating } from "~/domains/ranking/lib/scale";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  artist,
  outing,
  outingAttendance,
  outingSet,
  outingSetArtist,
  outingSetAttendance,
  place,
} from "~/server/db/schema";

type Db = Database | DrizzleTransaction;

/** Concert sets keep the legacy ranker's prior strength so fitted thetas match it exactly. */
export const SHOW_PRIOR_ALPHA = 2;

interface ShowSetRow {
  setId: string;
  date: string;
  setType: OutingSetType;
  publicSlug: string | null;
  outingName: string;
  outingShortcode: string;
  /** Set place override name, else the outing's place name; null when neither is live. */
  placeName: string | null;
}

const ratingNumber = (value: string | null): number | null =>
  value === null ? null : Number(value);

export function buildShowTargets(
  sets: readonly ShowSetRow[],
  artistNamesBySet: ReadonlyMap<string, readonly string[]>,
  ratingBySet: ReadonlyMap<string, number | null>,
): RankingTarget[] {
  return sets
    .map((set): RankingTarget => {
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
    })
    .toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Query a member's eligible show sets: live non-placeholder sets on live Outings
 * where the member has a live `OutingSetAttendance` row (even if they attended
 * a parent festival, unattended sets stay out). When `publishedOnly` is true,
 * the same member must also have a live published `OutingAttendance` on that
 * set's Outing.
 */
export function buildShowTargetSetsQuery(
  db: Db,
  memberId: LedgerPartyId,
  options: { publishedOnly?: boolean } = {},
) {
  const selectFields = {
    setId: outingSet.id,
    date: outingSet.date,
    setType: outingSet.setType,
    publicSlug: outingSet.publicSlug,
    placeOverrideId: outingSet.placeOverrideId,
    outingName: outing.name,
    outingShortcode: outing.shortcode,
    outingPlaceId: outing.placeId,
    rating: outingSetAttendance.rating,
  };
  const setJoin = and(
    eq(outingSet.id, outingSetAttendance.outingSetId),
    notDeleted(outingSet),
    isNull(outingSet.placeholderLabel),
  );
  const outingJoin = and(eq(outing.id, outingSet.outingId), notDeleted(outing));
  const setAttendanceWhere = and(
    eq(outingSetAttendance.ledgerPartyId, memberId),
    notDeleted(outingSetAttendance),
  );

  if (options.publishedOnly === true) {
    return repositoryQueries(db)
      .select(selectFields)
      .from(outingSetAttendance)
      .innerJoin(outingSet, setJoin)
      .innerJoin(outing, outingJoin)
      .innerJoin(
        outingAttendance,
        and(
          eq(outingAttendance.outingId, outing.id),
          eq(outingAttendance.ledgerPartyId, memberId),
          eq(outingAttendance.publishToSite, true),
          notDeleted(outingAttendance),
        ),
      )
      .where(setAttendanceWhere)
      .orderBy(asc(outingSet.id));
  }

  return repositoryQueries(db)
    .select(selectFields)
    .from(outingSetAttendance)
    .innerJoin(outingSet, setJoin)
    .innerJoin(outing, outingJoin)
    .where(setAttendanceWhere)
    .orderBy(asc(outingSet.id));
}

/**
 * A member's eligible shows: live non-placeholder sets on live Outings with a
 * live member `OutingSetAttendance` (plus a live published `OutingAttendance`
 * for the same member when `publishedOnly` is set), seeded from the member's
 * own set rating.
 */
export async function loadShowTargets(
  db: Db,
  memberId: LedgerPartyId,
  options: { publishedOnly?: boolean } = {},
): Promise<RankingTarget[]> {
  const sets = await buildShowTargetSetsQuery(db, memberId, options);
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
    sets.map((set) => [set.setId, ratingNumber(set.rating)]),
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
