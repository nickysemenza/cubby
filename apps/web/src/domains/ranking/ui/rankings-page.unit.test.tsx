import type {
  RankingConsensusOut,
  RankingCoverageStatsOut,
  rankingLeaderboardOut,
  RankingNextMatchOut,
  RankingTargetSummaryOut,
} from "@cubby/schemas/ranking";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { z } from "zod";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { RankingArena } from "./ranking-arena";
import { RankingsView } from "./rankings-page";
import type { RankingsSearch } from "./rankings-search";

const me = testShortcode("ledgerParty", "synthetic member one");
const partner = testShortcode("ledgerParty", "synthetic member two");
const recipeA = testShortcode("recipe", "synthetic recipe a");
const recipeB = testShortcode("recipe", "synthetic recipe b");
const outingA = testShortcode("outing", "synthetic outing a");

const stats: RankingCoverageStatsOut = {
  totalItems: 4,
  totalComparisons: 5,
  activeComparisons: 4,
  skips: 1,
  uncomparedCount: 1,
  minComparisons: 0,
  medianComparisons: 2,
  targetComparisonsPerItem: 6,
  coverageRatio: 0.75,
};

function recipeTarget(
  id: string,
  label: string,
  entityRef: RankingTargetSummaryOut["entityRef"],
): RankingTargetSummaryOut {
  return {
    id,
    label,
    subtitle: null,
    date: null,
    entityRef,
    entityKind: "recipe",
    setType: null,
    seedRating: null,
  };
}

function showTarget(id: string, label: string): RankingTargetSummaryOut {
  return {
    id,
    label,
    subtitle: "Synthetic Fest · Test Hall",
    date: "2026-05-01",
    entityRef: outingA,
    entityKind: "outing",
    entityName: "Synthetic Fest",
    setType: null,
    seedRating: null,
  };
}

const recipeMatch: RankingNextMatchOut = {
  scope: "recipes",
  ledgerPartyId: me,
  revision: "rev-1",
  stats,
  match: {
    pairKey: "pair-ab",
    targetA: recipeTarget(recipeA, "Synthetic Soup", recipeA),
    targetB: recipeTarget(recipeB, "Synthetic Salad", recipeB),
    isRecheck: true,
    reason: "near-equal",
    aScore: { theta: 0.2, comparisons: 2, rank: 1 },
    bScore: { theta: 0.1, comparisons: 1, rank: null },
  },
};

/** The wire shape: `createdAt` travels as an ISO string. */
type LeaderboardWire = z.input<typeof rankingLeaderboardOut>;

function leaderboard(
  scope: LeaderboardWire["scope"],
  ledgerPartyId = me,
): LeaderboardWire {
  const shows = scope === "outing_sets:shows";
  const target = (id: string, label: string) =>
    shows ? showTarget(id, label) : recipeTarget(id, label, recipeA);
  return {
    scope,
    ledgerPartyId,
    revision: "rev-1",
    stats,
    entries: [
      {
        rank: 1,
        target: target("target-1", "Synthetic Band One"),
        theta: 1.25,
        se: 0.4,
        wins: 3,
        losses: 0,
        draws: 1,
        comparisons: 2,
        stars: shows ? 4.44 : null,
        displayStars: shows ? 4.21 : null,
        movement: 2,
      },
      {
        rank: 2,
        target: target("target-2", "Synthetic Band Two"),
        theta: -0.5,
        se: 0.6,
        wins: 1,
        losses: 2,
        draws: 0,
        comparisons: 5,
        stars: shows ? 10.7 : null,
        displayStars: shows ? 10.9 : null,
        movement: 0,
      },
      {
        rank: 3,
        target: target("target-3", "Synthetic Band Three"),
        theta: -0.75,
        se: 0.8,
        wins: 0,
        losses: 1,
        draws: 0,
        comparisons: 1,
        stars: null,
        displayStars: null,
        movement: null,
      },
    ],
    recentComparisons: [
      {
        id: "00000000-0000-4000-8000-000000000001",
        targetALabel: "Synthetic Band One",
        targetBLabel: "Synthetic Band Two",
        outcome: "a",
        isRecheck: false,
        createdAt: "2026-12-01T12:00:00.000Z",
      },
    ],
  };
}

const consensus: RankingConsensusOut = {
  scope: "recipes",
  participatingMembers: [
    { ledgerPartyId: me, ledgerPartyName: "Member One", activeComparisons: 4 },
    {
      ledgerPartyId: partner,
      ledgerPartyName: "Member Two",
      activeComparisons: 1,
    },
  ],
  sharedTargetCount: 2,
  minComparisonsPerMember: 2,
  sufficient: false,
  entries: [
    {
      rank: 1,
      target: recipeTarget(recipeA, "Synthetic Soup", recipeA),
      theta: 0.3,
      se: 0.5,
      sufficient: true,
      perMemberComparisons: [
        { ledgerPartyId: me, ledgerPartyName: "Member One", comparisons: 3 },
        {
          ledgerPartyId: partner,
          ledgerPartyName: "Member Two",
          comparisons: 2,
        },
      ],
    },
    {
      rank: 2,
      target: recipeTarget(recipeB, "Synthetic Salad", recipeB),
      theta: -0.3,
      se: 0.9,
      sufficient: false,
      perMemberComparisons: [
        { ledgerPartyId: me, ledgerPartyName: "Member One", comparisons: 1 },
        {
          ledgerPartyId: partner,
          ledgerPartyName: "Member Two",
          comparisons: 0,
        },
      ],
    },
  ],
};

/** Every fixture here is already JSON: plain objects, strings and numbers. */
const wire = (value: unknown) => value as OperationWireValue;

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
});

function renderRankings(
  search: RankingsSearch,
  handlers: Partial<
    Record<string, (input: Record<string, unknown>) => unknown>
  > = {},
  focusTargetIds?: string[],
) {
  const calls: { operation: string; input: Record<string, unknown> }[] = [];
  const harness = createBrowserTestHarness();
  const restore = overrideOperationDispatch(async (operation, rawInput) => {
    const input = (rawInput ?? {}) as Record<string, unknown>;
    calls.push({ operation, input });
    const handler = handlers[operation];
    if (handler) {
      const result = handler(input);
      if (result instanceof Error) throw result;
      return { ok: true, data: wire(result) };
    }
    if (operation === "ranking.leaderboard")
      return {
        ok: true,
        data: wire(
          leaderboard(
            input.scope as LeaderboardWire["scope"],
            (input.ledgerPartyId as typeof me | undefined) ?? me,
          ),
        ),
      };
    if (operation === "ranking.nextMatch")
      return { ok: true, data: wire(recipeMatch) };
    if (operation === "ranking.consensus")
      return { ok: true, data: wire(consensus) };
    throw new Error(`${operation} is not stubbed in this test`);
  });
  cleanups.push(harness.dispose, restore);
  render(
    focusTargetIds ? (
      <RankingArena
        input={{ scope: "recipes" }}
        focusTargetIds={focusTargetIds}
      />
    ) : (
      <RankingsView search={search} onSearchChange={() => {}} />
    ),
    { wrapper: harness.wrapper },
  );
  return { calls, queryClient: harness.queryClient };
}

const recordCalls = (calls: { operation: string; input: unknown }[]) =>
  calls
    .filter((call) => call.operation === "ranking.recordComparison")
    .map((call) => call.input as Record<string, unknown>);

describe("Rankings page", () => {
  it("judges the shown matchup from the keyboard and ignores typing", async () => {
    const { calls } = renderRankings(
      { scope: "recipes" },
      {
        "ranking.recordComparison": (input) => ({
          id: "00000000-0000-4000-8000-000000000002",
          scope: "recipes",
          ledgerPartyId: me,
          targetAId: input.targetAId,
          targetBId: input.targetBId,
          outcome: input.outcome,
          isRecheck: input.isRecheck,
          idempotencyKey: input.idempotencyKey,
          createdAt: "2026-12-18T12:00:00.000Z",
          voidedAt: null,
        }),
      },
    );
    const optionA = await screen.findByRole("article", {
      name: "Option A: Synthetic Soup",
    });
    expect(within(optionA).getByText("Recheck")).toBeVisible();
    expect(within(optionA).getByText("#1")).toBeVisible();
    expect(
      within(
        screen.getByRole("article", { name: "Option B: Synthetic Salad" }),
      ).getByText("Unranked"),
    ).toBeVisible();

    const field = document.createElement("input");
    document.body.append(field);
    cleanups.push(() => field.remove());
    fireEvent.keyDown(field, { key: "1" });
    fireEvent.keyDown(document.body, { key: "2", metaKey: true });
    expect(recordCalls(calls)).toHaveLength(0);

    fireEvent.keyDown(document.body, { key: "1" });
    await waitFor(() => expect(recordCalls(calls)).toHaveLength(1));
    expect(recordCalls(calls)[0]).toMatchObject({
      scope: "recipes",
      targetAId: recipeA,
      targetBId: recipeB,
      outcome: "a",
      isRecheck: true,
    });
    expect(recordCalls(calls)[0]?.idempotencyKey).toEqual(expect.any(String));
  });

  it("reuses the matchup's idempotency key when a judgement is retried", async () => {
    let attempts = 0;
    const { calls } = renderRankings(
      { scope: "recipes" },
      {
        "ranking.recordComparison": () => {
          attempts += 1;
          return new Error("Synthetic transport failure");
        },
      },
    );
    const draw = await screen.findByRole("button", { name: /^Draw/ });
    fireEvent.click(draw);
    await waitFor(() => expect(attempts).toBe(1));
    await waitFor(() => expect(draw).toBeEnabled());
    fireEvent.keyDown(document.body, { key: "d" });
    await waitFor(() => expect(attempts).toBe(2));
    const [first, second] = recordCalls(calls);
    expect(first?.outcome).toBe("draw");
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
  });

  it("disables judgment and keeps undo when a cached match fails to refresh", async () => {
    let failRefresh = false;
    const { calls, queryClient } = renderRankings(
      { scope: "recipes" },
      {
        "ranking.nextMatch": () =>
          failRefresh
            ? new Error("Synthetic matchup refresh failed")
            : recipeMatch,
        "ranking.undoComparison": () => new Error("Synthetic undo response"),
      },
    );
    await screen.findByRole("article", { name: "Option A: Synthetic Soup" });
    failRefresh = true;
    await act(() => queryClient.refetchQueries());
    await screen.findByText("Couldn't load the next matchup.");
    expect(screen.queryByRole("article", { name: /^Option A/ })).toBeNull();
    fireEvent.keyDown(document.body, { key: "1" });
    fireEvent.keyDown(document.body, { key: "z" });
    await waitFor(() =>
      expect(
        calls.some((call) => call.operation === "ranking.undoComparison"),
      ).toBe(true),
    );
    expect(recordCalls(calls)).toHaveLength(0);
  });

  it("uses the stored result and undo ID after a lost focused judgment response", async () => {
    const comparisonId = "00000000-0000-4000-8000-000000000002";
    let attempts = 0;
    const { calls } = renderRankings(
      { scope: "recipes" },
      {
        "ranking.recordComparison": (input) => {
          attempts += 1;
          if (attempts === 1) return new Error("Synthetic transport failure");
          return {
            id: comparisonId,
            scope: "recipes",
            ledgerPartyId: me,
            targetAId: recipeB,
            targetBId: recipeA,
            outcome: "b",
            isRecheck: true,
            idempotencyKey: input.idempotencyKey,
            createdAt: "2026-12-18T12:00:00.000Z",
            voidedAt: null,
          };
        },
        "ranking.undoComparison": () => new Error("Synthetic undo response"),
      },
      [recipeA],
    );
    await screen.findByRole("article", { name: "Option A: Synthetic Soup" });
    fireEvent.keyDown(document.body, { key: "1" });
    await waitFor(() => expect(attempts).toBe(1));
    const skip = screen.getByRole("button", { name: /^Skip/ });
    await waitFor(() => expect(skip).toBeEnabled());
    fireEvent.click(skip);
    await screen.findByText("Comparison saved.");
    expect(recordCalls(calls)).toMatchObject([
      { outcome: "a", idempotencyKey: expect.any(String) },
      {
        outcome: "skip",
        idempotencyKey: recordCalls(calls)[0]?.idempotencyKey,
      },
    ]);
    fireEvent.keyDown(document.body, { key: "z" });
    await waitFor(() =>
      expect(
        calls.find((call) => call.operation === "ranking.undoComparison")
          ?.input,
      ).toEqual({ comparisonId }),
    );
  });

  it("undoes the latest comparison in scope with Z", async () => {
    const { calls } = renderRankings(
      { scope: "recipes" },
      {
        "ranking.undoComparison": () => new Error("Nothing to undo"),
      },
    );
    await screen.findByRole("article", { name: "Option A: Synthetic Soup" });
    fireEvent.keyDown(document.body, { key: "z" });
    await waitFor(() =>
      expect(
        calls.find((call) => call.operation === "ranking.undoComparison")
          ?.input,
      ).toEqual({ scope: "recipes" }),
    );
  });

  it("reads show standings with movement, recency stars and sorting", async () => {
    renderRankings({ view: "member", member: partner });
    const table = await screen.findByRole("table", { name: "Leaderboard" });
    expect(screen.getByText(/rankings are read-only here/)).toBeVisible();
    expect(
      screen.queryByRole("toolbar", { name: "Judge this matchup" }),
    ).toBeNull();
    expect(within(table).getByLabelText("Up 2")).toHaveTextContent("+2");
    expect(
      within(table).getByText("No change").parentElement,
    ).toHaveTextContent("—");
    expect(within(table).getByText("No earlier session")).toBeInTheDocument();
    expect(within(table).getByText("4.2★")).toBeVisible();
    expect(within(table).getByText("10.0★")).toBeVisible();
    expect(within(table).getByText("raw 4.4")).toBeVisible();
    expect(within(table).getByText("+1.25 ± 0.40")).toBeVisible();
    expect(within(table).getByText("3–0–1")).toBeVisible();
    expect(
      within(table).getByRole("link", { name: /Synthetic Band One/ }),
    ).toHaveAttribute("href", expect.stringContaining(outingA));
    // Another member's recent comparisons offer no undo.
    expect(screen.queryByRole("button", { name: /^Undo / })).toBeNull();

    const firstLabel = () =>
      within(table).getAllByRole("row")[1]?.textContent ?? "";
    expect(firstLabel()).toContain("Synthetic Band One");
    fireEvent.click(within(table).getByRole("button", { name: "Compared" }));
    expect(firstLabel()).toContain("Synthetic Band Two");
    expect(
      within(table).getByRole("columnheader", { name: "Compared" }),
    ).toHaveAttribute("aria-sort", "descending");
  });

  it("labels the tried pool for another member", async () => {
    renderRankings({ scope: "recipes", view: "member", member: partner });
    await screen.findByRole("table", { name: "Leaderboard" });
    expect(screen.getByText("Tried")).toBeVisible();
  });

  it("explains exhausted pairs after persisted skips outside products", async () => {
    renderRankings(
      { scope: "recipes" },
      {
        "ranking.nextMatch": () => ({
          ...recipeMatch,
          stats: { ...stats, totalItems: 2, activeComparisons: 0, skips: 1 },
          match: null,
        }),
      },
    );
    expect(
      await screen.findByText(
        "No matches are available. Skipped pairs are excluded.",
      ),
    ).toBeVisible();
  });

  it("omits stars from recipe standings", async () => {
    renderRankings({ scope: "recipes", member: partner });
    const table = await screen.findByRole("table", { name: "Leaderboard" });
    expect(within(table).queryByRole("columnheader", { name: "Stars" })).toBe(
      null,
    );
    expect(
      within(table).getByRole("columnheader", { name: "Recipe" }),
    ).toBeVisible();
  });

  it("shows household consensus sufficiency and per-member votes", async () => {
    renderRankings({ scope: "recipes", view: "consensus" });
    const table = await screen.findByRole("table", {
      name: "Household consensus",
    });
    expect(within(table).getByText("Sufficient")).toBeVisible();
    expect(within(table).getByText("Needs more votes")).toBeVisible();
    expect(
      within(table).getAllByTitle("Member Two: 2 comparisons"),
    ).toHaveLength(1);
    const coverage = within(
      screen.getByRole("region", { name: "Consensus coverage" }),
    );
    for (const label of ["Participating members", "Shared items"]) {
      expect(
        coverage.getByTitle(label).nextElementSibling?.textContent?.trim(),
      ).toBe("2");
    }
  });
});
