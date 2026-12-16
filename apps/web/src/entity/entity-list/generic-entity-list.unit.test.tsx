import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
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

import {
  createEditorBrowserTestHarness as createBrowserTestHarness,
  createEditorTestQueryClient,
} from "#web/tests/editor-metadata.fixtures.ts";
import { mealNameUpdate } from "~/domains/meal/ui/list-columns";
import { installFeatures } from "~/domains/registry";
import { entities } from "~/entity/entities";
import { EmbeddedEntityList } from "~/entity/entity-list/generic-entity-list";
import { identityListConfig } from "~/entity/entity-list/identity-list-config";
import { specialistListReadProjection } from "~/entity/entity-list/list-read-demand";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { listOverrides } from "~/entity/list-columns/list-overrides.fixtures";
import { entityListInputSchema } from "~/entity/model/list-contracts";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { listPage } from "~/entity/routing/list-page";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { getEntityListItemSchema } from "~/server/entity-reads/list-contracts";
const ledgerPartyListItem = getEntityListItemSchema("ledgerParty");

import type {
  ListQueryOptionsFn,
  ListQueryResponse,
} from "~/entity/table/use-paginated-table-core";

installFeatures();
await ensureAllEntityWebPlugins();
const queryClient = createEditorTestQueryClient();

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;

beforeEach(() => {
  // jsdom has no observer for the shelf's infinite-scroll sentinel.
  class TestIntersectionObserver {
    observe() {}
    disconnect() {}
    unobserve() {}
  }
  vi.stubGlobal("IntersectionObserver", TestIntersectionObserver);
});

afterEach(() => {
  harness?.dispose();
  harness = undefined;
  vi.unstubAllGlobals();
});

/** The table's filter and pagination state stays real; only the read is canned. */
function listOperation<TRow extends { id: string }>(
  rows: TRow[],
): ListQueryOptionsFn<object, TRow> {
  const response: ListQueryResponse<TRow> = {
    items: rows,
    meta: {
      hasNextPage: false,
      pageIndex: 0,
      pageSize: 100,
      totalCount: rows.length,
    },
  };
  return (params) => ({
    queryKey: ["browser-test", "generic-list", params],
    execute: async () => response,
  });
}

async function renderListPage(
  entity: BrowserRoutedEntity,
  path: string,
  rows: { id: string }[],
  operation?: ListQueryOptionsFn<object, { id: string }>,
  onHarness?: () => void,
) {
  const Page = listPage({
    entity,
    override: listOverrides[entity],
    operations: { list: operation ?? listOperation(rows) },
  });
  harness = createBrowserTestHarness({
    initialPath: path,
    route: { path: entities[entity].routes.list, component: Page },
  });
  onHarness?.();
  await harness.loadRouter();
  const wrapper = harness.routerWrapper;
  return act(async () => render(<div />, { wrapper }));
}

/** A layout, group or sort control, behind the toolbar's Display popover. */
async function displayControl(name: string | RegExp) {
  if (!screen.queryByRole("button", { name }))
    fireEvent.click(await screen.findByRole("button", { name: "Display" }));
  return screen.findByRole("button", { name });
}

describe("listPage", () => {
  it("orders the transaction facts ahead of lower-priority columns", async () => {
    const dispatch = { restore: undefined as (() => void) | undefined };
    try {
      await renderListPage(
        "financialTransaction",
        `${entities.financialTransaction.routes.list}?view=table`,
        [],
        undefined,
        () => {
          dispatch.restore = overrideOperationDispatch(async (operation) => {
            if (operation !== "financialTransaction.sourceOptions")
              throw new Error("Unexpected operation");
            return { ok: true, data: [] };
          });
        },
      );
      await screen.findByRole("columnheader", { name: /Amount/ });
      const headers = screen
        .getAllByRole("columnheader")
        .map((header) => header.textContent ?? "");
      const amount = headers.findIndex((label) => label.includes("Amount"));
      const date = headers.findIndex((label) => label === "Date");
      const account = headers.findIndex((label) => label.includes("Account"));
      const status = headers.findIndex((label) => label.includes("Status"));
      expect([amount, date, account, status].every((index) => index >= 0)).toBe(
        true,
      );
      expect(amount).toBeLessThan(date);
      expect(date).toBeLessThan(account);
      expect(account).toBeLessThan(status);
    } finally {
      dispatch.restore?.();
    }
  });

  it("shows a Run's own state and keeps the generic stage available but hidden", async () => {
    await renderListPage("run", "/runs?view=table", []);
    expect(
      await screen.findByRole("columnheader", { name: /State/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /^Stage/ })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "Display" }));
    const columns = await screen.findByRole("button", { name: /Columns…/ });
    expect(columns.textContent).toMatch(/\d+ hidden/);
    fireEvent.click(columns);
    expect(
      await screen.findByRole("checkbox", { name: "Show Stage" }),
    ).not.toBeChecked();
  });
  it("discloses incomplete counts and switches between known and unresolved records", async () => {
    const party = mock(ledgerPartyListItem, {
      overrides: {
        id: testShortcode("ledgerParty", "LPY-4K7M"),
        name: "Synthetic unresolved party",
        fields: {
          displayImages: fieldValueFixture(
            entityFieldEnvelopeSchemas.ledgerParty.list.shape.fields.shape
              .displayImages,
            [],
          ),
        },
      },
    });
    const operation: ListQueryOptionsFn<object, typeof party> = (params) => ({
      queryKey: ["browser-test", "membership", params],
      execute: async () => ({
        items: params.resultMembership === "unresolved" ? [party] : [],
        meta: {
          hasNextPage: false,
          pageIndex: 0,
          pageSize: 100,
          totalCount: params.resultMembership === "unresolved" ? 1 : 0,
          unresolvedCount: 1,
        },
      }),
    });
    await renderListPage(
      "ledgerParty",
      "/ledger-parties?view=table",
      [],
      operation,
    );
    expect(await screen.findByText("1 pending")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Show pending" }));
    expect(await screen.findByText("Synthetic unresolved party")).toBeVisible();
    expect(screen.getByText("Showing pending")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Show matched" }));
    await waitFor(() =>
      expect(screen.queryByText("Synthetic unresolved party")).toBeNull(),
    );
    expect(screen.getByText("1 pending")).toBeVisible();
  });

  it("renders declared header links and groups recipes by Tags", async () => {
    await renderListPage("recipe", "/recipes", []);
    for (const link of entitySummary.recipe.list.links) {
      expect(screen.getByRole("button", { name: link.label })).toHaveAttribute(
        "href",
        link.path,
      );
    }
    fireEvent.click(await displayControl(/Recipes view:/));
    const switcher = await screen.findByRole("menu");
    fireEvent.keyDown(switcher, { key: "Escape" });
    // Group by is its own row beside the view menu.
    fireEvent.click(await displayControl("Group by"));
    const grouping = await screen.findByRole("menu");
    expect(
      within(grouping)
        .getAllByRole("menuitem")
        .map((option) => option.getAttribute("aria-label")),
    ).toEqual(
      expect.arrayContaining([
        "Group by None",
        "Group by Cookbook",
        "Group by Tags",
      ]),
    );
    const tags = within(grouping).getByRole("menuitem", {
      name: "Group by Tags",
    });
    expect(tags).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(tags);
    expect(
      await screen.findByRole("button", {
        name: /Grouped by Tags/,
        hidden: true,
      }),
    ).toBeInTheDocument();
  });

  it("marks Timeline selected and explains why regrouping is unavailable", async () => {
    // The built-in timeline view: a slot view would mount its own route API.
    await renderListPage("task", "/tasks?view=timeline", []);
    fireEvent.click(await displayControl(/Tasks view:/));
    const switcher = await screen.findByRole("menu");
    expect(
      within(switcher).getByRole("menuitem", { name: "Timeline view" }),
    ).toHaveAttribute("aria-current", "true");
    fireEvent.keyDown(switcher, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Group by" }));
    const status = within(await screen.findByRole("menu")).getByRole(
      "menuitem",
      { name: "Group by Status" },
    );
    expect(status).toHaveAttribute("aria-disabled", "true");
    expect(status).toHaveTextContent("This view is already arranged by date.");
  });

  it("clears table selection and bulk actions after browsing Cards and returning to List", async () => {
    // A plain roster isolates shared selection from Product's kit/media reads.
    const party = mock(ledgerPartyListItem, {
      overrides: {
        fields: {
          displayImages: fieldValueFixture(
            entityFieldEnvelopeSchemas.ledgerParty.list.shape.fields.shape[
              "displayImages"
            ],
            [],
          ),
        },
        id: testShortcode("ledgerParty", "LPY-4K7M"),
        name: "Example party",
      },
    });
    await renderListPage("ledgerParty", "/ledger-parties?view=table", [party]);

    const rowSelection = await screen.findByRole("checkbox", {
      name: /^Select row 1\b/,
    });
    fireEvent.click(rowSelection);
    expect(rowSelection).toBeChecked();
    expect(screen.getByText("1 selected")).toBeVisible();

    fireEvent.click(await displayControl(/People view:/i));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Cards view" }),
    );
    expect(await screen.findByTestId("entity-card-grid")).toBeVisible();

    fireEvent.click(await displayControl(/People view:/i));
    fireEvent.click(await screen.findByRole("menuitem", { name: "List view" }));
    const restoredRowSelection = await screen.findByRole("checkbox", {
      name: /^Select row 1\b/,
    });
    await waitFor(() => expect(restoredRowSelection).not.toBeChecked());
    expect(screen.queryByText("1 selected")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Clear selection" }),
    ).toBeNull();
  });
});

describe("GenericEntityList", () => {
  it.each([
    {
      label: "Vendor name",
      entity: "vendor" as const,
      generatedCrud: true,
      flatRows: true,
      titleField: "name",
      canAutoEdit: true,
    },
    {
      label: "Meal display name",
      entity: "meal" as const,
      generatedCrud: true,
      flatRows: true,
      titleField: "displayName",
      canAutoEdit: false,
    },
    {
      label: "tree rows",
      entity: "vendor" as const,
      generatedCrud: true,
      flatRows: false,
      titleField: "name",
      canAutoEdit: false,
    },
    {
      label: "custom source rows",
      entity: "vendor" as const,
      generatedCrud: true,
      flatRows: false,
      titleField: "name",
      canAutoEdit: false,
    },
  ])(
    "$label: derives identity editing only for a flat readable/updateable title field",
    ({ entity, generatedCrud, flatRows, titleField, canAutoEdit }) => {
      const config = identityListConfig(queryClient, entity, {
        generatedCrud,
        flatRows,
      });
      expect(config.titleField).toBe(titleField);
      expect(config.canAutoEdit).toBe(canAutoEdit);
    },
  );

  it("maps an explicit identity edit to its stored field", () => {
    expect(mealNameUpdate("  ")).toEqual({ name: null });
  });
});

it("embeds a fixed saved view without inheriting its host URL and links the whole matching population", async () => {
  const reads: unknown[] = [];
  const operation: ListQueryOptionsFn<object, { id: string }> = (params) => ({
    queryKey: ["synthetic-embed", params],
    execute: async () => {
      reads.push(params);
      return {
        items: [],
        meta: {
          hasNextPage: false,
          pageIndex: 0,
          pageSize: 10,
          totalCount: 37,
        },
      };
    },
  });
  harness = createBrowserTestHarness({
    initialPath: "/?kind=foreign&sort=-date",
  });
  render(
    <EmbeddedEntityList
      entity="run"
      savedViewId="ai-work"
      filters={{ trigger: ["manual"] }}
      pageSize={10}
      allLink
      operations={{ list: operation }}
    />,
    { wrapper: harness.wrapper },
  );
  const link = await screen.findByRole("link", { name: "All 37" });
  expect(link.getAttribute("href")).toContain("/runs");
  expect(link.getAttribute("href")).toContain("ai_suggest");
  expect(link.getAttribute("href")).not.toContain("foreign");
  expect(reads).toContainEqual(
    expect.objectContaining({
      filters: expect.objectContaining({
        purpose: ["ai_suggest", "background"],
        trigger: ["manual"],
      }),
      pagination: { pageIndex: 0, pageSize: 10 },
    }),
  );
});

it("loads the named Run history columns and keeps record and list navigation", async () => {
  const id = testShortcode("run", "RUN-4K7M");
  const reads: string[][] = [];
  harness = createBrowserTestHarness({ initialPath: "/" });
  const restoreDispatch = overrideOperationDispatch(
    async (operation, input) => {
      if (operation !== "entity.list") throw new Error("Unexpected operation");
      const { entity, fields } = entityListInputSchema.parse(input);
      if (entity !== "run") throw new Error("History requested another entity");
      if (!fields) throw new Error("History requested a complete Run row");
      reads.push(fields);
      return {
        ok: true,
        data: {
          selectedFields: fields,
          items: [
            {
              id,
              displayName: "Synthetic completed batch",
              status: "completed",
              displayStatus: "completed",
              startedAt: "2026-11-29T15:00:00.000Z",
              fields: {},
              actions: [],
            },
          ],
          meta: {
            pageIndex: 0,
            pageSize: 15,
            totalCount: 1,
            hasNextPage: false,
          },
        },
      };
    },
  );
  try {
    render(
      <EmbeddedEntityList
        entity="run"
        pageSize={15}
        columns={["status", "startedAt"]}
        readProjection={specialistListReadProjection({
          always: ["actionReasons"],
        })}
        allLink
      />,
      { wrapper: harness.wrapper },
    );
    expect(
      await screen.findByRole("link", { name: "Synthetic completed batch" }),
    ).toHaveAttribute("href", `/runs/${id}`);
    expect(await screen.findByRole("link", { name: "All 1" })).toHaveAttribute(
      "href",
      expect.stringContaining("/runs"),
    );
    expect(reads).toEqual([
      expect.arrayContaining([
        "displayName",
        "displayStatus",
        "startedAt",
        "actionReasons",
      ]),
    ]);
    expect(reads[0]).not.toContain("aiSummary");
  } finally {
    restoreDispatch();
  }
});
