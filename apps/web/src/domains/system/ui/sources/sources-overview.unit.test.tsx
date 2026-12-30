import type { SourcesOverview } from "@cubby/schemas/observability";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { authClient } from "~/lib/auth-client";
import type { OperationWireValue } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { SourcesObservability } from "./sources-observability";
import {
  emptyDiagnostics,
  ROSTER,
  twoMemberOverview,
  unsplitOverview,
} from "./sources-overview.fixtures";

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: () => void;

beforeEach(async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      user: { id: "user-alex", name: "Alex", email: "alex@example.com" },
      session: { id: "session-example" },
    }),
  );
  const session = renderHook(() => authClient.useSession());
  await act(async () => {
    await session.result.current.refetch();
  });
  session.unmount();
  harness = createBrowserTestHarness();
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
  window.localStorage.removeItem("cubby:settings-member-view");
});

async function renderFor(
  view: "mine" | "both",
  overview: SourcesOverview,
  props: { selectedSource?: string } = {},
) {
  window.localStorage.setItem("cubby:settings-member-view", view);
  const answers: Record<string, OperationWireValue> = {
    "ledgerParty.memberLogins": ROSTER,
    "observability.sourcesOverview": overview,
    "workQueue.diagnostics": emptyDiagnostics,
  };
  restoreDispatch = overrideOperationDispatch((operation) =>
    operation in answers
      ? Promise.resolve({ ok: true, data: answers[operation]! })
      : new Promise(() => {}),
  );
  render(<SourcesObservability mailCoverage={null} {...props} />, {
    wrapper: harness.wrapper,
  });
  const table = await screen.findByRole("table", { name: "Sources" });
  // The roster has named the signed-in member once a figure is theirs.
  await screen.findByText(
    view === "mine" ? "4 total · 1 household" : "5 open · 6 total",
  );
  return table;
}

const rowOf = (table: HTMLElement, name: string) =>
  within(table).getByRole("button", { name }).closest("tr")!;

const figure = (label: string) =>
  within(screen.getByRole("region", { name: "Sources summary" }))
    .getByText(label)
    .closest("div")!;

describe("Overview for one member", () => {
  it("shows only their part of each source and tags what covers the household", async () => {
    const table = await renderFor("mine", twoMemberOverview);

    expect(figure("Emails linked")).toHaveTextContent("65 / 80");
    expect(figure("3-way matched")).toHaveTextContent("Household");
    expect(figure("Order recovery")).toHaveTextContent("2$40");

    const gmail = rowOf(table, "Gmail");
    expect(gmail).toHaveTextContent("3 emails failed");
    expect(gmail.textContent).toMatch(/\d+ of \d+ received linked by now/);
    expect(
      within(gmail).getAllByRole("button", { name: /received/ }),
    ).toHaveLength(1);
    // No member's own mail check is recorded, so the time is the household's.
    expect(within(gmail).getAllByRole("cell")[1]).toHaveTextContent(
      "Household",
    );

    // Only Sam's Shop is rate limited.
    const shop = rowOf(table, "Shop");
    expect(shop).not.toHaveTextContent("Rate limited");
    expect(within(shop).getAllByRole("cell")[1]).toHaveTextContent("3h ago");
    expect(rowOf(table, "Monarch")).toHaveTextContent("Household");
  });

  it("names a source only the other member uses, and opens it on request", async () => {
    const table = await renderFor("mine", twoMemberOverview);
    expect(
      within(table).queryByRole("button", { name: "Messages" }),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Messages" }));
    const detail = await screen.findByRole("region", {
      name: "Messages detail",
    });
    expect(
      within(detail).getByRole("columnheader", { name: /Whose/ }),
    ).toBeInTheDocument();
    expect(rowOf(table, "Messages")).toHaveTextContent("Sam");
  });

  it("follows a source link to a row the choice would hide", async () => {
    const table = await renderFor("mine", twoMemberOverview, {
      selectedSource: "messages",
    });
    expect(
      screen.getByRole("region", { name: "Messages detail" }),
    ).toBeInTheDocument();

    // Closing it keeps the row, so focus has somewhere to stay.
    fireEvent.click(within(table).getByRole("button", { name: "Messages" }));
    expect(rowOf(table, "Messages")).toHaveTextContent("Sam");
  });
});

describe("Overview for both members", () => {
  it("gives each member a named line and says whose problem it is", async () => {
    const table = await renderFor("both", twoMemberOverview);

    const gmail = rowOf(table, "Gmail");
    expect(
      within(gmail)
        .getAllByRole("button", { name: /received/ })
        .map((strip) => strip.getAttribute("aria-label")?.split(",")[0]),
    ).toEqual(["Alex Example", "Sam Example"]);
    expect(within(gmail).getAllByRole("cell")[0]).toHaveTextContent("Alex");

    const shop = within(rowOf(table, "Shop")).getAllByRole("cell")[0]!;
    expect(shop).toHaveTextContent("Rate limited");
    expect(shop).toHaveTextContent("Sam");
    expect(shop).not.toHaveTextContent("Alex");
  });
});

it.each([
  ["mine", "65"],
  ["both", "98"],
] as const)(
  "counts the %s view's own mail in the opened detail",
  async (view, linked) => {
    const table = await renderFor(view, twoMemberOverview);
    for (const name of ["Gmail", "Shop"])
      fireEvent.click(
        within(rowOf(table, name)).getAllByRole("button", {
          expanded: false,
        })[0]!,
      );
    expect(
      screen.getByRole("region", { name: "Gmail detail" }).textContent,
    ).toMatch(new RegExp(`${linked} of \\d+ order-related emails linked`));
    // Stages counted only for the household never sit beside a member's own.
    expect(
      within(
        screen.getByRole("region", { name: "Gmail detail" }),
      ).queryAllByText("Disregarded"),
    ).toHaveLength(view === "both" ? 1 : 0);
    // The panel's totals always cover the household, and say so.
    expect(
      screen.getByRole("region", { name: "Shop detail" }).textContent,
    ).toMatch(/Household\s*Connected members\s*2/);
  },
);

describe("Overview from a snapshot without per-member fields", () => {
  it("shows household figures as the household's, never as mine", async () => {
    const table = await renderFor("mine", unsplitOverview);

    expect(figure("Emails linked")).toHaveTextContent("98 / 120");
    expect(figure("Emails linked")).toHaveTextContent("Household");
    expect(figure("Order recovery")).toHaveTextContent("Household");
    const gmail = within(rowOf(table, "Gmail")).getAllByRole("cell");
    expect(rowOf(table, "Gmail")).toHaveTextContent("Household");
    expect(gmail[2]).toHaveTextContent("98 of 120 order emails linked");
    // Alex's own Shop connection is known; only its history is the household's.
    expect(rowOf(table, "Shop")).toHaveTextContent("ConnectedHousehold");
    expect(rowOf(table, "Google Calendar")).toBeInTheDocument();
    // Tracking links record no daily history, so there is no chart at all.
    expect(
      within(rowOf(table, "Tracking links")).getAllByRole("button"),
    ).toHaveLength(1);
  });
});
