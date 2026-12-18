import type {
  ArtistId,
  ArtistShortcode,
  ExpenseId,
  ExpenseShortcode,
  LedgerPartyId,
  LedgerPartyShortcode,
  OutingId,
  OutingSetId,
  OutingShortcode,
  PlaceId,
  PlaceShortcode,
  ProductId,
  ProductShortcode,
  ProjectId,
  ProjectShortcode,
  PurchaseShortcode,
  RankingComparisonId,
  SpendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import {
  formatPlaceLocality,
  type OutingKind,
  type OutingSetType,
  type OutingTier,
  type PlaceKind,
} from "@cubby/schemas/outing-fields";
import type {
  ArtistCreditConvention,
  ArtistHistoryReport,
  CollectionOverlapReport,
  CollectionOverlapStatus,
  EntertainmentSpendBucket,
  EntertainmentSpendingReport,
  FestivalRecapReport,
  OurTasteReport,
  OutingArtistRef,
  OutingMemberRef,
  OutingPlaceRef,
  OutingReportId,
  OutingSummaryRef,
  PlacesReport,
  PlotOutingsInput,
  PlotOutingsOutput,
  TasteOverTimeReport,
  WorthItReport,
  YearInMusicReport,
} from "@cubby/schemas/plot";
import type { RankingOutcome } from "@cubby/schemas/ranking";

import type { OutingMemberTicketCost } from "~/domains/outing/server/repo/outing-cost";
import {
  computeRanking,
  type StoredComparison,
} from "~/domains/ranking/lib/compute-ranking";
import { fitConsensus } from "~/domains/ranking/lib/consensus";
import { roundStars, starsFromTheta } from "~/domains/ranking/lib/scale";
import { buildShowTargets } from "~/domains/ranking/server/repo/show-targets";
import { createAppError } from "~/server/errors/app-error";

export const PERSONAL_OUTING_REPORTS: ReadonlySet<OutingReportId> = new Set([
  "year_in_music",
  "worth_it",
  "taste_over_time",
]);

export interface ComputePlotOutingsOptions {
  /** Signed-in member's shortcode, used as the default for personal reports. */
  currentMemberShortcode?: LedgerPartyShortcode | null;
}

const CLUSTER_RADIUS_DEGREES = 0.05;
const MS_PER_DAY = 86_400_000;

export interface RawMember {
  id: LedgerPartyId;
  shortcode: LedgerPartyShortcode;
  name: string;
}

export interface RawPlace {
  id: PlaceId;
  shortcode: PlaceShortcode;
  name: string;
  kind: PlaceKind;
  parentPlaceId: PlaceId | null;
  city: string | null;
  region: string | null;
  country: string | null;
  latitude: number | null;
  longitude: number | null;
}

export interface RawArtist {
  id: ArtistId;
  shortcode: ArtistShortcode;
  name: string;
  aliases: string[];
}

export interface RawArtistMemberEdge {
  groupArtistId: ArtistId;
  memberArtistId: ArtistId;
}

export interface RawOuting {
  id: OutingId;
  shortcode: OutingShortcode;
  name: string;
  kind: OutingKind;
  startDate: string;
  endDate: string | null;
  placeId: PlaceId | null;
  projectId: ProjectId | null;
  projectShortcode: ProjectShortcode | null;
  projectName: string | null;
}

export interface RawOutingSet {
  id: OutingSetId;
  outingId: OutingId;
  date: string;
  sortOrder: number;
  setType: OutingSetType;
  stage: string | null;
  placeOverrideId: PlaceId | null;
  placeholderLabel: string | null;
  publicSlug: string | null;
}

export interface RawOutingSetArtist {
  outingSetId: OutingSetId;
  artistId: ArtistId;
  position: number;
}

export interface RawOutingAttendance {
  outingId: OutingId;
  ledgerPartyId: LedgerPartyId;
  tier: OutingTier | null;
  rating: number | null;
  historicalTicketPriceCents: number | null;
}

export interface RawOutingSetAttendance {
  outingSetId: OutingSetId;
  ledgerPartyId: LedgerPartyId;
  rating: number | null;
}

export interface RawRankingComparison {
  id: string;
  ledgerPartyId: LedgerPartyId;
  outingSetAId: OutingSetId;
  outingSetBId: OutingSetId;
  outcome: RankingOutcome;
  createdAt: Date;
  voidedAt: Date | null;
}

export interface RawEntertainmentExpense {
  id: ExpenseId;
  shortcode: ExpenseShortcode;
  name: string;
  date: string | null;
  costCents: number;
  outingId: OutingId | null;
  projectId: ProjectId | null;
  projectShortcode: ProjectShortcode | null;
  projectName: string | null;
  purchaseShortcode: PurchaseShortcode | null;
  spendingCategoryShortcode: SpendingCategoryShortcode | null;
  spendingCategoryName: string | null;
  /** Optional per-member attributed cents keyed by LedgerPartyId. */
  memberShareCentsByParty?: ReadonlyMap<LedgerPartyId, number>;
}

export interface RawOwnedArtistProduct {
  productId: ProductId;
  productShortcode: ProductShortcode;
  productName: string;
  categoryName: string | null;
  ownedQuantity: number;
  artistIds: ArtistId[];
}

export interface OutingsAnalyticsDataset {
  members: readonly RawMember[];
  places: readonly RawPlace[];
  artists: readonly RawArtist[];
  artistMemberEdges: readonly RawArtistMemberEdge[];
  outings: readonly RawOuting[];
  sets: readonly RawOutingSet[];
  setArtists: readonly RawOutingSetArtist[];
  outingAttendances: readonly RawOutingAttendance[];
  setAttendances: readonly RawOutingSetAttendance[];
  comparisons: readonly RawRankingComparison[];
  ticketCosts: ReadonlyMap<string, OutingMemberTicketCost>;
  entertainmentExpenses: readonly RawEntertainmentExpense[];
  ownedArtistProducts: readonly RawOwnedArtistProduct[];
}

interface ResolvedPlace {
  place: RawPlace;
  ref: OutingPlaceRef;
  parentRef: OutingPlaceRef | null;
  effectiveLocality: string | null;
  effectiveLatitude: number | null;
  effectiveLongitude: number | null;
  coordinatesInherited: boolean;
  ancestorIds: PlaceId[];
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function meanOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sum = values.reduce((acc, v) => acc + v, 0);
  return round2(sum / values.length);
}

function quantile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return round2(sorted[0]!);
  const pos = (sorted.length - 1) * p;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  if (lower === upper) return round2(sorted[lower]!);
  const weight = pos - lower;
  return round2(sorted[lower]! * (1 - weight) + sorted[upper]! * weight);
}

function medianInt(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Math.round(sorted[mid]!);
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function distributionBucket(
  key: string,
  label: string,
  values: readonly number[],
  retrospective: boolean,
) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    key,
    label,
    count: sorted.length,
    min: sorted.length > 0 ? round2(sorted[0]!) : null,
    p25: quantile(sorted, 0.25),
    median: quantile(sorted, 0.5),
    p75: quantile(sorted, 0.75),
    max: sorted.length > 0 ? round2(sorted[sorted.length - 1]!) : null,
    mean: meanOf(sorted),
    retrospective,
  };
}

function parsePlainDateMs(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

function resolvePlaces(
  places: readonly RawPlace[],
): Map<PlaceId, ResolvedPlace> {
  const byId = new Map<PlaceId, RawPlace>(places.map((p) => [p.id, p]));
  const resolved = new Map<PlaceId, ResolvedPlace>();

  for (const p of places) {
    let city = p.city;
    let region = p.region;
    let country = p.country;
    let lat = p.latitude;
    let lng = p.longitude;
    let coordinatesInherited = false;
    const ancestorIds: PlaceId[] = [];
    const visited = new Set<PlaceId>([p.id]);
    let cursor = p.parentPlaceId;

    while (cursor !== null && !visited.has(cursor)) {
      visited.add(cursor);
      const parent = byId.get(cursor);
      if (!parent) break;
      ancestorIds.push(parent.id);
      if (city === null && parent.city !== null) city = parent.city;
      if (region === null && parent.region !== null) region = parent.region;
      if (country === null && parent.country !== null) country = parent.country;
      if (
        lat === null &&
        lng === null &&
        parent.latitude !== null &&
        parent.longitude !== null
      ) {
        lat = parent.latitude;
        lng = parent.longitude;
        coordinatesInherited = true;
      }
      cursor = parent.parentPlaceId;
    }

    const effectiveLocality = formatPlaceLocality({ city, region, country });
    const ref: OutingPlaceRef = {
      id: p.shortcode,
      name: p.name,
      kind: p.kind,
      locality: effectiveLocality,
    };

    resolved.set(p.id, {
      place: p,
      ref,
      parentRef: null,
      effectiveLocality,
      effectiveLatitude: lat,
      effectiveLongitude: lng,
      coordinatesInherited,
      ancestorIds,
    });
  }

  for (const entry of resolved.values()) {
    if (entry.place.parentPlaceId) {
      entry.parentRef = resolved.get(entry.place.parentPlaceId)?.ref ?? null;
    }
  }

  return resolved;
}

function buildArtistCreditGraph(edges: readonly RawArtistMemberEdge[]) {
  const membersByGroup = new Map<ArtistId, ArtistId[]>();
  const groupsByMember = new Map<ArtistId, ArtistId[]>();
  for (const edge of edges) {
    const members = membersByGroup.get(edge.groupArtistId) ?? [];
    members.push(edge.memberArtistId);
    membersByGroup.set(edge.groupArtistId, members);

    const groups = groupsByMember.get(edge.memberArtistId) ?? [];
    groups.push(edge.groupArtistId);
    groupsByMember.set(edge.memberArtistId, groups);
  }

  const getDescendantMembers = (groupId: ArtistId): ArtistId[] => {
    const seen = new Set<ArtistId>();
    const stack = [...(membersByGroup.get(groupId) ?? [])];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (seen.has(current) || current === groupId) continue;
      seen.add(current);
      for (const child of membersByGroup.get(current) ?? []) {
        stack.push(child);
      }
    }
    return [...seen];
  };

  const getAncestorGroups = (memberId: ArtistId): ArtistId[] => {
    const seen = new Set<ArtistId>();
    const stack = [...(groupsByMember.get(memberId) ?? [])];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (seen.has(current) || current === memberId) continue;
      seen.add(current);
      for (const parent of groupsByMember.get(current) ?? []) {
        stack.push(parent);
      }
    }
    return [...seen];
  };

  return {
    membersByGroup,
    groupsByMember,
    getDescendantMembers,
    getAncestorGroups,
  };
}

/**
 * Resolve credited artists for a single set under the chosen credit convention,
 * deduplicated per set so `"direct"` always takes precedence over `"group_member"`.
 */
function resolveSetArtistCredits(
  billedArtistIds: readonly ArtistId[],
  convention: ArtistCreditConvention,
  graph: ReturnType<typeof buildArtistCreditGraph>,
): Map<ArtistId, "direct" | "group_member"> {
  const credits = new Map<ArtistId, "direct" | "group_member">();
  for (const id of billedArtistIds) {
    credits.set(id, "direct");
  }
  if (convention === "include_group_members") {
    for (const billedId of billedArtistIds) {
      for (const memberId of graph.getDescendantMembers(billedId)) {
        if (!credits.has(memberId)) {
          credits.set(memberId, "group_member");
        }
      }
    }
  }
  return credits;
}

export interface EntertainmentBucketClassification {
  bucket: EntertainmentSpendBucket;
  /** True when no explicit bucket or non-ticket keyword matched and the row defaulted to `other_trip`. */
  ambiguous: boolean;
}

/**
 * Classifies an entertainment expense into a spend bucket strictly from
 * explicit name/category signals. Never guesses `tickets` solely because an
 * expense is linked to an outing; ambiguous rows land in `other_trip` with
 * `ambiguous: true` so reports can disclose them explicitly.
 */
export function classifyEntertainmentExpense(input: {
  name: string;
  spendingCategoryName: string | null;
  hasOutingLink?: boolean;
}): EntertainmentBucketClassification {
  const haystack =
    `${input.spendingCategoryName ?? ""} ${input.name}`.toLowerCase();
  if (
    /\b(hotel|lodging|airbnb|vrbo|motel|resort|hostel|camp|camping|inn|suite|stay)\b/.test(
      haystack,
    )
  ) {
    return { bucket: "lodging", ambiguous: false };
  }
  if (
    /\b(flight|airfare|airline|uber|lyft|rideshare|taxi|parking|shuttle|train|amtrak|rail|transit|rental car|gas|fuel|toll|baggage|travel)\b/.test(
      haystack,
    )
  ) {
    return { bucket: "travel", ambiguous: false };
  }
  if (
    /\b(ticket|tickets|pass|passes|wristband|vip|ga|admission|box office)\b/.test(
      haystack,
    )
  ) {
    return { bucket: "tickets", ambiguous: false };
  }
  if (
    /\b(merch|merchandise|shirt|tee|hoodie|vinyl|poster|food|drink|dinner|lunch|bar|beer|cocktail|concession|snack)\b/.test(
      haystack,
    )
  ) {
    return { bucket: "other_trip", ambiguous: false };
  }
  return { bucket: "other_trip", ambiguous: true };
}

export function classifyEntertainmentExpenseBucket(input: {
  name: string;
  spendingCategoryName: string | null;
  hasOutingLink: boolean;
}): EntertainmentSpendBucket {
  return classifyEntertainmentExpense(input).bucket;
}

function monthKey(date: string): string {
  return date.slice(0, 7);
}

function listMonthsInRange(dateFrom: string, dateTo: string): string[] {
  const [startYear, startMonth] = dateFrom.split("-").map(Number);
  const [endYear, endMonth] = dateTo.split("-").map(Number);
  if (!startYear || !startMonth || !endYear || !endMonth) return [];
  const months: string[] = [];
  let y = startYear;
  let m = startMonth;
  while (y < endYear || (y === endYear && m <= endMonth)) {
    months.push(`${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return months;
}

function inDateRange(date: string, dateFrom: string, dateTo: string): boolean {
  return date >= dateFrom && date <= dateTo;
}

function outingOverlapsRange(
  o: Pick<RawOuting, "startDate" | "endDate">,
  dateFrom: string,
  dateTo: string,
): boolean {
  const end = o.endDate ?? o.startDate;
  return o.startDate <= dateTo && end >= dateFrom;
}

/**
 * Pure, zero-I/O computation of the selected Section 3A Outings report or
 * cross-domain analysis. Only computes the requested report.
 */
export function computePlotOutings(
  dataset: OutingsAnalyticsDataset,
  input: PlotOutingsInput,
  options: ComputePlotOutingsOptions = {},
): PlotOutingsOutput {
  const report: OutingReportId = input.report ?? "year_in_music";
  const warnings: string[] = [];
  const memberById = new Map<LedgerPartyId, RawMember>(
    dataset.members.map((m) => [m.id, m]),
  );
  const memberByShortcode = new Map<LedgerPartyShortcode, RawMember>(
    dataset.members.map((m) => [m.shortcode, m]),
  );
  const memberRef = (id: LedgerPartyId): OutingMemberRef | null => {
    const m = memberById.get(id);
    return m ? { id: m.shortcode, name: m.name } : null;
  };
  const allMemberRefs: OutingMemberRef[] = [...dataset.members]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((m) => ({ id: m.shortcode, name: m.name }));

  // Reject unknown member shortcodes instead of widening to the full household.
  if (input.member && !memberByShortcode.has(input.member)) {
    throw createAppError(
      "LEDGER_PARTY_NOT_FOUND",
      `Ledger party not found: ${input.member}`,
    );
  }
  if (input.compareMemberA && !memberByShortcode.has(input.compareMemberA)) {
    throw createAppError(
      "LEDGER_PARTY_NOT_FOUND",
      `Ledger party not found: ${input.compareMemberA}`,
    );
  }
  if (input.compareMemberB && !memberByShortcode.has(input.compareMemberB)) {
    throw createAppError(
      "LEDGER_PARTY_NOT_FOUND",
      `Ledger party not found: ${input.compareMemberB}`,
    );
  }
  if (
    input.compareMemberA &&
    input.compareMemberB &&
    input.compareMemberA === input.compareMemberB
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Choose two different household members to compare.",
    );
  }

  const currentMember = options.currentMemberShortcode
    ? (memberByShortcode.get(options.currentMemberShortcode) ?? null)
    : null;

  const selectedMember = input.member
    ? (memberByShortcode.get(input.member) ?? null)
    : PERSONAL_OUTING_REPORTS.has(report)
      ? currentMember
      : null;

  const selectedPartyId = selectedMember?.id ?? null;
  const memberScopeLabel = selectedMember
    ? selectedMember.name
    : "All household members";

  const resolvedPlaces = resolvePlaces(dataset.places);
  const artistById = new Map<ArtistId, RawArtist>(
    dataset.artists.map((a) => [a.id, a]),
  );
  const artistByShortcode = new Map<ArtistShortcode, RawArtist>(
    dataset.artists.map((a) => [a.shortcode, a]),
  );
  const artistRef = (id: ArtistId): OutingArtistRef | null => {
    const a = artistById.get(id);
    return a ? { id: a.shortcode, name: a.name } : null;
  };
  const creditGraph = buildArtistCreditGraph(dataset.artistMemberEdges);

  const outingById = new Map<OutingId, RawOuting>(
    dataset.outings.map((o) => [o.id, o]),
  );
  const outingByShortcode = new Map<OutingShortcode, RawOuting>(
    dataset.outings.map((o) => [o.shortcode, o]),
  );
  const outingRef = (o: RawOuting): OutingSummaryRef => ({
    id: o.shortcode,
    name: o.name,
    kind: o.kind,
    startDate: o.startDate,
    endDate: o.endDate,
    place: o.placeId ? (resolvedPlaces.get(o.placeId)?.ref ?? null) : null,
  });

  // Group sets by outing in recorded order
  const setsByOuting = new Map<OutingId, RawOutingSet[]>();
  const setById = new Map<OutingSetId, RawOutingSet>();
  for (const s of dataset.sets) {
    setById.set(s.id, s);
    const list = setsByOuting.get(s.outingId) ?? [];
    list.push(s);
    setsByOuting.set(s.outingId, list);
  }
  for (const list of setsByOuting.values()) {
    list.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.sortOrder - b.sortOrder ||
        a.id.localeCompare(b.id),
    );
  }

  // Sets are children of outings. Link report rows by scheduled position
  // within this response without exposing the database key.
  const setKeys = new Map<OutingSetId, string>();
  for (const [id, sets] of setsByOuting) {
    const parent = outingById.get(id);
    if (parent)
      sets.forEach((set, index) =>
        setKeys.set(set.id, `${parent.shortcode}/${index + 1}`),
      );
  }
  const setKey = (id: OutingSetId) => {
    const key = setKeys.get(id);
    if (!key) throw new Error("Cannot link a set without its outing");
    return key;
  };
  // Ordered billed artists per set
  const billedArtistIdsBySet = new Map<OutingSetId, ArtistId[]>();
  const sortedSetArtists = [...dataset.setArtists].sort(
    (a, b) => a.position - b.position,
  );
  for (const sa of sortedSetArtists) {
    if (!artistById.has(sa.artistId)) continue;
    const list = billedArtistIdsBySet.get(sa.outingSetId) ?? [];
    if (!list.includes(sa.artistId)) list.push(sa.artistId);
    billedArtistIdsBySet.set(sa.outingSetId, list);
  }

  const setLabel = (s: RawOutingSet): string => {
    const billed = (billedArtistIdsBySet.get(s.id) ?? [])
      .map((id) => artistById.get(id)?.name)
      .filter((name): name is string => Boolean(name));
    if (billed.length > 0) return billed.join(" + ");
    return s.placeholderLabel?.trim() || "Untitled set";
  };

  // Attendances indexed by outing & set
  const attendancesByOuting = new Map<OutingId, RawOutingAttendance[]>();
  const outingAttendeeSet = new Map<OutingId, Set<LedgerPartyId>>();
  for (const att of dataset.outingAttendances) {
    if (!memberById.has(att.ledgerPartyId)) continue;
    const list = attendancesByOuting.get(att.outingId) ?? [];
    list.push(att);
    attendancesByOuting.set(att.outingId, list);
    const set = outingAttendeeSet.get(att.outingId) ?? new Set<LedgerPartyId>();
    set.add(att.ledgerPartyId);
    outingAttendeeSet.set(att.outingId, set);
  }

  const setAttendancesBySet = new Map<OutingSetId, RawOutingSetAttendance[]>();
  const setAttendanceByKey = new Map<string, RawOutingSetAttendance>();
  const outingSetAttendeeSet = new Map<OutingId, Set<LedgerPartyId>>();
  for (const sa of dataset.setAttendances) {
    if (!memberById.has(sa.ledgerPartyId)) continue;
    const list = setAttendancesBySet.get(sa.outingSetId) ?? [];
    list.push(sa);
    setAttendancesBySet.set(sa.outingSetId, list);
    setAttendanceByKey.set(`${sa.outingSetId}:${sa.ledgerPartyId}`, sa);
    const s = setById.get(sa.outingSetId);
    if (s) {
      const attendees =
        outingSetAttendeeSet.get(s.outingId) ?? new Set<LedgerPartyId>();
      attendees.add(sa.ledgerPartyId);
      outingSetAttendeeSet.set(s.outingId, attendees);
    }
  }

  // Member scoping helpers:
  // - Outing attendance includes set-only attendees (seeing a set proves a visit).
  //   Household-wide scope still requires at least one actual attendee.
  // - Confirmed set attendance requires an explicit OutingSetAttendance row;
  //   we NEVER infer set attendance from a festival (or outing) visit.
  const memberAttendedOuting = (
    outingId: OutingId,
    partyId: LedgerPartyId | null,
  ): boolean => {
    if (!partyId) {
      return (
        (outingAttendeeSet.get(outingId)?.size ?? 0) > 0 ||
        (outingSetAttendeeSet.get(outingId)?.size ?? 0) > 0
      );
    }
    return (
      (outingAttendeeSet.get(outingId)?.has(partyId) ?? false) ||
      (outingSetAttendeeSet.get(outingId)?.has(partyId) ?? false)
    );
  };

  const memberConfirmedSetAttendance = (
    s: RawOutingSet,
    partyId: LedgerPartyId | null,
  ): boolean => {
    if (!partyId) {
      return (setAttendancesBySet.get(s.id)?.length ?? 0) > 0;
    }
    return setAttendanceByKey.has(`${s.id}:${partyId}`);
  };

  const computeFirstSightings = () => {
    const allHistorySets = dataset.sets
      .filter(
        (s) =>
          outingById.has(s.outingId) &&
          memberConfirmedSetAttendance(s, selectedPartyId),
      )
      .sort(
        (a, b) =>
          a.date.localeCompare(b.date) ||
          a.sortOrder - b.sortOrder ||
          a.id.localeCompare(b.id),
      );

    const firstSeenDateByArtist = new Map<ArtistId, string>();
    const totalSetsEverByArtist = new Map<ArtistId, number>();

    for (const s of allHistorySets) {
      const billed = billedArtistIdsBySet.get(s.id) ?? [];
      const credits = resolveSetArtistCredits(
        billed,
        input.creditConvention,
        creditGraph,
      );
      for (const artistId of credits.keys()) {
        const prev = firstSeenDateByArtist.get(artistId);
        if (!prev || s.date < prev) {
          firstSeenDateByArtist.set(artistId, s.date);
        }
        totalSetsEverByArtist.set(
          artistId,
          (totalSetsEverByArtist.get(artistId) ?? 0) + 1,
        );
      }
    }
    return { firstSeenDateByArtist, totalSetsEverByArtist };
  };

  const computeRankingFits = () => {
    const artistNamesBySet = new Map<string, string[]>();
    for (const [setId, artistIds] of billedArtistIdsBySet) {
      artistNamesBySet.set(
        setId,
        artistIds
          .map((id) => artistById.get(id)?.name)
          .filter((name): name is string => Boolean(name)),
      );
    }

    const storedComparisonsByMember = new Map<
      LedgerPartyId,
      StoredComparison[]
    >();
    for (const c of dataset.comparisons) {
      const list = storedComparisonsByMember.get(c.ledgerPartyId) ?? [];
      list.push({
        id: c.id as RankingComparisonId,
        aId: c.outingSetAId,
        bId: c.outingSetBId,
        outcome: c.outcome,
        isRecheck: false,
        idempotencyKey: c.id,
        createdAt: c.createdAt,
        updatedAt: c.createdAt,
        voidedAt: c.voidedAt,
      });
      storedComparisonsByMember.set(c.ledgerPartyId, list);
    }

    const fittedStarsByMemberSet = new Map<string, number>();
    const comparisonCountByMemberSet = new Map<string, number>();
    const eligibleActiveCountByMember = new Map<LedgerPartyId, number>();
    const fitIdBySetId = new Map<OutingSetId, string>();

    const consensusMemberInputs: {
      memberId: string;
      items: { id: string; seedTheta?: number }[];
      comparisons: { a: string; b: string; winner: string | null }[];
    }[] = [];

    // Match rankingConsensus member ordering (sorted by shortcode).
    const membersByShortcode = [...dataset.members].sort((a, b) =>
      a.shortcode < b.shortcode ? -1 : a.shortcode > b.shortcode ? 1 : 0,
    );

    for (const member of membersByShortcode) {
      // Exact #5428 attended-set eligibility (matches loadShowTargets):
      // live, non-placeholder sets on live outings where the member has an
      // explicit OutingSetAttendance row. OutingAttendance alone never qualifies.
      const eligibleSets = dataset.sets.filter(
        (s) =>
          outingById.has(s.outingId) &&
          s.placeholderLabel === null &&
          setAttendanceByKey.has(`${s.id}:${member.id}`),
      );
      const ratingBySet = new Map<string, number | null>(
        eligibleSets.map((s) => [
          s.id,
          setAttendanceByKey.get(`${s.id}:${member.id}`)?.rating ?? null,
        ]),
      );
      const targets = buildShowTargets(
        eligibleSets.map((s) => {
          const parentOuting = outingById.get(s.outingId)!;
          const placeName =
            (s.placeOverrideId
              ? (resolvedPlaces.get(s.placeOverrideId)?.place.name ?? null)
              : null) ??
            (parentOuting.placeId
              ? (resolvedPlaces.get(parentOuting.placeId)?.place.name ?? null)
              : null);
          return {
            setId: s.id,
            date: s.date,
            setType: s.setType,
            publicSlug: s.publicSlug,
            outingName: parentOuting.name,
            outingShortcode: parentOuting.shortcode,
            placeName,
          };
        }),
        artistNamesBySet,
        ratingBySet,
      );

      for (const target of targets) {
        fitIdBySetId.set(target.internalId as OutingSetId, target.fitId);
      }

      const computation = computeRanking({
        targets,
        comparisons: storedComparisonsByMember.get(member.id) ?? [],
        rankedFitIds: targets.map((t) => t.fitId),
        sortKey: (_id, theta) => starsFromTheta(theta),
      });

      eligibleActiveCountByMember.set(member.id, computation.judged.length);

      for (const target of targets) {
        const entry = computation.fit.items.get(target.fitId);
        if (entry && entry.comparisons > 0) {
          fittedStarsByMemberSet.set(
            `${member.id}:${target.internalId}`,
            roundStars(starsFromTheta(entry.theta)),
          );
          comparisonCountByMemberSet.set(
            `${member.id}:${target.internalId}`,
            entry.comparisons,
          );
        }
      }

      if (computation.judged.length > 0) {
        consensusMemberInputs.push({
          memberId: member.shortcode,
          items: targets.map((t) => ({
            id: t.fitId,
            seedTheta: t.seedTheta,
          })),
          comparisons: computation.judged.map((j) => ({
            a: j.a,
            b: j.b,
            winner: j.winner,
          })),
        });
      }
    }

    const consensusResult = fitConsensus({ members: consensusMemberInputs });
    const consensusByFitId = new Map(
      consensusResult.entries.map((e) => [e.id, e]),
    );

    return {
      fittedStarsByMemberSet,
      comparisonCountByMemberSet,
      eligibleActiveCountByMember,
      fitIdBySetId,
      consensusByFitId,
      consensusPoolCount: consensusResult.entries.length,
      consensusSufficientCount: consensusResult.entries.filter(
        (e) => e.sufficient,
      ).length,
    };
  };

  const baseOutput: PlotOutingsOutput = {
    report,
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    member: selectedMember
      ? { id: selectedMember.shortcode, name: selectedMember.name }
      : null,
    members: allMemberRefs,
    warnings,
  };

  switch (report) {
    case "year_in_music": {
      const { firstSeenDateByArtist, totalSetsEverByArtist } =
        computeFirstSightings();
      return {
        ...baseOutput,
        yearInMusic: computeYearInMusic({
          dataset,
          input,
          selectedPartyId,
          memberScopeLabel,
          outingById,
          outingRef,
          artistRef,
          billedArtistIdsBySet,
          creditGraph,
          firstSeenDateByArtist,
          totalSetsEverByArtist,
          memberAttendedOuting,
          memberConfirmedSetAttendance,
        }),
      };
    }
    case "festival_recap": {
      const { firstSeenDateByArtist } = computeFirstSightings();
      return {
        ...baseOutput,
        festivalRecap: computeFestivalRecap({
          setKey,
          dataset,
          input,
          memberScopeLabel,
          outingByShortcode,
          outingRef,
          setsByOuting,
          billedArtistIdsBySet,
          setLabel,
          attendancesByOuting,
          setAttendancesBySet,
          outingSetAttendeeSet,
          memberRef,
          artistRef,
          creditGraph,
          firstSeenDateByArtist,
        }),
      };
    }
    case "artist_history": {
      const { fittedStarsByMemberSet } = computeRankingFits();
      return {
        ...baseOutput,
        artistHistory: computeArtistHistory({
          setKey,
          dataset,
          input,
          selectedPartyId,
          memberScopeLabel,
          artistById,
          artistByShortcode,
          artistRef,
          outingById,
          outingRef,
          resolvedPlaces,
          billedArtistIdsBySet,
          setAttendancesBySet,
          fittedStarsByMemberSet,
          memberRef,
          creditGraph,
          memberConfirmedSetAttendance,
        }),
      };
    }
    case "our_taste": {
      const {
        fittedStarsByMemberSet,
        comparisonCountByMemberSet,
        eligibleActiveCountByMember,
        fitIdBySetId,
        consensusByFitId,
        consensusPoolCount,
        consensusSufficientCount,
      } = computeRankingFits();
      return {
        ...baseOutput,
        ourTaste: computeOurTaste({
          setKey,
          dataset,
          input,
          currentMember,
          memberByShortcode,
          outingById,
          outingRef,
          billedArtistIdsBySet,
          artistRef,
          setLabel,
          setAttendanceByKey,
          fittedStarsByMemberSet,
          comparisonCountByMemberSet,
          eligibleActiveCountByMember,
          fitIdBySetId,
          consensusByFitId,
          consensusPoolCount,
          consensusSufficientCount,
        }),
      };
    }
    case "worth_it": {
      return {
        ...baseOutput,
        worthIt: computeWorthIt({
          dataset,
          input,
          selectedPartyId,
          memberScopeLabel,
          outingRef,
          memberRef,
          setsByOuting,
          attendancesByOuting,
          outingSetAttendeeSet,
          setAttendanceByKey,
        }),
      };
    }
    case "places": {
      return {
        ...baseOutput,
        places: computePlaces({
          dataset,
          input,
          selectedPartyId,
          memberScopeLabel,
          outingById,
          resolvedPlaces,
          memberAttendedOuting,
          memberConfirmedSetAttendance,
        }),
      };
    }
    case "taste_over_time": {
      const activeComparisons = dataset.comparisons.filter(
        (c) => c.voidedAt === null,
      );
      return {
        ...baseOutput,
        tasteOverTime: computeTasteOverTime({
          dataset,
          input,
          selectedPartyId,
          memberScopeLabel,
          outingById,
          setById,
          setAttendanceByKey,
          activeComparisons,
        }),
      };
    }
    case "entertainment_spending": {
      return {
        ...baseOutput,
        entertainmentSpending: computeEntertainmentSpending({
          dataset,
          input,
          selectedPartyId,
          memberScopeLabel,
          outingById,
          outingRef,
          warnings,
        }),
      };
    }
    case "collection_overlap": {
      return {
        ...baseOutput,
        collectionOverlap: computeCollectionOverlap({
          dataset,
          input,
          selectedPartyId,
          memberScopeLabel,
          outingById,
          artistById,
          artistRef,
          billedArtistIdsBySet,
          creditGraph,
          memberConfirmedSetAttendance,
        }),
      };
    }
  }
}

// ─── Report 1: My year in music ──────────────────────────────────────────────

function computeYearInMusic(args: {
  dataset: OutingsAnalyticsDataset;
  input: PlotOutingsInput;
  selectedPartyId: LedgerPartyId | null;
  memberScopeLabel: string;
  outingById: Map<OutingId, RawOuting>;
  outingRef: (o: RawOuting) => OutingSummaryRef;
  artistRef: (id: ArtistId) => OutingArtistRef | null;
  billedArtistIdsBySet: Map<OutingSetId, ArtistId[]>;
  creditGraph: ReturnType<typeof buildArtistCreditGraph>;
  firstSeenDateByArtist: Map<ArtistId, string>;
  totalSetsEverByArtist: Map<ArtistId, number>;
  memberAttendedOuting: (
    outingId: OutingId,
    partyId: LedgerPartyId | null,
  ) => boolean;
  memberConfirmedSetAttendance: (
    s: RawOutingSet,
    partyId: LedgerPartyId | null,
  ) => boolean;
}): YearInMusicReport {
  const { input, selectedPartyId } = args;
  const windowOutings = args.dataset.outings.filter(
    (o) =>
      inDateRange(o.startDate, input.dateFrom, input.dateTo) &&
      args.memberAttendedOuting(o.id, selectedPartyId),
  );
  const windowSets = args.dataset.sets.filter(
    (s) =>
      args.outingById.has(s.outingId) &&
      inDateRange(s.date, input.dateFrom, input.dateTo) &&
      args.memberConfirmedSetAttendance(s, selectedPartyId),
  );
  const unconfirmedWindowSets = args.dataset.sets.filter(
    (s) =>
      args.outingById.has(s.outingId) &&
      inDateRange(s.date, input.dateFrom, input.dateTo) &&
      !args.memberConfirmedSetAttendance(s, selectedPartyId) &&
      args.memberAttendedOuting(s.outingId, selectedPartyId),
  );

  const months = listMonthsInRange(input.dateFrom, input.dateTo);
  const monthBuckets = new Map(
    months.map((month) => [
      month,
      {
        month,
        shows: new Set<OutingId>(),
        festivals: new Set<OutingId>(),
        setsCount: 0,
        uniqueActs: new Set<ArtistId>(),
        firstSightings: new Set<ArtistId>(),
        repeats: new Set<ArtistId>(),
      },
    ]),
  );

  const ensureBucket = (m: string) => {
    let b = monthBuckets.get(m);
    if (!b) {
      b = {
        month: m,
        shows: new Set<OutingId>(),
        festivals: new Set<OutingId>(),
        setsCount: 0,
        uniqueActs: new Set<ArtistId>(),
        firstSightings: new Set<ArtistId>(),
        repeats: new Set<ArtistId>(),
      };
      monthBuckets.set(m, b);
    }
    return b;
  };

  for (const o of windowOutings) {
    const b = ensureBucket(monthKey(o.startDate));
    if (o.kind === "festival") {
      b.festivals.add(o.id);
    } else {
      b.shows.add(o.id);
    }
  }

  const artistAgg = new Map<
    ArtistId,
    {
      setsInWindow: number;
      directSetsInWindow: number;
      groupCreditSetsInWindow: number;
      outingIds: Set<OutingId>;
    }
  >();
  const outingSetCounts = new Map<OutingId, number>();
  const outingUniqueActs = new Map<OutingId, Set<ArtistId>>();
  const windowUniqueActs = new Set<ArtistId>();
  const windowFirstSightings = new Set<ArtistId>();
  const windowRepeats = new Set<ArtistId>();

  for (const s of windowSets) {
    const b = ensureBucket(monthKey(s.date));
    b.setsCount += 1;
    outingSetCounts.set(s.outingId, (outingSetCounts.get(s.outingId) ?? 0) + 1);
    const actSet = outingUniqueActs.get(s.outingId) ?? new Set<ArtistId>();

    const billed = args.billedArtistIdsBySet.get(s.id) ?? [];
    const credits = resolveSetArtistCredits(
      billed,
      input.creditConvention,
      args.creditGraph,
    );
    for (const [artistId, creditType] of credits) {
      windowUniqueActs.add(artistId);
      actSet.add(artistId);
      b.uniqueActs.add(artistId);

      const firstDate = args.firstSeenDateByArtist.get(artistId);
      const isFirstInWindow =
        firstDate !== undefined &&
        inDateRange(firstDate, input.dateFrom, input.dateTo);
      if (isFirstInWindow) {
        windowFirstSightings.add(artistId);
        if (monthKey(firstDate) === b.month) {
          b.firstSightings.add(artistId);
        } else {
          b.repeats.add(artistId);
        }
      } else {
        windowRepeats.add(artistId);
        b.repeats.add(artistId);
      }

      const agg = artistAgg.get(artistId) ?? {
        setsInWindow: 0,
        directSetsInWindow: 0,
        groupCreditSetsInWindow: 0,
        outingIds: new Set<OutingId>(),
      };
      agg.setsInWindow += 1;
      if (creditType === "direct") agg.directSetsInWindow += 1;
      else agg.groupCreditSetsInWindow += 1;
      agg.outingIds.add(s.outingId);
      artistAgg.set(artistId, agg);
    }
    outingUniqueActs.set(s.outingId, actSet);
  }

  const festivalsCount = windowOutings.filter(
    (o) => o.kind === "festival",
  ).length;
  const showsCount = windowOutings.length - festivalsCount;

  const monthly = [...monthBuckets.values()]
    .sort((a, b) => a.month.localeCompare(b.month))
    .map((b) => ({
      month: b.month,
      showsCount: b.shows.size,
      festivalsCount: b.festivals.size,
      setsCount: b.setsCount,
      uniqueActsCount: b.uniqueActs.size,
      firstSightingsCount: b.firstSightings.size,
      repeatsCount: b.repeats.size,
    }));

  const artists = [...artistAgg.entries()]
    .map(([artistId, agg]) => {
      const ref = args.artistRef(artistId);
      if (!ref) return null;
      const firstSeenDate =
        args.firstSeenDateByArtist.get(artistId) ?? input.dateFrom;
      const isFirstSightingInWindow = inDateRange(
        firstSeenDate,
        input.dateFrom,
        input.dateTo,
      );
      const outings = [...agg.outingIds]
        .map((oid) => args.outingById.get(oid))
        .filter((o): o is RawOuting => Boolean(o))
        .sort((a, b) => b.startDate.localeCompare(a.startDate))
        .map(args.outingRef);
      return {
        artist: ref,
        setsInWindow: agg.setsInWindow,
        totalSetsEver:
          args.totalSetsEverByArtist.get(artistId) ?? agg.setsInWindow,
        firstSeenDate,
        isFirstSightingInWindow,
        directSetsInWindow: agg.directSetsInWindow,
        groupCreditSetsInWindow: agg.groupCreditSetsInWindow,
        outings,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null)
    .sort(
      (a, b) =>
        b.setsInWindow - a.setsInWindow ||
        b.totalSetsEver - a.totalSetsEver ||
        a.artist.name.localeCompare(b.artist.name),
    );

  const outings = [...windowOutings]
    .sort(
      (a, b) =>
        b.startDate.localeCompare(a.startDate) || a.name.localeCompare(b.name),
    )
    .map((o) => ({
      ...args.outingRef(o),
      setCount: outingSetCounts.get(o.id) ?? 0,
      uniqueActCount: outingUniqueActs.get(o.id)?.size ?? 0,
    }));

  return {
    summary: {
      outingsCount: windowOutings.length,
      showsCount,
      festivalsCount,
      setsCount: windowSets.length,
      unconfirmedSetsCount: unconfirmedWindowSets.length,
      uniqueActsCount: windowUniqueActs.size,
      firstSightingsCount: windowFirstSightings.size,
      repeatsCount: windowRepeats.size,
    },
    monthly,
    artists,
    outings,
    howCalculated: {
      formula: `Scoped to ${args.memberScopeLabel}. Counts distinct attended outings (via OutingAttendance or OutingSetAttendance; each multi-day festival counted once on its start month) and confirmed sets seen (OutingSetAttendance only; festival visits never imply set attendance). First sightings are resolved across all recorded history before filtering to the selected period.`,
      source:
        "Outing, OutingSet, OutingSetArtist, OutingAttendance, OutingSetAttendance",
      dateBasis: `Outing startDate for shows/festivals; OutingSet civil date for confirmed sets (${input.dateFrom} to ${input.dateTo}).`,
      exclusions: [
        "Soft-deleted outings, sets, and artist credits are excluded.",
        unconfirmedWindowSets.length > 0
          ? `${unconfirmedWindowSets.length} set(s) on attended outings lack recorded OutingSetAttendance and are tracked separately as unconfirmed rather than assumed attended.`
          : "Only sets with explicit OutingSetAttendance are counted as confirmed sets seen.",
        input.creditConvention === "include_group_members"
          ? "Group-member credits are included and deduplicated per set."
          : "Only directly billed acts are counted (switch credit convention to include group members).",
      ],
    },
  };
}

// ─── Report 2: Festival recap ────────────────────────────────────────────────

function computeFestivalRecap(args: {
  setKey: (id: OutingSetId) => string;
  dataset: OutingsAnalyticsDataset;
  input: PlotOutingsInput;
  memberScopeLabel: string;
  outingByShortcode: Map<OutingShortcode, RawOuting>;
  outingRef: (o: RawOuting) => OutingSummaryRef;
  setsByOuting: Map<OutingId, RawOutingSet[]>;
  billedArtistIdsBySet: Map<OutingSetId, ArtistId[]>;
  setLabel: (s: RawOutingSet) => string;
  attendancesByOuting: Map<OutingId, RawOutingAttendance[]>;
  setAttendancesBySet: Map<OutingSetId, RawOutingSetAttendance[]>;
  outingSetAttendeeSet: Map<OutingId, Set<LedgerPartyId>>;
  memberRef: (id: LedgerPartyId) => OutingMemberRef | null;
  artistRef: (id: ArtistId) => OutingArtistRef | null;
  creditGraph: ReturnType<typeof buildArtistCreditGraph>;
  firstSeenDateByArtist: Map<ArtistId, string>;
}): FestivalRecapReport {
  const allFestivals = args.dataset.outings
    .filter((o) => o.kind === "festival")
    .sort(
      (a, b) =>
        b.startDate.localeCompare(a.startDate) || a.name.localeCompare(b.name),
    );

  const windowFestivals = allFestivals.filter((o) =>
    outingOverlapsRange(o, args.input.dateFrom, args.input.dateTo),
  );

  const selected =
    (args.input.festivalId
      ? args.outingByShortcode.get(args.input.festivalId)
      : null) ??
    windowFestivals[0] ??
    allFestivals[0] ??
    null;

  const availableFestivals = allFestivals.map(args.outingRef);

  if (!selected) {
    return {
      selectedFestival: null,
      availableFestivals,
      days: [],
      stages: [],
      heatmap: [],
      sets: [],
      favorites: [],
      discoveries: [],
      attendanceSummary: {
        festivalAttendees: [],
        sharedSetsCount: 0,
        individualSetsCount: 0,
        unrecordedSetsCount: 0,
        note: "No festival outings recorded yet.",
      },
      howCalculated: {
        formula:
          "Day × stage heatmap and recorded-order set list for one festival.",
        source:
          "Outing (kind = festival), OutingSet, OutingAttendance, OutingSetAttendance",
        dateBasis:
          "OutingSet civil date in recorded sortOrder (no invented time slots).",
        exclusions: ["No festival records available."],
      },
    };
  }

  const festivalSets = args.setsByOuting.get(selected.id) ?? [];
  const festivalAttendances = args.attendancesByOuting.get(selected.id) ?? [];
  const festivalAttendeeIds = new Set<LedgerPartyId>([
    ...festivalAttendances.map((a) => a.ledgerPartyId),
    ...(args.outingSetAttendeeSet.get(selected.id) ?? []),
  ]);
  const festivalAttendees = [...festivalAttendeeIds]
    .map((id) => args.memberRef(id))
    .filter((m): m is OutingMemberRef => m !== null)
    .sort((a, b) => a.name.localeCompare(b.name));

  const festivalSetDates = new Set(festivalSets.map((s) => s.date));
  const days = [...festivalSetDates].sort((a, b) => a.localeCompare(b));
  const stageSet = new Set<string>();
  const discoveries: FestivalRecapReport["discoveries"] = [];
  const seenDiscoveryArtists = new Set<ArtistId>();

  const setRows: FestivalRecapReport["sets"] = festivalSets.map((s) => {
    const stageLabel = s.stage?.trim() || "Unassigned stage";
    stageSet.add(stageLabel);
    const billedIds = args.billedArtistIdsBySet.get(s.id) ?? [];
    const artists = billedIds
      .map(args.artistRef)
      .filter((a): a is OutingArtistRef => a !== null);

    const credits = resolveSetArtistCredits(
      billedIds,
      args.input.creditConvention,
      args.creditGraph,
    );
    const discoveryArtistIds: ArtistShortcode[] = [];
    for (const artistId of credits.keys()) {
      const firstDate = args.firstSeenDateByArtist.get(artistId);
      if (firstDate && firstDate === s.date) {
        const ref = args.artistRef(artistId);
        if (ref) {
          discoveryArtistIds.push(ref.id);
          if (!seenDiscoveryArtists.has(artistId)) {
            seenDiscoveryArtists.add(artistId);
            discoveries.push({
              artist: ref,
              firstSeenDate: firstDate,
              setKey: args.setKey(s.id),
              stageLabel,
            });
          }
        }
      }
    }

    const setAtts = args.setAttendancesBySet.get(s.id) ?? [];
    const setAttByParty = new Map(setAtts.map((a) => [a.ledgerPartyId, a]));

    // Union of all festival attendees (outing + set-only) and explicit set attendees
    const participantPartyIds = new Set<LedgerPartyId>([
      ...festivalAttendeeIds,
      ...setAtts.map((a) => a.ledgerPartyId),
    ]);

    const attendees = [...participantPartyIds]
      .map((partyId) => {
        const member = args.memberRef(partyId);
        if (!member) return null;
        const sa = setAttByParty.get(partyId);
        return {
          member,
          status: sa
            ? ("recorded" as const)
            : ("unknown_set_attendance" as const),
          rating: sa?.rating ?? null,
        };
      })
      .filter((a): a is NonNullable<typeof a> => a !== null)
      .sort((a, b) => a.member.name.localeCompare(b.member.name));

    const recordedCount = attendees.filter(
      (a) => a.status === "recorded",
    ).length;
    const attendanceScope =
      recordedCount >= 2
        ? ("shared" as const)
        : recordedCount === 1
          ? ("individual" as const)
          : ("unrecorded" as const);

    const numericRatings = attendees
      .map((a) => a.rating)
      .filter((r): r is number => r !== null);

    return {
      setKey: args.setKey(s.id),
      date: s.date,
      sortOrder: s.sortOrder,
      stage: s.stage,
      stageLabel,
      setType: s.setType,
      label: args.setLabel(s),
      artists,
      isDiscovery: discoveryArtistIds.length > 0,
      discoveryArtistIds,
      attendanceScope,
      attendees,
      averageRating: meanOf(numericRatings),
    };
  });

  const stages = [...stageSet].sort((a, b) => {
    if (a === "Unassigned stage") return 1;
    if (b === "Unassigned stage") return -1;
    return a.localeCompare(b);
  });

  const cellMap = new Map<
    string,
    {
      day: string;
      stage: string;
      setCount: number;
      sharedCount: number;
      individualCount: number;
      unrecordedCount: number;
      ratings: number[];
      setKeys: string[];
    }
  >();

  for (const row of setRows) {
    const key = `${row.date}::${row.stageLabel}`;
    const cell = cellMap.get(key) ?? {
      day: row.date,
      stage: row.stageLabel,
      setCount: 0,
      sharedCount: 0,
      individualCount: 0,
      unrecordedCount: 0,
      ratings: [],
      setKeys: [],
    };
    cell.setCount += 1;
    if (row.attendanceScope === "shared") cell.sharedCount += 1;
    else if (row.attendanceScope === "individual") cell.individualCount += 1;
    else cell.unrecordedCount += 1;
    if (row.averageRating !== null) cell.ratings.push(row.averageRating);
    cell.setKeys.push(row.setKey);
    cellMap.set(key, cell);
  }

  const heatmap = [...cellMap.values()].map((c) => ({
    day: c.day,
    stage: c.stage,
    setCount: c.setCount,
    sharedCount: c.sharedCount,
    individualCount: c.individualCount,
    unrecordedCount: c.unrecordedCount,
    averageRating: meanOf(c.ratings),
    setKeys: c.setKeys,
  }));

  const favorites = [...setRows]
    .filter((row) => row.averageRating !== null)
    .sort(
      (a, b) =>
        (b.averageRating ?? 0) - (a.averageRating ?? 0) ||
        a.date.localeCompare(b.date) ||
        a.sortOrder - b.sortOrder,
    )
    .slice(0, 10);

  const sharedSetsCount = setRows.filter(
    (s) => s.attendanceScope === "shared",
  ).length;
  const individualSetsCount = setRows.filter(
    (s) => s.attendanceScope === "individual",
  ).length;
  const unrecordedSetsCount = setRows.filter(
    (s) => s.attendanceScope === "unrecorded",
  ).length;

  return {
    selectedFestival: args.outingRef(selected),
    availableFestivals,
    days,
    stages,
    heatmap,
    sets: setRows,
    favorites,
    discoveries,
    attendanceSummary: {
      festivalAttendees,
      sharedSetsCount,
      individualSetsCount,
      unrecordedSetsCount,
      note: "Missing set-level attendance for a festival attendee is shown as unknown (not confirmed absent), because Cubby records presence rows rather than explicit absences.",
    },
    howCalculated: {
      formula:
        "Groups sets by civil date and stage in recorded sortOrder. Shared sets have ≥ 2 members with recorded OutingSetAttendance; discoveries are artists whose earliest recorded sighting across all history falls on that festival day.",
      source:
        "Outing, OutingSet, OutingSetArtist, OutingAttendance, OutingSetAttendance",
      dateBasis:
        "OutingSet civil date; no start times or durations are invented.",
      exclusions: [
        "Sets without a stage name are grouped under Unassigned stage.",
        "Festival attendees without a set-level attendance row are marked unknown rather than absent.",
      ],
    },
  };
}

// ─── Report 3: Artist history ────────────────────────────────────────────────

function computeArtistHistory(args: {
  setKey: (id: OutingSetId) => string;
  dataset: OutingsAnalyticsDataset;
  input: PlotOutingsInput;
  selectedPartyId: LedgerPartyId | null;
  memberScopeLabel: string;
  artistById: Map<ArtistId, RawArtist>;
  artistByShortcode: Map<ArtistShortcode, RawArtist>;
  artistRef: (id: ArtistId) => OutingArtistRef | null;
  outingById: Map<OutingId, RawOuting>;
  outingRef: (o: RawOuting) => OutingSummaryRef;
  resolvedPlaces: Map<PlaceId, ResolvedPlace>;
  billedArtistIdsBySet: Map<OutingSetId, ArtistId[]>;
  setAttendancesBySet: Map<OutingSetId, RawOutingSetAttendance[]>;
  fittedStarsByMemberSet: Map<string, number>;
  memberRef: (id: LedgerPartyId) => OutingMemberRef | null;
  creditGraph: ReturnType<typeof buildArtistCreditGraph>;
  memberConfirmedSetAttendance: (
    s: RawOutingSet,
    partyId: LedgerPartyId | null,
  ) => boolean;
}): ArtistHistoryReport {
  const eligibleSets = args.dataset.sets.filter(
    (s) =>
      args.outingById.has(s.outingId) &&
      args.memberConfirmedSetAttendance(s, args.selectedPartyId),
  );

  // Count direct vs total credited sets per artist for picker & default selection
  const directCountByArtist = new Map<ArtistId, number>();
  const totalCountByArtist = new Map<ArtistId, number>();
  for (const s of eligibleSets) {
    const billed = args.billedArtistIdsBySet.get(s.id) ?? [];
    for (const id of billed) {
      directCountByArtist.set(id, (directCountByArtist.get(id) ?? 0) + 1);
    }
    const allCredits = resolveSetArtistCredits(
      billed,
      "include_group_members",
      args.creditGraph,
    );
    for (const id of allCredits.keys()) {
      totalCountByArtist.set(id, (totalCountByArtist.get(id) ?? 0) + 1);
    }
  }

  const availableArtists = [...args.artistById.values()]
    .map((a) => ({
      id: a.shortcode,
      name: a.name,
      directSetCount: directCountByArtist.get(a.id) ?? 0,
      totalCreditedSetCount: totalCountByArtist.get(a.id) ?? 0,
    }))
    .filter((a) => a.totalCreditedSetCount > 0 || a.id === args.input.artistId)
    .sort(
      (a, b) =>
        b.directSetCount - a.directSetCount ||
        b.totalCreditedSetCount - a.totalCreditedSetCount ||
        a.name.localeCompare(b.name),
    );

  const selectedRaw =
    (args.input.artistId
      ? args.artistByShortcode.get(args.input.artistId)
      : null) ??
    (availableArtists[0]
      ? args.artistByShortcode.get(availableArtists[0].id)
      : null) ??
    null;

  if (!selectedRaw) {
    return {
      selectedArtist: null,
      availableArtists,
      creditConvention: args.input.creditConvention,
      summary: {
        totalSets: 0,
        directSets: 0,
        groupCreditSets: 0,
        soloSets: 0,
        jointBillSets: 0,
        liveSets: 0,
        djSets: 0,
        comedySets: 0,
        firstSeenDate: null,
        lastSeenDate: null,
        averageDirectRating: null,
      },
      appearances: [],
      howCalculated: {
        formula:
          "Counts distinct sets for one artist; a joint bill is counted as one set regardless of billed artist count.",
        source:
          "OutingSet, OutingSetArtist, EntityLink[artistMember], OutingSetAttendance",
        dateBasis: "OutingSet civil date across all recorded history.",
        exclusions: ["No artist appearances recorded."],
      },
    };
  }

  const ancestorGroupIds = new Set<ArtistId>(
    args.creditGraph.getAncestorGroups(selectedRaw.id),
  );
  const directMembers = (
    args.creditGraph.membersByGroup.get(selectedRaw.id) ?? []
  )
    .map(args.artistRef)
    .filter((a): a is OutingArtistRef => a !== null);
  const directGroups = (
    args.creditGraph.groupsByMember.get(selectedRaw.id) ?? []
  )
    .map(args.artistRef)
    .filter((a): a is OutingArtistRef => a !== null);

  const appearances: ArtistHistoryReport["appearances"] = [];
  const allDirectRatings: number[] = [];

  for (const s of eligibleSets) {
    const billedIds = args.billedArtistIdsBySet.get(s.id) ?? [];
    const isDirect = billedIds.includes(selectedRaw.id);
    const isGroupMemberCredit =
      !isDirect &&
      args.input.creditConvention === "include_group_members" &&
      billedIds.some((id) => ancestorGroupIds.has(id));
    if (!isDirect && !isGroupMemberCredit) continue;

    const outing = args.outingById.get(s.outingId);
    if (!outing) continue;

    const effectivePlaceId = s.placeOverrideId ?? outing.placeId;
    const effectivePlace = effectivePlaceId
      ? (args.resolvedPlaces.get(effectivePlaceId)?.ref ?? null)
      : null;

    const setAtts = args.setAttendancesBySet.get(s.id) ?? [];
    const ratings = setAtts
      .map((sa) => {
        const member = args.memberRef(sa.ledgerPartyId);
        if (!member) return null;
        if (sa.rating !== null) allDirectRatings.push(sa.rating);
        return {
          member,
          directRating: sa.rating,
          fittedStars:
            args.fittedStarsByMemberSet.get(`${sa.ledgerPartyId}:${s.id}`) ??
            null,
        };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .sort((a, b) => a.member.name.localeCompare(b.member.name));

    const rowRatings = ratings
      .map((r) => r.directRating)
      .filter((r): r is number => r !== null);

    appearances.push({
      setKey: args.setKey(s.id),
      date: s.date,
      outing: args.outingRef(outing),
      effectivePlace,
      stage: s.stage,
      setType: s.setType,
      isJointBill: billedIds.length > 1,
      creditType: isDirect ? "direct" : "group_member",
      billedArtists: billedIds
        .map(args.artistRef)
        .filter((a): a is OutingArtistRef => a !== null),
      ratings,
      averageDirectRating: meanOf(rowRatings),
    });
  }

  appearances.sort(
    (a, b) => b.date.localeCompare(a.date) || a.setKey.localeCompare(b.setKey),
  );

  const directSets = appearances.filter(
    (a) => a.creditType === "direct",
  ).length;
  const groupCreditSets = appearances.length - directSets;
  const jointBillSets = appearances.filter((a) => a.isJointBill).length;
  const soloSets = appearances.length - jointBillSets;
  const liveSets = appearances.filter((a) => a.setType === "live").length;
  const djSets = appearances.filter((a) => a.setType === "dj").length;
  const comedySets = appearances.filter((a) => a.setType === "comedy").length;

  return {
    selectedArtist: {
      id: selectedRaw.shortcode,
      name: selectedRaw.name,
      aliases: selectedRaw.aliases,
      members: directMembers,
      groups: directGroups,
    },
    availableArtists,
    creditConvention: args.input.creditConvention,
    summary: {
      totalSets: appearances.length,
      directSets,
      groupCreditSets,
      soloSets,
      jointBillSets,
      liveSets,
      djSets,
      comedySets,
      firstSeenDate:
        appearances.length > 0
          ? appearances[appearances.length - 1]!.date
          : null,
      lastSeenDate: appearances.length > 0 ? appearances[0]!.date : null,
      averageDirectRating: meanOf(allDirectRatings),
    },
    appearances,
    howCalculated: {
      formula: `Scoped to ${args.memberScopeLabel}. Counts distinct OutingSet rows with confirmed OutingSetAttendance credited to the artist. A joint bill (multiple billed artists on one set) counts as one set. Group-member credits are deduplicated per set and prefer direct billing. Fitted stars reuse canonical Bradley-Terry show rankings (non-placeholder sets with explicit OutingSetAttendance).`,
      source:
        "OutingSet, OutingSetArtist, EntityLink[artistMember], OutingSetAttendance, RankingComparison",
      dateBasis: "OutingSet civil date across all recorded history.",
      exclusions: [
        "Only sets with confirmed OutingSetAttendance are counted (festival visits never imply set attendance); unrated attended sets remain visible with null ratings.",
        args.input.creditConvention === "include_group_members"
          ? "Includes sets where an ancestor group was billed, deduplicated per set."
          : "Default billed-acts mode excludes ancestor group sets until toggled.",
      ],
    },
  };
}

// ─── Report 4: Our taste (paired set ratings) ────────────────────────────────

function computeOurTaste(args: {
  setKey: (id: OutingSetId) => string;
  dataset: OutingsAnalyticsDataset;
  input: PlotOutingsInput;
  currentMember: RawMember | null;
  memberByShortcode: Map<LedgerPartyShortcode, RawMember>;
  outingById: Map<OutingId, RawOuting>;
  outingRef: (o: RawOuting) => OutingSummaryRef;
  billedArtistIdsBySet: Map<OutingSetId, ArtistId[]>;
  artistRef: (id: ArtistId) => OutingArtistRef | null;
  setLabel: (s: RawOutingSet) => string;
  setAttendanceByKey: Map<string, RawOutingSetAttendance>;
  fittedStarsByMemberSet: Map<string, number>;
  comparisonCountByMemberSet: Map<string, number>;
  eligibleActiveCountByMember: Map<LedgerPartyId, number>;
  fitIdBySetId: Map<OutingSetId, string>;
  consensusByFitId: Map<
    string,
    { rank: number; theta: number; sufficient: boolean }
  >;
  consensusPoolCount: number;
  consensusSufficientCount: number;
}): OurTasteReport {
  const sortedMembers = [...args.dataset.members].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const requestedB = args.input.compareMemberB
    ? (args.memberByShortcode.get(args.input.compareMemberB) ?? null)
    : null;
  const memberA =
    (args.input.compareMemberA
      ? args.memberByShortcode.get(args.input.compareMemberA)
      : null) ??
    (args.currentMember && args.currentMember.id !== requestedB?.id
      ? args.currentMember
      : null) ??
    sortedMembers.find((m) => m.id !== requestedB?.id) ??
    sortedMembers[0] ??
    null;
  const memberB =
    requestedB ?? sortedMembers.find((m) => m.id !== memberA?.id) ?? null;

  if (!memberA || !memberB) {
    return {
      memberA: memberA ? { id: memberA.shortcode, name: memberA.name } : null,
      memberB: memberB ? { id: memberB.shortcode, name: memberB.name } : null,
      sort: args.input.tasteSort,
      overlap: {
        sharedSetsCount: 0,
        sharedDirectRatingsCount: 0,
        sharedRankedSetsCount: 0,
        consensusPoolCount: args.consensusPoolCount,
        consensusSufficientCount: args.consensusSufficientCount,
        meanDirectGap: null,
        meanFittedGap: null,
        memberAEvidence: { directRatingsCount: 0, activeComparisonsCount: 0 },
        memberBEvidence: { directRatingsCount: 0, activeComparisonsCount: 0 },
      },
      rows: [],
      howCalculated: {
        formula:
          "Pairs two household members on shared sets, keeping direct 1–10 ratings, Bradley-Terry fitted stars, and equal-weight household consensus separate.",
        source:
          "OutingSetAttendance, RankingComparison (scope = outing_sets:shows)",
        dateBasis: `OutingSet civil date (${args.input.dateFrom} to ${args.input.dateTo}).`,
        exclusions: [
          "At least two household members are required for paired comparison.",
        ],
      },
    };
  }

  const windowSets = args.dataset.sets.filter(
    (s) =>
      args.outingById.has(s.outingId) &&
      inDateRange(s.date, args.input.dateFrom, args.input.dateTo),
  );

  let memberADirectCount = 0;
  let memberBDirectCount = 0;
  const rows: OurTasteReport["rows"] = [];
  const directGaps: number[] = [];
  const fittedGaps: number[] = [];

  for (const s of windowSets) {
    const attA = args.setAttendanceByKey.get(`${s.id}:${memberA.id}`);
    const attB = args.setAttendanceByKey.get(`${s.id}:${memberB.id}`);
    if (attA?.rating !== null && attA?.rating !== undefined)
      memberADirectCount += 1;
    if (attB?.rating !== null && attB?.rating !== undefined)
      memberBDirectCount += 1;

    // An outing-level visit alone cannot prove two people saw the same set.
    if (!attA || !attB) continue;
    const fittedA =
      args.fittedStarsByMemberSet.get(`${memberA.id}:${s.id}`) ?? null;
    const fittedB =
      args.fittedStarsByMemberSet.get(`${memberB.id}:${s.id}`) ?? null;

    const outing = args.outingById.get(s.outingId);
    if (!outing) continue;

    const directA = attA.rating;
    const directB = attB.rating;
    const directGap =
      directA !== null && directB !== null
        ? round1(Math.abs(directA - directB))
        : null;
    const fittedGap =
      fittedA !== null && fittedB !== null
        ? round1(Math.abs(fittedA - fittedB))
        : null;

    if (directGap !== null) directGaps.push(directGap);
    if (fittedGap !== null) fittedGaps.push(fittedGap);

    const fitId = args.fitIdBySetId.get(s.id);
    const consensus =
      fitId !== undefined ? args.consensusByFitId.get(fitId) : undefined;
    const billedIds = args.billedArtistIdsBySet.get(s.id) ?? [];

    rows.push({
      setKey: args.setKey(s.id),
      label: args.setLabel(s),
      date: s.date,
      setType: s.setType,
      outing: args.outingRef(outing),
      artists: billedIds
        .map(args.artistRef)
        .filter((a): a is OutingArtistRef => a !== null),
      directRatingA: directA,
      directRatingB: directB,
      directGap,
      fittedStarsA: fittedA,
      fittedStarsB: fittedB,
      fittedGap,
      comparisonsA:
        args.comparisonCountByMemberSet.get(`${memberA.id}:${s.id}`) ?? 0,
      comparisonsB:
        args.comparisonCountByMemberSet.get(`${memberB.id}:${s.id}`) ?? 0,
      consensusRank: consensus?.rank ?? null,
      consensusStars: consensus
        ? roundStars(starsFromTheta(consensus.theta))
        : null,
      consensusSufficient: consensus?.sufficient ?? false,
    });
  }

  const effectiveGap = (r: OurTasteReport["rows"][number]): number | null =>
    r.directGap ?? r.fittedGap;

  rows.sort((a, b) => {
    if (args.input.tasteSort === "agreement") {
      const ga = effectiveGap(a) ?? Number.POSITIVE_INFINITY;
      const gb = effectiveGap(b) ?? Number.POSITIVE_INFINITY;
      return ga - gb || b.date.localeCompare(a.date);
    }
    if (args.input.tasteSort === "consensus") {
      const ra = a.consensusRank ?? Number.POSITIVE_INFINITY;
      const rb = b.consensusRank ?? Number.POSITIVE_INFINITY;
      return ra - rb || b.date.localeCompare(a.date);
    }
    // Default: largest gap first
    const ga = effectiveGap(a) ?? -1;
    const gb = effectiveGap(b) ?? -1;
    return gb - ga || b.date.localeCompare(a.date);
  });

  return {
    memberA: { id: memberA.shortcode, name: memberA.name },
    memberB: { id: memberB.shortcode, name: memberB.name },
    sort: args.input.tasteSort,
    overlap: {
      sharedSetsCount: rows.length,
      sharedDirectRatingsCount: directGaps.length,
      sharedRankedSetsCount: fittedGaps.length,
      consensusPoolCount: args.consensusPoolCount,
      consensusSufficientCount: args.consensusSufficientCount,
      meanDirectGap: meanOf(directGaps),
      meanFittedGap: meanOf(fittedGaps),
      memberAEvidence: {
        directRatingsCount: memberADirectCount,
        activeComparisonsCount:
          args.eligibleActiveCountByMember.get(memberA.id) ?? 0,
      },
      memberBEvidence: {
        directRatingsCount: memberBDirectCount,
        activeComparisonsCount:
          args.eligibleActiveCountByMember.get(memberB.id) ?? 0,
      },
    },
    rows,
    howCalculated: {
      formula: `Compares ${memberA.name} and ${memberB.name} on sets with confirmed OutingSetAttendance for both. Direct gap = |directRatingA − directRatingB| (1–10 scale). Fitted gap = |fittedStarsA − fittedStarsB| from each member's canonical Bradley-Terry show ranking (explicit OutingSetAttendance, non-placeholder sets). Household consensus uses equal-weight member likelihood mass over sets attended by every participating voter.`,
      source:
        "OutingSetAttendance, RankingComparison (active, non-skip, scope = outing_sets:shows)",
      dateBasis: `OutingSet civil date (${args.input.dateFrom} to ${args.input.dateTo}).`,
      exclusions: [
        "Voided, skipped, placeholder, and unattended-set comparisons are excluded from fitted preferences and consensus.",
        "Outing-level attendance alone never qualifies a set for ranking or as shared; explicit OutingSetAttendance is required.",
        "Sets with missing direct ratings stay visible with null directGap rather than inferring zero.",
      ],
    },
  };
}

// ─── Report 5: Was it worth it? ──────────────────────────────────────────────

function computeWorthIt(args: {
  dataset: OutingsAnalyticsDataset;
  input: PlotOutingsInput;
  selectedPartyId: LedgerPartyId | null;
  memberScopeLabel: string;
  outingRef: (o: RawOuting) => OutingSummaryRef;
  memberRef: (id: LedgerPartyId) => OutingMemberRef | null;
  setsByOuting: Map<OutingId, RawOutingSet[]>;
  attendancesByOuting: Map<OutingId, RawOutingAttendance[]>;
  outingSetAttendeeSet: Map<OutingId, Set<LedgerPartyId>>;
  setAttendanceByKey: Map<string, RawOutingSetAttendance>;
}): WorthItReport {
  const { input, selectedPartyId } = args;
  const rows: WorthItReport["rows"] = [];

  const filteredOutings = args.dataset.outings.filter((o) => {
    if (!inDateRange(o.startDate, input.dateFrom, input.dateTo)) return false;
    if (input.festivalsOnly && o.kind !== "festival") return false;
    return true;
  });

  for (const o of filteredOutings) {
    const outingAttByParty = new Map(
      (args.attendancesByOuting.get(o.id) ?? []).map((a) => [
        a.ledgerPartyId,
        a,
      ]),
    );
    const partyIds = new Set<LedgerPartyId>([
      ...outingAttByParty.keys(),
      ...(args.outingSetAttendeeSet.get(o.id) ?? []),
    ]);
    const outingSets = args.setsByOuting.get(o.id) ?? [];

    for (const partyId of partyIds) {
      if (selectedPartyId && partyId !== selectedPartyId) continue;
      const att = outingAttByParty.get(partyId);
      const tier = att?.tier ?? null;
      if (input.tier && tier !== input.tier) continue;
      const costInfo = args.dataset.ticketCosts.get(`${o.id}:${partyId}`);

      let ticketCostCents: number | null = null;
      let ticketPriceSource: "expense" | "historical" | "none" = "none";
      if (costInfo) {
        if (costInfo.confirmedTicketPriceCents !== null) {
          ticketCostCents = costInfo.confirmedTicketPriceCents;
          ticketPriceSource = "expense";
        } else if (
          input.includeHistoricalTicketFallback &&
          costInfo.effectiveTicketPriceCents !== null
        ) {
          ticketCostCents = costInfo.effectiveTicketPriceCents;
          ticketPriceSource = costInfo.ticketPriceSource;
        }
      } else if (
        input.includeHistoricalTicketFallback &&
        att?.historicalTicketPriceCents !== null &&
        att?.historicalTicketPriceCents !== undefined
      ) {
        ticketCostCents = att.historicalTicketPriceCents;
        ticketPriceSource = "historical";
      }

      const attendedSetCount = outingSets.filter((s) =>
        args.setAttendanceByKey.has(`${s.id}:${partyId}`),
      ).length;
      const attendanceIncomplete =
        outingSets.length === 0 || attendedSetCount === 0;
      const costPerAttendedSetCents =
        ticketCostCents !== null && attendedSetCount > 0
          ? Math.round(ticketCostCents / attendedSetCount)
          : null;

      rows.push({
        outing: args.outingRef(o),
        member: args.memberRef(partyId),
        tier,
        rating: att?.rating ?? null,
        ticketCostCents,
        ticketPriceSource,
        hasDualTicketPrice: costInfo?.hasDualTicketPrice ?? false,
        attendedSetCount,
        totalOutingSetCount: outingSets.length,
        attendanceIncomplete,
        costPerAttendedSetCents,
      });
    }
  }

  rows.sort(
    (a, b) =>
      b.outing.startDate.localeCompare(a.outing.startDate) ||
      a.outing.name.localeCompare(b.outing.name),
  );

  const pricedAndRated = rows.filter(
    (r) => r.ticketCostCents !== null && r.rating !== null,
  );
  const ticketCosts = rows
    .map((r) => r.ticketCostCents)
    .filter((c): c is number => c !== null);
  const perSetCosts = rows
    .map((r) => r.costPerAttendedSetCents)
    .filter((c): c is number => c !== null);
  const ratings = rows
    .map((r) => r.rating)
    .filter((r): r is number => r !== null);

  return {
    filters: {
      tier: input.tier ?? null,
      festivalsOnly: Boolean(input.festivalsOnly),
      includeHistoricalTicketFallback: input.includeHistoricalTicketFallback,
    },
    summary: {
      outingsCount: rows.length,
      pricedAndRatedCount: pricedAndRated.length,
      missingPriceCount: rows.filter((r) => r.ticketCostCents === null).length,
      missingRatingCount: rows.filter((r) => r.rating === null).length,
      incompleteAttendanceCount: rows.filter((r) => r.attendanceIncomplete)
        .length,
      historicalFallbackCount: rows.filter(
        (r) => r.ticketPriceSource === "historical",
      ).length,
      medianTicketCostCents: medianInt(ticketCosts),
      medianCostPerSetCents: medianInt(perSetCosts),
      averageRating: meanOf(ratings),
    },
    rows,
    howCalculated: {
      formula: `Scoped to ${args.memberScopeLabel}. Pairs each attendee's net attributed ticket cost (ExpenseAttribution / ExpenseContribution, never multiplied by artist credits) against their OutingAttendance rating. Includes set-only attendees with null rating/tier. Cost per attended set divides ticket cost by recorded OutingSetAttendance count.`,
      source:
        "Outing, OutingAttendance, OutingSetAttendance, Expense, ExpenseAttribution, ExpenseContribution",
      dateBasis: `Outing startDate (${input.dateFrom} to ${input.dateTo}).`,
      exclusions: [
        input.includeHistoricalTicketFallback
          ? "Historical ticket price fallback is used only when no confirmed ledger share exists and is flagged separately."
          : "Historical ticket price fallback is disabled; only confirmed ledger shares are shown.",
        "Outings without recorded set-level attendance are flagged incomplete rather than assuming every set was attended.",
      ],
    },
  };
}

// ─── Report 6: Places we've been ─────────────────────────────────────────────

function computePlaces(args: {
  dataset: OutingsAnalyticsDataset;
  input: PlotOutingsInput;
  selectedPartyId: LedgerPartyId | null;
  memberScopeLabel: string;
  outingById: Map<OutingId, RawOuting>;
  resolvedPlaces: Map<PlaceId, ResolvedPlace>;
  memberAttendedOuting: (
    outingId: OutingId,
    partyId: LedgerPartyId | null,
  ) => boolean;
  memberConfirmedSetAttendance: (
    s: RawOutingSet,
    partyId: LedgerPartyId | null,
  ) => boolean;
}): PlacesReport {
  const { input, selectedPartyId } = args;
  const windowOutings = args.dataset.outings.filter(
    (o) =>
      outingOverlapsRange(o, input.dateFrom, input.dateTo) &&
      args.memberAttendedOuting(o.id, selectedPartyId),
  );
  const windowSets = args.dataset.sets.filter(
    (s) =>
      args.outingById.has(s.outingId) &&
      inDateRange(s.date, input.dateFrom, input.dateTo) &&
      args.memberConfirmedSetAttendance(s, selectedPartyId),
  );

  // Track direct + ancestor-rolled-up distinct outings and sets per place
  const placeOutingIds = new Map<PlaceId, Set<OutingId>>();
  const placeSetIds = new Map<PlaceId, Set<OutingSetId>>();
  const placeStageOverrideSetIds = new Map<PlaceId, Set<OutingSetId>>();
  const placeDates = new Map<PlaceId, string[]>();
  const childVenuesByParent = new Map<PlaceId, Set<PlaceId>>();
  const distinctVisitedOutingIds = new Set<OutingId>();

  const recordOutingAtPlace = (
    placeId: PlaceId,
    outingId: OutingId,
    date: string,
  ) => {
    const resolved = args.resolvedPlaces.get(placeId);
    if (!resolved) return;
    distinctVisitedOutingIds.add(outingId);

    const addToPlace = (pid: PlaceId) => {
      const oSet = placeOutingIds.get(pid) ?? new Set<OutingId>();
      oSet.add(outingId);
      placeOutingIds.set(pid, oSet);
      const dates = placeDates.get(pid) ?? [];
      dates.push(date);
      placeDates.set(pid, dates);
    };

    addToPlace(placeId);
    // Parent-place rollup (deduplicated by distinct outingId)
    for (const ancestorId of resolved.ancestorIds) {
      addToPlace(ancestorId);
      const children =
        childVenuesByParent.get(ancestorId) ?? new Set<PlaceId>();
      children.add(placeId);
      childVenuesByParent.set(ancestorId, children);
    }
  };

  for (const o of windowOutings) {
    if (o.placeId) {
      recordOutingAtPlace(o.placeId, o.id, o.startDate);
    }
  }

  for (const s of windowSets) {
    const outing = args.outingById.get(s.outingId);
    if (!outing) continue;
    const effectivePlaceId = s.placeOverrideId ?? outing.placeId;
    if (!effectivePlaceId) continue;

    if (s.placeOverrideId) {
      recordOutingAtPlace(s.placeOverrideId, outing.id, s.date);
      const ov =
        placeStageOverrideSetIds.get(s.placeOverrideId) ??
        new Set<OutingSetId>();
      ov.add(s.id);
      placeStageOverrideSetIds.set(s.placeOverrideId, ov);
    }

    const resolved = args.resolvedPlaces.get(effectivePlaceId);
    if (!resolved) continue;
    const addSet = (pid: PlaceId) => {
      const setIds = placeSetIds.get(pid) ?? new Set<OutingSetId>();
      setIds.add(s.id);
      placeSetIds.set(pid, setIds);
    };
    addSet(effectivePlaceId);
    for (const ancestorId of resolved.ancestorIds) {
      addSet(ancestorId);
    }
  }

  const allVenueRows: PlacesReport["venues"] = [...placeOutingIds.entries()]
    .map(([placeId, outingIds]) => {
      const resolved = args.resolvedPlaces.get(placeId);
      if (!resolved) return null;
      const dates = (placeDates.get(placeId) ?? []).sort((a, b) =>
        a.localeCompare(b),
      );
      const visitCount = outingIds.size;
      return {
        place: resolved.ref,
        parentPlace: resolved.parentRef,
        visitCount,
        repeatVisitCount: Math.max(0, visitCount - 1),
        setCount: placeSetIds.get(placeId)?.size ?? 0,
        stageOverrideSetCount: placeStageOverrideSetIds.get(placeId)?.size ?? 0,
        childVenueCount: childVenuesByParent.get(placeId)?.size ?? 0,
        firstVisitDate: dates[0] ?? null,
        lastVisitDate: dates[dates.length - 1] ?? null,
        latitude: resolved.effectiveLatitude,
        longitude: resolved.effectiveLongitude,
        coordinatesInherited: resolved.coordinatesInherited,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .sort(
      (a, b) =>
        b.visitCount - a.visitCount ||
        b.setCount - a.setCount ||
        a.place.name.localeCompare(b.place.name),
    );

  const mappedVenues = allVenueRows.filter(
    (v) => v.latitude !== null && v.longitude !== null,
  );
  const unmappedPlaces = allVenueRows.filter(
    (v) => v.latitude === null || v.longitude === null,
  );

  const placeIdByShortcode = new Map<PlaceShortcode, PlaceId>(
    args.dataset.places.map((p) => [p.shortcode, p.id]),
  );

  // Cluster colocated mapped venues within CLUSTER_RADIUS_DEGREES
  const clusters: PlacesReport["clusters"] = [];
  const assigned = new Set<PlaceShortcode>();

  for (const venue of mappedVenues) {
    if (assigned.has(venue.place.id)) continue;
    const lat = venue.latitude!;
    const lng = venue.longitude!;
    const group = mappedVenues.filter((candidate) => {
      if (assigned.has(candidate.place.id)) return false;
      const dLat = candidate.latitude! - lat;
      const dLng = candidate.longitude! - lng;
      return Math.hypot(dLat, dLng) <= CLUSTER_RADIUS_DEGREES;
    });
    for (const item of group) assigned.add(item.place.id);

    const avgLat =
      group.reduce((sum, item) => sum + item.latitude!, 0) / group.length;
    const avgLng =
      group.reduce((sum, item) => sum + item.longitude!, 0) / group.length;
    // Deduplicate cluster visits and sets by distinct IDs so a parent place and
    // its colocated child stage are never double-counted in the cluster total.
    const clusterOutingIds = new Set<OutingId>();
    const clusterSetIds = new Set<OutingSetId>();
    for (const item of group) {
      const pid = placeIdByShortcode.get(item.place.id);
      if (!pid) continue;
      for (const oid of placeOutingIds.get(pid) ?? []) {
        clusterOutingIds.add(oid);
      }
      for (const sid of placeSetIds.get(pid) ?? []) {
        clusterSetIds.add(sid);
      }
    }
    const visitCount = clusterOutingIds.size;
    const setCount = clusterSetIds.size;
    const primaryLabel =
      group.length === 1
        ? group[0]!.place.name
        : `${group[0]!.place.locality ?? group[0]!.place.name} (${group.length} venues)`;

    clusters.push({
      clusterId: `cluster:${group
        .map((g) => g.place.id)
        .sort()
        .join(",")}`,
      label: primaryLabel,
      latitude: Math.round(avgLat * 10_000) / 10_000,
      longitude: Math.round(avgLng * 10_000) / 10_000,
      visitCount,
      setCount,
      places: group.map((g) => ({
        place: g.place,
        visitCount: g.visitCount,
        setCount: g.setCount,
        latitude: g.latitude!,
        longitude: g.longitude!,
        coordinatesInherited: g.coordinatesInherited,
      })),
    });
  }

  // City rankings (use leaf/direct venue outings deduplicated by outingId per locality)
  const cityOutings = new Map<string, Set<OutingId>>();
  const cityVenues = new Map<string, Set<PlaceId>>();
  const citySets = new Map<string, Set<OutingSetId>>();

  for (const o of windowOutings) {
    if (!o.placeId) continue;
    const resolved = args.resolvedPlaces.get(o.placeId);
    const locality = resolved?.effectiveLocality ?? "Unknown locality";
    const oSet = cityOutings.get(locality) ?? new Set<OutingId>();
    oSet.add(o.id);
    cityOutings.set(locality, oSet);
    const vSet = cityVenues.get(locality) ?? new Set<PlaceId>();
    vSet.add(o.placeId);
    cityVenues.set(locality, vSet);
  }
  for (const s of windowSets) {
    const outing = args.outingById.get(s.outingId);
    const effectivePlaceId = s.placeOverrideId ?? outing?.placeId ?? null;
    if (!effectivePlaceId) continue;
    const resolved = args.resolvedPlaces.get(effectivePlaceId);
    const locality = resolved?.effectiveLocality ?? "Unknown locality";
    const sSet = citySets.get(locality) ?? new Set<OutingSetId>();
    sSet.add(s.id);
    citySets.set(locality, sSet);
    if (s.placeOverrideId && outing) {
      const oSet = cityOutings.get(locality) ?? new Set<OutingId>();
      oSet.add(outing.id);
      cityOutings.set(locality, oSet);
      const vSet = cityVenues.get(locality) ?? new Set<PlaceId>();
      vSet.add(s.placeOverrideId);
      cityVenues.set(locality, vSet);
    }
  }

  const cities = [...cityOutings.entries()]
    .map(([locality, oSet]) => ({
      locality,
      visitCount: oSet.size,
      venueCount: cityVenues.get(locality)?.size ?? 0,
      setCount: citySets.get(locality)?.size ?? 0,
    }))
    .sort(
      (a, b) =>
        b.visitCount - a.visitCount ||
        b.setCount - a.setCount ||
        a.locality.localeCompare(b.locality),
    );

  return {
    summary: {
      mappedPlacesCount: mappedVenues.length,
      unmappedPlacesCount: unmappedPlaces.length,
      clustersCount: clusters.length,
      citiesCount: cities.filter((c) => c.locality !== "Unknown locality")
        .length,
      totalVisits: distinctVisitedOutingIds.size,
      repeatVenuesCount: allVenueRows.filter((v) => v.repeatVisitCount > 0)
        .length,
    },
    clusters,
    venues: allVenueRows,
    unmappedPlaces,
    cities,
    howCalculated: {
      formula: `Scoped to ${args.memberScopeLabel}. Counts distinct outings per venue (including set-only attendees and OutingSet placeOverrideId) with parent-place rollups and map cluster totals deduplicated by distinct outingId/setId. Colocated venues within ~5.5 km are clustered on the map while preserving exact coordinates in the accessible list.`,
      source:
        "Place (recorded latitude/longitude and hierarchy), Outing, OutingSet, OutingAttendance, OutingSetAttendance",
      dateBasis: `Outing date overlap (startDate..endDate) and OutingSet civil date (${input.dateFrom} to ${input.dateTo}).`,
      exclusions: [
        "Uses recorded Place coordinates only; household locations are never sent to an external geocoder.",
        unmappedPlaces.length > 0
          ? `${unmappedPlaces.length} visited place(s) have no recorded or inherited coordinates and are listed under Unmapped places.`
          : "Places without recorded or inherited coordinates are listed explicitly under Unmapped places.",
      ],
    },
  };
}

// ─── Report 7: Taste over time ───────────────────────────────────────────────

function computeTasteOverTime(args: {
  dataset: OutingsAnalyticsDataset;
  input: PlotOutingsInput;
  selectedPartyId: LedgerPartyId | null;
  memberScopeLabel: string;
  outingById: Map<OutingId, RawOuting>;
  setById: Map<OutingSetId, RawOutingSet>;
  setAttendanceByKey: Map<string, RawOutingSetAttendance>;
  activeComparisons: readonly RawRankingComparison[];
}): TasteOverTimeReport {
  const { input, selectedPartyId } = args;

  const byYear = new Map<string, number[]>();
  const bySetType = new Map<OutingSetType, number[]>();
  const byYearSetType = new Map<
    string,
    { year: string; setType: OutingSetType; values: number[] }
  >();

  for (const sa of args.dataset.setAttendances) {
    if (selectedPartyId && sa.ledgerPartyId !== selectedPartyId) continue;
    if (sa.rating === null) continue;
    const s = args.setById.get(sa.outingSetId);
    if (!s || !args.outingById.has(s.outingId)) continue;
    if (!inDateRange(s.date, input.dateFrom, input.dateTo)) continue;

    const year = s.date.slice(0, 4);
    const yList = byYear.get(year) ?? [];
    yList.push(sa.rating);
    byYear.set(year, yList);

    const tList = bySetType.get(s.setType) ?? [];
    tList.push(sa.rating);
    bySetType.set(s.setType, tList);

    const ytKey = `${year}:${s.setType}`;
    const yt = byYearSetType.get(ytKey) ?? {
      year,
      setType: s.setType,
      values: [],
    };
    yt.values.push(sa.rating);
    byYearSetType.set(ytKey, yt);
  }

  const byAttendanceYear = [...byYear.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([year, values]) => distributionBucket(year, year, values, true));

  const setTypeOrder: OutingSetType[] = ["live", "dj", "comedy"];
  const setTypeLabels: Record<OutingSetType, string> = {
    live: "Live",
    dj: "DJ",
    comedy: "Comedy",
  };
  const bySetTypeBuckets = setTypeOrder
    .filter((st) => (bySetType.get(st)?.length ?? 0) > 0)
    .map((st) =>
      distributionBucket(st, setTypeLabels[st], bySetType.get(st) ?? [], true),
    );

  const byYearAndSetType = [...byYearSetType.values()]
    .sort(
      (a, b) =>
        a.year.localeCompare(b.year) || a.setType.localeCompare(b.setType),
    )
    .map((entry) => ({
      ...distributionBucket(
        `${entry.year}:${entry.setType}`,
        `${entry.year} · ${setTypeLabels[entry.setType]}`,
        entry.values,
        true,
      ),
      year: entry.year,
      setType: entry.setType,
    }));

  // Separate voting activity timeline (when votes were actually cast)
  const voteBuckets = new Map<
    string,
    {
      period: string;
      comparisonsCount: number;
      decisiveCount: number;
      drawCount: number;
      skipCount: number;
      ageDays: number[];
    }
  >();

  const isEligibleShowSetForMember = (
    setId: OutingSetId,
    partyId: LedgerPartyId,
  ): RawOutingSet | null => {
    const s = args.setById.get(setId);
    if (!s || !args.outingById.has(s.outingId) || s.placeholderLabel !== null) {
      return null;
    }
    if (!args.setAttendanceByKey.has(`${s.id}:${partyId}`)) {
      return null;
    }
    return s;
  };

  for (const c of args.activeComparisons) {
    if (selectedPartyId && c.ledgerPartyId !== selectedPartyId) continue;
    if (c.outingSetAId === c.outingSetBId) continue;
    const setA = isEligibleShowSetForMember(c.outingSetAId, c.ledgerPartyId);
    const setB = isEligibleShowSetForMember(c.outingSetBId, c.ledgerPartyId);
    if (!setA || !setB) continue;
    const voteDateStr = c.createdAt.toISOString().slice(0, 10);
    if (!inDateRange(voteDateStr, input.dateFrom, input.dateTo)) continue;
    const period = voteDateStr.slice(0, 7);
    const bucket = voteBuckets.get(period) ?? {
      period,
      comparisonsCount: 0,
      decisiveCount: 0,
      drawCount: 0,
      skipCount: 0,
      ageDays: [],
    };
    bucket.comparisonsCount += 1;
    if (c.outcome === "a" || c.outcome === "b") bucket.decisiveCount += 1;
    else if (c.outcome === "draw") bucket.drawCount += 1;
    else if (c.outcome === "skip") bucket.skipCount += 1;

    const voteMs = c.createdAt.getTime();
    for (const s of [setA, setB]) {
      const age = Math.max(0, (voteMs - parsePlainDateMs(s.date)) / MS_PER_DAY);
      bucket.ageDays.push(age);
    }
    voteBuckets.set(period, bucket);
  }

  const votingActivity = [...voteBuckets.values()]
    .sort((a, b) => a.period.localeCompare(b.period))
    .map((b) => ({
      period: b.period,
      comparisonsCount: b.comparisonsCount,
      decisiveCount: b.decisiveCount,
      drawCount: b.drawCount,
      skipCount: b.skipCount,
      meanTargetAgeDays: meanOf(b.ageDays),
    }));

  return {
    byAttendanceYear,
    bySetType: bySetTypeBuckets,
    byYearAndSetType,
    votingActivity,
    retrospectiveNotice:
      "Ratings grouped by attendance year are retrospective preferences about shows from that year, not a historical snapshot of what you thought at the time. Voting activity below tracks when pairwise comparisons were actually recorded.",
    howCalculated: {
      formula: `Scoped to ${args.memberScopeLabel}. Computes min, quartiles (p25/median/p75), max, and mean of 1–10 set ratings by attendance year and set type, separately from pairwise comparison counts grouped by comparison createdAt month.`,
      source: "OutingSetAttendance, OutingSet, RankingComparison",
      dateBasis:
        "Attendance year uses OutingSet civil date; voting activity uses RankingComparison.createdAt.",
      exclusions: [
        "Voided comparisons and sets on deleted outings are excluded.",
        "Unrated sets are excluded from rating distributions.",
      ],
    },
  };
}

// ─── Report 8: Entertainment spending ────────────────────────────────────────

function computeEntertainmentSpending(args: {
  dataset: OutingsAnalyticsDataset;
  input: PlotOutingsInput;
  selectedPartyId: LedgerPartyId | null;
  memberScopeLabel: string;
  outingById: Map<OutingId, RawOuting>;
  outingRef: (o: RawOuting) => OutingSummaryRef;
  warnings: string[];
}): EntertainmentSpendingReport {
  const { input, selectedPartyId } = args;

  // Earliest outing date per project for project-only expenses in outing-date mode
  const earliestOutingByProject = new Map<ProjectId, RawOuting>();
  for (const o of args.dataset.outings) {
    if (!o.projectId) continue;
    const prev = earliestOutingByProject.get(o.projectId);
    if (!prev || o.startDate < prev.startDate) {
      earliestOutingByProject.set(o.projectId, o);
    }
  }

  // Deduplicate strictly by expense.id
  const dedupedByExpenseId = new Map<ExpenseId, RawEntertainmentExpense>();
  for (const exp of args.dataset.entertainmentExpenses) {
    if (!dedupedByExpenseId.has(exp.id)) {
      dedupedByExpenseId.set(exp.id, exp);
    }
  }

  let deduplicatedOverlapCount = 0;
  let undatedExcludedCount = 0;
  let unattributedMemberExcludedCount = 0;
  let ambiguousClassificationCount = 0;

  const rows: EntertainmentSpendingReport["rows"] = [];
  const monthBuckets = new Map<
    string,
    {
      month: string;
      ticketsCents: number;
      travelCents: number;
      lodgingCents: number;
      otherTripCents: number;
    }
  >();

  for (const m of listMonthsInRange(input.dateFrom, input.dateTo)) {
    monthBuckets.set(m, {
      month: m,
      ticketsCents: 0,
      travelCents: 0,
      lodgingCents: 0,
      otherTripCents: 0,
    });
  }

  for (const exp of dedupedByExpenseId.values()) {
    const linkedOuting = exp.outingId
      ? (args.outingById.get(exp.outingId) ?? null)
      : null;
    const projectOuting = exp.projectId
      ? (earliestOutingByProject.get(exp.projectId) ?? null)
      : null;

    const hasOuting = linkedOuting !== null;
    const hasOutingProject =
      exp.projectId !== null && earliestOutingByProject.has(exp.projectId);
    if (!hasOuting && !hasOutingProject) continue;

    const linkSource =
      hasOuting && hasOutingProject
        ? ("both_outing_and_project" as const)
        : hasOuting
          ? ("outing_only" as const)
          : ("project_only" as const);

    const outingDate =
      linkedOuting?.startDate ?? projectOuting?.startDate ?? null;
    const effectiveDate =
      input.spendingDateBasis === "outing"
        ? (outingDate ?? exp.date)
        : exp.date;

    if (!effectiveDate) {
      undatedExcludedCount += 1;
      continue;
    }
    if (!inDateRange(effectiveDate, input.dateFrom, input.dateTo)) continue;

    let costCents = exp.costCents;
    if (selectedPartyId) {
      if (!exp.memberShareCentsByParty) {
        unattributedMemberExcludedCount += 1;
        continue;
      }
      const share = exp.memberShareCentsByParty.get(selectedPartyId);
      if (share === undefined) continue;
      costCents = share;
    }

    if (linkSource === "both_outing_and_project") {
      deduplicatedOverlapCount += 1;
    }

    const { bucket, ambiguous } = classifyEntertainmentExpense({
      name: exp.name,
      spendingCategoryName: exp.spendingCategoryName,
      hasOutingLink: hasOuting,
    });
    if (ambiguous) {
      ambiguousClassificationCount += 1;
    }

    const mKey = monthKey(effectiveDate);
    const mb = monthBuckets.get(mKey) ?? {
      month: mKey,
      ticketsCents: 0,
      travelCents: 0,
      lodgingCents: 0,
      otherTripCents: 0,
    };
    if (bucket === "tickets") mb.ticketsCents += costCents;
    else if (bucket === "travel") mb.travelCents += costCents;
    else if (bucket === "lodging") mb.lodgingCents += costCents;
    else mb.otherTripCents += costCents;
    monthBuckets.set(mKey, mb);

    rows.push({
      expenseId: exp.shortcode,
      name: exp.name,
      bucket,
      costCents,
      purchaseDate: exp.date,
      outingDate,
      effectiveDate,
      linkSource,
      outing: linkedOuting ? args.outingRef(linkedOuting) : null,
      project:
        exp.projectShortcode && exp.projectName
          ? { id: exp.projectShortcode, name: exp.projectName }
          : null,
      purchaseId: exp.purchaseShortcode,
      spendingCategory:
        exp.spendingCategoryShortcode && exp.spendingCategoryName
          ? {
              id: exp.spendingCategoryShortcode,
              name: exp.spendingCategoryName,
            }
          : null,
    });
  }

  rows.sort(
    (a, b) =>
      (b.effectiveDate ?? "").localeCompare(a.effectiveDate ?? "") ||
      Math.abs(b.costCents) - Math.abs(a.costCents),
  );

  const monthly = [...monthBuckets.values()]
    .sort((a, b) => a.month.localeCompare(b.month))
    .map((m) => ({
      ...m,
      totalCents:
        m.ticketsCents + m.travelCents + m.lodgingCents + m.otherTripCents,
    }));

  const ticketsCents = monthly.reduce((acc, m) => acc + m.ticketsCents, 0);
  const travelCents = monthly.reduce((acc, m) => acc + m.travelCents, 0);
  const lodgingCents = monthly.reduce((acc, m) => acc + m.lodgingCents, 0);
  const otherTripCents = monthly.reduce((acc, m) => acc + m.otherTripCents, 0);
  const totalCents = ticketsCents + travelCents + lodgingCents + otherTripCents;

  const dateBasisLabel =
    input.spendingDateBasis === "outing"
      ? "Outing date (aligned to when the show or trip happened)"
      : "Purchase date (aligned to when the expense was recorded)";

  if (ambiguousClassificationCount > 0) {
    args.warnings.push(
      `${ambiguousClassificationCount} expense(s) lacked an explicit ticket, travel, lodging, or merch/food keyword and were placed in Other trip rather than guessed as tickets.`,
    );
  }

  return {
    dateBasis: input.spendingDateBasis,
    dateBasisLabel,
    summary: {
      totalCents,
      ticketsCents,
      travelCents,
      lodgingCents,
      otherTripCents,
      expenseCount: rows.length,
      deduplicatedOverlapCount,
      undatedExcludedCount,
    },
    monthly,
    rows,
    howCalculated: {
      formula: `Scoped to ${args.memberScopeLabel}. Unions confirmed actual vendor expenses (including canonical purchase-adjustment allocations) linked to an Outing or an Outing's Project, deduplicating strictly by Expense ID so dual-linked expenses are counted once. Classifies net integer cents into Tickets, Travel, Lodging, and Other trip strictly from explicit name/category signals (ambiguous expenses are placed in Other trip rather than guessed as tickets).`,
      source:
        "Expense (actual vendor), Outing, Project, SpendingCategory, ExpenseAttribution, ExpenseContribution",
      dateBasis: dateBasisLabel,
      exclusions: [
        "Non-vendor economic roles, planned/future expenses, and soft-deleted expenses are excluded.",
        "Expenses without a valid date under the selected date basis are excluded and counted separately.",
        ...(ambiguousClassificationCount > 0
          ? [
              `${ambiguousClassificationCount} expense(s) had ambiguous names/categories without an explicit ticket, travel, lodging, or merch/food keyword and were placed in Other trip rather than guessed as tickets.`,
            ]
          : []),
        ...(selectedPartyId && unattributedMemberExcludedCount > 0
          ? [
              `${unattributedMemberExcludedCount} expense(s) without per-member beneficiary attribution were excluded instead of assigning 100% of household cost to ${args.memberScopeLabel}.`,
            ]
          : []),
      ],
    },
  };
}

// ─── Report 9: Collection overlap ────────────────────────────────────────────

function computeCollectionOverlap(args: {
  dataset: OutingsAnalyticsDataset;
  input: PlotOutingsInput;
  selectedPartyId: LedgerPartyId | null;
  memberScopeLabel: string;
  outingById: Map<OutingId, RawOuting>;
  artistById: Map<ArtistId, RawArtist>;
  artistRef: (id: ArtistId) => OutingArtistRef | null;
  billedArtistIdsBySet: Map<OutingSetId, ArtistId[]>;
  creditGraph: ReturnType<typeof buildArtistCreditGraph>;
  memberConfirmedSetAttendance: (
    s: RawOutingSet,
    partyId: LedgerPartyId | null,
  ) => boolean;
}): CollectionOverlapReport {
  const { input, selectedPartyId } = args;

  const seenDirectByArtist = new Map<ArtistId, number>();
  const seenGroupByArtist = new Map<ArtistId, number>();

  for (const s of args.dataset.sets) {
    if (!args.outingById.has(s.outingId)) continue;
    if (!inDateRange(s.date, input.dateFrom, input.dateTo)) continue;
    if (!args.memberConfirmedSetAttendance(s, selectedPartyId)) continue;

    const billed = args.billedArtistIdsBySet.get(s.id) ?? [];
    const credits = resolveSetArtistCredits(
      billed,
      input.creditConvention,
      args.creditGraph,
    );
    for (const [artistId, creditType] of credits) {
      if (creditType === "direct") {
        seenDirectByArtist.set(
          artistId,
          (seenDirectByArtist.get(artistId) ?? 0) + 1,
        );
      } else {
        seenGroupByArtist.set(
          artistId,
          (seenGroupByArtist.get(artistId) ?? 0) + 1,
        );
      }
    }
  }

  // Deduplicate owned physical media products by productId
  const uniqueOwnedProducts = new Map<ProductId, RawOwnedArtistProduct>();
  for (const prod of args.dataset.ownedArtistProducts) {
    if (prod.ownedQuantity <= 0) continue;
    if (!uniqueOwnedProducts.has(prod.productId)) {
      uniqueOwnedProducts.set(prod.productId, prod);
    }
  }

  const ownedProductsByArtist = new Map<ArtistId, RawOwnedArtistProduct[]>();
  let compilationProductCount = 0;

  for (const prod of uniqueOwnedProducts.values()) {
    const distinctArtistIds = [...new Set(prod.artistIds)].filter((id) =>
      args.artistById.has(id),
    );
    if (distinctArtistIds.length > 1) {
      compilationProductCount += 1;
    }
    for (const artistId of distinctArtistIds) {
      const list = ownedProductsByArtist.get(artistId) ?? [];
      list.push(prod);
      ownedProductsByArtist.set(artistId, list);
    }
  }

  const allArtistIds = new Set<ArtistId>([
    ...seenDirectByArtist.keys(),
    ...seenGroupByArtist.keys(),
    ...ownedProductsByArtist.keys(),
  ]);

  const rows: CollectionOverlapReport["rows"] = [];
  let bothCount = 0;
  let seenOnlyCount = 0;
  let ownedOnlyCount = 0;

  for (const artistId of allArtistIds) {
    const ref = args.artistRef(artistId);
    if (!ref) continue;
    const directSeen = seenDirectByArtist.get(artistId) ?? 0;
    const groupSeen = seenGroupByArtist.get(artistId) ?? 0;
    const seenSetCount = directSeen + groupSeen;
    const ownedProds = ownedProductsByArtist.get(artistId) ?? [];
    const ownedProductCount = ownedProds.length;

    let status: CollectionOverlapStatus;
    if (seenSetCount > 0 && ownedProductCount > 0) {
      status = "both";
      bothCount += 1;
    } else if (seenSetCount > 0) {
      status = "seen_only";
      seenOnlyCount += 1;
    } else {
      status = "owned_only";
      ownedOnlyCount += 1;
    }

    rows.push({
      artist: ref,
      status,
      seenSetCount,
      directSeenSetCount: directSeen,
      groupCreditSeenSetCount: groupSeen,
      ownedProductCount,
      products: ownedProds
        .map((p) => ({
          id: p.productShortcode,
          name: p.productName,
          categoryName: p.categoryName,
          isCompilation: new Set(p.artistIds).size > 1,
          linkedArtistCount: new Set(p.artistIds).size,
          ownedQuantity: p.ownedQuantity,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
  }

  const statusOrder: Record<CollectionOverlapStatus, number> = {
    both: 0,
    seen_only: 1,
    owned_only: 2,
  };
  rows.sort(
    (a, b) =>
      statusOrder[a.status] - statusOrder[b.status] ||
      b.seenSetCount - a.seenSetCount ||
      b.ownedProductCount - a.ownedProductCount ||
      a.artist.name.localeCompare(b.artist.name),
  );

  const unionCount = bothCount + seenOnlyCount + ownedOnlyCount;
  const overlapRate = unionCount > 0 ? round2(bothCount / unionCount) : null;

  return {
    creditConvention: input.creditConvention,
    summary: {
      bothCount,
      seenOnlyCount,
      ownedOnlyCount,
      overlapRate,
      totalOwnedMediaProducts: uniqueOwnedProducts.size,
      compilationProductCount,
    },
    rows,
    howCalculated: {
      formula: `Scoped to ${args.memberScopeLabel}. Intersects artists seen live in confirmed sets (OutingSetAttendance, respecting the chosen artist credit convention) with artists linked to currently owned Products (live InventoryEntry with quantity > 0). Compilations linked to multiple artists are counted once in totalOwnedMediaProducts and flagged on product badges.`,
      source:
        "OutingSet, OutingSetArtist, OutingSetAttendance, EntityLink[artistMember], EntityLink[productArtist], Product, InventoryEntry",
      dateBasis: `Live sets in ${input.dateFrom} to ${input.dateTo} vs current owned inventory.`,
      exclusions: [
        "Depleted or soft-deleted inventory entries are excluded from owned media.",
        "Compilations linked to multiple artists are deduplicated in the total product count.",
        "Only sets with confirmed OutingSetAttendance are counted as seen live (festival visits never imply set attendance).",
      ],
    },
  };
}
