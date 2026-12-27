import { entityKeys } from "@cubby/schemas/entity-roster";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  type AnyRouter,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { postNativeWorkspaceMessage } from "./native-workspace/bridge";
import { isHostedRecords } from "./native-workspace/records";
export type { NativeWorkspaceMessage } from "./native-workspace/contract";

import { generatedBrowserRoutes } from "~/entity/generated/entity-routes.gen";
import { entityMetadataQueryOptions } from "~/entity/metadata";
import { exactRippleTags } from "~/integrations/tanstack-query/cache-tags";
import {
  invalidateDatabaseChanges,
  invalidateOperationTags,
} from "~/integrations/tanstack-query/operation-cache";
import type {
  CubbyOperationMeta,
  OperationCacheTag,
} from "~/integrations/tanstack-query/operation-meta";
import { registeredInvalidations } from "~/integrations/tanstack-query/query-context";
import { pageTitle, TITLE_SEPARATOR } from "~/lib/page-title";

/** A record page: the bare `/$shortcode` or the code under its entity's full
 * declared base path (`/garden/plantings/PLT-…`). */
function recordShortcode(pathname: string) {
  const parts = pathname.split("/").filter(Boolean);
  const parsed = parseShortcode(parts.at(-1) ?? "");
  if (!parsed) return null;
  if (parts.length === 1) return parsed;
  const route = generatedBrowserRoutes[parsed.type];
  return route && parts.slice(0, -1).join("/") === route.basePath
    ? parsed
    : null;
}

/** Entities whose list and records native hosts. Mirrored by the Apple app. */
const hostedRecordEntities = ["product"] as const;
/** The empty page a hosted web view starts on. Mirrored by the Apple app. */
const HOSTED_RECORDS_START = "/hosted-records";

/** Loads what every hosted page needs whichever record it shows: the list and
 * record code, and their field metadata. */
export function preloadHostedRecords(
  router: AnyRouter,
  queryClient: QueryClient,
) {
  for (const entity of hostedRecordEntities) {
    void queryClient.prefetchQuery(entityMetadataQueryOptions(entity));
    const { list, detail } = generatedBrowserRoutes[entity].routes;
    for (const path of [list, detail]) {
      const route = router.routesByPath[path];
      if (!route) continue;
      void Promise.resolve(router.loadRouteChunk(route)).catch(() => {
        // SILENT: speculative preload; opening the page owns the import error.
      });
    }
  }
}

function isHostedRecordsPath(pathname: string) {
  return hostedRecordEntities.some((entity) => {
    const { list } = generatedBrowserRoutes[entity].routes;
    return (
      pathname === list ||
      (pathname.startsWith(`${list}/`) &&
        recordShortcode(pathname)?.type === entity)
    );
  });
}

/** Whether `mode` hosts this path; any other path drops the flag. */
export function isNativeWorkspacePage(
  pathname: string,
  mode: string | null | undefined,
) {
  switch (mode) {
    case "run-evidence":
      return recordShortcode(pathname)?.type === "run";
    case "connections":
      return pathname === "/graph";
    case "work":
      return pathname === "/work";
    case "explore":
      return pathname === "/explore";
    case "records":
      return pathname === HOSTED_RECORDS_START || isHostedRecordsPath(pathname);
    default:
      return false;
  }
}

function recordDestination(url: URL) {
  const parts = url.pathname.split("/").filter(Boolean);
  if (
    parts.length === 2 &&
    parts[0] === "usda" &&
    /^\d+$/u.test(parts[1] ?? "")
  ) {
    return { entity: "usda-food", id: parts[1] ?? "" };
  }
  const parsed = recordShortcode(url.pathname);
  return parsed ? { entity: parsed.type, id: parsed.shortcode } : null;
}

/** Names the entities a hosted write's cache tags reach. Without any, native
 * refreshes everything. */
async function postHostedChange(
  meta: CubbyOperationMeta | undefined,
  variables: unknown,
) {
  let tags: readonly OperationCacheTag[] = meta?.invalidates ?? [];
  if (tags.length === 0) {
    try {
      tags = await registeredInvalidations(meta?.operation, variables);
    } catch {
      // SILENT: an unresolved policy falls back to refreshing everything.
    }
  }
  const roots = new Set<string>(tags.map(([root]) => root));
  const entities = entityKeys.filter((entity) => roots.has(entity));
  postNativeWorkspaceMessage({
    type: "changed",
    ...(entities.length > 0 && { entities }),
  });
}

const refreshDetail = z.object({ entities: z.array(z.string()) });
const openDetail = z.object({ path: z.string() });

/** A page-level skeleton. A record's own sections load after it is readable. */
const PAGE_LOADING =
  '[data-list-loading], [role="status"][aria-busy="true"]:not([data-detail-section] *)';
/** A read this slow is worth showing as it stands, before native gives up. */
const REPORT_BY_MS = 8000;

/** The tab title without the brand suffix and record code native shows itself. */
function hostedTitle(id: string | undefined) {
  const suffix = ` | ${pageTitle()}`;
  const title = document.title.endsWith(suffix)
    ? document.title.slice(0, -suffix.length)
    : document.title;
  const code = `${id}${TITLE_SEPARATOR}`;
  return title.startsWith(code) ? title.slice(code.length) : title;
}

/** Hosted records only: opens the page native asks for in place, and reports
 * each page once its content has replaced the pending skeleton. Returns whether
 * any page has been read yet. */
export function useHostedRecordsPage() {
  const router = useRouter();
  const [opened, setOpened] = useState(0);
  const [hasRead, setHasRead] = useState(false);
  const settledPath = useRouterState({
    select: ({ status, location, resolvedLocation }) =>
      status === "idle" && resolvedLocation?.pathname === location.pathname
        ? location.pathname
        : null,
  });
  useEffect(() => {
    const open = (event: Event) => {
      const detail = openDetail.safeParse(
        event instanceof CustomEvent ? event.detail : null,
      );
      if (!detail.success) return;
      const next = new URL(detail.data.path, window.location.origin);
      if (
        next.origin !== window.location.origin ||
        !isHostedRecordsPath(next.pathname)
      )
        return;
      next.searchParams.set("nativeWorkspace", "records");
      // Native asked for this page, so neither the bridge nor an editor's
      // guard may hold it.
      void router.navigate({
        href: `${next.pathname}${next.search}${next.hash}`,
        replace: true,
        ignoreBlocker: true,
      });
      // Reopening the current page must report it again.
      setOpened((count) => count + 1);
    };
    window.addEventListener("cubby-workspace-open", open);
    return () => window.removeEventListener("cubby-workspace-open", open);
  }, [router]);
  useEffect(() => {
    const main = document.querySelector("[data-native-workspace]");
    if (settledPath === null || !main || !isHostedRecordsPath(settledPath))
      return;
    const record = recordDestination(
      new URL(settledPath, window.location.origin),
    );
    let reported: string | null = null;
    let overdue = false;
    const report = () => {
      if (reported === null && !overdue && main.querySelector(PAGE_LOADING))
        return;
      content.disconnect();
      const title = hostedTitle(record?.id);
      if (title === reported) return;
      reported = title;
      setHasRead(true);
      postNativeWorkspaceMessage({
        type: "page",
        path: settledPath,
        title,
        ...record,
      });
    };
    const content = new MutationObserver(report);
    content.observe(main, {
      childList: true,
      subtree: true,
      attributeFilter: ["data-list-loading", "aria-busy"],
    });
    const deadline = setTimeout(() => {
      overdue = true;
      report();
    }, REPORT_BY_MS);
    const head = new MutationObserver(report);
    head.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    report();
    return () => {
      clearTimeout(deadline);
      content.disconnect();
      head.disconnect();
    };
  }, [settledPath, opened]);
  return hasRead;
}

/** A hosted record leaving for its own list: native owns that way back. A
 * filtered list is another page, not the way back. */
function returnsToList(current: URL, next: URL) {
  const record = isHostedRecords() ? recordShortcode(current.pathname) : null;
  return (
    record !== null &&
    next.origin === current.origin &&
    next.pathname === generatedBrowserRoutes[record.type]?.routes.list &&
    [...next.searchParams.keys()].every((key) => key === "nativeWorkspace")
  );
}

/** One adapter owns both record links and imperative SPA transitions. Native
 * retains record history; hashes/search inside one record remain web-owned. */
export function NativeWorkspaceBridge() {
  const router = useRouter();
  const queryClient = useQueryClient();
  useEffect(() => {
    let lastHandoff = { href: "", at: 0 };
    const handoff = (next: URL, replace = false) => {
      if (next.origin !== window.location.origin) return false;
      const destination = recordDestination(next);
      const current = recordDestination(new URL(window.location.href));
      if (
        !destination ||
        (current?.entity === destination.entity &&
          current.id === destination.id)
      )
        return false;
      // A double-click on a hosted row must not push the record twice.
      const repeated =
        isHostedRecords() &&
        lastHandoff.href === next.href &&
        Date.now() - lastHandoff.at < 500;
      if (repeated) return true;
      lastHandoff = { href: next.href, at: Date.now() };
      postNativeWorkspaceMessage({ type: "navigate", ...destination, replace });
      return true;
    };
    const blockNavigation = (next: URL, replace = false) => {
      if (handoff(next, replace)) return true;
      if (next.origin !== window.location.origin) return false;
      if (next.pathname.startsWith("/auth")) {
        postNativeWorkspaceMessage({ type: "authRequired" });
        return true;
      }
      const current = new URL(window.location.href);
      if (returnsToList(current, next)) {
        postNativeWorkspaceMessage({ type: "close" });
        return true;
      }
      const surface = current.searchParams.get("nativeWorkspace");
      if (
        surface !== "run-evidence" &&
        isNativeWorkspacePage(current.pathname, surface) &&
        next.pathname === current.pathname &&
        next.searchParams.getAll("nativeWorkspace").length === 1 &&
        next.searchParams.get("nativeWorkspace") === surface
      )
        return false;
      const insideEvidence =
        next.pathname === current.pathname &&
        next.search === current.search &&
        (!next.hash ||
          next.hash === "#evidence" ||
          document.getElementById(next.hash.slice(1)) !== null);
      return !insideEvidence;
    };
    const click = (event: MouseEvent) => {
      const target =
        event.target instanceof Element
          ? event.target.closest("a[href]")
          : null;
      if (
        !(target instanceof HTMLAnchorElement) ||
        event.defaultPrevented ||
        event.button !== 0
      )
        return;
      const next = new URL(target.href);
      if (blockNavigation(next)) {
        // Native has no hosted page for another list or a tool yet; say so.
        const current = new URL(window.location.href);
        if (
          (isHostedRecords() || current.pathname === "/explore") &&
          !recordDestination(next) &&
          !returnsToList(current, next)
        )
          toast.info("Open this page from Cubby's navigation.");
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener("click", click, true);
    const unblock = router.history.block({
      blockerFn: ({ nextLocation, action }) =>
        blockNavigation(
          new URL(nextLocation.href, window.location.origin),
          action === "REPLACE",
        ),
      enableBeforeUnload: false,
    });
    const unsubscribe = queryClient.getMutationCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "success") {
        if (isHostedRecords()) {
          void postHostedChange(
            event.mutation.meta,
            event.mutation.state.variables,
          );
        } else postNativeWorkspaceMessage({ type: "changed" });
      }
    });
    const refresh = (event: Event) => {
      const detail = refreshDetail.safeParse(
        event instanceof CustomEvent ? event.detail : null,
      );
      if (detail.success) {
        void invalidateDatabaseChanges(
          queryClient,
          Object.fromEntries(
            detail.data.entities.map((entity) => [entity, null]),
          ),
        );
        return;
      }
      void invalidateOperationTags(
        queryClient,
        exactRippleTags(
          queryClient
            .getQueryCache()
            .getAll()
            .flatMap((query) => query.meta?.cacheTags ?? []),
        ),
      );
    };
    window.addEventListener("cubby-workspace-refresh", refresh);
    if (window.location.pathname.startsWith("/auth/"))
      postNativeWorkspaceMessage({ type: "authRequired" });
    else postNativeWorkspaceMessage({ type: "ready" });
    return () => {
      unblock();
      unsubscribe();
      document.removeEventListener("click", click, true);
      window.removeEventListener("cubby-workspace-refresh", refresh);
    };
  }, [queryClient, router]);
  return null;
}
