import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createEditorBrowserTestHarness as createBrowserTestHarness,
  createEditorTestQueryClient,
} from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { entities } from "~/entity/entities";
import { listOverrides } from "~/entity/list-columns/list-overrides.fixtures";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { listPage } from "~/entity/routing/list-page";
import type { ListQueryOptionsFn } from "~/entity/table/use-paginated-table-core";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

const emptyListOperation =
  (totalCount: number): ListQueryOptionsFn<object, { id: string }> =>
  (params) => ({
    queryKey: ["triage-strip-test", totalCount, params],
    execute: async () => ({
      items: [],
      meta: {
        hasNextPage: false,
        pageIndex: 0,
        pageSize: 100,
        totalCount,
      },
    }),
  });

installFeatures();
await ensureAllEntityWebPlugins();
createEditorTestQueryClient();

const MEMBER_A = testShortcode("ledgerParty", "LPY-AAA2");
const MEMBER_B = testShortcode("ledgerParty", "LPY-BBB3");

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
  vi.unstubAllGlobals();
});

describe("TableTriageStrip", () => {
  it("renders live facet pills and secondary certainty pills on financial transactions and updates filters on click", async () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    const Page = listPage({
      entity: "financialTransaction",
      override: listOverrides.financialTransaction,
      operations: {
        list: emptyListOperation(24),
      },
    });
    harness = createBrowserTestHarness({
      initialPath: `${entities.financialTransaction.routes.list}?view=table&filters=none`,
      route: {
        path: entities.financialTransaction.routes.list,
        component: Page,
      },
    });
    const restore = overrideOperationDispatch(async (operation) => {
      if (operation === "financialTransaction.sourceOptions") {
        return { ok: true, data: [] };
      }
      if (operation === "entity.filterOptions") {
        return {
          ok: true,
          data: {
            items: [
              { id: MEMBER_A, label: "Alex" },
              { id: MEMBER_B, label: "Sam" },
            ],
            nextCursor: null,
          },
        };
      }
      if (operation === "entity.facetCounts") {
        return {
          ok: true,
          data: {
            entity: "financialTransaction",
            facets: [
              {
                id: "likelyPurchaserId",
                kind: "values",
                options: [
                  { value: MEMBER_A, count: 14 },
                  { value: MEMBER_B, count: 8 },
                  { value: FILTER_NONE, count: 2 },
                ],
              },
              {
                id: "likelyPurchaserCertainty",
                kind: "values",
                options: [
                  { value: "confirmed", count: 18 },
                  { value: "likely", count: 4 },
                ],
              },
            ],
          },
        };
      }
      return { ok: true, data: [] };
    });
    try {
      await harness.loadRouter();
      await act(async () => render(<div />, { wrapper: harness!.wrapper }));

      const personGroup = await screen.findByRole("group", {
        name: "Filter by Person",
      });
      expect(
        within(personGroup).getByRole("button", { name: /All\s*24/ }),
      ).toHaveAttribute("aria-pressed", "true");
      expect(
        within(personGroup).getByRole("button", { name: /Alex\s*14/ }),
      ).toHaveAttribute("aria-pressed", "false");
      expect(
        within(personGroup).getByRole("button", { name: /Sam\s*8/ }),
      ).toHaveAttribute("aria-pressed", "false");
      const unknownBtn = within(personGroup).getByRole("button", {
        name: /Unknown\s*2/,
      });
      expect(unknownBtn).toHaveAttribute("aria-pressed", "false");

      const certaintyGroup = screen.getByRole("group", {
        name: "Filter by Certainty",
      });
      const likelyBtn = within(certaintyGroup).getByRole("button", {
        name: /Likely\s*4/,
      });
      fireEvent.click(likelyBtn);
      await waitFor(() =>
        expect(likelyBtn).toHaveAttribute("aria-pressed", "true"),
      );

      // Re-clicking clears back to Any.
      fireEvent.click(likelyBtn);
      await waitFor(() =>
        expect(
          within(certaintyGroup).getByRole("button", { name: /Any\s*22/ }),
        ).toHaveAttribute("aria-pressed", "true"),
      );

      // Clicking Unknown selects FILTER_NONE; clicking All clears it.
      fireEvent.click(unknownBtn);
      await waitFor(() =>
        expect(unknownBtn).toHaveAttribute("aria-pressed", "true"),
      );
      fireEvent.click(
        within(personGroup).getByRole("button", { name: /All\s*24/ }),
      );
      await waitFor(() =>
        expect(
          within(personGroup).getByRole("button", { name: /All\s*24/ }),
        ).toHaveAttribute("aria-pressed", "true"),
      );
    } finally {
      restore();
    }
  });

  it("works generically on enum entities and stays hidden when fewer than two slices are populated", async () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    );
    const Page = listPage({
      entity: "plant",
      operations: {
        list: emptyListOperation(9),
      },
    });
    harness = createBrowserTestHarness({
      initialPath: `${entities.plant.routes.list}?view=table`,
      route: {
        path: entities.plant.routes.list,
        component: Page,
      },
    });
    let facetMode: "multi" | "single" = "multi";
    const restore = overrideOperationDispatch(async (operation) => {
      if (operation === "entity.facetCounts") {
        return {
          ok: true,
          data: {
            entity: "plant",
            facets: [
              {
                id: "verdict",
                kind: "values",
                options:
                  facetMode === "multi"
                    ? [
                        { value: "yes", count: 6 },
                        { value: "maybe", count: 3 },
                      ]
                    : [{ value: "yes", count: 6 }],
              },
            ],
          },
        };
      }
      return { ok: true, data: [] };
    });
    try {
      await harness.loadRouter();
      await act(async () => render(<div />, { wrapper: harness!.wrapper }));

      const group = await screen.findByRole("group", {
        name: "Filter by Verdict",
      });
      const yesBtn = within(group).getByRole("button", { name: /Yes\s*6/ });
      expect(yesBtn).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(yesBtn);
      await waitFor(() =>
        expect(yesBtn).toHaveAttribute("aria-pressed", "true"),
      );

      // Re-mount with only one populated bucket: strip stays quiet.
      harness.dispose();
      facetMode = "single";
      harness = createBrowserTestHarness({
        initialPath: `${entities.plant.routes.list}?view=table`,
        route: {
          path: entities.plant.routes.list,
          component: Page,
        },
      });
      await harness.loadRouter();
      await act(async () => render(<div />, { wrapper: harness!.wrapper }));
      expect(
        screen.queryByRole("group", { name: "Filter by Verdict" }),
      ).toBeNull();
    } finally {
      restore();
    }
  });
});
