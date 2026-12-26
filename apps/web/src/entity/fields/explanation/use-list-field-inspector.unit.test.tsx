import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  attachFoldedGroupMeta,
  foldedGroupRowKey,
} from "~/entity/hooks/use-server-tree-children";

import { useListFieldInspector } from "./use-list-field-inspector";

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient();
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe("useListFieldInspector with folded product groups", () => {
  it("binds to the opened member row instead of the folded header when both share a Product id", () => {
    const productId = "PRD-OL16";
    const headerOriginal = attachFoldedGroupMeta(
      { id: productId, name: "Bramble Olive Oil 16 oz" },
      {
        leaderId: productId,
        count: 3,
        kind: "sizes",
        name: "Bramble Olive Oil 16 oz",
        brandName: "Bramble & Co",
        categoryLabel: "Pantry",
        imageUrl: null,
      },
    );
    const memberOriginal = { id: productId, name: "Bramble Olive Oil 16 oz" };
    const rows = [
      { id: foldedGroupRowKey(productId), original: headerOriginal },
      { id: productId, original: memberOriginal },
    ];

    const { result } = renderHook(
      () =>
        useListFieldInspector({
          rows: () => rows,
          onOpen: vi.fn((proceed) => proceed()),
          steps: false,
        }),
      { wrapper },
    );

    const preview = {
      title: "Product",
      onClose: vi.fn(),
      content: null,
      currentRowId: undefined,
    };

    const table = document.createElement("table");
    const tr = document.createElement("tr");
    tr.dataset.rowId = productId;
    const td = document.createElement("td");
    td.dataset.columnId = "cost";
    const button = document.createElement("button");
    td.append(button);
    tr.append(td);
    table.append(tr);
    document.body.append(table);

    try {
      act(() => {
        result.current.host.open(
          {
            entity: "product",
            id: productId,
            field: "cost",
            label: "Cost",
            surface: "list",
          },
          button,
        );
      });
      expect(result.current.over(preview).currentRowId).toBe(productId);
      expect(result.current.over(preview).currentRowId).not.toBe(
        foldedGroupRowKey(productId),
      );

      // Also verify fallback when opener is detached from a [data-row-id] row
      const detached = document.createElement("button");
      act(() => {
        result.current.host.open(
          {
            entity: "product",
            id: productId,
            field: "cost",
            label: "Cost",
            surface: "list",
          },
          detached,
        );
      });
      expect(result.current.over(preview).currentRowId).toBe(productId);
    } finally {
      table.remove();
    }
  });

  it("defers replacing the record preview until a guarded onOpen invokes proceed", () => {
    const productId = "PRD-OL16";
    const rows = [
      { id: productId, original: { id: productId, name: "Olive Oil" } },
    ];
    let pendingProceed: (() => void) | null = null;
    const onOpen = vi.fn((proceed: () => void) => {
      pendingProceed = proceed;
    });

    const { result } = renderHook(
      () =>
        useListFieldInspector({
          rows: () => rows,
          onOpen,
          steps: false,
        }),
      { wrapper },
    );

    const dirtyEditorContent = <div>Dirty docked editor</div>;
    const preview = {
      title: "Product",
      onClose: vi.fn(),
      content: dirtyEditorContent,
      currentRowId: "PRD-DIRTY",
    };

    const opener = document.createElement("button");
    act(() => {
      result.current.host.open(
        {
          entity: "product",
          id: productId,
          field: "cost",
          label: "Cost",
          surface: "list",
        },
        opener,
      );
    });

    // Until the guard confirms discard, the existing preview content stays mounted.
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(result.current.over(preview).inspector.content).toBe(
      dirtyEditorContent,
    );
    expect(result.current.over(preview).currentRowId).toBe("PRD-DIRTY");

    // Confirming discard runs proceed and switches the inspector to the field panel.
    act(() => {
      pendingProceed?.();
    });
    expect(result.current.over(preview).inspector.content).not.toBe(
      dirtyEditorContent,
    );
    expect(result.current.over(preview).currentRowId).toBe(productId);
  });
});
