import { Link, useLocation } from "@tanstack/react-router";
import { cn } from "cn";
import * as React from "react";

import { useVirtualKeyboard } from "~/lib/hooks/use-virtual-keyboard";
import { useNavAuthed } from "~/lib/use-nav-authed";
import type { Icon } from "~/ui/icon";
import { MoreIcon } from "~/ui/icons/more.gen";
import { SignInIcon } from "~/ui/icons/sign-in.gen";
import { BackgroundRefreshStatus } from "~/ui/primitives/background-refresh-status";
import { Row } from "~/ui/surfaces/row";

import { resolveMobileRoute } from "./mobile-route-descriptor";
import {
  bottomNavItems,
  publicNavItems,
  navIconClass,
  useActiveTo,
} from "./nav-items";
import { WorkspaceNavigator } from "./workspace-navigator";

type BottomNavItemProps = {
  icon?: Icon;
  iconClassName?: string;
  label: string;
  active?: boolean;
  /**
   * Element to render. Defaults to `Link` (the common nav-link case). Pass
   * `as="button"` for the handler-driven trigger (e.g. the "More" sheet).
   */
  as?: React.ElementType;
  className?: string;
  to?: string;
  params?: Readonly<Record<string, string>>;
  type?: "button" | "submit" | "reset";
  onClick?: React.MouseEventHandler<HTMLElement>;
  "aria-label"?: string;
};

interface LinkPreloadProps {
  preload?: "intent";
  preloadDelay?: number;
}

/**
 * The shared bottom-nav tab shape (icon over label, 48px touch target). Renders
 * a `Link` by default; `as="button"` covers the handler/trigger case. Extra
 * props (`to`/`search`/`params`/`aria-*`, or trigger props injected by a base-ui
 * `render` slot) forward straight to the rendered element.
 */
function BottomNavItem({
  icon: Icon,
  iconClassName,
  label,
  active = false,
  as: Comp = Link,
  className,
  ...rest
}: BottomNavItemProps) {
  const linkPreloadProps: LinkPreloadProps = {};
  if (Comp === Link) {
    linkPreloadProps.preload = "intent";
    linkPreloadProps.preloadDelay = 0;
  }

  return (
    <Comp
      className={cn(
        // A quiet Field Guide tab: cobalt identifies the current route;
        // color never substitutes for the visible label or aria-current state.
        "relative flex min-h-[48px] min-w-[48px] flex-1 flex-col items-center justify-center gap-1 transition-colors active:bg-muted/60",
        active
          ? "text-primary before:absolute before:inset-x-2 before:top-0 before:h-0.5 before:bg-primary"
          : "text-muted-foreground hover:text-foreground",
        className,
      )}
      aria-current={active ? "page" : undefined}
      {...linkPreloadProps}
      {...rest}
    >
      {Icon && (
        <span
          className={cn(
            "inline-flex items-center justify-center rounded-full px-3 py-0.5 transition-colors",
            active && "bg-action-create-surface",
          )}
        >
          <Icon
            className={cn("size-5", !active && iconClassName)}
            weight={active ? "fill" : "regular"}
            aria-hidden="true"
          />
        </span>
      )}
      <span className="text-2xs font-medium">{label}</span>
    </Comp>
  );
}

export function BottomNav() {
  const activeTo = useActiveTo();
  const activeTab = useLocation({
    select: (location) => resolveMobileRoute(location.pathname).tab,
  });
  const keyboardOpen = useVirtualKeyboard();
  const [isOpen, setIsOpen] = React.useState(false);
  const [moreMounted, setMoreMounted] = React.useState(false);
  // SSR-accurate auth (see useNavAuthed): the tab bar renders the right state
  // on the first paint instead of flashing the authed tabs and collapsing.
  const authed = useNavAuthed();

  const isMoreActive = activeTab === "more";

  return (
    <nav
      className={cn(
        "safe-bottom fixed inset-x-0 bottom-0 z-50 border-t border-border bg-card md:hidden print:hidden",
        keyboardOpen && "hidden",
      )}
      aria-label="Main navigation"
    >
      {authed && (
        <span className="absolute top-1 right-1">
          <BackgroundRefreshStatus />
        </span>
      )}
      <Row align="center" justify="around" className="h-14">
        {authed ? (
          <>
            {bottomNavItems.map((item) => (
              <BottomNavItem
                key={item.to}
                to={item.to}
                icon={item.icon}
                iconClassName={navIconClass(item)}
                label={item.label}
                active={
                  (item.to === "/" && activeTab === "today") ||
                  (item.to === "/inventory" && activeTab === "inventory") ||
                  (item.to === "/search" && activeTab === "search")
                }
              />
            ))}

            <BottomNavItem
              as="button"
              type="button"
              icon={MoreIcon}
              label="More"
              active={isMoreActive}
              aria-label="More options"
              onClick={() => {
                setMoreMounted(true);
                setIsOpen(true);
              }}
            />
            {moreMounted && (
              <WorkspaceNavigator
                activeTo={activeTo}
                open={isOpen}
                onOpenChange={setIsOpen}
              />
            )}
          </>
        ) : (
          <>
            {publicNavItems.map((item) => (
              <BottomNavItem
                key={item.to}
                to={item.to}
                icon={item.icon}
                iconClassName={navIconClass(item)}
                label={item.label}
                active={item.to === activeTo}
              />
            ))}
            <BottomNavItem
              to="/auth/$authView"
              params={{ authView: "sign-in" }}
              icon={SignInIcon}
              label="Sign In"
            />
          </>
        )}
      </Row>
    </nav>
  );
}
