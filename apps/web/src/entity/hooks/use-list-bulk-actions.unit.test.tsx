import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { preloadEntityActions } from "~/entity/actions/entity-actions";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import type { BulkAction } from "~/ui/data-ink/table/bulk-actions.types";
import type { CubbyRow as Row } from "~/ui/data-ink/table/table-features";

import { defineEntityAction } from "../actions/entity-action-definition";
import {
  EntityActionClipboardProvider,
  type EntityActionClipboardPort,
} from "../actions/entity-actions";
import { ListBulkActionBar, useListBulkActions } from "./use-list-bulk-actions";

installFeatures();
beforeAll(async () => {
  await ensureAllEntityWebPlugins();
  await Promise.all([
    preloadEntityActions("product"),
    preloadEntityActions("inventory"),
    preloadEntityActions("location"),
  ]);
});

interface TestRow {
  id: string;
  fields?: unknown;
  actions?: unknown;
}

const rows = (...ids: string[]) =>
  ids.map((id) => fromPartial<Row<TestRow>>({ id, original: { id } }));

const noop: BulkAction<TestRow> = {
  id: "delete",
  label: "Delete",
  onExecute: async () => ({ success: true }),
};

let harness: ReturnType<typeof createBrowserTestHarness>;
let copiedShortcodes: string[][];
let copiedIdentifiers: string[][];
let clipboard: EntityActionClipboardPort;

beforeEach(() => {
  harness = createBrowserTestHarness();
  copiedShortcodes = [];
  copiedIdentifiers = [];
  clipboard = {
    copyShortcodes: async (codes) => {
      copiedShortcodes.push([...codes]);
      return true;
    },
    copyIdentifiers: async (ids) => {
      copiedIdentifiers.push([...ids]);
      return true;
    },
  };
});

afterEach(() => {
  cleanup();
  harness.dispose();
});

function wrapper({ children }: { children: ReactNode }) {
  const BrowserProviders = harness.wrapper;
  return (
    <BrowserProviders>
      <EntityActionClipboardProvider port={clipboard}>
        {children}
      </EntityActionClipboardProvider>
    </BrowserProviders>
  );
}

describe("useListBulkActions", () => {
  it("resolves complete records before admitting an action on fully loaded display rows", async () => {
    const displayed = rows("PRJ-SYNTHETIC");
    const complete = [
      fromPartial<Row<TestRow>>({
        id: "PRJ-SYNTHETIC",
        original: { id: "PRJ-SYNTHETIC", fields: { locations: [] } },
      }),
    ];
    const resolve = vi.fn(async () => complete);
    const executeAction = vi.fn(async () => undefined);
    const availability = vi.fn((selected: Row<TestRow>[]) => {
      expect(selected).toBe(complete);
      return { status: "available" } as const;
    });
    const action: BulkAction<TestRow> = {
      ...noop,
      label: "Use inherited values",
      availability,
    };
    type Props = Parameters<typeof ListBulkActionBar<TestRow>>[0];
    const state = fromPartial<Props["state"]>({
      rowSelection: { "PRJ-SYNTHETIC": true },
      selectedCount: 1,
      executeAction,
      getAvailableActions: () => {
        throw new Error("Display projections cannot establish eligibility");
      },
    });
    render(
      <ListBulkActionBar
        table={fromPartial<Props["table"]>({
          getSelectedRowModel: () => fromPartial({ rows: displayed }),
          getVisibleLeafColumns: () => [],
        })}
        config={{ actions: [action] }}
        state={state}
        resolveSelectedRows={resolve}
      />,
    );
    expect(availability).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Use inherited values" }),
    );
    await waitFor(() =>
      expect(executeAction).toHaveBeenCalledWith(action, complete),
    );
    expect(availability).toHaveBeenCalledWith(complete);
    expect(resolve).toHaveBeenCalledWith(["PRJ-SYNTHETIC"]);
  });
  it("refuses a selection action withdrawn while the records load", async () => {
    const selected = rows("PRJ-SYNTHETIC");
    const pending = Promise.withResolvers<Row<TestRow>[]>();
    const resolve = vi.fn(() => pending.promise);
    const executeAction = vi.fn(async () => undefined);
    type Props = Parameters<typeof ListBulkActionBar<TestRow>>[0];
    const state = fromPartial<Props["state"]>({
      rowSelection: { "PRJ-SYNTHETIC": true },
      selectedCount: 1,
      executeAction,
    });
    const table = fromPartial<Props["table"]>({
      getSelectedRowModel: () => fromPartial({ rows: selected }),
      getVisibleLeafColumns: () => [],
    });
    const bar = (actions: BulkAction<TestRow>[]) => (
      <ListBulkActionBar
        table={table}
        state={state}
        config={{ actions }}
        resolveSelectedRows={resolve}
      />
    );
    const { rerender } = render(bar([noop]));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(resolve).toHaveBeenCalledOnce();
    rerender(bar([]));
    await act(async () => pending.resolve(selected));
    expect(executeAction).not.toHaveBeenCalled();
  });

  it("offers Copy codes on a shortcode entity with no other actions", () => {
    // Read-only Image jobs isolate Copy codes from the mutable entity actions.
    const { result } = renderHook(
      () => useListBulkActions<TestRow>({ entity: "imageJob" }),
      { wrapper },
    );

    expect(result.current.config?.actions.map((a) => a.id)).toEqual([
      "copy-shortcodes",
    ]);
    // Copy alone is enough to earn the checkbox column — that's what turns
    // selection on for lists that have no bulk actions of their own.
    expect(result.current.enableRowSelection).toBe(true);
  });

  // The payoff of the registry: no product list asks for this action, and
  // every one of them offers it.
  it("adds the entity's declared actions without the list declaring them", () => {
    const { result } = renderHook(
      () => useListBulkActions<TestRow>({ entity: "product" }),
      { wrapper },
    );

    const ids = result.current.config?.actions.map((a) => a.id);
    expect(ids?.[0]).toBe("copy-shortcodes");
    expect(ids).toContain("merge");
  });

  it("offers redundant override cleanup only when a selected row can reset", () => {
    const { result, rerender } = renderHook(
      ({ listActions }: { listActions?: readonly string[] }) =>
        useListBulkActions<TestRow>({ entity: "project", listActions }),
      { wrapper, initialProps: {} },
    );
    const inheritedAction = () =>
      result.current.config?.actions.find(
        (candidate) => candidate.id === "use-inherited-values",
      );
    const action = inheritedAction();
    expect(action).toBeDefined();
    expect(action?.availability?.(rows("PRJ-PLAIN"))).toEqual({
      status: "hidden",
    });
    const redundant = fromPartial<Row<TestRow>>({
      original: {
        id: "PRJ-REDUNDANT",
        fields: {
          locations: {
            current: {
              assignment: {
                kind: "value",
                value: ["Main house"],
                ownership: { kind: "record" },
              },
              controls: {
                kind: "editable",
                canSetNone: true,
                canConfirm: false,
                reset: {
                  kind: "available",
                  preview: {
                    kind: "ready",
                    result: {
                      kind: "live",
                      decision: {
                        outcome: { kind: "value", value: ["Main house"] },
                        provenance: null,
                      },
                    },
                  },
                },
              },
            },
            result: {
              kind: "live",
              decision: {
                outcome: { kind: "value", value: ["Main house"] },
                provenance: { kind: "own", ownership: { kind: "record" } },
              },
            },
          },
        },
      },
    });
    expect(action?.availability?.([redundant])).toEqual({
      status: "available",
    });
    rerender({ listActions: [] });
    expect(inheritedAction()).toBeUndefined();
    rerender({ listActions: ["edit"] });
    expect(inheritedAction()?.availability?.([redundant])).toEqual({
      status: "hidden",
    });
    const editable = fromPartial<Row<TestRow>>({
      original: {
        ...redundant.original,
        actions: [{ id: "edit", enabled: true, reason: null }],
      },
    });
    expect(inheritedAction()?.availability?.([editable])).toEqual({
      status: "available",
    });
  });

  it("offers bulk edit alongside Copy codes for image metadata", () => {
    const { result } = renderHook(
      () => useListBulkActions<TestRow>({ entity: "image" }),
      { wrapper },
    );

    expect(result.current.config?.actions.map((a) => a.id)).toEqual([
      "copy-shortcodes",
      "bulk-edit",
    ]);
    expect(result.current.enableRowSelection).toBe(true);
  });

  it("copies USDA external identifiers when the server offers no actions", async () => {
    const { result } = renderHook(
      () =>
        useListBulkActions<TestRow>({ entity: "usda-food", listActions: [] }),
      { wrapper },
    );

    expect(result.current.config?.actions.map((action) => action.id)).toEqual([
      "copy-identifiers",
    ]);
    const selected = rows("12345", "67890");
    const action = result.current.config?.actions[0];
    await act(async () => {
      await result.current.state.executeAction(action!, selected);
    });
    expect(copiedIdentifiers).toEqual([["12345", "67890"]]);
  });

  it("leads with Copy and includes catalog delete before local actions", () => {
    const deleteDef = defineEntityAction({
      id: "delete",
      verb: "delete",
      entities: ["location"],
      arity: "both",
      surfaces: ["selection"],
      group: "destructive",
      priority: 1000,
      use: () => ({
        run: async () => ({ success: true }),
        rowMenuItem: () => null,
        dialog: null,
      }),
    });
    const { result } = renderHook(
      () =>
        useListBulkActions<TestRow>({
          entity: "location",
          additionalActions: [deleteDef],
          bulkActions: {
            actions: [
              {
                id: "move",
                label: "Move",
                onExecute: async () => ({ success: true }),
              },
            ],
          },
        }),
      { wrapper },
    );

    const ids = result.current.config?.actions.map((a) => a.id);
    expect(ids?.at(0)).toBe("copy-shortcodes");
    expect(ids).toContain("delete");
    expect(ids?.at(-1)).toBe("move");
  });

  it("puts Inspect first and limits it to one selected record", async () => {
    const inspect = vi.fn();
    const withoutInspect = renderHook(
      () => useListBulkActions<TestRow>({ entity: "product" }),
      { wrapper },
    ).result.current.config?.actions.map((a) => a.id);
    const { result } = renderHook(
      () =>
        useListBulkActions<TestRow>({
          entity: "product",
          onInspectRow: inspect,
        }),
      { wrapper },
    );

    expect(result.current.config?.actions.map((a) => a.id)).toEqual([
      "inspect",
      ...(withoutInspect ?? []),
    ]);
    expect(
      result.current.state
        .getAvailableActions(rows("PRD-4K7M", "PRD-9X2A"))
        .map((action) => action.id),
    ).not.toContain("inspect");

    const selected = rows("PRD-4K7M");
    const action = result.current.config?.actions[0];
    expect(action).toBeDefined();
    await act(async () => {
      result.current.state.onRowSelectionChange({ "PRD-4K7M": true });
      await result.current.state.executeAction(action!, selected);
    });

    expect(inspect).toHaveBeenCalledWith(selected[0]);
    expect(result.current.state.selectedCount).toBe(1);
  });

  it("lets an embedded specialist table opt out of canonical catalog actions", () => {
    const { result } = renderHook(
      () =>
        useListBulkActions<TestRow>({
          entity: "inventory",
          includeCatalogActions: false,
          bulkActions: {
            actions: [
              {
                id: "embedded-move",
                label: "Move",
                onExecute: async () => ({ success: true }),
              },
            ],
          },
        }),
      { wrapper },
    );

    expect(result.current.config?.actions.map((action) => action.id)).toEqual([
      "embedded-move",
    ]);
  });

  it("copies the selected rows' ids and keeps the selection", async () => {
    const { result } = renderHook(
      () => useListBulkActions<TestRow>({ entity: "product" }),
      { wrapper },
    );

    const selected = rows("PRD-4K7M", "PRD-9X2A");
    act(() => {
      result.current.state.onRowSelectionChange({
        "PRD-4K7M": true,
        "PRD-9X2A": true,
      });
    });

    const copy = result.current.config?.actions[0];
    expect(copy).toBeDefined();
    await act(async () => {
      await result.current.state.executeAction(copy!, selected);
    });

    expect(copiedShortcodes).toEqual([["PRD-4K7M", "PRD-9X2A"]]);
    expect(result.current.state.selectedCount).toBe(2);
  });

  // The other half of `preserveSelection`: an action without it must still
  // clear. Asserting only the keep-side would let an inverted condition make
  // EVERY action sticky — including Delete, which would leave rows ticked that
  // no longer exist.
  it("still clears the selection for an action that does not preserve it", async () => {
    const { result } = renderHook(
      () =>
        useListBulkActions<TestRow>({
          entity: "product",
          bulkActions: { actions: [noop] },
        }),
      { wrapper },
    );

    act(() => {
      result.current.state.onRowSelectionChange({ "PRD-4K7M": true });
    });
    expect(result.current.state.selectedCount).toBe(1);

    await act(async () => {
      await result.current.state.executeAction(noop, rows("PRD-4K7M"));
    });

    expect(result.current.state.selectedCount).toBe(0);
  });

  it("reports unselected records inside closed folded groups on the bulk action bar", () => {
    type Props = Parameters<typeof ListBulkActionBar<TestRow>>[0];
    const displayed = rows("PRD-SALT");
    render(
      <ListBulkActionBar
        table={fromPartial<Props["table"]>({
          getSelectedRowModel: () => fromPartial({ rows: displayed }),
          getVisibleLeafColumns: () => [],
        })}
        config={{ actions: [noop] }}
        state={fromPartial<Props["state"]>({
          rowSelection: { "PRD-SALT": true },
          selectedCount: 1,
          getAvailableActions: () => [noop],
        })}
        closedGroupUnselectedCount={3}
      />,
    );
    expect(screen.getByText(/1 selected/)).toBeInTheDocument();
    expect(
      screen.getByText(/3 in closed groups not selected/),
    ).toBeInTheDocument();
  });
});
