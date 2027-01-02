import {
  workLedgerInput,
  type WorkLedgerOutput,
  type WorkLedgerRow,
} from "@cubby/schemas/work-ledger";
import type { InfiniteData, Query, QueryClient } from "@tanstack/react-query";

import { WORK_PRIORITY_TIMEOUT_WARNING } from "~/domains/work/work-ledger-warnings";

type LedgerPages = InfiniteData<WorkLedgerOutput, string | undefined>;
type Position = { tier: number; score: number; key: string };

export const isWorkLedgerQuery = (query: Query) =>
  query.queryKey[0] === "operation" && query.queryKey[1] === "workQueue.ledger";

export const isRankedWorkLedger = (query: Query) =>
  isWorkLedgerQuery(query) && query.queryKey[2] === "infinite";

function comparePosition(a: Position, b: Position) {
  return (
    a.tier - b.tier ||
    b.score - a.score ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

const position = (row: WorkLedgerRow) =>
  row.rank && { ...row.rank, key: row.key };

function updateRows(
  pages: LedgerPages,
  results: ReadonlyMap<string, WorkLedgerOutput>,
): LedgerPages {
  const replace = (row: WorkLedgerRow): WorkLedgerRow[] => {
    const result = row.id && results.get(row.id);
    if (!result) return [row];
    const fresh = result.items.find(({ key }) => key === row.key);
    if (!fresh) return result.partial.length || result.nextCursor ? [row] : [];
    if (result.partial.includes(WORK_PRIORITY_TIMEOUT_WARNING)) {
      return [
        {
          ...fresh,
          priority: row.priority,
          rankReason: row.rankReason,
          rank: row.rank,
        },
      ];
    }
    return [fresh];
  };
  const patched = pages.pages.map((page) => page.items.flatMap(replace));
  const last = pages.pages.at(-1);
  if (
    // Older snapshots lack rank metadata. Keep their original placement.
    pages.pages.some((page) => page.nextCursor && !page.boundary) ||
    patched.some((rows) => rows.some((row) => !row.rank))
  ) {
    return {
      ...pages,
      pages: pages.pages.map((page, i) => ({
        ...page,
        items: patched[i] ?? [],
      })),
    };
  }

  const sorted = patched
    .flat()
    .map((row) => ({ row, at: position(row)! }))
    .sort((a, b) => comparePosition(a.at, b.at));
  let start = 0;
  return {
    ...pages,
    pages: pages.pages.map((page) => {
      const boundary = page.boundary;
      // Keep the original cursor boundary even when the row that set it changed.
      // Rows beyond the loaded window will arrive through the next cursor.
      let end = start;
      if (boundary) {
        let entry = sorted[end];
        while (entry && comparePosition(entry.at, boundary) <= 0) {
          end++;
          entry = sorted[end];
        }
      } else if (page === last) end = sorted.length;
      const items = sorted.slice(start, end).map(({ row }) => row);
      start = end;
      return { ...page, items };
    }),
  };
}

const refreshes = new WeakMap<Query, Promise<void>>();

async function reconcileRankedQuery(
  client: QueryClient,
  query: Query,
  ids: ReadonlySet<string>,
) {
  if (!query.isActive()) {
    query.invalidate();
    return;
  }
  const payload: unknown = query.queryKey[3];
  const input = workLedgerInput.safeParse(
    payload && typeof payload === "object" && "input" in payload
      ? payload.input
      : undefined,
  );
  if (!input.success) return;
  const { workQueue } = await import("./generated/domains/workQueue.gen");
  const current = () => client.getQueryCache().get(query.queryHash) === query;
  // If pagination lands during the scoped read, start again from that snapshot.
  // Avoid overwriting a page chain captured by an in-flight infinite fetch.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (query.promise && query.state.fetchStatus === "fetching")
      await Promise.allSettled([query.promise]);
    if (!current()) return;
    const before = client.getQueryData<LedgerPages>(query.queryKey);
    if (!before) break;
    const loadedIds = new Set<string>();
    for (const page of before.pages)
      for (const { id } of page.items) if (id && ids.has(id)) loadedIds.add(id);
    if (!loadedIds.size) break;

    const reads = await Promise.allSettled(
      [...loadedIds].map(async (id) => {
        const result = await workQueue.ledger.call(
          { id, query: input.data.query },
          { skipEarlyRead: true },
        );
        return [id, result] as const;
      }),
    );
    if (!current()) return;
    if (query.state.fetchStatus === "fetching" || query.state.data !== before)
      continue;
    const results = new Map(
      reads.flatMap((read) =>
        read.status === "fulfilled" ? [read.value] : [],
      ),
    );
    const stale =
      query.state.isInvalidated ||
      results.size < loadedIds.size ||
      [...results.values()].some(
        (result) => result.partial.length || result.nextCursor,
      );
    if (results.size)
      client.setQueryData(query.queryKey, updateRows(before, results));
    if (stale) query.invalidate();
    return;
  }
  query.invalidate();
}

/** Reconcile each loaded filter with the signed-in member's scoped ledger read. */
export async function reconcileLoadedWorkLedger(
  client: QueryClient,
  ids: ReadonlySet<string>,
) {
  if (!ids.size) return;
  await Promise.all(
    client
      .getQueryCache()
      .findAll({ predicate: isRankedWorkLedger })
      .map((query) => {
        const previous = refreshes.get(query);
        const next = (previous ?? Promise.resolve())
          .catch(() => undefined)
          .then(() => reconcileRankedQuery(client, query, ids));
        refreshes.set(query, next);
        return next.finally(() => {
          if (refreshes.get(query) === next) refreshes.delete(query);
        });
      }),
  );
}
