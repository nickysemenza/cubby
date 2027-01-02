import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { generatedBrowserRoutes } from "~/entity/generated/entity-routes.gen";
import { exactRippleTags } from "~/integrations/tanstack-query/cache-tags";
import {
  invalidateDatabaseChanges,
  invalidateOperationTags,
} from "~/integrations/tanstack-query/operation-cache";

import { postNativeWorkspaceMessage } from "./native-workspace/bridge";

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

const refreshDetail = z.object({ entities: z.array(z.string()) });

/** One adapter owns both record links and imperative SPA transitions. Native
 * retains record history; hashes/search inside one record remain web-owned. */
export function NativeWorkspaceBridge() {
  const router = useRouter();
  const queryClient = useQueryClient();
  useEffect(() => {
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
      const surface = current.searchParams.get("nativeWorkspace");
      if (
        surface !== "run-evidence" &&
        isNativeWorkspacePage(current.pathname, surface) &&
        next.pathname === current.pathname &&
        next.searchParams.getAll("nativeWorkspace").length === 1 &&
        next.searchParams.get("nativeWorkspace") === surface
      )
        return false;
      // The hash names the record's own tab or section, so it stays inside.
      const insideEvidence =
        next.pathname === current.pathname && next.search === current.search;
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
      const next = URL.parse(target.href);
      if (!next) return;
      if (blockNavigation(next)) {
        // Native has no hosted page for another list or a tool yet; say so.
        const current = new URL(window.location.href);
        if (current.pathname === "/explore" && !recordDestination(next))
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
        postNativeWorkspaceMessage({ type: "changed" });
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
