import {
  parseShortcode,
  type ShortcodeType,
} from "@cubby/schemas/values/shortcode";
import type {
  EnsureQueryDataOptions,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query";
import { QueryObserver } from "@tanstack/react-query";
import { notFound, redirect } from "@tanstack/react-router";
import { z } from "zod";

/**
 * Prefetch a `$shortcode` route's record, and 404 on an unknown code.
 *
 * ⚠️ `loader` is deliberately NOT in the router plugin's split groupings — it
 * has to run before the route's chunk loads, which is the whole point of a
 * prefetching loader. So everything reachable from here is eager, and this
 * module stays React-free on purpose. Page bodies belong in `./list-page` and `./detail-page`,
 * which no unsplittable route property may reference.
 */
export async function ensureDetailRecord<
  TQueryFnData,
  TError,
  TData,
  TQueryKey extends QueryKey,
>(
  queryClient: QueryClient,
  options: EnsureQueryDataOptions<TQueryFnData, TError, TData, TQueryKey>,
  /**
   * The route's entity, the `$shortcode` as requested and the page's href. A
   * legacy alias (`P-`/`L-`) resolves to the same record; the route then
   * redirects to the canonical code so links, titles and the browser history
   * carry one spelling.
   */
  requested?: { entity: ShortcodeType; shortcode: string; href: string },
): Promise<void> {
  if (requested) {
    const parsed = parseShortcode(requested.shortcode);
    // A segment that is not a shortcode at all (a retired route such as
    // `/inventory/session`) is a 404, not a validation error from the query.
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    if (!parsed) throw notFound();
    // Another entity's code under this route (`/purchases/SHO-…`) would fail
    // the detail query's shortcode contract: the `/$shortcode` landing route
    // sends it to its own entity's page, or 404s.
    if (parsed.type !== requested.entity)
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
      throw redirect({
        href: requested.href.replace(/^[^?#]*/u, `/${parsed.shortcode}`),
        replace: true,
      });
  }
  const invalidated = queryClient.getQueryState(
    options.queryKey,
  )?.isInvalidated;
  // An inspector can release the last mounted observer while this loader
  // awaits the same request. Keep the route's consumer subscribed so that
  // unmount cannot cancel its read. The loader owns when to fetch.
  const observer = new QueryObserver(queryClient, {
    ...options,
    enabled: false,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  const record = await (async () => {
    try {
      return invalidated
        ? await queryClient.fetchQuery({ ...options, staleTime: 0 })
        : await queryClient.ensureQueryData(options);
    } finally {
      unsubscribe();
    }
  })();
  // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
  if (!record) throw notFound();
  if (!requested) return;
  const identified = identifiedRecord.safeParse(record);
  if (identified.success && identified.data.id !== requested.shortcode) {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      href: requested.href.replace(requested.shortcode, identified.data.id),
      replace: true,
    });
  }
}

const identifiedRecord = z.object({ id: z.string() });
