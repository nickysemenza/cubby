import { relatedPreviewInput } from "@cubby/schemas/related-view";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { Toaster } from "sonner";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import {
  EntityActionButtons,
  EntityActionClipboardProvider,
  preloadEntityActions,
} from "~/entity/actions/entity-actions";
import { useEntityList } from "~/entity/hooks/use-entity-list";
import { entityListInputSchema } from "~/entity/model/list-contracts";
import type { ListPresentation } from "~/entity/model/read-presentation";
import { ListWorkbench } from "~/entity/table/list-workbench";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";

installFeatures();
await Promise.all(
  (["price", "task"] as const).map((entity) => preloadEntityActions(entity)),
);

const price = {
  id: testShortcode("price", "PRC-4K7M"),
  name: "Synthetic price",
};
const secondPrice = {
  id: testShortcode("price", "PRC-4K7N"),
  name: "Another synthetic price",
};
const lockedTask = {
  id: testShortcode("task", "TSK-4K7M"),
  name: "Protected task",
  status: "in_progress",
  actions: [{ id: "delete", enabled: false, reason: "Keep this task." }],
};
const openTask = {
  ...lockedTask,
  id: testShortcode("task", "TSK-4K7N"),
  name: "Removable task",
  actions: [{ id: "delete", enabled: true, reason: null }],
};

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;
const copyShortcodes = vi.fn(async (_ids: readonly string[]) => true);
const clipboard = { copyShortcodes, copyIdentifiers: async () => true };
afterEach(() => {
  restoreDispatch?.();
  restoreDispatch = undefined;
  harness?.dispose();
  harness = undefined;
  copyShortcodes.mockClear();
});

interface TestRow {
  id: string;
  name: string;
}

const columns = createCubbyColumnCollection<TestRow>(() => {});
const listPlan = (actions: string[]): ListPresentation => ({
  version: 1,
  surface: "page",
  actions,
  columns: ["name"],
  hiddenColumns: [],
  mobile: { title: [], subtitle: [], meta: [], trailing: [] },
});

async function mountList(entity: "price" | "task", actions: string[]) {
  const items: TestRow[] =
    entity === "price" ? [price, secondPrice] : [lockedTask, openTask];
  const execute = vi.fn(async () => ({
    items,
    meta: {
      hasNextPage: false,
      totalCount: items.length,
      pageIndex: 0,
      pageSize: 25,
      presentation: listPlan(actions),
    },
  }));
  const preview = vi.fn(async () => ({ success: true }));
  function List() {
    const { workbench } = useEntityList({
      entity,
      queryOptions: (params) => ({ queryKey: [entity, params], execute }),
      columns,
      deletable: true,
      bulkActions: {
        actions: [
          {
            id: "preview-selection",
            label: "Preview selection",
            recordDemand: "identity",
            onExecute: preview,
          },
        ],
      },
    });
    return <ListWorkbench model={workbench} ariaLabel="Test records" />;
  }
  await mount(<List />);
  return { execute, preview };
}

async function mount(content: React.ReactNode) {
  await page.viewport(1200, 760);
  harness = createEditorBrowserTestHarness();
  await harness.loadRouter();
  restoreDispatch = overrideOperationDispatch(async (operation, input) => {
    if (operation === "relatedData.previews") {
      const { sourceIds, relationKeys } = relatedPreviewInput.parse(input);
      return {
        ok: true,
        data: sourceIds.flatMap((sourceId) =>
          relationKeys.map((relationKey) => ({
            sourceId,
            relationKey,
            totalCount: 0,
            items: [],
          })),
        ),
      };
    }
    if (operation === "entity.list") {
      const { entity, fields } = entityListInputSchema.parse(input);
      if (entity === "price" && fields)
        return {
          ok: true,
          data: {
            items: [price, secondPrice].map(({ id, name }) => ({
              id,
              displayName: name,
              fields: {},
            })),
            meta: { hasNextPage: false, pageIndex: 0, pageSize: 25 },
            selectedFields: fields,
          },
        };
    }
    throw new Error(`Unexpected fixture operation ${operation}`);
  });
  render(
    <EntityActionClipboardProvider port={clipboard}>
      {content}
      <Toaster />
    </EntityActionClipboardProvider>,
    { wrapper: harness.wrapper },
  );
}

async function openRowActions(id: string) {
  const row = await waitFor(() => {
    const element = document.querySelector<HTMLElement>(
      `tr[data-row-id="${id}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  });
  within(row).getByRole("button", { name: "Row actions" }).focus();
  await userEvent.keyboard("{Enter}");
  const menu = await screen.findByRole("menu");
  await waitFor(() => expect(menu).toBeVisible());
  return menu;
}

it("preserves Price clipboard and selection actions when the plan omits writes", async () => {
  const { execute, preview } = await mountList("price", []);
  const menu = await openRowActions(price.id);
  const rowMenuNames = within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent);
  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
  const selected = screen.getByRole("region", { name: "Selected rows" });
  expect(rowMenuNames).toEqual(["View details", "Copy codes"]);
  await userEvent.click(
    within(selected).getByRole("button", { name: "Copy codes" }),
  );
  await waitFor(() =>
    expect(copyShortcodes).toHaveBeenCalledWith([price.id, secondPrice.id]),
  );
  expect(selected).toHaveTextContent("2 selected");
  expect(execute).toHaveBeenCalledTimes(1);
  await userEvent.click(
    within(selected).getByRole("button", { name: "Preview selection" }),
  );
  expect(preview).toHaveBeenCalledOnce();
  const rowMenu = await openRowActions(price.id);
  await waitFor(() =>
    expect(
      within(rowMenu).getByRole("menuitem", { name: "Copy codes" }),
    ).toBeVisible(),
  );
  await userEvent.keyboard("{End}{Enter}");
  await waitFor(() =>
    expect(copyShortcodes).toHaveBeenLastCalledWith([price.id]),
  );
});

it("uses the task's refusal for row and selection Delete", async () => {
  await mountList("task", ["delete"]);
  const menu = await openRowActions(lockedTask.id);
  expect(
    within(menu).getAllByRole("menuitem", { name: /^Delete/ }),
  ).toHaveLength(1);
  expect(
    within(menu).getByRole("menuitem", { name: "Delete, Keep this task." }),
  ).toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{End}{Enter}");
  expect(screen.queryByRole("dialog")).toBeNull();
  await userEvent.keyboard("{Escape}");

  await userEvent.click(screen.getByRole("checkbox", { name: "Select all" }));
  const selected = screen.getByRole("region", { name: "Selected rows" });
  await userEvent.click(within(selected).getByRole("button", { name: "More" }));
  const selectionMenu = await screen.findByRole("menu");
  await userEvent.click(
    within(selectionMenu).getByRole("menuitem", { name: "Delete" }),
  );
  await screen.findByText("Keep this task.");
  expect(screen.queryByRole("dialog")).toBeNull();

  const allowed = await openRowActions(openTask.id);
  await userEvent.click(
    within(allowed).getByRole("menuitem", { name: "Delete" }),
  );
  expect(await screen.findByRole("dialog")).toHaveTextContent(openTask.name);
});

it("keeps Copy codes in the negotiated Price detail overflow", async () => {
  const record = {
    ...price,
    presentation: {
      version: 1,
      surface: "page",
      actions: ["delete"],
      sections: [],
    },
  };
  await mount(
    <EntityActionButtons entity="price" record={record} verbs={["delete"]} />,
  );
  screen.getByRole("button", { name: "More actions" }).focus();
  await userEvent.keyboard("{Enter}");
  const menu = await screen.findByRole("menu");
  await waitFor(() =>
    expect(
      within(menu).getByRole("menuitem", { name: "Copy codes" }),
    ).toBeVisible(),
  );
  await userEvent.keyboard("{Home}{Enter}");
  await waitFor(() => expect(copyShortcodes).toHaveBeenCalledWith([price.id]));
});
