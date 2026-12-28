import { entitySummary } from "@cubby/schemas/entity-summary";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { getEntityListItemSchema } from "~/entity/model/read-schemas/list-contracts";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { entityList } from "~/integrations/tanstack-query/generated/domains/entityList.gen";
import { mock } from "~/lib/test/mock-schema";

import {
  EntityRelationTable,
  planRelationSection,
} from "./entity-relation-table";

installFeatures();
await ensureAllEntityWebPlugins();
const productListItem = getEntityListItemSchema("product");

describe("Vendor purchased products", () => {
  let harness: ReturnType<typeof createEditorBrowserTestHarness>;
  beforeEach(() => {
    harness = createEditorBrowserTestHarness();
  });
  afterEach(() => {
    harness.dispose();
  });

  it("shows vendor purchases beside product names across batches of 50", async () => {
    const vendorId = testShortcode("vendor", "synthetic-seller");
    const rows = Array.from({ length: 51 }, (_, index) => index + 1).map(
      (seed) =>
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
        pageSize: 51,
        totalCount: rows.length,
        sums: {},
      },
    }));
    const reads: string[][] = [];
    const connectedRecords = entityGraph.connectedRecords.withTransport(
      async ({ input }) => {
        expect(input.source).toEqual({
          entityKind: "vendor",
          entityId: vendorId,
        });
        expect(input.viewKey).toBe("relation:products");
        const targetIds = input.targetIds ?? [];
        reads.push(targetIds);
        return {
          targetEntity: "product",
          totalCount: rows.length,
          items: rows.flatMap((row, index) => {
            if (!targetIds.includes(row.id)) return [];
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
    const section = entitySummary.vendor.page.sections.find(
      (candidate) => candidate.id === "purchased-products",
    );
    if (section?.body.kind !== "relation")
      throw new Error("Missing vendor products section");
    const plan = planRelationSection(harness.queryClient, "vendor", {
      ...section.body,
      id: section.id,
    });
    const relation = (
      <EntityRelationTable
        plan={{ ...plan, pageSize: 51 }}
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
    const pane = first?.closest("section");
    if (!pane) throw new Error("Missing vendor product scroll pane");
    fireEvent.scroll(pane, { target: { scrollTop: 1600 } });
    const last = (
      await screen.findByRole("link", { name: "Synthetic vendor product 51" })
    ).closest("tr");
    await waitFor(() => expect(last).toHaveTextContent("54 units · 1 order"));
    const headers = screen
      .getAllByRole("columnheader")
      .map((header) => header.textContent);
    expect(headers.indexOf("Purchased")).toBe(headers.indexOf("Product") + 1);
    expect(reads).toEqual([
      rows.slice(0, 50).map((row) => row.id),
      rows.slice(50).map((row) => row.id),
    ]);
  });
});
