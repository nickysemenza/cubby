import type { DataQuality } from "@cubby/schemas/data-quality";
import { entitySummary } from "@cubby/schemas/entity-summary";
import {
  purchaseProductOut,
  productPurchaseOut,
} from "@cubby/schemas/purchase";
import { testShortcode } from "@cubby/schemas/testing";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  createEditorBrowserTestHarness as createBrowserTestHarness,
  createEditorTestQueryClient,
} from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { createEntityMutationPort } from "~/entity/editing/use-entity-commands";
import { entityMetadata } from "~/entity/metadata";
import type {
  EntityListInputByEntity,
  EntitySelectedListResultByEntity,
} from "~/entity/model/list-contracts";
import { getEntityListItemSchema } from "~/entity/model/read-schemas/list-contracts";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { entityList } from "~/integrations/tanstack-query/generated/domains/entityList.gen";
import { QUERY_CLIENT_DEFAULT_OPTIONS } from "~/integrations/tanstack-query/query-policy";
import { mock } from "~/lib/test/mock-schema";
const productListItem = getEntityListItemSchema("product");
const purchaseListItem = getEntityListItemSchema("purchase");
const taskListItem = getEntityListItemSchema("task");

import type { SectionLoadReport } from "./detail-slots";
import {
  EntityRelationTable,
  planRelationSection,
} from "./entity-relation-table";
import { SectionViewAllProvider } from "./page/held-rows";
import { PageSectionReporterProvider } from "./page/page-loads-context";

installFeatures();
await ensureAllEntityWebPlugins();
const queryClient = createEditorTestQueryClient();

const relationSection = (entity: keyof typeof entitySummary, id: string) => {
  const section = entitySummary[entity].page.sections.find(
    (candidate) => candidate.id === id,
  );
  if (section === undefined || section.body.kind !== "relation")
    throw new Error(`${entity} declares no relation section ${id}`);
  return {
    id: section.id,
    relation: section.body.relation,
    plan: section.body.plan,
  };
};

const planFor = (entity: keyof typeof entitySummary, id: string) =>
  planRelationSection(queryClient, entity, relationSection(entity, id));

describe("planRelationSection", () => {
  it("scopes the target list by the descriptor field key and records its URL filter key", () => {
    // inventory's `productId` descriptor filters through `productIdFilter`
    // on the wire but reads `productId` from the URL — the two keys differ,
    // which is exactly the drift a hand-written scope would reintroduce.
    const plan = planFor("product", "stocked-at");
    expect(plan).toMatchObject({
      target: "inventory",
      filterKey: "productIdFilter",
      urlKey: "productId",
      columns: [
        "amount",
        "placement",
        "ownerLedgerPartyId",
        "valuation",
        "verifiedAt",
      ],
    });
    // The create button prefills the real field, not the filter alias.
    expect(plan.seed).toMatchObject({ intent: "capture", field: "productId" });
    expect(plan.seed?.fields).toContain("productId");
    expect(plan.pageSize).toBe(50);
  });

  it("uses an explicit many-reference prefill when the filter key is not writable", () => {
    // Planting's Journal section filters gardenEntry by the derived
    // `journalPlantingId` descriptor (direct + in-window whole-area
    // entries) — that key is not itself a create field on gardenEntry. The
    // section's explicit manifest prefill points at GardenEntry.plantingIds,
    // which the `full` create intent carries (`capture` doesn't). The create
    // dialog therefore seeds an id array rather than guessing from a filter
    // or domain-specific field name.
    const plan = planFor("planting", "garden-history");
    expect(plan.filterKey).toBe("journalPlantingId");
    expect(plan.seed).toMatchObject({ intent: "full", field: "plantingIds" });
    expect(plan.seed?.fields).toContain("plantingIds");
    expect(plan.seedMultiple).toBe(true);
  });
});

describe("EntityRelationTable", () => {
  let harness: ReturnType<typeof createBrowserTestHarness>;
  beforeEach(() => {
    harness = createBrowserTestHarness();
  });
  afterEach(() => {
    harness.dispose();
  });

  it("shows one vendor purchase batch beside product names", async () => {
    const vendorId = testShortcode("vendor", "synthetic-seller");
    const rows = [1, 2].map((seed) =>
      mock(productListItem, {
        seed,
        overrides: {
          name: `Synthetic vendor product ${seed}`,
          id: testShortcode("product", `synthetic-sold-${seed}`),
        },
      }),
    );
    const list = entityList.list.withTransport(async ({ input }) => ({
      selectedFields: input.fields,
      items: rows.map((row) => ({ ...row, actions: [] })),
      meta: {
        hasNextPage: false,
        pageIndex: 0,
        pageSize: 50,
        totalCount: rows.length,
        sums: {},
      },
    }));
    let reads = 0;
    const connectedRecords = entityGraph.connectedRecords.withTransport(
      async ({ input }) => {
        expect(input.source).toEqual({
          entityKind: "vendor",
          entityId: vendorId,
        });
        expect(input.viewKey).toBe("relation:products");
        expect(input.targetIds).toEqual(rows.map((row) => row.id));
        reads++;
        return {
          targetEntity: "product",
          totalCount: rows.length,
          items: rows.map((row, index) => {
            const target = {
              entityKind: "product" as const,
              entityId: row.id,
              label: row.name,
            };
            const purchaseId = testShortcode(
              "purchase",
              `synthetic-order-${index}`,
            );
            const quantity = 4 + index;
            return {
              target,
              paths: [
                [
                  {
                    entityKind: "vendor",
                    entityId: vendorId,
                    label: "Synthetic seller",
                  },
                  target,
                ],
              ],
              shortestHops: 1,
              purchased: {
                knownUnitCount: quantity,
                orderCount: 1,
                unknownQuantityCount: 0,
                lines: [
                  {
                    expenseId: testShortcode(
                      "expense",
                      `synthetic-line-${index}`,
                    ),
                    expenseName: "Synthetic expense",
                    purchase: { id: purchaseId, name: "Synthetic order" },
                    quantity,
                    date: null,
                  },
                ],
              },
            };
          }),
        };
      },
    );
    render(
      <EntityRelationTable
        plan={planFor("vendor", "purchased-products")}
        recordId={vendorId}
        title="Purchased products"
        operations={{ list, connectedRecords }}
      />,
      { wrapper: harness.wrapper },
    );
    const first = (
      await screen.findByRole("link", { name: "Synthetic vendor product 1" })
    ).closest("tr");
    await waitFor(() => expect(first).toHaveTextContent("4 units · 1 order"));
    const headers = screen
      .getAllByRole("columnheader")
      .map((header) => header.textContent);
    expect(headers).toContain("Product");
    expect(headers.indexOf("Purchased")).toBe(headers.indexOf("Product") + 1);
    expect(reads).toBe(1);
  });

  // Late metadata must update cells without replacing target list rows, and
  // planned money cannot become an acquisition through client classification.
  it("shows server movement and planning evidence on purchase product rows", async () => {
    const rows = [1, 2, 3].map((seed) =>
      mock(productListItem, {
        seed,
        overrides: {
          name: `Role item ${seed}`,
          id: testShortcode("product", `PRD-RL${seed}A`),
        },
      }),
    );
    const list = entityList.list.withTransport(async ({ input }) => ({
      selectedFields: input.fields,
      items: rows.map((row) => ({ ...row, actions: [] })),
      meta: {
        hasNextPage: false,
        pageIndex: 0,
        pageSize: 50,
        totalCount: 3,
        sums: {},
      },
    }));
    let reads = 0;
    const relation = entityGraph.relation.withTransport(async ({ input }) => {
      expect(input.targetIds).toEqual(rows.map((row) => row.id).sort());
      expect(input.limit).toBe(50);
      reads += 1;
      return {
        entity: "purchase",
        relation: "products",
        id: "PUR-ROLE",
        totalCount: rows.length,
        items: rows.map((row, index) =>
          mock(purchaseProductOut, {
            seed: index,
            overrides: {
              productId: row.id,
              source: index === 1 ? "link" : "expense",
              movementKinds:
                index === 0 ? ["acquired", "adjusted", "exited"] : [],
              hasPlanned: index !== 1,
            },
          }),
        ),
      };
    });
    render(
      <EntityRelationTable
        plan={planFor("purchase", "products")}
        recordId={testShortcode("purchase", "PUR-ROLE")}
        title="Products"
        operations={{ list, relation }}
      />,
      { wrapper: harness.wrapper },
    );
    const first = (
      await screen.findByRole("link", { name: "Role item 1" })
    ).closest("tr");
    await waitFor(() => expect(first).toHaveTextContent("Acquired"));
    expect(first).toHaveTextContent("Price adjusted");
    expect(first).toHaveTextContent("Exited");
    expect(first).toHaveTextContent("Planned");
    const linked = screen
      .getByRole("link", { name: "Role item 2" })
      .closest("tr");
    expect(linked).toHaveTextContent("Linked");
    expect(linked).not.toHaveTextContent("Acquired");
    const planned = screen
      .getByRole("link", { name: "Role item 3" })
      .closest("tr");
    expect(planned).toHaveTextContent("Planned");
    expect(planned).not.toHaveTextContent("Acquired");
    expect(reads).toBe(1);
  });

  it("projects and shows Product quality in the Purchase Products tab", async () => {
    const id = testShortcode("product", "scored-product");
    const selectedFields: (readonly string[] | undefined)[] = [];
    const product = mock(productListItem, {
      seed: 1,
      overrides: { id, name: "Scored product" },
    });
    const quality: DataQuality = {
      status: "defect",
      score: 42,
      passed: 2,
      missing: 1,
      exempt: 1,
      gaps: [],
      exceptions: [],
      facets: [],
      relatedGaps: [],
      relatedExceptions: [],
    };
    const list = entityList.list.withTransport(
      async ({
        input,
      }): Promise<EntitySelectedListResultByEntity["product"]> => {
        selectedFields.push(input.fields);
        return {
          selectedFields: input.fields ?? [],
          items: [
            {
              ...product,
              fields: input.fields?.includes("dataQuality")
                ? {
                    dataQuality: {
                      current: {
                        assignment: null,
                        controls: { kind: "readonly", reason: "computed" },
                      },
                      result: {
                        kind: "live",
                        decision: {
                          outcome: { kind: "value", value: quality },
                          provenance: { kind: "computed" },
                        },
                      },
                    },
                  }
                : {},
            },
          ],
          meta: {
            hasNextPage: false,
            pageIndex: 0,
            pageSize: 50,
            totalCount: 1,
            sums: {},
          },
        };
      },
    );
    const relation = entityGraph.relation.withTransport(async () => ({
      entity: "purchase",
      relation: "products",
      id: "PUR-TEST",
      totalCount: 0,
      items: [],
    }));
    render(
      <EntityRelationTable
        plan={planFor("purchase", "products")}
        recordId={testShortcode("purchase", "PUR-TEST")}
        title="Products"
        declaredOnly
        fillViewport
        operations={{ list, relation }}
      />,
      { wrapper: harness.wrapper },
    );
    const row = await screen.findByRole("row", { name: /Scored product/ });
    expect(selectedFields[0]).toContain("dataQuality");
    expect(
      within(row).getByRole("button", { name: /42\/100.*1 exempt.*problem/i }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Quality column menu" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Hide column" }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /42\/100/ })).toBeNull(),
    );
  });

  it("shows the same movement evidence on inverse product purchase rows", async () => {
    // Keep the row title and Movement cell in the same viewport in jsdom.
    const plan = {
      ...planFor("product", "purchases"),
      columns: ["displayLabel"],
    };
    const recordId = testShortcode("product", "PRD-ROLE");
    const row = mock(purchaseListItem, {
      seed: 11,
      overrides: {
        id: testShortcode("purchase", "PUR-RLAA"),
        displayLabel: "Role order",
        displayName: "Role order",
      },
    });
    const list = entityList.list.withTransport(async ({ input }) => ({
      selectedFields: input.fields,
      items: [{ ...row, actions: [] }],
      meta: {
        hasNextPage: false,
        pageIndex: 0,
        pageSize: 50,
        totalCount: 1,
        sums: {},
      },
    }));
    const relation = entityGraph.relation.withTransport(async ({ input }) => {
      expect(input).toMatchObject({
        entity: "product",
        relation: "purchases",
        id: recordId,
        targetIds: [row.id],
      });
      return {
        entity: "product",
        relation: "purchases",
        id: recordId,
        totalCount: 1,
        items: [
          mock(productPurchaseOut, {
            seed: 11,
            overrides: {
              purchaseId: row.id,
              source: "expense",
              movementKinds: ["discarded", "unknown"],
              hasPlanned: false,
            },
          }),
        ],
      };
    });
    render(
      <EntityRelationTable
        plan={plan}
        recordId={recordId}
        title="Related orders"
        operations={{ list, relation }}
      />,
      { wrapper: harness.wrapper },
    );
    const purchase = await screen.findByRole("row", { name: /Role order/ });
    expect(await within(purchase).findByText("Discarded")).toBeVisible();
    expect(within(purchase).getByText("Unknown movement")).toBeVisible();
  });

  it("issues the scoped list read, sorted, grouped and filtered per the plan", async () => {
    harness.queryClient.setDefaultOptions(QUERY_CLIENT_DEFAULT_OPTIONS);
    const inputs: EntityListInputByEntity["task"][] = [];
    const list = entityList.list.withTransport(async ({ input }) => {
      inputs.push(input as EntityListInputByEntity["task"]);
      return {
        selectedFields: input.fields,
        items: [],
        meta: {
          hasNextPage: false,
          pageIndex: 0,
          pageSize: 50,
          totalCount: 0,
          sums: {},
        },
      };
    });
    render(
      <EntityRelationTable
        plan={planFor("project", "tasks")}
        recordId={testShortcode("project", "PRJ-TEST")}
        title="Tasks"
        emptyLabel="Synthetic empty relation"
        operations={{ list }}
      />,
      { wrapper: harness.wrapper },
    );
    await screen.findByText("Synthetic empty relation");
    expect(inputs).toHaveLength(1);
    const [input] = inputs;
    expect(input?.fields).toContain("due");
    expect(input?.fields).not.toContain("createdAt");
    expect(input?.fields).not.toContain("updatedAt");
    expect(input?.entity).toBe("task");
    expect(input?.filters).toMatchObject({ projectId: "PRJ-TEST" });
    // Project → Tasks declares status grouping and newest-due-first order.
    expect(input?.sort).toEqual([{ orderBy: "dueDate", direction: "desc" }]);
    expect(input).toMatchObject({ groupBy: [{ key: "status" }] });
  });

  it("expands a location relation on its own tab without changing its direct count", async () => {
    harness.queryClient.setDefaultOptions(QUERY_CLIENT_DEFAULT_OPTIONS);
    const plan = planFor("location", "inventory");
    const inputs: EntityListInputByEntity["inventory"][] = [];
    const loads: SectionLoadReport[] = [];
    const reporter = {
      sectionId: "inventory",
      reportLoad: (load: SectionLoadReport) => void loads.push(load),
      handledFailure: false,
    };
    const list = entityList.list.withTransport(async ({ input }) => {
      const request = input as EntityListInputByEntity["inventory"];
      inputs.push(request);
      return {
        selectedFields: input.fields,
        items: [],
        meta: {
          hasNextPage: false,
          pageIndex: 0,
          pageSize: plan.pageSize,
          totalCount: request.filters?.includeSubLocations ? 7 : 0,
          sums: {},
        },
      };
    });
    // The page owns the switch, once per record.
    function Section({ id, limit }: { id: string; limit: number | null }) {
      const [included, setIncluded] = useState(false);
      return (
        <PageSectionReporterProvider value={reporter}>
          <EntityRelationTable
            plan={plan}
            recordId={id}
            title="Inventory"
            fillViewport={limit === null}
            overviewLimit={limit}
            descendants={{ included, setIncluded }}
            operations={{ list }}
          />
        </PageSectionReporterProvider>
      );
    }
    const relation = (id: string, limit: number | null = null) => (
      <Section key={id} id={id} limit={limit} />
    );
    const root = testShortcode("location", "LOC-ROOT");
    const child = testShortcode("location", "LOC-CHLD");
    const { rerender } = render(relation(root), { wrapper: harness.wrapper });
    const toggle = await screen.findByRole(
      "button",
      { name: "Include descendants" },
      { timeout: 5_000 },
    );
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(inputs.at(-1)?.filters).toMatchObject({
      locationIdFilter: root,
      includeSubLocations: false,
    });
    const tools = within(screen.getByRole("toolbar", { name: "Table tools" }));
    expect(tools.getByRole("button", { name: "Filters" })).toBeVisible();
    fireEvent.click(tools.getByRole("button", { name: "Display" }));
    expect(
      await screen.findByRole("button", { name: "Compact" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: /^Columns/ })).toBeVisible();
    fireEvent.click(tools.getByRole("button", { name: "Display" }));
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(inputs.at(-1)?.filters).toMatchObject({
        locationIdFilter: root,
        includeSubLocations: true,
      }),
    );
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(loads.at(-1)).toMatchObject({ count: 0, hasMore: false });
    // On the overview the same rows no longer fit, so the page can offer the rest.
    rerender(relation(root, 2));
    await waitFor(() =>
      expect(loads.at(-1)).toMatchObject({ count: 0, hasMore: true }),
    );
    rerender(relation(root));

    fireEvent.click(
      await screen.findByRole("button", { name: "Breakdown: None" }),
    );
    const groupMenu = within(await screen.findByRole("menu"));
    fireEvent.click(groupMenu.getByRole("menuitem", { name: /category/i }));
    await waitFor(() =>
      expect(inputs.at(-1)).toMatchObject({
        filters: { locationIdFilter: root, includeSubLocations: true },
        groupBy: [{ key: "category" }],
      }),
    );

    rerender(relation(child));
    await waitFor(() =>
      expect(inputs.at(-1)?.filters).toMatchObject({
        locationIdFilter: child,
        includeSubLocations: false,
      }),
    );
    expect(
      await screen.findByRole(
        "button",
        { name: "Include descendants" },
        { timeout: 5_000 },
      ),
    ).toHaveAttribute("aria-pressed", "false");
  });

  // Regression: the embedded table used to build its columns with no
  // `onSaveField`, so an enum cell fell to the raw-text fallback
  // (`not_started`) and could not be edited in place, unlike the target's own
  // list page.
  it("renders an enum cell as its rich pill and saves an inline pick through the target's update", async () => {
    const task = {
      ...mock(taskListItem, { seed: 5 }),
      id: testShortcode("task", "TSK-TEST"),
      status: "not_started" as const,
    };
    const list = entityList.list.withTransport(async ({ input }) => ({
      selectedFields: input.fields,
      items: [{ ...task, actions: [] }],
      meta: {
        hasNextPage: false,
        pageIndex: 0,
        pageSize: 50,
        totalCount: 1,
        sums: {},
      },
    }));
    const commands: unknown[] = [];
    const mutationPort = createEntityMutationPort({
      execute: async (command) => {
        commands.push(command);
        return {
          action: "update",
          entity: "task",
          item: { id: task.id, status: "done" },
          appliedFields: ["status"],
          sideEffects: {},
        };
      },
    });
    render(
      <EntityRelationTable
        plan={planFor("project", "tasks")}
        recordId={testShortcode("project", "PRJ-TEST")}
        title="Tasks"
        operations={{ list, mutationPort }}
      />,
      { wrapper: harness.wrapper },
    );
    const pill = await screen.findByText("Not started");
    expect(pill).toBeVisible();
    expect(screen.queryByText("not_started")).toBeNull();

    fireEvent.click(pill);
    fireEvent.click(await screen.findByRole("option", { name: "Done" }));
    await waitFor(() => expect(commands).toHaveLength(1));
    expect(commands[0]).toMatchObject({
      action: "update",
      entity: "task",
      id: task.id,
      data: { status: "done" },
    });
  });

  const taskList = (inputs: EntityListInputByEntity["task"][]) =>
    entityList.list.withTransport(async ({ input }) => {
      inputs.push(input as EntityListInputByEntity["task"]);
      return {
        selectedFields: input.fields,
        items: [
          {
            ...mock(taskListItem, { seed: 5 }),
            id: testShortcode("task", "TSK-TEST"),
            status: "not_started" as const,
            actions: [],
          },
        ],
        meta: {
          hasNextPage: false,
          pageIndex: 0,
          pageSize: 50,
          totalCount: 1,
          sums: {},
        },
      };
    });

  it("paints only the columns it requests when a section declares none", async () => {
    const inputs: EntityListInputByEntity["task"][] = [];
    render(
      <EntityRelationTable
        plan={{ ...planFor("project", "tasks"), columns: null, groupBy: null }}
        recordId={testShortcode("project", "PRJ-TEST")}
        title="Tasks"
        operations={{ list: taskList(inputs) }}
      />,
      { wrapper: harness.wrapper },
    );
    await screen.findByText("Not started");
    const painted = new Set(
      [
        ...document.querySelectorAll<HTMLElement>("thead th[data-column-id]"),
      ].map((header) => header.dataset.columnId),
    );
    const requested = new Set<string>(inputs.at(-1)?.fields);
    const fields = entityMetadata(queryClient, "task").fields.fields.filter(
      (field) => field.display.list,
    );
    const isPainted = (field: (typeof fields)[number]) =>
      painted.has(field.display.columnId ?? field.key);
    const hidden = fields.filter((field) => field.display.listHidden);
    expect(hidden).not.toHaveLength(0);
    expect(hidden.filter(isPainted)).toEqual([]);
    expect([...requested]).toEqual(
      expect.arrayContaining(fields.filter(isPainted).map(({ key }) => key)),
    );
  });

  it("undoes a column hidden and a filter set from a header without a toolbar", async () => {
    const inputs: EntityListInputByEntity["task"][] = [];
    render(
      <EntityRelationTable
        plan={{ ...planFor("project", "tasks"), groupBy: null }}
        recordId={testShortcode("project", "PRJ-TEST")}
        title="Tasks"
        overviewLimit={5}
        operations={{ list: taskList(inputs) }}
      />,
      { wrapper: harness.wrapper },
    );
    await screen.findByText("Not started");
    const strip = () => document.querySelector("[data-table-changes]");
    const dueHeader = () =>
      document.querySelector('thead th[data-column-id="dueDate"]');
    expect(strip()).toBeNull();
    expect(dueHeader()).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Due column menu" }));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Hide column" }),
    );
    const show = await screen.findByRole("button", { name: "Show Due column" });
    expect(dueHeader()).toBeNull();
    fireEvent.click(show);
    await waitFor(() => expect(dueHeader()).not.toBeNull());
    expect(strip()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Status column menu" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Filter/ }));
    fireEvent.click(await screen.findByRole("option", { name: /Done/ }));
    await waitFor(() => expect(strip()).not.toBeNull());
    fireEvent.click(
      within(strip() as HTMLElement).getByRole("button", {
        name: "Clear Status filter",
      }),
    );
    await waitFor(() => expect(strip()).toBeNull());
    expect(inputs.at(-1)?.filters).toEqual(inputs[0]?.filters);
  });

  it.each([
    { total: 8, rows: 8, says: "8 rows" },
    { total: 11, rows: 6, says: "Showing 6 of 11", action: "Show all 11" },
    { total: undefined, rows: 6, says: "Showing first 6", action: "Show all" },
  ])(
    "says which rows an overview of 6 holds back: $says",
    async ({ total, rows, says, action }) => {
      harness.queryClient.setDefaultOptions(QUERY_CLIENT_DEFAULT_OPTIONS);
      const sizes: unknown[] = [];
      const loads: SectionLoadReport[] = [];
      const list = entityList.list.withTransport(async ({ input }) => {
        const { pageSize } = input.pagination!;
        sizes.push(pageSize);
        return {
          selectedFields: input.fields,
          items: Array.from(
            { length: Math.min(total ?? pageSize, pageSize) },
            (_, seed) => ({
              ...mock(taskListItem, { seed }),
              id: testShortcode("task", `held-${seed}`),
              name: `Synthetic task ${seed}`,
              actions: [],
            }),
          ),
          meta: {
            hasNextPage: total === undefined || total > pageSize,
            pageIndex: 0,
            pageSize,
            totalCount: total,
            sums: {},
          },
        };
      });
      const opened: string[] = [];
      const { container } = render(
        <PageSectionReporterProvider
          value={{
            sectionId: "tasks",
            reportLoad: (load) => void loads.push(load),
            handledFailure: false,
          }}
        >
          <SectionViewAllProvider
            value={(text) => (
              <button type="button" onClick={() => opened.push(text)}>
                {text}
              </button>
            )}
          >
            <EntityRelationTable
              plan={{ ...planFor("project", "tasks"), groupBy: null }}
              recordId={testShortcode("project", "PRJ-TEST")}
              title="Tasks"
              overviewLimit={6}
              operations={{ list }}
            />
          </SectionViewAllProvider>
        </PageSectionReporterProvider>,
        { wrapper: harness.wrapper },
      );
      const footer = await waitFor(() => {
        const found = container.querySelector("tfoot");
        if (!found) throw new Error("Missing footer");
        return found;
      });
      expect(footer).toHaveTextContent(says);
      expect(
        container.querySelectorAll("tbody tr[data-cell-row]"),
      ).toHaveLength(rows);
      // One read settles it, so the list never grows on screen.
      expect(sizes).toEqual([10]);
      await waitFor(() =>
        expect(loads.at(-1)).toMatchObject({ hasMore: action !== undefined }),
      );
      const actions = within(footer).queryAllByRole("button");
      for (const button of actions) fireEvent.click(button);
      expect(opened).toEqual(action === undefined ? [] : [action]);
    },
  );

  it("says so in a table that shows no name", async () => {
    const list = entityList.list.withTransport(async ({ input }) => ({
      selectedFields: input.fields,
      items: Array.from({ length: input.pagination!.pageSize }, (_, seed) => ({
        ...mock(getEntityListItemSchema("price"), { seed }),
        id: testShortcode("price", `held-${seed}`),
        actions: [],
      })),
      meta: {
        hasNextPage: true,
        pageIndex: 0,
        pageSize: input.pagination!.pageSize,
        totalCount: 11,
        sums: {},
      },
    }));
    const { container } = render(
      <EntityRelationTable
        plan={planFor("vendor", "prices")}
        recordId={testShortcode("vendor", "held")}
        title="Prices"
        overviewLimit={6}
        operations={{ list }}
      />,
      { wrapper: harness.wrapper },
    );
    fireEvent.click(
      // The name and the amount are both headed "Price"; the name comes first.
      (await screen.findAllByRole("button", { name: "Price column menu" }))[0]!,
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Hide column" }),
    );
    await waitFor(() =>
      expect(
        container.querySelector('[data-entity-column-role="identity"]'),
      ).toBe(null),
    );
    await waitFor(() =>
      expect(container.querySelector("tfoot")).toHaveTextContent(
        "Showing 6 of 11",
      ),
    );
  });

  it("reveals the back-reference column when widening a hierarchical relation table", async () => {
    harness.queryClient.setDefaultOptions(QUERY_CLIENT_DEFAULT_OPTIONS);
    const plan = planFor("place", "place-outings");
    const outingListItem = getEntityListItemSchema("outing");
    const inputs: EntityListInputByEntity["outing"][] = [];
    const list = entityList.list.withTransport(async ({ input }) => {
      const request = input as EntityListInputByEntity["outing"];
      inputs.push(request);
      return {
        selectedFields: input.fields,
        items: [
          {
            ...mock(outingListItem, { seed: 3 }),
            id: testShortcode("outing", "OUT-WIDE"),
            name: "Synthetic show",
            actions: [],
          },
        ],
        meta: {
          hasNextPage: false,
          pageIndex: 0,
          pageSize: plan.pageSize,
          totalCount: 1,
          sums: {},
        },
      };
    });
    function Section() {
      const [included, setIncluded] = useState(false);
      return (
        <EntityRelationTable
          plan={plan}
          recordId={testShortcode("place", "PLC-ROOT")}
          title="Outings"
          fillViewport
          descendants={{ included, setIncluded }}
          operations={{ list }}
        />
      );
    }
    render(<Section />, { wrapper: harness.wrapper });
    await screen.findByText("Synthetic show");
    expect(
      document.querySelector('thead th[data-column-id="placeId"]'),
    ).toBeNull();

    const toggle = screen.getByRole("button", { name: "Include descendants" });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(
        document.querySelector('thead th[data-column-id="placeId"]'),
      ).not.toBeNull(),
    );
    expect(inputs.at(-1)?.fields).toContain("placeId");

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(
        document.querySelector('thead th[data-column-id="placeId"]'),
      ).toBeNull(),
    );
  });
});
