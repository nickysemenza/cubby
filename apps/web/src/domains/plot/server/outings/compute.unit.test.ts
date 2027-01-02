import type {
  ArtistId,
  ExpenseId,
  LedgerPartyId,
  OutingId,
  OutingSetId,
  PlaceId,
  ProductId,
  ProductShortcode,
  ProjectId,
} from "@cubby/schemas/identifiers";
import {
  plotOutingsInputSchema,
  plotOutingsOutputSchema,
} from "@cubby/schemas/plot";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { computeOutingTicketCosts } from "~/domains/outing/server/repo/outing-cost";

import {
  classifyEntertainmentExpense,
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
    outingExpenses: [
      {
        id: EXP_TICKET_DUAL,
        outingId: OUTING_FEST_2025,
        purchaseId: null,
        lineKind: "principal",
        costMinor: 40000n,
      },
    ],
    allocatedAdjustments: [],
    explicitBeneficiaries: [
      { expenseId: EXP_TICKET_DUAL, ledgerPartyId: PARTY_ALEX, weight: 1 },
      { expenseId: EXP_TICKET_DUAL, ledgerPartyId: PARTY_SAM, weight: 1 },
    ],
    contributions: [],
  });

  return {
    members: [
      {
        id: PARTY_ALEX,
        shortcode: testShortcode("ledgerParty", "PTY-ALEX"),
        name: "Alex",
      },
      {
        id: PARTY_SAM,
        shortcode: testShortcode("ledgerParty", "PTY-SAMS"),
        name: "Sam",
      },
    ],
    places: [
      {
        id: PLACE_PARK,
        shortcode: testShortcode("place", "PLC-PARK"),
        name: "Meadow Grounds",
        kind: "venue",
        parentPlaceId: null,
        city: "Portland",
        region: "OR",
        country: "US",
        latitude: 45.52,
        longitude: -122.68,
      },
      {
        id: PLACE_STAGE_A,
        shortcode: testShortcode("place", "PLC-STGA"),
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
        shortcode: testShortcode("place", "PLC-CLUB"),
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
        shortcode: testShortcode("place", "PLC-UNMP"),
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
        shortcode: testShortcode("artist", "ART-SOLO"),
        name: "Harbor Echo",
        aliases: ["HE"],
      },
      {
        id: ARTIST_DUO,
        shortcode: testShortcode("artist", "ART-DUOS"),
        name: "Twin Pines",
        aliases: [],
      },
      {
        id: ARTIST_MEMBER,
        shortcode: testShortcode("artist", "ART-MEMB"),
        name: "Jules Pine",
        aliases: [],
      },
      {
        id: ARTIST_NEW,
        shortcode: testShortcode("artist", "ART-NEW1"),
        name: "Velvet Comet",
        aliases: [],
      },
      {
        id: ARTIST_VINYL_ONLY,
        shortcode: testShortcode("artist", "ART-VYNL"),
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
        shortcode: testShortcode("outing", "OUT-2024"),
        name: "Autumn Showcase 2024",
        kind: "concert",
        startDate: "2024-10-12",
        endDate: null,
        placeId: PLACE_CLUB,
        projectId: null,
      },
      {
        id: OUTING_FEST_2025,
        shortcode: testShortcode("outing", "OUT-FEST"),
        name: "Solstice Fest 2025",
        kind: "festival",
        startDate: "2025-06-30",
        endDate: "2025-07-01",
        placeId: PLACE_PARK,
        projectId: PROJECT_TRIP,
      },
      {
        id: OUTING_CLUB_2025,
        shortcode: testShortcode("outing", "OUT-CLUB"),
        name: "Late Summer Club Night",
        kind: "concert",
        startDate: "2025-08-15",
        endDate: null,
        placeId: PLACE_UNMAPPED,
        projectId: null,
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
      },
      {
        outingId: OUTING_FEST_2025,
        ledgerPartyId: PARTY_ALEX,
        tier: "vip",
        rating: 9.2,
      },
      {
        outingId: OUTING_FEST_2025,
        ledgerPartyId: PARTY_SAM,
        tier: "vip",
        rating: 8.4,
      },
      {
        outingId: OUTING_CLUB_2025,
        ledgerPartyId: PARTY_ALEX,
        tier: "ga",
        rating: 7.5,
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
      {
        outingSetId: SET_FEST_D2_JOINT,
        ledgerPartyId: PARTY_ALEX,
        rating: 9.0,
      },
      {
        outingSetId: SET_FEST_D2_JOINT,
        ledgerPartyId: PARTY_SAM,
        rating: null,
      },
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
    entertainmentExpenses: (() => {
      // Dual-linked to BOTH outing and outing's project -> must deduplicate!
      const dualLinkedTicket = {
        id: EXP_TICKET_DUAL,
        shortcode: testShortcode("expense", "EXP-TKT1"),
        name: "Solstice Fest VIP Passes",
        date: "2025-03-10",
        costCents: 40000,
        outingId: OUTING_FEST_2025,
        projectId: PROJECT_TRIP,
        projectShortcode: testShortcode("project", "PRJ-TRIP"),
        projectName: "Solstice Weekend",
        purchaseShortcode: null,
        spendingCategoryShortcode: testShortcode(
          "spendingCategory",
          "CAT-ENTS",
        ),
        spendingCategoryName: "Concerts & Tickets",
      };
      return [
        dualLinkedTicket,
        // Duplicate row with same expense ID to verify strict deduplication
        { ...dualLinkedTicket },
        {
          id: EXP_HOTEL,
          shortcode: testShortcode("expense", "EXP-HOTL"),
          name: "Riverfront Hotel 2 Nights",
          date: "2025-06-29",
          costCents: 32000,
          outingId: null,
          projectId: PROJECT_TRIP,
          projectShortcode: testShortcode("project", "PRJ-TRIP"),
          projectName: "Solstice Weekend",
          purchaseShortcode: null,
          spendingCategoryShortcode: testShortcode(
            "spendingCategory",
            "CAT-LODG",
          ),
          spendingCategoryName: "Lodging",
        },
        {
          id: EXP_FLIGHT,
          shortcode: testShortcode("expense", "EXP-FLGT"),
          name: "Roundtrip Airfare",
          date: "2025-04-12",
          costCents: 25000,
          outingId: null,
          projectId: PROJECT_TRIP,
          projectShortcode: testShortcode("project", "PRJ-TRIP"),
          projectName: "Solstice Weekend",
          purchaseShortcode: null,
          spendingCategoryShortcode: testShortcode(
            "spendingCategory",
            "CAT-TRAV",
          ),
          spendingCategoryName: "Travel",
        },
        {
          id: EXP_MERCH,
          shortcode: testShortcode("expense", "EXP-MRCH"),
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
          shortcode: testShortcode("expense", "EXP-UNDT"),
          name: "Parking Cash",
          date: null,
          costCents: 2000,
          outingId: null,
          projectId: PROJECT_TRIP,
          projectShortcode: testShortcode("project", "PRJ-TRIP"),
          projectName: "Solstice Weekend",
          purchaseShortcode: null,
          spendingCategoryShortcode: null,
          spendingCategoryName: null,
        },
      ];
    })(),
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
  it("scopes output to the requested report and passes strict Zod validation", () => {
    const dataset = buildSyntheticDataset();
    const ymInput = plotOutingsInputSchema.parse({
      dateFrom: "2025-01-01",
      dateTo: "2025-12-31",
      report: "year_in_music",
    });

    const ymOut = computePlotOutings(dataset, ymInput);
    expect(() => plotOutingsOutputSchema.parse(ymOut)).not.toThrow();
    expect(ymOut.report).toBe("year_in_music");
    expect(ymOut.yearInMusic).toBeDefined();
    expect(ymOut.festivalRecap).toBeUndefined();
    expect(ymOut.artistHistory).toBeUndefined();
    expect(ymOut.ourTaste).toBeUndefined();
    expect(ymOut.worthIt).toBeUndefined();
    expect(ymOut.places).toBeUndefined();
    expect(ymOut.tasteOverTime).toBeUndefined();
    expect(ymOut.entertainmentSpending).toBeUndefined();
    expect(ymOut.collectionOverlap).toBeUndefined();

    // 1. Year in music: multi-day festival counted ONCE; confirmed sets (3) distinct from unconfirmed club set (1);
    // Harbor Echo seen in 2024 is a REPEAT, not a first sighting
    const ym = ymOut.yearInMusic!;
    expect(ym.summary.festivalsCount).toBe(1);
    expect(ym.summary.showsCount).toBe(1);
    expect(ym.summary.setsCount).toBe(3);
    expect(ym.summary.unconfirmedSetsCount).toBe(1);
    const soloRow = ym.artists.find(
      (a) => a.artist.id === testShortcode("artist", "ART-SOLO"),
    );
    expect(soloRow?.isFirstSightingInWindow).toBe(false);
    expect(soloRow?.firstSeenDate).toBe("2024-10-12");
    expect(soloRow?.totalSetsEver).toBe(2); // SET_2024_SOLO + SET_FEST_D2_JOINT (SET_CLUB_SOLO is unconfirmed)
    const newRow = ym.artists.find(
      (a) => a.artist.id === testShortcode("artist", "ART-NEW1"),
    );
    expect(newRow?.isFirstSightingInWindow).toBe(true);
    expect(newRow?.firstSeenDate).toBe("2025-06-30");

    // 2. Festival recap: split attendance marks missing set attendance as unknown_set_attendance (not absent)
    const frOut = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "festival_recap",
      }),
    );
    expect(() => plotOutingsOutputSchema.parse(frOut)).not.toThrow();
    expect(frOut.yearInMusic).toBeUndefined();
    const fr = frOut.festivalRecap!;
    expect(fr.selectedFestival?.id).toBe(testShortcode("outing", "OUT-FEST"));
    expect(fr.days).toEqual(["2025-06-30", "2025-07-01"]);
    expect(fr.attendanceSummary.sharedSetsCount).toBe(2);
    expect(fr.attendanceSummary.individualSetsCount).toBe(1);
    const individualSet = fr.sets.find(
      (s) => s.setKey === testShortcode("outing", "OUT-FEST") + "/2",
    );
    const samStatus = individualSet?.attendees.find(
      (a) => a.member.id === testShortcode("ledgerParty", "PTY-SAMS"),
    );
    expect(samStatus?.status).toBe("unknown_set_attendance");
    expect(
      fr.discoveries.some(
        (d) => d.artist.id === testShortcode("artist", "ART-NEW1"),
      ),
    ).toBe(true);
  });

  it("rejects unknown members instead of widening and defaults personal reports to current member", () => {
    const dataset = buildSyntheticDataset();

    expect(() =>
      computePlotOutings(
        dataset,
        plotOutingsInputSchema.parse({
          dateFrom: "2025-01-01",
          dateTo: "2025-12-31",
          report: "year_in_music",
          member: testShortcode("ledgerParty", "PTY-NOPE"),
        }),
      ),
    ).toThrow(/Ledger party not found/);

    expect(() =>
      computePlotOutings(
        dataset,
        plotOutingsInputSchema.parse({
          dateFrom: "2025-01-01",
          dateTo: "2025-12-31",
          report: "our_taste",
          compareMemberA: testShortcode("ledgerParty", "PTY-ALEX"),
          compareMemberB: testShortcode("ledgerParty", "PTY-ALEX"),
        }),
      ),
    ).toThrow(/two different/i);

    // Personal report defaults to currentMemberShortcode
    const personal = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "worth_it",
      }),
      { currentMemberShortcode: testShortcode("ledgerParty", "PTY-SAMS") },
    );
    expect(personal.member?.id).toBe(testShortcode("ledgerParty", "PTY-SAMS"));
    expect(
      personal.worthIt?.rows.map((r) => [r.member?.id, r.outing.id]),
    ).toEqual([
      [
        testShortcode("ledgerParty", "PTY-SAMS"),
        testShortcode("outing", "OUT-FEST"),
      ],
    ]);

    // Household report stays household-wide when member is omitted
    const household = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "places",
      }),
      { currentMemberShortcode: testShortcode("ledgerParty", "PTY-SAMS") },
    );
    expect(household.member).toBeNull();
  });

  it("never substitutes a festival for a missing, non-festival or out-of-window choice", () => {
    for (const [dateTo, festivalId] of [
      ["2025-06-29", undefined],
      ["2025-06-29", testShortcode("outing", "OUT-FEST")],
      ["2025-12-31", testShortcode("outing", "OUT-CLUB")],
      ["2025-12-31", testShortcode("outing", "OUT-MISSING")],
    ] as const) {
      const result = computePlotOutings(
        buildSyntheticDataset(),
        plotOutingsInputSchema.parse({
          dateFrom: "2025-01-01",
          dateTo,
          festivalId,
          report: "festival_recap",
        }),
      );
      expect(result.festivalRecap).toMatchObject({
        selectedFestival: null,
        sets: [],
        heatmap: [],
      });
    }
  });

  it("never infers set attendance from a festival visit and counts set-only attendees", () => {
    const dataset = buildSyntheticDataset();
    // Remove all set attendances from the festival, leaving only OutingAttendance for Alex & Sam
    const noFestivalSetAtts: OutingsAnalyticsDataset = {
      ...dataset,
      setAttendances: dataset.setAttendances.filter(
        (sa) =>
          sa.outingSetId !== SET_FEST_D1_DUO &&
          sa.outingSetId !== SET_FEST_D1_NEW &&
          sa.outingSetId !== SET_FEST_D2_JOINT,
      ),
    };

    const ym = computePlotOutings(
      noFestivalSetAtts,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "year_in_music",
        member: testShortcode("ledgerParty", "PTY-ALEX"),
      }),
    ).yearInMusic!;
    expect(ym.summary.festivalsCount).toBe(1);
    expect(ym.summary.setsCount).toBe(0);
    expect(ym.summary.unconfirmedSetsCount).toBe(4); // 3 festival sets + 1 club set

    // Set-only attendee: remove Sam's OutingAttendance for OUTING_FEST_2025, keep Sam's set attendance
    const setOnlyDataset: OutingsAnalyticsDataset = {
      ...dataset,
      outingAttendances: dataset.outingAttendances.filter(
        (oa) =>
          !(oa.outingId === OUTING_FEST_2025 && oa.ledgerPartyId === PARTY_SAM),
      ),
    };
    const samYm = computePlotOutings(
      setOnlyDataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "year_in_music",
        member: testShortcode("ledgerParty", "PTY-SAMS"),
      }),
    ).yearInMusic!;
    expect(samYm.summary.festivalsCount).toBe(1);
    expect(samYm.summary.setsCount).toBe(2);
    expect(samYm.summary.unconfirmedSetsCount).toBe(1);

    const samWorthIt = computePlotOutings(
      setOnlyDataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "worth_it",
        member: testShortcode("ledgerParty", "PTY-SAMS"),
      }),
    ).worthIt!;
    expect(samWorthIt.rows).toHaveLength(1);
    expect(samWorthIt.rows[0]?.outing.id).toBe(
      testShortcode("outing", "OUT-FEST"),
    );
    expect(samWorthIt.rows[0]?.attendedSetCount).toBe(2);
    expect(samWorthIt.rows[0]?.ticketCostCents).toBe(20000);
  });

  it("handles artist credit conventions and counts joint bills as one set", () => {
    const dataset = buildSyntheticDataset();

    const billedOnly = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "artist_history",
        artistId: testShortcode("artist", "ART-MEMB"),
        creditConvention: "billed",
      }),
    );
    expect(billedOnly.artistHistory?.summary.totalSets).toBe(1);
    expect(billedOnly.artistHistory?.summary.jointBillSets).toBe(1);
    expect(billedOnly.artistHistory?.summary.groupCreditSets).toBe(0);

    const withGroup = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "artist_history",
        artistId: testShortcode("artist", "ART-MEMB"),
        creditConvention: "include_group_members",
      }),
    );
    expect(withGroup.artistHistory?.summary.totalSets).toBe(2);
    expect(withGroup.artistHistory?.summary.directSets).toBe(1);
    expect(withGroup.artistHistory?.summary.groupCreditSets).toBe(1);
  });

  it("separates direct ratings, fitted preference, and consensus in Our Taste with #5428 attended-set pool semantics", () => {
    const dataset = buildSyntheticDataset();
    // Give SET_FEST_D1_DUO a publicSlug, add a placeholder set, and add a comparison
    // by Sam touching SET_FEST_D1_NEW (which Sam did NOT attend despite attending the festival).
    const PLACEHOLDER_SET =
      "00000000-0000-4000-8000-000000000599" as OutingSetId;
    const withSlugAndPlaceholder: OutingsAnalyticsDataset = {
      ...dataset,
      sets: [
        ...dataset.sets.map((s) =>
          s.id === SET_FEST_D1_DUO
            ? { ...s, publicSlug: "twin-pines-2025" }
            : s,
        ),
        {
          id: PLACEHOLDER_SET,
          outingId: OUTING_FEST_2025,
          date: "2025-07-01",
          sortOrder: 9,
          setType: "live",
          stage: "Main Field",
          placeOverrideId: null,
          placeholderLabel: "Surprise Guest",
          publicSlug: null,
        },
      ],
      setAttendances: [
        ...dataset.setAttendances,
        // Give Alex explicit attendance on the placeholder set so cmp-placeholder isolates placeholder filtering.
        {
          outingSetId: PLACEHOLDER_SET,
          ledgerPartyId: PARTY_ALEX,
          rating: null,
        },
      ],
      comparisons: [
        ...dataset.comparisons,
        {
          id: "cmp-placeholder",
          ledgerPartyId: PARTY_ALEX,
          outingSetAId: SET_FEST_D1_DUO,
          outingSetBId: PLACEHOLDER_SET,
          outcome: "a",
          createdAt: new Date("2025-07-05T12:10:00Z"),
          voidedAt: null,
        },
        // Sam attended OUTING_FEST_2025 but has NO OutingSetAttendance on SET_FEST_D1_NEW.
        // Under #5428, this comparison must be excluded from Sam's fit and consensus.
        {
          id: "cmp-sam-unattended-set",
          ledgerPartyId: PARTY_SAM,
          outingSetAId: SET_FEST_D1_DUO,
          outingSetBId: SET_FEST_D1_NEW,
          outcome: "a",
          createdAt: new Date("2025-07-06T12:20:00Z"),
          voidedAt: null,
        },
      ],
    };

    const out = computePlotOutings(
      withSlugAndPlaceholder,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "our_taste",
        tasteSort: "gap",
      }),
    );

    const taste = out.ourTaste!;
    expect(taste.overlap.sharedSetsCount).toBe(2);
    expect(taste.overlap.sharedDirectRatingsCount).toBe(1);
    // Consensus pool only includes sets with explicit OutingSetAttendance for BOTH voters (2, not 3)
    expect(taste.overlap.consensusPoolCount).toBe(2);
    // Placeholder comparison excluded from Alex's active eligible comparisons (2, not 3)
    expect(taste.overlap.memberAEvidence.activeComparisonsCount).toBe(2);
    // Unattended-set comparison excluded from Sam's active eligible comparisons (1, not 2)
    expect(taste.overlap.memberBEvidence.activeComparisonsCount).toBe(1);
    const duoRow = taste.rows.find(
      (r) => r.setKey === testShortcode("outing", "OUT-FEST") + "/1",
    );
    expect(duoRow?.directGap).toBe(2.5);
    expect(typeof duoRow?.fittedStarsA).toBe("number");
    expect(typeof duoRow?.fittedStarsB).toBe("number");
    expect(typeof duoRow?.consensusRank).toBe("number");
    // Opaque setKey never exposes internal OutingSet UUIDs
    expect(
      taste.rows.every(
        (r) => !r.setKey.includes(SET_FEST_D1_DUO) && r.setKey.includes("/"),
      ),
    ).toBe(true);

    // Joint set has missing direct rating for Sam -> directGap must stay null (never inferred as 0)
    const jointRow = taste.rows.find(
      (r) => r.setKey === testShortcode("outing", "OUT-FEST") + "/3",
    );
    expect(jointRow?.directGap).toBeNull();
  });

  it("uses member-attributed net ticket costs without multiplying by artist credits in Was It Worth It", () => {
    const dataset = buildSyntheticDataset();
    const out = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "worth_it",
        member: testShortcode("ledgerParty", "PTY-ALEX"),
      }),
    );

    const worthIt = out.worthIt!;
    const festRow = worthIt.rows.find(
      (r) => r.outing.id === testShortcode("outing", "OUT-FEST"),
    );
    // $400 split evenly between Alex & Sam = $200 (20000 cents), divided by 3 attended sets = 6667 cents/set
    expect(festRow?.ticketCostCents).toBe(20000);
    expect(festRow?.ticketPriceSource).toBe("expense");
    expect(festRow?.attendedSetCount).toBe(3);
    expect(festRow?.costPerAttendedSetCents).toBe(6667);

    const clubRow = worthIt.rows.find(
      (r) => r.outing.id === testShortcode("outing", "OUT-CLUB"),
    );
    expect(clubRow?.ticketCostCents).toBeNull();
    expect(clubRow?.ticketPriceSource).toBe("none");
    expect(clubRow?.attendanceIncomplete).toBe(true);
    expect(clubRow?.costPerAttendedSetCents).toBeNull();
    expect(worthIt.summary.missingPriceCount).toBe(1);
  });

  it("rolls up parent places, deduplicates colocated clusters, and lists unmapped places separately", () => {
    const dataset = buildSyntheticDataset();
    const out = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2024-01-01",
        dateTo: "2025-12-31",
        report: "places",
      }),
    );

    const places = out.places!;
    const parkRow = places.venues.find(
      (v) => v.place.id === testShortcode("place", "PLC-PARK"),
    );
    expect(parkRow?.visitCount).toBe(1); // deduplicated even though stage override also rolled up
    expect(parkRow?.childVenueCount).toBe(1);

    const stageRow = places.venues.find(
      (v) => v.place.id === testShortcode("place", "PLC-STGA"),
    );
    expect(stageRow?.coordinatesInherited).toBe(true);
    expect(stageRow?.stageOverrideSetCount).toBe(1);

    // Meadow Grounds, North Lawn Stage (inherited), and Cedar Hall are within 0.05° -> clustered together
    // Cluster visitCount must deduplicate Meadow Grounds + North Lawn Stage (2 distinct outings, NOT 3)
    expect(places.clusters.length).toBe(1);
    expect(places.clusters[0]?.visitCount).toBe(2);
    expect(places.clusters[0]?.setCount).toBe(4);
    expect(places.unmappedPlaces.map((u) => u.place.id)).toEqual([
      testShortcode("place", "PLC-UNMP"),
    ]);
  });

  it("deduplicates dual-linked expenses, respects date basis, and excludes unattributed expenses for member scope", () => {
    const dataset = buildSyntheticDataset();

    const byOutingDate = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-06-01",
        dateTo: "2025-07-31",
        report: "entertainment_spending",
        spendingDateBasis: "outing",
      }),
    ).entertainmentSpending!;
    // All five trip expenses, including undated parking as travel, align to outing date 2025-06-30 / 2025-07-01; EXP_TICKET_DUAL counted ONCE
    expect(byOutingDate.summary.deduplicatedOverlapCount).toBe(1);
    expect(byOutingDate.summary.ticketsCents).toBe(40000);
    expect(byOutingDate.summary.lodgingCents).toBe(32000);
    expect(byOutingDate.summary.travelCents).toBe(25000 + 2000);
    expect(byOutingDate.summary.otherTripCents).toBe(3500);

    const byPurchaseDate = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-06-01",
        dateTo: "2025-07-31",
        report: "entertainment_spending",
        spendingDateBasis: "purchase",
      }),
    ).entertainmentSpending!;
    // In purchase-date mode, March ticket and April flight fall outside Jun-Jul, and undated parking is excluded
    expect(byPurchaseDate.summary.ticketsCents).toBe(0);
    expect(byPurchaseDate.summary.lodgingCents).toBe(32000);
    expect(byPurchaseDate.summary.otherTripCents).toBe(3500);
    expect(byPurchaseDate.summary.undatedExcludedCount).toBe(1);

    // Member-scoped spending must NOT assign unattributed household expenses 100% to one member
    const memberScoped = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-06-01",
        dateTo: "2025-07-31",
        report: "entertainment_spending",
        member: testShortcode("ledgerParty", "PTY-ALEX"),
      }),
    ).entertainmentSpending!;
    expect(memberScoped.summary.totalCents).toBe(0);
    expect(
      memberScoped.howCalculated.exclusions.some((e) =>
        e.includes("without per-member beneficiary attribution"),
      ),
    ).toBe(true);
  });

  it("deduplicates compilations and respects credit convention in Collection Overlap", () => {
    const dataset = buildSyntheticDataset();
    const out = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "collection_overlap",
        creditConvention: "billed",
      }),
    );

    const overlap = out.collectionOverlap!;
    expect(overlap.summary.totalOwnedMediaProducts).toBe(2);
    expect(overlap.summary.compilationProductCount).toBe(1);
    expect(overlap.summary.bothCount).toBe(2); // ART-SOLO + ART-MEMB
    expect(overlap.summary.ownedOnlyCount).toBe(1); // ART-VYNL
    expect(overlap.summary.seenOnlyCount).toBe(2); // ART-DUOS + ART-NEW1

    const memberRow = overlap.rows.find(
      (r) => r.artist.id === testShortcode("artist", "ART-MEMB"),
    );
    expect(memberRow?.products[0]?.isCompilation).toBe(true);
    expect(memberRow?.products[0]?.linkedArtistCount).toBe(2);

    // A product linked to one live artist and one soft-deleted/missing artist
    // must not be flagged as a compilation on the row when summary excludes it.
    const withDeletedArtist = {
      ...dataset,
      ownedArtistProducts: [
        {
          productId: PROD_SOLO_LP,
          productShortcode: testShortcode("product", "PRD-DELC"),
          productName: "Single Live Artist Split",
          categoryName: "Vinyl",
          artistIds: [ARTIST_SOLO, "art-deleted-missing" as ArtistId],
          ownedQuantity: 1,
        },
      ],
    };
    const deletedOverlap = computePlotOutings(
      withDeletedArtist,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "collection_overlap",
        creditConvention: "billed",
      }),
    ).collectionOverlap!;
    expect(deletedOverlap.summary.compilationProductCount).toBe(0);
    const soloRow = deletedOverlap.rows.find(
      (r) => r.artist.id === testShortcode("artist", "ART-SOLO"),
    );
    expect(soloRow?.products[0]).toMatchObject({
      isCompilation: false,
      linkedArtistCount: 1,
    });
  });

  it("separates retrospective rating distributions from voting activity in Taste Over Time", () => {
    const dataset = buildSyntheticDataset();
    const out = computePlotOutings(
      dataset,
      plotOutingsInputSchema.parse({
        dateFrom: "2024-01-01",
        dateTo: "2025-12-31",
        report: "taste_over_time",
      }),
    );

    const taste = out.tasteOverTime!;
    expect(taste.byAttendanceYear.map((b) => b.key)).toEqual(["2024", "2025"]);
    expect(taste.byAttendanceYear.every((b) => b.retrospective)).toBe(true);
    // Voided comparison excluded; 3 decisive + 1 skip = 4 active comparisons in 2025-07
    expect(taste.votingActivity).toHaveLength(1);
    expect(taste.votingActivity[0]?.period).toBe("2025-07");
    expect(taste.votingActivity[0]?.decisiveCount).toBe(3);
    expect(taste.votingActivity[0]?.skipCount).toBe(1);
  });

  it("classifies entertainment expenses from names and categories", () => {
    expect(
      classifyEntertainmentExpense({
        name: "Boutique Hotel Stay",
        spendingCategoryName: null,
      }),
    ).toEqual({ bucket: "lodging", ambiguous: false });
    expect(
      classifyEntertainmentExpense({
        name: "Airport Rideshare",
        spendingCategoryName: "Transit",
      }),
    ).toEqual({ bucket: "travel", ambiguous: false });
    expect(
      classifyEntertainmentExpense({
        name: "GA Floor Pass",
        spendingCategoryName: "Concerts",
      }),
    ).toEqual({ bucket: "tickets", ambiguous: false });
    expect(
      classifyEntertainmentExpense({
        name: "Tour Hoodie Merch",
        spendingCategoryName: null,
      }),
    ).toEqual({ bucket: "other_trip", ambiguous: false });
    expect(
      classifyEntertainmentExpense({
        name: "Venue Locker Charge",
        spendingCategoryName: null,
      }),
    ).toEqual({ bucket: "other_trip", ambiguous: true });
  });

  it("excludes unattended outings/sets from household totals, discloses ambiguous spend, and handles late imports", () => {
    const dataset = buildSyntheticDataset();
    const OUTING_UNATTENDED =
      "00000000-0000-4000-8000-000000000499" as OutingId;
    const SET_UNATTENDED =
      "00000000-0000-4000-8000-000000000598" as OutingSetId;
    const EXP_AMBIGUOUS = "00000000-0000-4000-8000-000000000698" as ExpenseId;
    const EXP_LATE_IMPORT = "00000000-0000-4000-8000-000000000699" as ExpenseId;

    const extended: OutingsAnalyticsDataset = {
      ...dataset,
      outings: [
        ...dataset.outings,
        {
          id: OUTING_UNATTENDED,
          shortcode: testShortcode("outing", "OUT-NONE"),
          name: "Unattended Planned Show",
          kind: "concert",
          startDate: "2025-09-10",
          endDate: null,
          placeId: PLACE_CLUB,
          projectId: null,
        },
      ],
      sets: [
        ...dataset.sets,
        {
          id: SET_UNATTENDED,
          outingId: OUTING_UNATTENDED,
          date: "2025-09-10",
          sortOrder: 0,
          setType: "live",
          stage: null,
          placeOverrideId: null,
          placeholderLabel: null,
          publicSlug: null,
        },
      ],
      setArtists: [
        ...dataset.setArtists,
        { outingSetId: SET_UNATTENDED, artistId: ARTIST_SOLO, position: 0 },
      ],
      entertainmentExpenses: [
        ...dataset.entertainmentExpenses,
        {
          id: EXP_AMBIGUOUS,
          shortcode: testShortcode("expense", "EXP-AMBG"),
          name: "Solstice Weekend Locker",
          date: "2025-06-30",
          costCents: 1500,
          outingId: OUTING_FEST_2025,
          projectId: null,
          projectShortcode: null,
          projectName: null,
          purchaseShortcode: null,
          spendingCategoryShortcode: null,
          spendingCategoryName: null,
        },
        {
          id: EXP_LATE_IMPORT,
          shortcode: testShortcode("expense", "EXP-LATE"),
          name: "Late-Imported Shuttle",
          date: "2026-01-15",
          costCents: 2200,
          outingId: OUTING_FEST_2025,
          projectId: null,
          projectShortcode: null,
          projectName: null,
          purchaseShortcode: null,
          spendingCategoryShortcode: null,
          spendingCategoryName: null,
        },
      ],
    };

    // Household-wide year_in_music, places, and artist_history ignore unattended outings/sets
    const ym = computePlotOutings(
      extended,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "year_in_music",
      }),
    ).yearInMusic!;
    expect(ym.summary.outingsCount).toBe(2);
    expect(ym.summary.setsCount).toBe(3);

    const places = computePlotOutings(
      extended,
      plotOutingsInputSchema.parse({
        dateFrom: "2024-01-01",
        dateTo: "2025-12-31",
        report: "places",
      }),
    ).places!;
    expect(places.summary.totalVisits).toBe(3);
    const clubPlace = places.venues.find(
      (v) => v.place.id === testShortcode("place", "PLC-CLUB"),
    );
    expect(clubPlace?.visitCount).toBe(1);
    expect(clubPlace?.setCount).toBe(1);

    const history = computePlotOutings(
      extended,
      plotOutingsInputSchema.parse({
        dateFrom: "2024-01-01",
        dateTo: "2025-12-31",
        report: "artist_history",
        artistId: testShortcode("artist", "ART-SOLO"),
      }),
    ).artistHistory!;
    // Only SET_2024_SOLO and SET_FEST_D2_JOINT have confirmed OutingSetAttendance
    expect(history.summary.totalSets).toBe(2);

    // Ambiguous outing-linked expense lands in other_trip (not tickets) with explicit warning
    const spendByOuting = computePlotOutings(
      extended,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-06-01",
        dateTo: "2025-07-31",
        report: "entertainment_spending",
        spendingDateBasis: "outing",
      }),
    );
    expect(spendByOuting.entertainmentSpending?.summary.ticketsCents).toBe(
      40000,
    );
    expect(spendByOuting.entertainmentSpending?.summary.otherTripCents).toBe(
      3500 + 1500,
    );
    // Late-imported 2026 shuttle aligns to 2025 outing date in outing-date mode
    expect(spendByOuting.entertainmentSpending?.summary.travelCents).toBe(
      25000 + 2000 + 2200,
    );
    expect(
      spendByOuting.warnings.some((w) => w.includes("placed in Other trip")),
    ).toBe(true);

    // In purchase-date mode, late-imported 2026 shuttle appears in 2026, not 2025
    const spendByPurchase2026 = computePlotOutings(
      extended,
      plotOutingsInputSchema.parse({
        dateFrom: "2026-01-01",
        dateTo: "2026-01-31",
        report: "entertainment_spending",
        spendingDateBasis: "purchase",
      }),
    ).entertainmentSpending!;
    expect(spendByPurchase2026.summary.travelCents).toBe(2200);

    // Unlinked outings remain unpriced in ledger-only mode, while outing-linked
    // reimbursements net against member ticket cost in computeOutingTicketCosts.
    const reimbId = "00000000-0000-4000-8000-000000000599" as ExpenseId;
    const withReimbursement: OutingsAnalyticsDataset = {
      ...extended,
      ticketCosts: computeOutingTicketCosts({
        outingExpenses: [
          {
            id: EXP_TICKET_DUAL,
            outingId: OUTING_FEST_2025,
            purchaseId: null,
            economicRole: "vendor",
            lineKind: "principal",
            costMinor: 40000n,
          },
          {
            id: reimbId,
            outingId: OUTING_FEST_2025,
            purchaseId: null,
            economicRole: "reimbursement",
            lineKind: "unclassified",
            costMinor: -5000n,
          },
        ],
        allocatedAdjustments: [],
        explicitBeneficiaries: [
          { expenseId: EXP_TICKET_DUAL, ledgerPartyId: PARTY_ALEX, weight: 1 },
          { expenseId: EXP_TICKET_DUAL, ledgerPartyId: PARTY_SAM, weight: 1 },
          { expenseId: reimbId, ledgerPartyId: PARTY_ALEX, weight: 1 },
        ],
        contributions: [],
      }),
    };
    const netWorthIt = computePlotOutings(
      withReimbursement,
      plotOutingsInputSchema.parse({
        dateFrom: "2025-01-01",
        dateTo: "2025-12-31",
        report: "worth_it",
        member: testShortcode("ledgerParty", "PTY-ALEX"),
      }),
    ).worthIt!;
    const netFest = netWorthIt.rows.find(
      (r) => r.outing.id === testShortcode("outing", "OUT-FEST"),
    );
    expect(netFest?.ticketCostCents).toBe(15000);
    expect(netFest?.ticketPriceSource).toBe("expense");
    const strictClub = netWorthIt.rows.find(
      (r) => r.outing.id === testShortcode("outing", "OUT-CLUB"),
    );
    expect(strictClub?.ticketCostCents).toBeNull();
    expect(strictClub?.ticketPriceSource).toBe("none");
  });
});
