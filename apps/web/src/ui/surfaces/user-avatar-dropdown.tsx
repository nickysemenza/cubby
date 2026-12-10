import { useEffect, useState } from "react";

import { Skeleton } from "~/ui/primitives/skeleton";

/** The account trigger's footprint until the session and menu load. */
export function AccountPlaceholder() {
  return <Skeleton className="size-10 rounded-full md:size-7" />;
}

type AccountMenu =
  typeof import("./user-avatar-dropdown-content").UserAvatarMenuContent;
type AccountMenuState =
  | { kind: "loading" }
  | { kind: "ready"; Component: AccountMenu }
  | { kind: "failed"; error: unknown };

let resolvedMenu: AccountMenu | undefined;
const loadMenu = import.meta.env.SSR
  ? null
  : () => import("./user-avatar-dropdown-content");

export type AvatarToneResolver = (user: {
  id?: string | null;
  email?: string | null;
}) => string | undefined;

export function UserAvatarDropdown({
  resolveAvatarId,
}: {
  resolveAvatarId?: AvatarToneResolver;
} = {}) {
  const [state, setState] = useState<AccountMenuState>(() =>
    resolvedMenu
      ? { kind: "ready", Component: resolvedMenu }
      : { kind: "loading" },
  );
  useEffect(() => {
    if (!loadMenu || state.kind !== "loading") return;
    let mounted = true;
    // A shell Suspense fallback can throttle hydration of the route's boundaries.
    void loadMenu().then(
      ({ UserAvatarMenuContent: Component }) => {
        resolvedMenu = Component;
        if (mounted) setState({ kind: "ready", Component });
      },
      (error: unknown) => {
        if (mounted) setState({ kind: "failed", error });
      },
    );
    return () => {
      mounted = false;
    };
  }, [state.kind]);
  if (state.kind === "failed") throw state.error;
  if (state.kind === "loading") return <AccountPlaceholder />;
  const Content = state.Component;
  return <Content resolveAvatarId={resolveAvatarId} />;
}
