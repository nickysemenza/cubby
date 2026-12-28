import { entitySummary } from "@cubby/schemas/entity-summary";
import {
  purchaseProductOut,
  productPurchaseOut,
} from "@cubby/schemas/purchase";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  createEditorBrowserTestHarness as createBrowserTestHarness,
  createEditorTestQueryClient,
} from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { createEntityMutationPort } from "~/entity/editing/use-entity-commands";
import type { EntityListInputByEntity } from "~/entity/model/list-contracts";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { entityList } from "~/integrations/tanstack-query/generated/domains/entityList.gen";
import { QUERY_CLIENT_DEFAULT_OPTIONS } from "~/integrations/tanstack-query/query-policy";
import { mock } from "~/lib/test/mock-schema";
import { getEntityListItemSchema } from "~/server/entity-reads/list-contracts";
import { SectionIndexRegistryContext } from "~/ui/data-ink/table/detail-section-state";
import { SectionBands } from "~/ui/data-ink/table/indexed-sections";
const productListItem = getEntityListItemSchema("product");
const purchaseListItem = getEntityListItemSchema("purchase");
const taskListItem = getEntityListItemSchema("task");

import {
  EntityRelationTable,
  planRelationSection,
} from "./entity-relation-table";

installFeatures();
await ensureAllEntityWebPlugins();
const queryClient = createEditorTestQueryClient();

const relationSection = (entity: keyof typeof entitySummary, id: string) => {
  const section = entitySummary[entity].detail.sections.find(
    (candidate) => candidate.id === id,
  );
  if (section === undefined || section.kind !== "relation")
    throw new Error(`${entity} declares no relation section ${id}`);
  return section;
};

const planFor = (entity: keyof typeof entitySummary, id: string) =>
  planRelationSection(queryClient, entity, relationSection(entity, id));

describe("planRelationSection", () => {
  it("scopes the target list by the descriptor's field key and links Open all by its url key", () => {
    // inventory's `productId` descriptor filters through `productIdFilter`
    // on the wire but reads `productId` from the URL — the two keys differ,
    // which is exactly the drift a hand-written scope would reintroduce.
    const plan = planFor("product", "stocked-at");
    expect(plan).toMatchObject({
      target: "inventory",
      filterKey: "productIdFilter",
      urlKey: "productId",
      columns: ["amount", "placement", "ownerLedgerPartyId", "verifiedAt"],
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
    const relation = (
      <EntityRelationTable
        plan={planFor("vendor", "purchased-products")}
        recordId={vendorId}
        title="Purchased products"
        operations={{ list, connectedRecords }}
      />
    );
    const initial = await act(async () =>
      render(relation, { wrapper: harness.wrapper }),
    );
    await waitFor(() => {
      const lists = harness.queryClient
        .getQueryCache()
        .getAll()
        .filter((query) => query.queryKey[1] === "entity.list");
      expect(lists.some(({ state }) => state.status === "success")).toBe(true);
    });
    initial.unmount();
    render(relation, { wrapper: harness.wrapper });
    const first = (
      await screen.findByRole("link", { name: "Synthetic vendor product 1" })
    ).closest("tr");
    await waitFor(() => expect(first).toHaveTextContent("4 units · 1 order"));
    const headers = screen
      .getAllByRole("columnheader")
      .map((header) => header.textContent);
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
    expect(inputs).toEqual([inputs[0]]);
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

  it("expands a solo location relation without changing its direct count or anchor", async () => {
    harness.queryClient.setDefaultOptions(QUERY_CLIENT_DEFAULT_OPTIONS);
    const plan = planFor("location", "inventory");
    const inputs: EntityListInputByEntity["inventory"][] = [];
    const counts: (number | undefined)[] = [];
    const reportCount = (
      _id: string,
      state: { count: number | undefined } | undefined,
    ) => {
      counts.push(state?.count);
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
          totalCount: request.filters?.includeSubLocations ? 3 : 0,
          sums: {},
        },
      };
    });
    const relation = (id: string) => (
      <SectionIndexRegistryContext value={reportCount}>
        <SectionBands
          states={new Map()}
          soloId="inventory"
          sections={[
            {
              id: "inventory",
              title: "Inventory",
              knownCount: 0,
              workbench: true,
              headerAction: <button type="button">Add item</button>,
              content: (
                <EntityRelationTable
                  plan={plan}
                  recordId={id}
                  title="Inventory"
                  operations={{ list }}
                />
              ),
            },
          ]}
        />
      </SectionIndexRegistryContext>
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
    expect(toggle.closest("[data-detail-section]")).toHaveAttribute(
      "data-span",
      "full",
    );
    expect(tools.getByRole("button", { name: "Add item" })).toBeVisible();
    expect(tools.getByRole("button", { name: "Filters" })).toBeVisible();
    fireEvent.click(tools.getByRole("button", { name: "Display" }));
    expect(
      await screen.findByRole("button", { name: "Compact" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: /^Columns/ })).toBeVisible();
    fireEvent.click(tools.getByRole("button", { name: "Display" }));
    const breakdown = tools.getByRole("button", { name: "Breakdown: None" });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(inputs.at(-1)?.filters).toMatchObject({
        locationIdFilter: root,
        includeSubLocations: true,
      }),
    );
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(counts.at(-1)).toBe(0);

    fireEvent.click(breakdown);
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
    // This injected cache runtime does not reconcile receipts; canonical row
    // publication is covered through the real root MutationCache.
    expect(await screen.findByText("Not started")).toBeVisible();
  });
});
