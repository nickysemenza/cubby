import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { EntityEditResult } from "~/entity/editing/types";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { resolveEntityActionHandles } from "../actions/entity-action-runtime";
import type { DeletableConfig } from "./use-deletable-config";
import { useOptimisticDelete } from "./use-optimistic-delete";

interface TestRow {
  id: string;
  name: string | null;
}

const deletedProduct = (id: string) =>
  ({
    ok: true,
    entity: "product",
    id,
    changed: true,
  }) satisfies EntityEditResult<"product">;

const refusedProduct = {
  ok: false,
  issues: [{ message: "Delete refused", source: "server" }],
} satisfies EntityEditResult<"product">;

function registeredDeletable(): DeletableConfig {
  return {
    mutationOptions: () => ({
      mutationFn: async ({ ids }) => ({ deleted: ids.length }),
    }),
    entityLabel: "Product",
    entity: "product",
  };
}

function imageDeletable(requests: string[][]): DeletableConfig {
  return {
    mutationOptions: () => ({
      mutationFn: async ({ ids }) => {
        requests.push([...ids]);
        return { deleted: ids.length };
      },
    }),
    entityLabel: "Image",
    entity: "image",
  };
}

function createDeferredCommandPort() {
  const requests: string[][] = [];
  let resolvePending:
    | ((result: EntityEditResult<"product">) => void)
    | undefined;
  return {
    requests,
    commandPort: {
      remove: (ids: readonly string[]) => {
        requests.push([...ids]);
        return new Promise<EntityEditResult<"product">>((resolve) => {
          resolvePending = resolve;
        });
      },
    },
    resolve(result: EntityEditResult<"product">) {
      if (!resolvePending) throw new Error("Delete command has not started.");
      resolvePending(result);
    },
  };
}

/** A `connections` transport that reports one blocking incoming group per id. */
function blockingConnections(requestedIds: string[]) {
  return entityGraph.connections.withTransport(async ({ input }) => {
    requestedIds.push(input.id);
    return {
      id: input.id,
      kind: "product",
      groups: [
        {
          direction: "incoming",
          edgeKey: "Expense.productId",
          label: "Expenses",
          role: "reference",
          otherKind: "expense",
          count: 3,
          items: [],
          disposition: {
            code: "block-live-expenses",
            effect: "block",
            description: "Unlink the expenses first.",
          },
        },
      ],
    };
  });
}

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

function QueryHarness({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={harness.queryClient}>
      {children}
    </QueryClientProvider>
  );
}

describe("useOptimisticDelete", () => {
  it("retains paginated rows until a delete is accepted and preserves them on refusal", async () => {
    const command = createDeferredCommandPort();
    const key = [["product"], { page: "all" }] as const;
    const original = {
      pages: [
        {
          items: [
            { id: "PRD-2222", name: "Apples" },
            { id: "PRD-3333", name: "Bananas" },
          ],
          count: 2,
          meta: { totalCount: 2, cursor: "next" },
        },
      ],
      pageParams: [0],
    };
    harness.queryClient.setQueryDefaults(key, {
      meta: { cacheTags: [["product"]] },
    });
    harness.queryClient.setQueryData(key, original);
    const hook = renderHook(
      () =>
        useOptimisticDelete<TestRow>({
          deletable: registeredDeletable(),
          commandPort: command.commandPort,
        }),
      { wrapper: QueryHarness },
    );

    act(() => {
      hook.result.current.requestDelete({ id: "PRD-2222", name: "Apples" });
    });
    render(<>{hook.result.current.deleteDialog}</>, { wrapper: QueryHarness });
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    expect(harness.queryClient.getQueryData(key)).toEqual(original);

    await waitFor(() => expect(command.requests).toHaveLength(1));
    command.resolve(refusedProduct);
    await waitFor(() =>
      expect(
        harness.queryClient
          .getMutationCache()
          .getAll()
          .map(({ state }) => state.error?.message),
      ).toContain("Delete refused"),
    );
    expect(harness.queryClient.getQueryData(key)).toEqual(original);
  });

  it("opens one real confirmation dialog for every selected row and preserves selection on cancel", async () => {
    const command = createDeferredCommandPort();
    const rows = [
      { id: "PRD-2222", name: "Apples" },
      { id: "PRD-3333", name: "Bananas" },
    ];
    const hook = renderHook(
      () => {
        const del = useOptimisticDelete<TestRow>({
          deletable: registeredDeletable(),
          commandPort: command.commandPort,
        });
        const bound =
          del.deleteActionDefinition &&
          resolveEntityActionHandles(del.deleteActionDefinition, "product");
        return { ...del, runBulkDelete: bound?.run };
      },
      { wrapper: QueryHarness },
    );
    const runBulkDelete = hook.result.current.runBulkDelete;
    if (!runBulkDelete) throw new Error("Expected delete action definition");

    let outcome: Promise<{ success: boolean }> | undefined;
    act(() => {
      outcome = Promise.resolve(runBulkDelete(rows)) as Promise<{
        success: boolean;
      }>;
    });
    if (!outcome) throw new Error("Expected bulk delete outcome.");
    render(<>{hook.result.current.deleteDialog}</>, { wrapper: QueryHarness });

    expect(await screen.findByText("Apples")).toBeVisible();
    expect(screen.getByText("Bananas")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await expect(outcome).resolves.toEqual({ success: false });
    expect(command.requests).toEqual([]);
  });

  it("settles a successful registered bulk delete only after the command finishes", async () => {
    const command = createDeferredCommandPort();
    const rows = [
      { id: "PRD-2222", name: "Apples" },
      { id: "PRD-3333", name: "Bananas" },
    ];
    const hook = renderHook(
      () => {
        const del = useOptimisticDelete<TestRow>({
          deletable: registeredDeletable(),
          commandPort: command.commandPort,
        });
        const bound =
          del.deleteActionDefinition &&
          resolveEntityActionHandles(del.deleteActionDefinition, "product");
        return { ...del, runBulkDelete: bound?.run };
      },
      { wrapper: QueryHarness },
    );
    const runBulkDelete = hook.result.current.runBulkDelete;
    if (!runBulkDelete) throw new Error("Expected delete action definition");

    let outcome: Promise<{ success: boolean }> | undefined;
    act(() => {
      outcome = Promise.resolve(runBulkDelete(rows)) as Promise<{
        success: boolean;
      }>;
    });
    if (!outcome) throw new Error("Expected bulk delete outcome.");
    render(<>{hook.result.current.deleteDialog}</>, { wrapper: QueryHarness });
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(command.requests).toEqual([["PRD-2222", "PRD-3333"]]),
    );
    command.resolve(deletedProduct("PRD-2222"));

    await expect(outcome).resolves.toEqual({ success: true });
  });

  it("uses the legacy image mutation path without routing through entity commands", async () => {
    const command = createDeferredCommandPort();
    const imageRequests: string[][] = [];
    const hook = renderHook(
      () =>
        useOptimisticDelete<TestRow>({
          deletable: imageDeletable(imageRequests),
          commandPort: command.commandPort,
        }),
      { wrapper: QueryHarness },
    );

    act(() => {
      hook.result.current.requestDelete({ id: "IMG-2222", name: "Receipt" });
    });
    render(<>{hook.result.current.deleteDialog}</>, { wrapper: QueryHarness });
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

    await waitFor(() => expect(imageRequests).toEqual([["IMG-2222"]]));
    expect(command.requests).toEqual([]);
  });

  it("previews connection impact for a single-row delete without blocking confirm", async () => {
    const command = createDeferredCommandPort();
    const previewed: string[] = [];
    const hook = renderHook(
      () =>
        useOptimisticDelete<TestRow>({
          deletable: registeredDeletable(),
          commandPort: command.commandPort,
          impactPreviewOperations: {
            connections: blockingConnections(previewed),
          },
        }),
      { wrapper: QueryHarness },
    );

    act(() => {
      hook.result.current.requestDelete({ id: "PRD-2222", name: "Apples" });
    });
    render(<>{hook.result.current.deleteDialog}</>, { wrapper: QueryHarness });

    expect(await screen.findByText("Blocks the delete")).toBeVisible();
    expect(screen.getByText("Unlink the expenses first.")).toBeVisible();
    expect(previewed).toEqual(["PRD-2222"]);
    // Advisory only: the mutation's own refusal stays the authority.
    expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
  });

  it("previews connection impact for each selected row in a bulk delete", async () => {
    const command = createDeferredCommandPort();
    const previewed: string[] = [];
    const rows = [
      { id: "PRD-2222", name: "Apples" },
      { id: "PRD-3333", name: "Bananas" },
    ];
    const hook = renderHook(
      () => {
        const del = useOptimisticDelete<TestRow>({
          deletable: registeredDeletable(),
          commandPort: command.commandPort,
          impactPreviewOperations: {
            connections: blockingConnections(previewed),
          },
        });
        const bound =
          del.deleteActionDefinition &&
          resolveEntityActionHandles(del.deleteActionDefinition, "product");
        return { ...del, runBulkDelete: bound?.run };
      },
      { wrapper: QueryHarness },
    );
    const runBulkDelete = hook.result.current.runBulkDelete;
    if (!runBulkDelete) throw new Error("Expected delete action definition");

    act(() => {
      void runBulkDelete(rows);
    });
    render(<>{hook.result.current.deleteDialog}</>, { wrapper: QueryHarness });

    await waitFor(() =>
      expect(screen.getAllByText("Blocks the delete")).toHaveLength(2),
    );
    expect([...previewed].sort()).toEqual(["PRD-2222", "PRD-3333"]);
  });
});
