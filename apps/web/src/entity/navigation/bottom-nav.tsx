import { Link, useLocation } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { useVirtualKeyboard } from "~/lib/hooks/use-virtual-keyboard";
import { SignInIcon } from "~/ui/icons/sign-in.gen";
import { BackgroundRefreshStatus } from "~/ui/primitives/background-refresh-status";
import { Row } from "~/ui/surfaces/row";

import { resolveMobileRoute } from "./mobile-route-descriptor";
import {
  type NavItem,
  navIconClass,
  navRoots,
  publicNavItems,
} from "./nav-items";
import { WorkTabStatus } from "./work-nav-status";

/** A phone tab: icon over label, at least 48px each way. */
function BottomNavItem({
  item,
  params,
  active = false,
  badge,
}: {
  item: NavItem;
  params?: Readonly<Record<string, string>>;
  active?: boolean;
  badge?: ReactNode;
}) {
  const Icon = item.icon;
  return (
    <Link
      to={String(item.to)}
      {...(params ? { params } : {})}
      preload="intent"
      preloadDelay={0}
      className={cn(
        // A quiet Field Guide tab: cobalt identifies the current route;
        // color never substitutes for the visible label or aria-current state.
        "relative flex min-h-12 min-w-12 flex-1 flex-col items-center justify-center gap-1 transition-colors active:bg-muted/60",
        active
          ? "text-primary before:absolute before:inset-x-2 before:top-0 before:h-0.5 before:bg-primary"
          : "text-muted-foreground hover:text-foreground",
      )}
      aria-current={active ? "page" : undefined}
    >
      <span
        className={cn(
          "relative inline-flex items-center justify-center rounded-full px-3 py-0.5 transition-colors",
          active && "bg-action-create-surface",
        )}
      >
        <Icon
          className={cn("size-5", !active && navIconClass(item))}
          weight={active ? "fill" : "regular"}
          aria-hidden="true"
        />
      </span>
      <span className="text-2xs font-medium">{item.label}</span>
      {badge && <span className="absolute top-0.5 left-1/2 ml-1">{badge}</span>}
    </Link>
  );
}

const signInItem: NavItem = {
  to: "/auth/$authView",
  label: "Sign in",
  icon: SignInIcon,
};

/**
 * The phone tab bar: the five roots inside the workspace, the public links on
 * a public page (signed in or not).
 */
export function BottomNav({
  authed,
  workspace,
}: {
  authed: boolean;
  workspace: boolean;
}) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const keyboardOpen = useVirtualKeyboard();
  const { root } = resolveMobileRoute(pathname);

  return (
    <nav
      className={cn(
        "safe-bottom fixed inset-x-0 bottom-0 z-50 border-t border-border bg-card md:hidden print:hidden",
        keyboardOpen && "hidden",
      )}
      aria-label="Main navigation"
    >
      {workspace && (
        <span className="absolute top-1 right-1">
          <BackgroundRefreshStatus />
        </span>
      )}
      <Row align="center" justify="around" className="h-14">
        {workspace ? (
          navRoots.map((item) => (
            <BottomNavItem
              key={item.root}
              item={item}
              active={item.root === root}
              badge={item.root === "work" ? <WorkTabStatus /> : undefined}
            />
          ))
        ) : (
          <>
            {publicNavItems.map((item) => (
              <BottomNavItem
                key={item.to}
                item={
                  item.to === "/" && !authed ? { ...item, label: "Home" } : item
                }
                active={
                  pathname === item.to || pathname.startsWith(`${item.to}/`)
                }
              />
            ))}
            {!authed && (
              <BottomNavItem
                item={signInItem}
                params={{ authView: "sign-in" }}
              />
            )}
          </>
        )}
      </Row>
    </nav>
  );
}
