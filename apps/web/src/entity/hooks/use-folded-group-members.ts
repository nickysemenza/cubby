import type { ListGroupFold } from "@cubby/schemas/pagination";
import { useQueries, type QueryFunctionContext } from "@tanstack/react-query";
import type { ExpandedState, OnChangeFn, RowData } from "@tanstack/react-table";
import { useCallback, useMemo, useState } from "react";
import { z } from "zod";

import type {
  ListQueryPlan,
  ListQueryResponse,
} from "../table/use-paginated-table-core";
import type { ServerTreeChildStatus } from "./use-server-tree-children";

export type FoldedGroupMeta = NonNullable<ListGroupFold> & {
  leaderId: string;
  name: string;
  brandName?: string | null;
  categoryLabel?: string | null;
  imageUrl?: string | null;
};

const foldedRows = new WeakMap<object, FoldedGroupMeta>();

export const attachFoldedGroupMeta = <T extends object>(
  row: T,
  meta: FoldedGroupMeta,
): T => {
  foldedRows.set(row, meta);
  return row;
};

export const foldedGroupRowOf = (row: RowData): FoldedGroupMeta | undefined =>
  typeof row === "object" && row !== null ? foldedRows.get(row) : undefined;

const FOLDED_ROW_KEY_PREFIX = "group:";

export const foldedGroupRowKey = (leaderId: string): string =>
  `${FOLDED_ROW_KEY_PREFIX}${leaderId}`;

const foldedLeaderIdFromRowKey = (rowKey: string): string | null =>
  rowKey.startsWith(FOLDED_ROW_KEY_PREFIX)
    ? rowKey.slice(FOLDED_ROW_KEY_PREFIX.length)
    : null;

const groupFoldFieldSchema = z.object({
  groupFold: z
    .object({
      count: z.number().int().min(2),
      kind: z.enum(["sizes", "versions"]),
    })
    .optional(),
});

export const rowGroupFoldOf = (
  row: unknown,
): NonNullable<ListGroupFold> | undefined =>
  groupFoldFieldSchema.safeParse(row).data?.groupFold;

export type LoadedFoldedMembers<TData> = {
  items: TData[];
  status?: ServerTreeChildStatus;
};

const NO_EXPANDED: Readonly<Record<string, boolean>> = {};
const NO_PAGES: Readonly<Record<string, number>> = {};

type MemberQueryResult<TData> = {
  data?: ListQueryResponse<TData>;
  error: Error | null;
  isPending: boolean;
  refetch: () => Promise<object>;
};

/**
 * Lazy member loader for folded product-group rows in the web Products list.
 * Each expanded `group:<leaderId>` key queries `entity.list` with the active
 * filters, sort, and `foldGroupLeaderId`. Expansion resets whenever `scope`
 * (filters or sort) changes.
 */
export function useFoldedGroupMembers<TData extends { id: string }>({
  enabled,
  scope,
  planFor,
}: {
  enabled: boolean;
  scope: string;
  planFor: (leaderId: string, pageIndex: number) => ListQueryPlan<TData>;
}) {
  const [state, setState] = useState({
    scope,
    expanded: NO_EXPANDED,
    pages: NO_PAGES,
  });

  if (state.scope !== scope) {
    setState({ scope, expanded: NO_EXPANDED, pages: NO_PAGES });
  }

  const expandedLeaders = useMemo(
    () =>
      enabled
        ? Object.entries(state.expanded).flatMap(([rowKey, open]) => {
            if (!open) return [];
            const leaderId = foldedLeaderIdFromRowKey(rowKey);
            return leaderId ? [leaderId] : [];
          })
        : [],
    [enabled, state.expanded],
  );

  const requests = useMemo(
    () =>
      expandedLeaders.flatMap((leaderId) =>
        Array.from({ length: state.pages[leaderId] ?? 1 }, (_, pageIndex) => ({
          leaderId,
          pageIndex,
          plan: planFor(leaderId, pageIndex),
        })),
      ),
    [expandedLeaders, planFor, state.pages],
  );

  const combine = useCallback(
    (results: MemberQueryResult<TData>[]) => results,
    [],
  );

  const results = useQueries({
    queries: requests.map(({ plan }) => ({
      queryKey: [...plan.queryKey, "__folded_group_members__"],
      meta: plan.meta,
      queryFn: ({ signal, client, queryKey }: QueryFunctionContext) =>
        plan.execute(
          signal,
          client.getQueryState(queryKey)?.isInvalidated ? "strong" : undefined,
        ),
    })),
    combine,
  });

  const loadMore = useCallback(
    (leaderId: string) =>
      setState((current) => ({
        ...current,
        pages: {
          ...current.pages,
          [leaderId]: (current.pages[leaderId] ?? 1) + 1,
        },
      })),
    [],
  );

  const membersByLeader = useMemo(() => {
    const byLeader = new Map<string, LoadedFoldedMembers<TData>>();
    const pagesByLeader = new Map<string, MemberQueryResult<TData>[]>();
    requests.forEach(({ leaderId }, index) => {
      const result = results[index];
      if (result) {
        pagesByLeader.set(leaderId, [
          ...(pagesByLeader.get(leaderId) ?? []),
          result,
        ]);
      }
    });
    for (const [leaderId, pages] of pagesByLeader) {
      const items = pages.flatMap((page) => page.data?.items ?? []);
      const failed = pages.filter((page) => page.error);
      const last = pages.at(-1);
      const meta = pages.find((page) => page.data)?.data?.meta;
      const remaining =
        meta?.totalCount === undefined
          ? undefined
          : meta.totalCount - items.length;
      const hasMore = last?.data?.meta.hasNextPage ?? false;
      const status: ServerTreeChildStatus | undefined =
        failed.length > 0
          ? {
              kind: "error",
              error:
                failed[0]?.error ?? new Error("Group members failed to load"),
              retry: () => {
                for (const page of failed) void page.refetch();
              },
            }
          : items.length === 0 && last?.isPending
            ? { kind: "loading" }
            : hasMore
              ? {
                  kind: "more",
                  remaining,
                  loading: Boolean(last?.isPending),
                  loadMore: () => loadMore(leaderId),
                }
              : undefined;
      byLeader.set(leaderId, {
        items,
        ...(status ? { status } : {}),
      });
    }
    return byLeader;
  }, [loadMore, requests, results]);

  const onExpandedChange = useCallback<OnChangeFn<ExpandedState>>(
    (updater) =>
      setState((current) => {
        const next =
          typeof updater === "function" ? updater(current.expanded) : updater;
        return next === true ? current : { ...current, expanded: { ...next } };
      }),
    [],
  );

  return {
    expanded: state.expanded,
    onExpandedChange,
    membersByLeader,
  };
}
