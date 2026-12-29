import {
  LIST_BATCH_COMMAND_LIMIT,
  type ListBatch,
} from "@cubby/schemas/pagination";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";

import { useBatchCommands } from "~/entity/table/batch-command";

import { useServerTreeChildren } from "./use-server-tree-children";

function startBatchCommand(hasNextPage: boolean) {
  const members = Array.from(
    { length: LIST_BATCH_COMMAND_LIMIT },
    (_, index) => ({
      id: `synthetic-member-${index}`,
    }),
  );
  const batch: ListBatch = {
    parentId: null,
    value: "synthetic-batch",
    count: LIST_BATCH_COMMAND_LIMIT,
    phases: { active: LIST_BATCH_COMMAND_LIMIT },
    states: {},
    latestActivity: null,
  };
  const run = vi.fn(async (_rows: readonly (typeof members)[number][]) => ({
    success: true,
  }));
  const queryClient = new QueryClient();
  const { result } = renderHook(
    () => {
      const { readBatchMembers } = useServerTreeChildren({
        enabled: true,
        scope: "synthetic",
        planFor: (_nesting, pageIndex, narrow) => ({
          queryKey: ["members", pageIndex],
          execute: async (_signal, consistency) => {
            expect(consistency).toBe("strong");
            expect(narrow?.pageSize).toBe(LIST_BATCH_COMMAND_LIMIT);
            return {
              items: members,
              meta: { hasNextPage, pageIndex, pageSize: members.length },
            };
          },
        }),
      });
      return useBatchCommands(
        [
          {
            id: "retry",
            verb: "retry",
            availability: () => ({ status: "available" }),
            run,
          },
        ],
        readBatchMembers,
      );
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    },
  );
  const command = result.current?.[0];
  if (!command) throw new Error("Expected batch command");
  return {
    action: command.run(batch, new AbortController().signal),
    members,
    run,
  };
}

it("rejects a batch with another page before dispatch", async () => {
  const { action, run } = startBatchCommand(true);
  await expect(action).rejects.toThrow("Open the batch");
  expect(run).not.toHaveBeenCalled();
});

it("dispatches each member when the complete batch fits on one page", async () => {
  const { action, members, run } = startBatchCommand(false);
  await expect(action).resolves.toMatchObject({
    done: members.length,
    total: members.length,
  });
  expect(run.mock.calls.map(([rows]) => rows)).toEqual(
    members.map((member) => [member]),
  );
});
