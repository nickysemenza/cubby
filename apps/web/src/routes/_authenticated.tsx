import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";

import { installFeatures } from "#web/route-registry";
import { ledgerParty } from "~/integrations/tanstack-query/generated/domains/ledgerParty.gen";

export const Route = createFileRoute("/_authenticated")({
  beforeLoad: ({ context, location, search }) => {
    // The root reads the signed session cookie server-side (see __root
    // beforeLoad / getGuardSession), so a direct load to a protected route is
    // gated during SSR — before any protected markup or chunks ship — and we
    // avoid a second session read here.
    if (!context.isAuthed) {
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
      throw redirect({
        to: "/auth/$authView",
        params: { authView: "sign-in" },
        search: { nativeWorkspace: search.nativeWorkspace },
        replace: true,
      });
    }

    if (location.pathname !== "/inventory") return;
    // Old saved-view links encode Wardrobe as Inventory filters without extra constraints.
    const params = new URLSearchParams(location.searchStr);
    const wardrobeSavedViewKeys = new Set([
      "view",
      "categoryFeature",
      "placement",
      "owner",
      "searchQuery",
      "sort",
      "groupBy",
      "columns",
      "savedView",
    ]);
    const hasExtraConstraint = [...params.keys()].some(
      (key) => !wardrobeSavedViewKeys.has(key),
    );
    if (
      !hasExtraConstraint &&
      params.get("view") === "shelf" &&
      params.get("categoryFeature") === "apparel" &&
      params.get("placement") === "stock" &&
      params.get("owner") === "@me"
    ) {
      const text = params.get("searchQuery");
      redirect({
        to: "/wardrobe",
        search: text ? { q: text } : {},
        replace: true,
        throw: true,
      });
    }
  },
  // Member avatars read login full names from this cache without fetching
  // (useMemberFullName), so first+last initials need one shell-wide read.
  loader: ({ context }) => {
    // prefetchQuery never rejects; a failed read leaves first-name initials.
    void context.queryClient.prefetchQuery({
      ...ledgerParty.memberLogins.queryOptions(null),
      staleTime: Number.POSITIVE_INFINITY,
    });
  },
  component: AuthenticatedLayout,
});

function AuthenticatedLayout() {
  // The feature registry installs from code-split chunks, not router.tsx, so
  // feature code stays out of the Worker's first-request closure. Route
  // chunks load before SSR render and hydration; idempotent.
  installFeatures();
  return <Outlet />;
}
