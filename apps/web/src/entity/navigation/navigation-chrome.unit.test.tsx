import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { RecordsPage } from "~/domains/shell/ui/pages/records-page";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { BottomNav } from "./bottom-nav";
import { HubRow } from "./hub-row";
import { currentRailItem } from "./nav-items";
import { SidebarNav } from "./sidebar-nav";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;
afterEach(() => {
  restoreDispatch?.();
  harness?.dispose();
  harness = undefined;
});

function mount(node: React.ReactNode, initialPath: string) {
  // Counts stay empty: these assert links and names only.
  restoreDispatch = overrideOperationDispatch(
    async () => new Promise<never>(() => {}),
  );
  harness = createBrowserTestHarness({ initialPath });
  return render(node, { wrapper: harness.wrapper });
}

const links = (container: HTMLElement) =>
  within(container)
    .getAllByRole("link")
    .map((link) => link.textContent);
const currentLinks = () =>
  screen
    .getAllByRole("link", { current: "page" })
    .map((link) => link.textContent);

describe("desktop rail", () => {
  it.each([true, false])(
    "names every link and marks one current (expanded: %s)",
    (expanded) => {
      mount(
        <SidebarNav
          expanded={expanded}
          current={currentRailItem("/cookbooks/CBK-1234")}
          countFor={() => ({})}
        />,
        "/cookbooks/CBK-1234",
      );
      expect(links(screen.getByRole("list", { name: "Main" }))).toEqual([
        "Today",
        "Work",
        "Plan",
        "Records",
        "Explore",
      ]);
      expect(links(screen.getByRole("list", { name: "Shortcuts" }))).toEqual([
        "Inventory",
        "Transactions",
        "Sources",
        "Cookbooks",
        "Tasks",
        "Accounts",
        "Recipes",
      ]);
      expect(currentLinks()).toEqual(["Cookbooks"]);
    },
  );
});

describe("phone tab bar", () => {
  it("shows the five roots and marks the one that owns the page", () => {
    mount(<BottomNav authed workspace />, "/projects/matrix");
    const bar = screen.getByRole("navigation", { name: "Main navigation" });
    expect(links(bar)).toEqual(["Today", "Work", "Plan", "Records", "Explore"]);
    expect(currentLinks()).toEqual(["Plan"]);
  });

  it("keeps workspace links off public pages, even signed in", () => {
    mount(<BottomNav authed workspace={false} />, "/docs");
    const bar = screen.getByRole("navigation", { name: "Main navigation" });
    expect(links(bar)).toEqual(["Today", "Docs"]);
  });

  it("offers Sign in when signed out", () => {
    mount(<BottomNav authed={false} workspace={false} />, "/docs");
    expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();
  });
});

describe("Plan tab row", () => {
  it("opens Garden year in its plan mode", () => {
    mount(<HubRow />, "/calendar");
    expect(currentLinks()).toEqual(["Calendar"]);
    expect(
      screen.getByRole("link", { name: "Garden year" }).getAttribute("href"),
    ).toBe("/garden?mode=plan");
  });

  it("marks Maintenance, not Tasks, on the maintenance view", () => {
    mount(
      <HubRow />,
      "/tasks?maintenanceProjectSearch=maintenance&view=maintenance",
    );
    expect(currentLinks()).toEqual(["Maintenance"]);
  });

  it("marks Tasks on a filtered task list", () => {
    mount(<HubRow />, "/tasks?status=todo");
    expect(currentLinks()).toEqual(["Tasks"]);
  });
});

describe("Records chooser", () => {
  it("lists by topic and finds a page under another root by alias", () => {
    mount(<RecordsPage />, "/records");
    const inventory = screen.getByRole("region", { name: "Inventory" });
    expect(
      within(inventory)
        .getByRole("link", { name: "Print labels" })
        .getAttribute("href"),
    ).toBe("/labels");

    const filter = screen.getByRole("searchbox", {
      name: "Find a list or page",
    });
    fireEvent.change(filter, { target: { value: "upkeep" } });
    const matches = screen.getByRole("list", { name: "Matching pages" });
    expect(links(matches)).toEqual(["MaintenancePlan"]);

    fireEvent.change(filter, { target: { value: "zzzz" } });
    expect(screen.getByText(/No list or page matches/u)).toBeTruthy();
  });
});
