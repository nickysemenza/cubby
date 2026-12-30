import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { RecordsPage } from "~/domains/shell/ui/pages/records-page";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { BottomNav } from "./bottom-nav";
import { HubRow } from "./hub-row";
import { currentSidebarItem } from "./nav-items";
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

function mountSidebar(expanded: boolean, path: string) {
  const { pathname, searchParams } = new URL(path, "http://cubby.test");
  mount(
    <SidebarNav
      expanded={expanded}
      current={currentSidebarItem(pathname, Object.fromEntries(searchParams))}
      countFor={() => ({})}
    />,
    path,
  );
}
const pagesOf = (root: string) => {
  const list = screen.queryByRole("list", { name: `${root} pages` });
  return list ? links(list) : [];
};

describe("desktop sidebar", () => {
  it("keeps main links under every root and adds the rest to the open one", () => {
    mountSidebar(true, "/calendar");
    expect(pagesOf("Work")).toEqual(["Sources", "Transaction imports"]);
    expect(pagesOf("Plan")).toEqual([
      "Calendar",
      "Tasks",
      "Projects",
      "Meals",
      "Garden year",
      "Maintenance",
      "What can I make?",
      "Shopping list",
      "Outings",
    ]);
    expect(pagesOf("Explore")).toEqual(["Spending", "Cash flow"]);
    // Plan opens the calendar too; only the page itself is current.
    expect(currentLinks()).toEqual(["Calendar"]);
  });

  it("marks one row where two share a path or a prefix", () => {
    mountSidebar(true, "/work/handled");
    expect(pagesOf("Work")).toEqual([
      "Sources",
      "Transaction imports",
      "Research",
      "Changes",
      "Standing rules",
      "Suggested categories",
      "Finance triage",
    ]);
    expect(currentLinks()).toEqual(["Changes"]);
  });

  it("links the whole Records chooser from its title", () => {
    mountSidebar(true, "/vendors");
    const records = screen.getByRole("link", { name: "Records All" });
    expect(records.getAttribute("href")).toBe("/records");
    expect(currentLinks()).toEqual(["Records All"]);
  });

  it("collapses to the roots and the open section's main links", () => {
    mountSidebar(false, "/cookbooks/CBK-1234");
    expect(pagesOf("Records")).toContain("Cookbooks");
    expect(pagesOf("Plan")).toEqual([]);
    expect(currentLinks()).toEqual(["Cookbooks"]);
  });

  it("marks the root in the icon rail for a page it leaves out", () => {
    mountSidebar(false, "/outings");
    expect(currentLinks()).toEqual(["Plan"]);
  });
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
