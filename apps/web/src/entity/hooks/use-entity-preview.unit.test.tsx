import type { Entity } from "@cubby/schemas/entity";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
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
import { useListFieldInspector } from "~/entity/fields/explanation/use-list-field-inspector";

import {
  useEntityPreview,
  type EntityPreviewBrowserOperations,
  type UseEntityPreviewOptions,
} from "./use-entity-preview";

installFeatures();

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

  it("guards dirty docked edits across row switch, close, toggle and field explanation", () => {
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
});
