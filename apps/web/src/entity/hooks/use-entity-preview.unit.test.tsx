import { vendorDetailOut } from "@cubby/schemas/entities/vendor";
import type { Entity } from "@cubby/schemas/entity";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useEffect, useState } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { useDockedEditorHost } from "~/entity/editing/docked-editor-guard";
import { entityDetailFor } from "~/entity/entity-detail";
import { useListFieldInspector } from "~/entity/fields/explanation/use-list-field-inspector";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

import {
  useEntityPreview,
  type EntityPreviewBrowserOperations,
  type UseEntityPreviewOptions,
} from "./use-entity-preview";

installFeatures();
// Warm lazy modules once during file load so continuum docking tests never race
// cold Vite transforms under parallel worker load.
await Promise.all([
  import("../entity-detail/entity-workbench-inspector"),
  import("../editing/entity-edit-dialog-content"),
]);

function createPresentationPort(initial: "float" | "mobile") {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set: (next: "float" | "mobile") => {
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

function createOperations(): EntityPreviewBrowserOperations {
  return {
    navigateToDetail: vi.fn(),
    prefetchDetail: vi.fn(),
    cancelPrefetch: vi.fn(),
  };
}

function PreviewHarness({
  entity,
  options,
  mountSheet = true,
}: {
  entity?: Entity;
  options?: UseEntityPreviewOptions;
  mountSheet?: boolean;
}) {
  const preview = useEntityPreview(entity, options);
  return (
    <div>
      <button
        type="button"
        onClick={() =>
          preview.inspectRow({
            id: "PRD-4K7M",
            original: {
              id: "PRD-4K7M",
              name: "Synthetic kettle",
              entityKind: "product",
            },
          })
        }
      >
        Inspect row
      </button>
      <button
        type="button"
        onClick={() =>
          preview.onRowClick({
            id: "PRD-4K7M",
            original: {
              id: "PRD-4K7M",
              name: "Synthetic kettle",
              entityKind: "product",
            },
          })
        }
      >
        Click row
      </button>
      <button
        type="button"
        onMouseEnter={() =>
          preview.onRowHover({
            id: "PRD-9M2K",
            original: {
              id: "PRD-9M2K",
              name: "Hovered product",
              entityKind: "product",
            },
          })
        }
        onMouseLeave={() =>
          preview.onRowHoverEnd({
            id: "PRD-9M2K",
            original: {
              id: "PRD-9M2K",
              name: "Hovered product",
              entityKind: "product",
            },
          })
        }
      >
        Hover row
      </button>
      <button type="button" onClick={preview.closePreview}>
        Close preview
      </button>
      <div data-testid="selected-id">{preview.preview?.id ?? "none"}</div>
      <div data-testid="inspector-open">{String(preview.isInspectorOpen)}</div>
      <div data-testid="floating-host">{preview.floatingInspector}</div>
      {mountSheet ? <preview.PreviewSheet /> : null}
    </div>
  );
}

describe("useEntityPreview consolidation (#23)", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
  });

  afterEach(() => {
    queryClient.clear();
    vi.useRealTimers();
  });

  const wrap = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  it("keeps PreviewSheet dormant in responsive mode while opening the floating inspector", () => {
    const port = createPresentationPort("float");
    const ops = createOperations();
    render(
      <PreviewHarness
        options={{
          responsiveInspector: true,
          presentationPort: port,
          browserOperations: ops,
          renderInspector: ({ preview }) => (
            <div data-testid="inspector-body">
              Inspecting {preview.entityKind} {preview.id}
            </div>
          ),
        }}
      />,
      { wrapper: wrap },
    );

    act(() => {
      screen.getByRole("button", { name: "Inspect row" }).click();
    });

    expect(screen.getByTestId("floating-host")).toHaveTextContent(
      "Inspecting product PRD-4K7M",
    );
    // In responsive mode, PreviewSheet stays dormant (no dialog sheet opens).
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(ops.navigateToDetail).not.toHaveBeenCalled();

    // Closing keeps the current row selected for toolbar reopen.
    act(() => {
      screen.getByRole("button", { name: "Close preview" }).click();
    });
    expect(screen.getByTestId("floating-host")).toBeEmptyDOMElement();
    expect(screen.getByTestId("selected-id")).toHaveTextContent("PRD-4K7M");
  });

  it("navigates on narrow mobile screens when mobileBehavior is navigate, and opens floating sheet when mobileBehavior is sheet", () => {
    const port = createPresentationPort("mobile");
    const ops = createOperations();
    const { rerender } = render(
      <PreviewHarness
        mountSheet={false}
        options={{
          responsiveInspector: true,
          mobileBehavior: "navigate",
          presentationPort: port,
          browserOperations: ops,
          renderInspector: ({ preview }) => <div>Panel {preview.id}</div>,
        }}
      />,
      { wrapper: wrap },
    );

    act(() => {
      screen.getByRole("button", { name: "Inspect row" }).click();
    });
    expect(ops.navigateToDetail).toHaveBeenCalledWith(
      "product",
      "PRD-4K7M",
      "Synthetic kettle",
    );
    expect(screen.getByTestId("floating-host")).toBeEmptyDOMElement();

    rerender(
      <PreviewHarness
        mountSheet={false}
        options={{
          responsiveInspector: true,
          mobileBehavior: "sheet",
          presentationPort: port,
          browserOperations: ops,
          renderInspector: ({ preview }) => <div>Panel {preview.id}</div>,
        }}
      />,
    );
    act(() => {
      screen.getByRole("button", { name: "Inspect row" }).click();
    });
    expect(screen.getByTestId("floating-host")).toHaveTextContent(
      "Panel PRD-4K7M",
    );
  });

  it("preserves Search's PreviewSheet when responsiveInspector is false", () => {
    const port = createPresentationPort("float");
    const ops = createOperations();
    render(
      <PreviewHarness
        options={{
          responsiveInspector: false,
          presentationPort: port,
          browserOperations: ops,
          renderInspector: ({ preview }) => (
            <div>Search preview {preview.id}</div>
          ),
        }}
      />,
      { wrapper: wrap },
    );

    act(() => {
      screen.getByRole("button", { name: "Click row" }).click();
    });
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Search preview PRD-4K7M",
    );
    expect(screen.getByTestId("floating-host")).toBeEmptyDOMElement();
  });

  it("prefetches after hover intent delay and cancels on hover end", () => {
    vi.useFakeTimers();
    const port = createPresentationPort("float");
    const ops = createOperations();
    render(
      <PreviewHarness
        mountSheet={false}
        options={{
          responsiveInspector: true,
          presentationPort: port,
          browserOperations: ops,
          renderInspector: ({ preview }) => <div>{preview.id}</div>,
        }}
      />,
      { wrapper: wrap },
    );

    const hoverBtn = screen.getByRole("button", { name: "Hover row" });
    act(() => {
      hoverBtn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(ops.prefetchDetail).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(ops.prefetchDetail).toHaveBeenCalledWith("product", "PRD-9M2K");

    act(() => {
      hoverBtn.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(ops.cancelPrefetch).toHaveBeenCalledTimes(1);
  });

  it("guards dirty docked edits across row switch, close, toggle, setPreview, field explanation and open dossier", () => {
    const harness = createEditorBrowserTestHarness();
    const port = createPresentationPort("float");
    const ops = createOperations();

    function GuardedEditorInspector({
      id,
      onClose,
    }: {
      id: string;
      onClose: () => void;
    }) {
      const host = useDockedEditorHost();
      const [dirty, setDirty] = useState(false);
      const [pendingDiscard, setPendingDiscard] = useState<(() => void) | null>(
        null,
      );
      useEffect(() => {
        if (!host) return;
        return host.registerGuard((onDiscard) => {
          if (!dirty) return true;
          setPendingDiscard(() => onDiscard);
          return false;
        });
      }, [host, dirty]);
      return (
        <div>
          <span data-testid="inspected-record">{id}</span>
          <span data-testid="dirty-state">{String(dirty)}</span>
          <button type="button" onClick={() => setDirty(true)}>
            Make dirty
          </button>
          <button type="button" onClick={onClose}>
            Inspector X
          </button>
          {pendingDiscard ? (
            <div role="alertdialog" aria-label="Discard unsaved edits?">
              <button type="button" onClick={() => setPendingDiscard(null)}>
                Keep editing
              </button>
              <button
                type="button"
                onClick={() => {
                  const next = pendingDiscard;
                  setPendingDiscard(null);
                  setDirty(false);
                  next();
                }}
              >
                Discard edits
              </button>
            </div>
          ) : null}
        </div>
      );
    }

    function GuardedPreviewHarness() {
      const rows = [
        { id: "PRD-1AAA", original: { id: "PRD-1AAA", name: "First" } },
        { id: "PRD-2BBB", original: { id: "PRD-2BBB", name: "Second" } },
      ];
      const preview = useEntityPreview("product", {
        responsiveInspector: true,
        presentationPort: port,
        browserOperations: ops,
        renderInspector: ({ preview: active, onClose }) => (
          <GuardedEditorInspector
            key={active.id}
            id={active.id}
            onClose={onClose}
          />
        ),
      });
      const fieldInspector = useListFieldInspector({
        rows: () => rows,
        onOpen: preview.closePreviewFor,
        steps: false,
      });
      const overlaid = fieldInspector.over({
        title: preview.preview?.name ?? "Inspector",
        onClose: preview.closePreview,
        content: preview.floatingInspector,
        currentRowId: preview.preview?.rowKey ?? preview.preview?.id,
      });
      return (
        <div>
          <button
            type="button"
            onClick={() =>
              preview.onRowClick({
                id: "PRD-1AAA",
                original: { id: "PRD-1AAA", name: "First" },
              })
            }
          >
            Row A
          </button>
          <button
            type="button"
            onClick={() =>
              preview.onRowClick({
                id: "PRD-2BBB",
                original: { id: "PRD-2BBB", name: "Second" },
              })
            }
          >
            Row B
          </button>
          <button
            type="button"
            onClick={(event) =>
              fieldInspector.host.open(
                {
                  entity: "product",
                  id: "PRD-2BBB",
                  field: "cost",
                  label: "Cost",
                  surface: "list",
                },
                event.currentTarget,
              )
            }
          >
            Explain cell
          </button>
          <button type="button" onClick={() => preview.setPreview(null)}>
            Clear preview
          </button>
          <button type="button" onClick={overlaid.inspector.onClose}>
            Close overlaid
          </button>
          {preview.inspectorToggle}
          <div data-testid="overlaid-title">{overlaid.inspector.title}</div>
          <div data-testid="floating-host">{overlaid.inspector.content}</div>
        </div>
      );
    }

    try {
      render(<GuardedPreviewHarness />, { wrapper: harness.wrapper });

      fireEvent.click(screen.getByRole("button", { name: "Row A" }));
      expect(screen.getByTestId("inspected-record")).toHaveTextContent(
        "PRD-1AAA",
      );
      fireEvent.click(screen.getByRole("button", { name: "Make dirty" }));

      // Clicking another row holds the switch until discard is confirmed.
      fireEvent.click(screen.getByRole("button", { name: "Row B" }));
      expect(screen.getByRole("alertdialog")).toBeInTheDocument();
      expect(screen.getByTestId("inspected-record")).toHaveTextContent(
        "PRD-1AAA",
      );
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(screen.getByTestId("dirty-state")).toHaveTextContent("true");

      // Clicking inspector X holds close until confirmed.
      fireEvent.click(screen.getByRole("button", { name: "Inspector X" }));
      expect(screen.getByRole("alertdialog")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));

      // Clicking toolbar toggle holds close until confirmed.
      fireEvent.click(screen.getByRole("button", { name: "Close inspector" }));
      expect(screen.getByRole("alertdialog")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));

      // Direct setPreview(null) also guards dirty drafts.
      fireEvent.click(screen.getByRole("button", { name: "Clear preview" }));
      expect(screen.getByRole("alertdialog")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));

      // Opening a field explanation from a list cell must wait for discard confirmation
      // instead of unmounting the dirty docked editor and its prompt.
      fireEvent.click(screen.getByRole("button", { name: "Explain cell" }));
      expect(screen.getByRole("alertdialog")).toBeInTheDocument();
      expect(screen.getByTestId("inspected-record")).toHaveTextContent(
        "PRD-1AAA",
      );
      expect(screen.getByTestId("overlaid-title")).toHaveTextContent("First");
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(screen.getByTestId("inspected-record")).toHaveTextContent(
        "PRD-1AAA",
      );
      expect(screen.getByTestId("dirty-state")).toHaveTextContent("true");

      // Confirming discard on field explanation opens the field panel and closes the
      // record preview so closing the field panel does not resurrect the editor.
      fireEvent.click(screen.getByRole("button", { name: "Explain cell" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));
      expect(screen.queryByTestId("inspected-record")).toBeNull();
      expect(screen.getByTestId("overlaid-title")).toHaveTextContent(
        "Cost · Second",
      );
      fireEvent.click(screen.getByRole("button", { name: "Close overlaid" }));
      expect(screen.getByTestId("floating-host")).toBeEmptyDOMElement();

      // Reopen Row A, dirty it again, and confirm row switch discards cleanly.
      fireEvent.click(screen.getByRole("button", { name: "Row A" }));
      fireEvent.click(screen.getByRole("button", { name: "Make dirty" }));
      fireEvent.click(screen.getByRole("button", { name: "Row B" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));
      expect(screen.getByTestId("inspected-record")).toHaveTextContent(
        "PRD-2BBB",
      );
      expect(screen.getByTestId("dirty-state")).toHaveTextContent("false");
    } finally {
      harness.dispose();
    }
  });

  it(
    "docks default desktop continuum lists into the modeless floating inspector on Edit record and guards row replacement while dirty",
    { timeout: 15_000 },
    async () => {
      const harness = createEditorBrowserTestHarness();
      const vendorA = mock(vendorDetailOut, {
        seed: 31,
        overrides: { id: "VEN-4K7M", name: "First supplier" },
      });
      const vendorB = mock(vendorDetailOut, {
        seed: 32,
        overrides: { id: "VEN-7M4K", name: "Second supplier" },
      });
      harness.queryClient.setQueryData(
        entityDetailFor("vendor").queryOptions(vendorA.id).queryKey,
        vendorA,
      );
      harness.queryClient.setQueryData(
        entityDetailFor("vendor").queryOptions(vendorB.id).queryKey,
        vendorB,
      );
      const restoreDispatch = overrideOperationDispatch(async (operation) => {
        if (operation === "entity.detail") return { ok: true, data: vendorA };
        if (operation === "entity.list") {
          return {
            ok: true,
            data: {
              items: [],
              meta: {
                pageIndex: 0,
                pageSize: 50,
                totalCount: 0,
                hasNextPage: false,
              },
            },
          };
        }
        if (operation === "entityReport.getMany") {
          return { ok: true, data: { reports: [] } };
        }
        return { ok: true, data: { nodes: [], branches: [], items: [] } };
      });
      const port = createPresentationPort("float");
      const ops = createOperations();

      function ContinuumListHarness() {
        const preview = useEntityPreview("vendor", {
          responsiveInspector: true,
          continuum: true,
          presentationPort: port,
          browserOperations: ops,
        });
        return (
          <div>
            <ul aria-label="Vendor list">
              <li>
                <button
                  type="button"
                  onClick={() =>
                    preview.onRowOpen?.({
                      id: vendorA.id,
                      original: { id: vendorA.id, name: vendorA.name },
                    })
                  }
                >
                  Open First supplier
                </button>
              </li>
              <li>
                <button
                  type="button"
                  onClick={() =>
                    preview.onRowClick({
                      id: vendorB.id,
                      original: { id: vendorB.id, name: vendorB.name },
                    })
                  }
                >
                  Select Second supplier
                </button>
              </li>
            </ul>
            <div data-testid="floating-host">{preview.floatingInspector}</div>
            <div data-testid="overlay-host">{preview.rowOverlay}</div>
          </div>
        );
      }

      try {
        await act(async () => {
          render(<ContinuumListHarness />, { wrapper: harness.wrapper });
        });

        await act(async () => {
          fireEvent.click(
            screen.getByRole("button", { name: "Open First supplier" }),
          );
        });

        // Level 2 starts in NestedSheet; floatingInspector is empty before editing.
        expect(screen.getByTestId("floating-host")).toBeEmptyDOMElement();
        const editBtn = await screen.findByRole(
          "button",
          { name: "Edit record" },
          { timeout: 10_000 },
        );

        // Clicking Edit record moves the inspector into floatingInspector (modeless,
        // no NestedSheet backdrop) and mounts the docked editor directly.
        await act(async () => {
          fireEvent.click(editBtn);
        });

        const name = await screen.findByRole(
          "textbox",
          { name: "Name" },
          { timeout: 10_000 },
        );
        expect(screen.getByTestId("floating-host")).toContainElement(name);
        expect(document.querySelector("[data-nested-sheet]")).toBeNull();
        // List stays live and interactive beside the docked editor.
        expect(
          screen.getByRole("button", { name: "Select Second supplier" }),
        ).toBeVisible();

        // Dirtying the docked editor protects against clicking another list row.
        fireEvent.change(name, { target: { value: "Unsaved supplier" } });
        fireEvent.click(
          screen.getByRole("button", { name: "Select Second supplier" }),
        );
        expect(await screen.findByText("Discard unsaved edits?")).toBeVisible();
        expect(name).toHaveValue("Unsaved supplier");

        fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
        await waitFor(() =>
          expect(screen.queryByText("Discard unsaved edits?")).toBeNull(),
        );
        expect(name).toHaveValue("Unsaved supplier");

        // Confirming discard switches the docked inspector to Second supplier.
        fireEvent.click(
          screen.getByRole("button", { name: "Select Second supplier" }),
        );
        fireEvent.click(
          await screen.findByRole("button", { name: "Discard edits" }),
        );
        expect(
          await screen.findByRole("heading", { name: "Second supplier" }),
        ).toBeVisible();
      } finally {
        restoreDispatch();
        harness.dispose();
      }
    },
  );
});
