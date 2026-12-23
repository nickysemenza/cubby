import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it } from "vite-plus/test";

import type { ListQueryPlan } from "../table/use-paginated-table-core";
import {
  foldedGroupRowKey,
  useServerTreeChildren,
} from "./use-server-tree-children";

type Row = { id: string };

it("forgets a deleted member, but keeps a collapsed group's members", async () => {
  let members = ["a", "b"];
  const plan = (key: string): ListQueryPlan<Row> => ({
    queryKey: ["members", key],
    meta: undefined,
    execute: async () => ({
      items: members.map((id) => ({ id })),
      meta: {
        pageIndex: 0,
        pageSize: 100,
        totalCount: members.length,
        hasNextPage: false,
      },
    }),
  });
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(
    () =>
      useServerTreeChildren<Row>({
        enabled: false,
        foldMembers: true,
        scope: "all",
        planFor: () => plan("children"),
        memberPlanFor: plan,
      }),
    { wrapper },
  );
  const known = () => [...(result.current.loadedIdsByLeader.get("a") ?? [])];

  act(() =>
    result.current.onExpandedChange({ [foldedGroupRowKey("a")]: true }),
  );
  await waitFor(() => expect(known()).toEqual(["a", "b"]));

  members = ["a"];
  await act(() => client.refetchQueries());
  await waitFor(() => expect(known()).toEqual(["a"]));

  act(() => result.current.onExpandedChange({}));
  expect(known()).toEqual(["a"]);
});
