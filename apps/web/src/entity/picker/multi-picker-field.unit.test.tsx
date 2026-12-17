import { testShortcode } from "@cubby/schemas/testing";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen } from "@testing-library/react";
import { useForm, useWatch } from "react-hook-form";
import { describe, expect, it, vi } from "vite-plus/test";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import { entityDetailFor } from "~/entity/entity-detail";
import { PickerField } from "~/entity/forms/picker-field";
import type { EntitySearchScope } from "~/entity/picker/entity-search-hooks";
import type { SearchProviderProps } from "~/entity/picker/with-search-hook";

const drainage = testShortcode("project", "PRJ-2ABC");
const drainageRecord = testShortcode("project", "PRJ-5ABC");
const boards = testShortcode("project", "PRJ-3ABC");
const delivery = testShortcode("project", "PRJ-4ABC");

describe("linked record member rows", () => {
  it("hydrates outside the scope, preserves ids and row order on Undo, and adds from the paged roster", async () => {
    const client = await metadataQueryClient();
    client.setQueryData<unknown>(
      entityDetailFor("project").queryOptions(drainage).queryKey,
      { id: drainageRecord, name: "Check drainage" },
    );
    const loadMore = vi.fn();
    const scope = { parentProjectId: "PRJ-6ABC" } satisfies EntitySearchScope;
    function ProjectSearch({
      children,
      scope: received,
    }: SearchProviderProps<string>) {
      expect(received).toBe(scope);
      return children({
        items: [
          {
            id: boards,
            name: "Order pine boards",
            thumb: { imageUrl: null, fallback: null },
          },
          {
            id: delivery,
            name: "Confirm delivery",
            thumb: { imageUrl: null, fallback: null },
          },
        ],
        onSearchChange: vi.fn(),
        isLoading: false,
        onOpenChange: vi.fn(),
        hasNextPage: true,
        onLoadMore: loadMore,
      });
    }

    function Editor() {
      const form = useForm({
        defaultValues: { blockedByIds: [drainage, boards] as string[] },
      });
      const ids = useWatch({ control: form.control, name: "blockedByIds" });
      return (
        <form>
          <PickerField
            store="ids"
            entity="project"
            form={form}
            name="blockedByIds"
            label="Blocked by"
            SearchProvider={ProjectSearch}
            scope={scope}
          />
          <output data-testid="draft">{JSON.stringify(ids)}</output>
          <button
            type="button"
            onClick={() =>
              form.setError(
                "blockedByIds",
                { message: "Review linked projects" },
                { shouldFocus: true },
              )
            }
          >
            Validate
          </button>
          <button type="button" onClick={() => form.reset()}>
            Reset
          </button>
        </form>
      );
    }

    const router = createRouter({
      history: createMemoryHistory(),
      routeTree: createRootRoute({ component: Editor }),
    });
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    const link = await screen.findByRole("link", { name: /Check drainage/ });
    expect(link).toHaveAttribute("href", `/projects/${drainageRecord}`);
    const remove = screen.getByRole("button", {
      name: "Remove Check drainage",
    });
    remove.focus();
    fireEvent.click(remove);
    const undo = screen.getByRole("button", { name: "Undo Check drainage" });
    expect(undo).toHaveFocus();
    expect(screen.getByTestId("draft")).toHaveTextContent(
      JSON.stringify([boards]),
    );
    fireEvent.click(undo);
    expect(screen.getByTestId("draft")).toHaveTextContent(
      JSON.stringify([drainage, boards]),
    );
    expect(screen.getAllByRole("listitem")[0]).toContainElement(link);

    const input = screen.getByRole("combobox", { name: "Blocked by" });
    fireEvent.click(screen.getByRole("button", { name: "Validate" }));
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription("Review linked projects");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(
      screen.queryByRole("option", { name: /Order pine boards/ }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(loadMore).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("option", { name: /Confirm delivery/ }));
    expect(screen.getByTestId("draft")).toHaveTextContent(
      JSON.stringify([drainage, boards, delivery]),
    );
    expect(
      screen.getByRole("link", { name: /Confirm delivery/ }),
    ).toHaveAttribute("href", `/projects/${delivery}`);

    fireEvent.click(
      screen.getByRole("button", { name: "Remove Check drainage" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(
      screen.queryByRole("button", { name: /Undo/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("draft")).toHaveTextContent(
      JSON.stringify([drainage, boards]),
    );
    client.clear();
  });
});
