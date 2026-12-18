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
  SpendingCategoryShortcode,
} from "@cubby/schemas/identifiers";
import {
  plotOutingsInputSchema,
  plotOutingsOutputSchema,
} from "@cubby/schemas/plot";
import { describe, expect, it } from "vite-plus/test";

import { computeOutingTicketCosts } from "~/domains/outing/server/repo/outing-cost";

import {
  classifyEntertainmentExpenseBucket,
  computePlotOutings,
  type OutingsAnalyticsDataset,
} from "./compute";

const PARTY_ALEX = "00000000-0000-4000-8000-000000000001" as LedgerPartyId;
const PARTY_SAM = "00000000-0000-4000-8000-000000000002" as LedgerPartyId;

const PLACE_PARK = "00000000-0000-4000-8000-000000000101" as PlaceId;
const PLACE_STAGE_A = "00000000-0000-4000-8000-000000000102" as PlaceId;
const PLACE_CLUB = "00000000-0000-4000-8000-000000000103" as PlaceId;
const PLACE_UNMAPPED = "00000000-0000-4000-8000-000000000104" as PlaceId;

const ARTIST_SOLO = "00000000-0000-4000-8000-000000000201" as ArtistId;
const ARTIST_DUO = "00000000-0000-4000-8000-000000000202" as ArtistId;
const ARTIST_MEMBER = "00000000-0000-4000-8000-000000000203" as ArtistId;
const ARTIST_NEW = "00000000-0000-4000-8000-000000000204" as ArtistId;
const ARTIST_VINYL_ONLY = "00000000-0000-4000-8000-000000000205" as ArtistId;

const PROJECT_TRIP = "00000000-0000-4000-8000-000000000301" as ProjectId;

const OUTING_2024 = "00000000-0000-4000-8000-000000000401" as OutingId;
const OUTING_FEST_2025 = "00000000-0000-4000-8000-000000000402" as OutingId;
const OUTING_CLUB_2025 = "00000000-0000-4000-8000-000000000403" as OutingId;

const SET_2024_SOLO = "00000000-0000-4000-8000-000000000501" as OutingSetId;
const SET_FEST_D1_DUO = "00000000-0000-4000-8000-000000000502" as OutingSetId;
const SET_FEST_D1_NEW = "00000000-0000-4000-8000-000000000503" as OutingSetId;
const SET_FEST_D2_JOINT = "00000000-0000-4000-8000-000000000504" as OutingSetId;
const SET_CLUB_SOLO = "00000000-0000-4000-8000-000000000505" as OutingSetId;

const EXP_TICKET_DUAL = "00000000-0000-4000-8000-000000000601" as ExpenseId;
const EXP_HOTEL = "00000000-0000-4000-8000-000000000602" as ExpenseId;
const EXP_FLIGHT = "00000000-0000-4000-8000-000000000603" as ExpenseId;
const EXP_MERCH = "00000000-0000-4000-8000-000000000604" as ExpenseId;
const EXP_UNDATED = "00000000-0000-4000-8000-000000000605" as ExpenseId;

const PROD_COMP = "00000000-0000-4000-8000-000000000701" as ProductId;
const PROD_SOLO_LP = "00000000-0000-4000-8000-000000000702" as ProductId;

function buildSyntheticDataset(): OutingsAnalyticsDataset {
  const ticketCosts = computeOutingTicketCosts({
    outingIds: [OUTING_2024, OUTING_FEST_2025, OUTING_CLUB_2025],
    outingExpenses: [
      {
        id: EXP_TICKET_DUAL,
        outingId: OUTING_FEST_2025,
        purchaseId: null,
        lineKind: "principal",
        costMinor: 40000n,
      },
    ],
    purchasePeerExpenses: [],
    explicitBeneficiaries: [
      { expenseId: EXP_TICKET_DUAL, ledgerPartyId: PARTY_ALEX, weight: 1 },
      { expenseId: EXP_TICKET_DUAL, ledgerPartyId: PARTY_SAM, weight: 1 },
    ],
    contributions: [],
    historicalByOutingParty: new Map([
      [`${OUTING_CLUB_2025}:${PARTY_ALEX}`, 4500],
      [`${OUTING_2024}:${PARTY_ALEX}`, 3000],
    ]),
  });

  return {
    members: [
      { id: PARTY_ALEX, shortcode: "PTY-ALEX" as LedgerPartyShortcode, name: "Alex" },
      { id: PARTY_SAM, shortcode: "PTY-SAMS" as LedgerPartyShortcode, name: "Sam" },
    ],
    places: [
      {
        id: PLACE_PARK,
        shortcode: "PLC-PARK" as PlaceShortcode,
        name: "Meadow Grounds",
        kind: "festival_grounds",
        parentPlaceId: null,
        city: "Portland",
        region: "OR",
        country: "US",
        latitude: 45.52,
        longitude: -122.68,
      },
      {
        id: PLACE_STAGE_A,
        shortcode: "PLC-STGA" as PlaceShortcode,
        name: "North Lawn Stage",
        kind: "venue",
        parentPlaceId: PLACE_PARK,
        city: null,
        region: null,
        country: null,
        latitude: null,
        longitude: null,
      },
      {
        id: PLACE_CLUB,
        shortcode: "PLC-CLUB" as PlaceShortcode,
        name: "Cedar Hall",
        kind: "venue",
        parentPlaceId: null,
        city: "Portland",
        region: "OR",
        country: "US",
        latitude: 45.523,
        longitude: -122.675,
      },
      {
        id: PLACE_UNMAPPED,
        shortcode: "PLC-UNMP" as PlaceShortcode,
        name: "Warehouse Room",
        kind: "venue",
        parentPlaceId: null,
        city: "Tacoma",
        region: "WA",
        country: "US",
        latitude: null,
        longitude: null,
      },
    ],
    artists: [
      {
        id: ARTIST_SOLO,
        shortcode: "ART-SOLO" as ArtistShortcode,
        name: "Harbor Echo",
        aliases: ["HE"],
      },
      {
        id: ARTIST_DUO,
        shortcode: "ART-DUOS" as ArtistShortcode,
        name: "Twin Pines",
        aliases: [],
      },
      {
        id: ARTIST_MEMBER,
        shortcode: "ART-MEMB" as ArtistShortcode,
        name: "Jules Pine",
        aliases: [],
      },
      {
        id: ARTIST_NEW,
        shortcode: "ART-NEW1" as ArtistShortcode,
        name: "Velvet Comet",
        aliases: [],
      },
      {
        id: ARTIST_VINYL_ONLY,
        shortcode: "ART-VYNL" as ArtistShortcode,
        name: "Analog Drift",
        aliases: [],
      },
    ],
    artistMemberEdges: [
      { groupArtistId: ARTIST_DUO, memberArtistId: ARTIST_MEMBER },
    ],
    outings: [
      {
        id: OUTING_2024,
        shortcode: "OUT-2024" as OutingShortcode,
        name: "Autumn Showcase 2024",
        kind: "concert",
        startDate: "2024-10-12",
        endDate: null,
        placeId: PLACE_CLUB,
        projectId: null,
        projectShortcode: null,
        projectName: null,
      },
      {
        id: OUTING_FEST_2025,
        shortcode: "OUT-FEST" as OutingShortcode,
        name: "Solstice Fest 2025",
        kind: "festival",
        startDate: "2025-06-30",
        endDate: "2025-07-01",
        placeId: PLACE_PARK,
        projectId: PROJECT_TRIP,
        projectShortcode: "PRJ-TRIP" as ProjectShortcode,
        projectName: "Solstice Weekend",
      },
      {
        id: OUTING_CLUB_2025,
        shortcode: "OUT-CLUB" as OutingShortcode,
        name: "Late Summer Club Night",
        kind: "concert",
        startDate: "2025-08-15",
        endDate: null,
        placeId: PLACE_UNMAPPED,
        projectId: null,
        projectShortcode: null,
        projectName: null,
      },
    ],
    sets: [
      {
        id: SET_2024_SOLO,
        outingId: OUTING_2024,
        date: "2024-10-12",
        sortOrder: 0,
        setType: "live",
        stage: null,
        placeOverrideId: null,
        placeholderLabel: null,
        publicSlug: null,
      },
      {
        id: SET_FEST_D1_DUO,
        outingId: OUTING_FEST_2025,
        date: "2025-06-30",
        sortOrder: 0,
        setType: "live",
        stage: "Main Field",
        placeOverrideId: PLACE_STAGE_A,
        placeholderLabel: null,
        publicSlug: null,
      },
      {
        id: SET_FEST_D1_NEW,
        outingId: OUTING_FEST_2025,
        date: "2025-06-30",
        sortOrder: 1,
        setType: "dj",
        stage: "Pine Tent",
        placeOverrideId: null,
        placeholderLabel: null,
        publicSlug: null,
      },
      {
        id: SET_FEST_D2_JOINT,
        outingId: OUTING_FEST_2025,
        date: "2025-07-01",
        sortOrder: 0,
        setType: "live",
        stage: "Main Field",
        placeOverrideId: null,
        placeholderLabel: null,
        publicSlug: null,
      },
      {
        id: SET_CLUB_SOLO,
        outingId: OUTING_CLUB_2025,
        date: "2025-08-15",
        sortOrder: 0,
        setType: "dj",
        stage: null,
        placeOverrideId: null,
        placeholderLabel: null,
        publicSlug: null,
      },
    ],
    setArtists: [
      { outingSetId: SET_2024_SOLO, artistId: ARTIST_SOLO, position: 0 },
      { outingSetId: SET_FEST_D1_DUO, artistId: ARTIST_DUO, position: 0 },
      { outingSetId: SET_FEST_D1_NEW, artistId: ARTIST_NEW, position: 0 },
      // Joint bill: 2 billed artists on ONE set
      { outingSetId: SET_FEST_D2_JOINT, artistId: ARTIST_SOLO, position: 0 },
      { outingSetId: SET_FEST_D2_JOINT, artistId: ARTIST_MEMBER, position: 1 },
      { outingSetId: SET_CLUB_SOLO, artistId: ARTIST_SOLO, position: 0 },
    ],
    outingAttendances: [
      {
        outingId: OUTING_2024,
        ledgerPartyId: PARTY_ALEX,
        tier: "ga",
        rating: 8.0,
        historicalTicketPriceCents: 3000,
      },
      {
        outingId: OUTING_FEST_2025,
        ledgerPartyId: PARTY_ALEX,
        tier: "vip",
        rating: 9.2,
        historicalTicketPriceCents: null,
      },
      {
        outingId: OUTING_FEST_2025,
        ledgerPartyId: PARTY_SAM,
        tier: "vip",
        rating: 8.4,
        historicalTicketPriceCents: null,
      },
      {
        outingId: OUTING_CLUB_2025,
        ledgerPartyId: PARTY_ALEX,
        tier: "ga",
        rating: 7.5,
        historicalTicketPriceCents: 4500,
      },
    ],
    setAttendances: [
      { outingSetId: SET_2024_SOLO, ledgerPartyId: PARTY_ALEX, rating: 8.0 },
      // Shared set: both Alex and Sam rated
      { outingSetId: SET_FEST_D1_DUO, ledgerPartyId: PARTY_ALEX, rating: 9.5 },
      { outingSetId: SET_FEST_D1_DUO, ledgerPartyId: PARTY_SAM, rating: 7.0 },
      // Individual set: only Alex recorded (Sam is unknown_set_attendance, NOT absent)
      { outingSetId: SET_FEST_D1_NEW, ledgerPartyId: PARTY_ALEX, rating: 8.5 },
      // Shared set with one missing rating
      { outingSetId: SET_FEST_D2_JOINT, ledgerPartyId: PARTY_ALEX, rating: 9.0 },
      { outingSetId: SET_FEST_D2_JOINT, ledgerPartyId: PARTY_SAM, rating: null },
      // Club night has NO set-level attendance -> incomplete attendance flag in Worth It
    ],
    comparisons: [
      {
        id: "cmp-1",
        ledgerPartyId: PARTY_ALEX,
        outingSetAId: SET_FEST_D1_DUO,
        outingSetBId: SET_FEST_D2_JOINT,
        outcome: "a",
        createdAt: new Date("2025-07-05T12:00:00Z"),
        voidedAt: null,
      },
      {
        id: "cmp-2",
        ledgerPartyId: PARTY_ALEX,
        outingSetAId: SET_FEST_D1_DUO,
        outingSetBId: SET_FEST_D1_NEW,
        outcome: "a",
        createdAt: new Date("2025-07-05T12:05:00Z"),
        voidedAt: null,
      },
      {
        id: "cmp-3",
        ledgerPartyId: PARTY_SAM,
        outingSetAId: SET_FEST_D1_DUO,
        outingSetBId: SET_FEST_D2_JOINT,
        outcome: "b",
        createdAt: new Date("2025-07-06T12:00:00Z"),
        voidedAt: null,
      },
      // Skip & voided comparisons must not count toward fitted preference
      {
        id: "cmp-skip",
        ledgerPartyId: PARTY_SAM,
        outingSetAId: SET_FEST_D1_DUO,
        outingSetBId: SET_FEST_D2_JOINT,
        outcome: "skip",
        createdAt: new Date("2025-07-06T12:10:00Z"),
        voidedAt: null,
      },
      {
        id: "cmp-void",
        ledgerPartyId: PARTY_SAM,
        outingSetAId: SET_FEST_D1_DUO,
        outingSetBId: SET_FEST_D2_JOINT,
        outcome: "a",
        createdAt: new Date("2025-07-06T12:15:00Z"),
        voidedAt: new Date("2025-07-06T13:00:00Z"),
      },
    ],
    ticketCosts,
    entertainmentExpenses: [
      // Dual-linked to BOTH outing and outing's project -> must deduplicate!
      {
        id: EXP_TICKET_DUAL,
        shortcode: "EXP-TKT1" as ExpenseShortcode,
        name: "Solstice Fest VIP Passes",
        date: "2025-03-10",
        costCents: 40000,
        outingId: OUTING_FEST_2025,
        projectId: PROJECT_TRIP,
        projectShortcode: "PRJ-TRIP" as ProjectShortcode,
        projectName: "Solstice Weekend",
        purchaseShortcode: null,
        spendingCategoryShortcode: "CAT-ENTS" as SpendingCategoryShortcode,
        spendingCategoryName: "Concerts & Tickets",
      },
      // Duplicate row with same expense ID to verify strict deduplication
      {
        id: EXP_TICKET_DUAL,
        shortcode: "EXP-TKT1" as ExpenseShortcode,
        name: "Solstice Fest VIP Passes",
        date: "2025-03-10",
        costCents: 40000,
        outingId: OUTING_FEST_2025,
        projectId: PROJECT_TRIP,
        projectShortcode: "PRJ-TRIP" as ProjectShortcode,
        projectName: "Solstice Weekend",
        purchaseShortcode: null,
        spendingCategoryShortcode: "CAT-ENTS" as SpendingCategoryShortcode,
        spendingCategoryName: "Concerts & Tickets",
      },
      {
        id: EXP_HOTEL,
        shortcode: "EXP-HOTL" as ExpenseShortcode,
        name: "Riverfront Hotel 2 Nights",
        date: "2025-06-29",
        costCents: 32000,
        outingId: null,
        projectId: PROJECT_TRIP,
        projectShortcode: "PRJ-TRIP" as ProjectShortcode,
        projectName: "Solstice Weekend",
        purchaseShortcode: null,
        spendingCategoryShortcode: "CAT-LODG" as SpendingCategoryShortcode,
        spendingCategoryName: "Lodging",
      },
      {
        id: EXP_FLIGHT,
        shortcode: "EXP-FLGT" as ExpenseShortcode,
        name: "Roundtrip Airfare",
        date: "2025-04-12",
        costCents: 25000,
        outingId: null,
        projectId: PROJECT_TRIP,
        projectShortcode: "PRJ-TRIP" as ProjectShortcode,
        projectName: "Solstice Weekend",
        purchaseShortcode: null,
        spendingCategoryShortcode: "CAT-TRAV" as SpendingCategoryShortcode,
        spendingCategoryName: "Travel",
      },
      {
        id: EXP_MERCH,
        shortcode: "EXP-MRCH" as ExpenseShortcode,
        name: "Festival Tour Poster",
        date: "2025-07-01",
        costCents: 3500,
        outingId: OUTING_FEST_2025,
        projectId: null,
        projectShortcode: null,
        projectName: null,
        purchaseShortcode: null,
        spendingCategoryShortcode: null,
        spendingCategoryName: null,
      },
      {
        id: EXP_UNDATED,
        shortcode: "EXP-UNDT" as ExpenseShortcode,
        name: "Parking Cash",
        date: null,
        costCents: 2000,
        outingId: null,
        projectId: PROJECT_TRIP,
        projectShortcode: "PRJ-TRIP" as ProjectShortcode,
        projectName: "Solstice Weekend",
        purchaseShortcode: null,
        spendingCategoryShortcode: null,
        spendingCategoryName: null,
      },
    ],
    ownedArtistProducts: [
      // Compilation linked to TWO artists -> must be counted once in totalOwnedMediaProducts
      {
        productId: PROD_COMP,
        productShortcode: "PRD-COMP" as ProductShortcode,
        productName: "Pacific Indie Split LP",
        categoryName: "Vinyl",
        ownedQuantity: 1,
        artistIds: [ARTIST_MEMBER, ARTIST_VINYL_ONLY],
      },
      {
        productId: PROD_SOLO_LP,
        productShortcode: "PRD-SOLO" as ProductShortcode,
        productName: "Harbor Echo Self-Titled Vinyl",
        categoryName: "Vinyl",
        ownedQuantity: 1,
        artistIds: [ARTIST_SOLO],
      },
    ],
  };
}

describe("computePlotOutings", () => {
  it("computes all 9 reports and passes strict Zod output validation", () => {
    const dataset = buildSyntheticDataset();
    const input = plotOutingsInputSchema.parse({
      dateFrom: "2025-01-01",
      dateTo: "2025-12-31",
    });

    const out = computePlotOutings(dataset, input);
    expect(() => plotOutingsOutputSchema.parse(out)).not.toThrow();

    // 1. Year in music: multi-day festival counted ONCE; Harbor Echo seen in 2024 is a REPEAT, not a first sighting
    expect(out.yearInMusic.summary.festivalsCount).toBe(1);
    expect(out.yearInMusic.summary.showsCount).toBe(1);
    expect(out.yearInMusic.summary.setsCount).toBe(4);
    const soloRow = out.yearInMusic.artists.find((a) => a.artist.id === "ART-SOLO");
    expect(soloRow?.isFirstSightingInWindow).toBe(false);
    expect(soloRow?.firstSeenDate).toBe("2024-10-12");
    expect(soloRow?.totalSetsEver).toBe(3);
    const newRow = out.yearInMusic.artists.find((a) => a.artist.id === "ART-NEW1");
    expect(newRow?.isFirstSightingInWindow).toBe(true);
    expect(newRow?.firstSeenDate).toBe("2025-06-30");

    // 2. Festival recap: split attendance marks missing set attendance as unknown_set_attendance (not absent)
    expect(out.festivalRecap.selectedFestival?.id).toBe("OUT-FEST");
    expect(out.festivalRecap.days).toEqual(["2025-06-30", "2025-07-01"]);
    expect(out.festivalRecap.attendanceSummary.sharedSetsCount).toBe(2);
    expect(out.festivalRecap.attendanceSummary.individualSetsCount).toBe(1);
    const individualSet = out.festivalRecap.sets.find((s) => s.setId === SET_FEST_D1_NEW);
    const samStatus = individualSet?.attendees.find((a) => a.member.id === "PTY-SAMS");
    expect(samStatus?.status).toBe("unknown_set_attendance");
    expect(out.festivalRecap.discoveries.some((d) => d.artist.id === "ART-NEW1")).toBe(true);
  });

  it("handles artist credit conventions and counts joint bills as one set", () => {
    const dataset = buildSyntheticDataset();

    const billedOnly = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        artistId: "ART-MEMB",
        creditConvention: "billed",
      }),
    );
    expect(billedOnly.artistHistory.summary.totalSets).toBe(1);
    expect(billedOnly.artistHistory.summary.jointBillSets).toBe(1);
    expect(billedOnly.artistHistory.summary.groupCreditSets).toBe(0);

    const withGroup = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        artistId: "ART-MEMB",
        creditConvention: "include_group_members",
      }),
    );
    expect(withGroup.artistHistory.summary.totalSets).toBe(2);
    expect(withGroup.artistHistory.summary.directSets).toBe(1);
    expect(withGroup.artistHistory.summary.groupCreditSets).toBe(1);
  });

  it("separates direct ratings, fitted preference, and consensus in Our Taste", () => {
    const dataset = buildSyntheticDataset();
    const out = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        tasteSort: "gap",
      }),
    );

    expect(out.ourTaste.overlap.sharedSetsCount).toBe(2);
    expect(out.ourTaste.overlap.sharedDirectRatingsCount).toBe(1);
    const duoRow = out.ourTaste.rows.find((r) => r.setId === SET_FEST_D1_DUO);
    expect(duoRow?.directGap).toBe(2.5);
    expect(duoRow?.fittedStarsA).not.toBeNull();
    expect(duoRow?.fittedStarsB).not.toBeNull();
    expect(duoRow?.consensusRank).not.toBeNull();

    // Joint set has missing direct rating for Sam -> directGap must stay null (never inferred as 0)
    const jointRow = out.ourTaste.rows.find((r) => r.setId === SET_FEST_D2_JOINT);
    expect(jointRow?.directGap).toBeNull();
  });

  it("uses member-attributed net ticket costs without multiplying by artist credits in Was It Worth It", () => {
    const dataset = buildSyntheticDataset();
    const out = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        member: "PTY-ALEX",
      }),
    );

    const festRow = out.worthIt.rows.find((r) => r.outing.id === "OUT-FEST");
    // $400 split evenly between Alex & Sam = $200 (20000 cents), divided by 3 attended sets = 6667 cents/set
    expect(festRow?.ticketCostCents).toBe(20000);
    expect(festRow?.ticketPriceSource).toBe("expense");
    expect(festRow?.attendedSetCount).toBe(3);
    expect(festRow?.costPerAttendedSetCents).toBe(6667);

    const clubRow = out.worthIt.rows.find((r) => r.outing.id === "OUT-CLUB");
    expect(clubRow?.ticketCostCents).toBe(4500);
    expect(clubRow?.ticketPriceSource).toBe("historical");
    expect(clubRow?.attendanceIncomplete).toBe(true);
    expect(clubRow?.costPerAttendedSetCents).toBeNull();
  });

  it("rolls up parent places, clusters colocated venues, and lists unmapped places separately", () => {
    const dataset = buildSyntheticDataset();
    const out = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2024-01-01",
        dateTo: "2025-12-31",
      }),
    );

    const parkRow = out.places.venues.find((v) => v.place.id === "PLC-PARK");
    expect(parkRow?.visitCount).toBe(1); // deduplicated even though stage override also rolled up
    expect(parkRow?.childVenueCount).toBe(1);

    const stageRow = out.places.venues.find((v) => v.place.id === "PLC-STGA");
    expect(stageRow?.coordinatesInherited).toBe(true);
    expect(stageRow?.stageOverrideSetCount).toBe(1);

    // Meadow Grounds, North Lawn Stage (inherited), and Cedar Hall are within 0.05° -> clustered together
    expect(out.places.clusters.length).toBe(1);
    expect(out.places.unmappedPlaces.map((u) => u.place.id)).toEqual(["PLC-UNMP"]);
  });

  it("deduplicates dual-linked expenses and respects outing vs purchase date basis", () => {
    const dataset = buildSyntheticDataset();

    const byOutingDate = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-06-01",
        dateTo: "2025-07-31",
        spendingDateBasis: "outing",
      }),
    );
    // All 4 dated trip expenses align to outing date 2025-06-30 / 2025-07-01; EXP_TICKET_DUAL counted ONCE
    expect(byOutingDate.entertainmentSpending.summary.deduplicatedOverlapCount).toBe(1);
    expect(byOutingDate.entertainmentSpending.summary.ticketsCents).toBe(40000);
    expect(byOutingDate.entertainmentSpending.summary.lodgingCents).toBe(32000);
    expect(byOutingDate.entertainmentSpending.summary.travelCents).toBe(25000);
    expect(byOutingDate.entertainmentSpending.summary.otherTripCents).toBe(3500 + 2000);

    const byPurchaseDate = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-06-01",
        dateTo: "2025-07-31",
        spendingDateBasis: "purchase",
      }),
    );
    // In purchase-date mode, March ticket and April flight fall outside Jun-Jul, and undated parking is excluded
    expect(byPurchaseDate.entertainmentSpending.summary.ticketsCents).toBe(0);
    expect(byPurchaseDate.entertainmentSpending.summary.lodgingCents).toBe(32000);
    expect(byPurchaseDate.entertainmentSpending.summary.otherTripCents).toBe(3500);
    expect(byPurchaseDate.entertainmentSpending.summary.undatedExcludedCount).toBe(1);
  });

  it("deduplicates compilations and respects credit convention in Collection Overlap", () => {
    const dataset = buildSyntheticDataset();
    const out = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        creditConvention: "billed",
      }),
    );

    expect(out.collectionOverlap.summary.totalOwnedMediaProducts).toBe(2);
    expect(out.collectionOverlap.summary.compilationProductCount).toBe(1);
    expect(out.collectionOverlap.summary.bothCount).toBe(2); // ART-SOLO + ART-MEMB
    expect(out.collectionOverlap.summary.ownedOnlyCount).toBe(1); // ART-VYNL
    expect(out.collectionOverlap.summary.seenOnlyCount).toBe(2); // ART-DUOS + ART-NEW1

    const memberRow = out.collectionOverlap.rows.find((r) => r.artist.id === "ART-MEMB");
    expect(memberRow?.products[0]?.isCompilation).toBe(true);
    expect(memberRow?.products[0]?.linkedArtistCount).toBe(2);
  });

  it("separates retrospective rating distributions from voting activity in Taste Over Time", () => {
    const dataset = buildSyntheticDataset();
    const out = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2024-01-01",
        dateTo: "2025-12-31",
      }),
    );

    expect(out.tasteOverTime.byAttendanceYear.map((b) => b.key)).toEqual(["2024", "2025"]);
    expect(out.tasteOverTime.byAttendanceYear.every((b) => b.retrospective)).toBe(true);
    // Voided comparison excluded; 3 decisive + 1 skip = 4 active comparisons in 2025-07
    expect(out.tasteOverTime.votingActivity).toHaveLength(1);
    expect(out.tasteOverTime.votingActivity[0]?.period).toBe("2025-07");
    expect(out.tasteOverTime.votingActivity[0]?.decisiveCount).toBe(3);
    expect(out.tasteOverTime.votingActivity[0]?.skipCount).toBe(1);
  });

  it("classifies entertainment expense buckets deterministically", () => {
    expect(
      classifyEntertainmentExpenseBucket({
        name: "Boutique Hotel Stay",
        spendingCategoryName: null,
        hasOutingLink: false,
      }),
    ).toBe("lodging");
    expect(
      classifyEntertainmentExpenseBucket({
        name: "Airport Rideshare",
        spendingCategoryName: "Transit",
        hasOutingLink: false,
      }),
    ).toBe("travel");
    expect(
      classifyEntertainmentExpenseBucket({
        name: "GA Floor Pass",
        spendingCategoryName: "Concerts",
        hasOutingLink: true,
      }),
    ).toBe("tickets");
    expect(
      classifyEntertainmentExpenseBucket({
        name: "Tour Hoodie Merch",
        spendingCategoryName: null,
        hasOutingLink: true,
      }),
    ).toBe("other_trip");
  });
});
