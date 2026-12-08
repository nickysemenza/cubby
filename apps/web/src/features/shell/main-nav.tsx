import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type * as React from "react";

import { preloadCommandMenu } from "~/features/command-menu/command-menu-loader";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useNavAuthed } from "~/lib/use-nav-authed";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";

import { MainNavEnhancements } from "../../entity/navigation/main-nav-enhancements";

interface MainNavProps extends React.HTMLAttributes<HTMLElement> {
  onSearchClick?: () => void;
}

// Localhost shows a hot-magenta variant so the dev tab/navbar is obvious among
// prod tabs (matches the conditional favicon in __root.tsx).
const LOGO_SRC = import.meta.env.DEV ? "/favicon-dev.svg" : "/favicon.svg";

// cf https://github.com/shadcn-ui/ui/blob/main/apps/www/app/(app)/examples/dashboard/components/main-nav.tsx
export function MainNav({ className, onSearchClick, ...props }: MainNavProps) {
  // SSR-accurate auth (see useNavAuthed): correct logged-in/out on the first
  // paint from the signed cookie, then live once the client session resolves —
  // so the nav never flashes the wrong state in either direction.
  const authed = useNavAuthed();
  const hydrated = useHydrated();

  return (
    <div
      className="flex w-full min-w-0 items-center justify-between gap-4 lg:gap-6"
      data-nav-hydrated={hydrated ? "true" : "false"}
    >
      <Link to="/" className="flex min-h-11 shrink-0 items-center md:min-h-0">
        <Row align="center" gap="sm">
          <img src={LOGO_SRC} alt="" className="size-6 sm:size-7" />
          <span className="self-center font-heading text-lg font-bold tracking-tight whitespace-nowrap text-foreground sm:text-xl">
            Cubby
          </span>
        </Row>
      </Link>

      {authed ? (
        // min-w-0 + horizontal scroll lets the link strip yield space instead
        // of overrunning the logo or pushing Search off the right edge when
        // every label is shown (xl+ on docs and other full-width routes).
        <MainNavEnhancements
          className={cn(
            "min-w-0 [scrollbar-width:none] overflow-x-auto px-1 py-1 [&::-webkit-scrollbar]:hidden",
            className,
          )}
          {...props}
        />
      ) : !authed ? (
        <nav
          className="hidden items-center space-x-4 md:flex lg:space-x-6"
          {...props}
        >
          <Link to="/" className="text-sm font-medium text-muted-foreground">
            Home
          </Link>
          <Link
            to="/docs"
            className="text-sm font-medium text-muted-foreground"
          >
            Docs
          </Link>
        </nav>
      ) : null}

      {/* Rendered only with content: an empty auto-margin row splits the free
          space with the account controls and strands them mid-header. */}
      {(onSearchClick || !authed) && (
        <Row align="center" gap="sm" className="ml-auto shrink-0">
          {/* Search Button */}
          {onSearchClick && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onSearchClick}
              onPointerEnter={preloadCommandMenu}
              onFocus={preloadCommandMenu}
              onTouchStart={preloadCommandMenu}
              className="hidden h-8 px-2 md:flex"
              title="Search"
            >
              <MagnifyingGlassIcon className="size-3.5" />
              <span className="sr-only">Search</span>
            </Button>
          )}

          {!authed && (
            <Link
              to="/auth/$authView"
              params={{ authView: "sign-in" }}
              className="text-sm font-medium"
            >
              Sign In
            </Link>
          )}
        </Row>
      )}
    </div>
  );
}
