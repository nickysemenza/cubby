import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { registerFeaturePluginLoader } from "~/domains/plugin-loader";
import { RunChildrenSection } from "~/domains/run/ui/run-children";
import type { SectionLoadReport } from "~/entity/entity-detail/detail-slots";
import { preloadEntityWebPlugin } from "~/entity/plugin-loader-core";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { getEntityDetailOutputSchema } from "~/server/entity-reads/detail-contracts";
import { getEntityListItemSchema } from "~/server/entity-reads/list-contracts";

const runDetail = getEntityDetailOutputSchema("run");
const runListItem = getEntityListItemSchema("run");
const PARENT_RUN = testShortcode("run", "parent-paged");

const makeChildRow = (index: number) => ({
  ...mock(runListItem, {
    seed: index + 1,
    overrides: {
      id: testShortcode("run", `child-${index}`),
      displayName: `Child run ${index + 1}`,
      status: "completed",
    },
  }),
  outcomeLine: `Processed ${index + 1}`,
  actions: [],
});

describe("RunChildrenSection paging and state reporting", () => {
  let harness: ReturnType<typeof createEditorBrowserTestHarness>;
  let restore: () => void;
  let listCalls: Array<{
    pageIndex: number;
    pageSize: number;
  }>;

  // The Run page has always loaded its list renderers before it mounts.
  beforeAll(async () => {
    registerFeaturePluginLoader();
    await preloadEntityWebPlugin("run");
  });

  beforeEach(() => {
    listCalls = [];
    harness = createEditorBrowserTestHarness();
    const allRows = Array.from({ length: 30 }, (_, index) =>
      makeChildRow(index),
    );
    restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "entity.list") {
        const { pagination } = input as {
          pagination: { pageIndex: number; pageSize: number };
        };
        listCalls.push(pagination);
        const start = pagination.pageIndex * pagination.pageSize;
        const items = allRows.slice(start, start + pagination.pageSize);
        return {
          ok: true,
          data: {
            items,
            meta: {
              pageIndex: pagination.pageIndex,
              pageSize: pagination.pageSize,
              totalCount: allRows.length,
              hasNextPage: start + items.length < allRows.length,
              sums: {},
            },
          },
        } as never;
      }
      return { ok: true, data: {} } as never;
    });
  });

  afterEach(() => {
    restore();
    harness.dispose();
  });

  it("keeps the overview limit separate and reports count and hasMore", async () => {
    const record = mock(runDetail, { seed: 1, overrides: { id: PARENT_RUN } });
    const reported: SectionLoadReport[] = [];
    render(
      <RunChildrenSection
        record={record}
        place={{
          surface: "page",
          rows: 10,
          opening: "finished",
          anchor: (id) => id,
          onOpenAll: vi.fn(),
          reportLoad: (load) => reported.push(load),
        }}
      />,
      { wrapper: harness.wrapper },
    );

    await screen.findByText("Child run 1");
    expect(screen.queryByText("Child run 11")).toBeNull();
    expect(listCalls).toEqual([{ pageIndex: 0, pageSize: 10 }]);
    await waitFor(() =>
      expect(reported.at(-1)).toMatchObject({
        state: "ready",
        count: 30,
        hasMore: true,
      }),
    );
  });

  it("pages through all child runs beyond 25 on the full view", async () => {
    const record = mock(runDetail, { seed: 1, overrides: { id: PARENT_RUN } });
    render(
      <RunChildrenSection
        record={record}
        place={{
          surface: "page",
          rows: null,
          opening: "finished",
          anchor: (id) => id,
          onOpenAll: vi.fn(),
        }}
      />,
      { wrapper: harness.wrapper },
    );

    await screen.findByText("Child run 25");
    expect(screen.queryByText("Child run 26")).toBeNull();

    const loadMore = screen.getByRole("button", { name: /load more/iu });
    fireEvent.click(loadMore);

    await screen.findByText("Child run 30");
    expect(listCalls).toEqual([
      { pageIndex: 0, pageSize: 25 },
      { pageIndex: 1, pageSize: 25 },
    ]);
    expect(screen.queryByRole("button", { name: /load more/iu })).toBeNull();
  });
});
