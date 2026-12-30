import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { createEditorTestQueryClient } from "#web/tests/editor-metadata.fixtures.ts";

import { GraphPageView } from "./graph-page";

it("shows exactly one starting-record picker whether or not a root is selected", () => {
  const queryClient = createEditorTestQueryClient();
  const navigate = vi.fn().mockResolvedValue(undefined);
  const sharedSlots = {
    navigate,
    renderRootLink: () => <span>Selected record</span>,
    renderConnectionContext: () => null,
    renderExplorer: () => <div aria-label="Shared graph explorer" />,
  };

  const { rerender } = render(
    <QueryClientProvider client={queryClient}>
      <GraphPageView search={{}} {...sharedSlots} />
    </QueryClientProvider>,
  );
  expect(screen.getAllByRole("combobox")).toHaveLength(1);
  expect(screen.getByPlaceholderText(/Find a starting record/)).toBeVisible();
  expect(screen.queryByLabelText("Shared graph explorer")).toBeNull();

  rerender(
    <QueryClientProvider client={queryClient}>
      <GraphPageView
        search={{ source: "product", id: "PRD-4K7M" }}
        {...sharedSlots}
      />
    </QueryClientProvider>,
  );
  expect(screen.getAllByRole("combobox")).toHaveLength(1);
  expect(screen.getByPlaceholderText(/Switch starting record/)).toBeVisible();
  expect(screen.getByLabelText("Shared graph explorer")).toBeVisible();
});
