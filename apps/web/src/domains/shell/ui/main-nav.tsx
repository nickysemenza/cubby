import { Link } from "@tanstack/react-router";

import { preloadCommandMenu } from "~/domains/command-menu/ui/command-menu-loader";
import { BrandLink } from "~/domains/shell/ui/brand-link";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useNavAuthed } from "~/lib/use-nav-authed";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Button } from "~/ui/primitives/button";
import { Row } from "~/ui/surfaces/row";

/**
 * The header of public pages (docs, legal, sign-in). It is the same signed in
 * or out, apart from the Sign in link: Create, account and the workspace links
 * belong to the authenticated shell.
 */
export function MainNav({ onSearchClick }: { onSearchClick: () => void }) {
  // SSR-accurate auth (see useNavAuthed): correct logged-in/out on the first
  // paint from the signed cookie, then live once the client session resolves.
  const authed = useNavAuthed();
  const hydrated = useHydrated();

  return (
    <div
      className="flex w-full min-w-0 items-center gap-4 lg:gap-6"
      data-nav-hydrated={hydrated ? "true" : "false"}
    >
      <BrandLink />
      <nav
        aria-label="Site"
        className="hidden items-center gap-4 text-sm font-medium text-muted-foreground md:flex lg:gap-6"
      >
        <Link to="/" className="hover:text-foreground">
          {authed ? "Today" : "Home"}
        </Link>
        <Link to="/docs" className="hover:text-foreground">
          Docs
        </Link>
      </nav>
      <Row align="center" gap="sm" className="ml-auto shrink-0">
        {authed && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onSearchClick}
            onPointerEnter={preloadCommandMenu}
            onFocus={preloadCommandMenu}
            onTouchStart={preloadCommandMenu}
            className="hidden h-8 px-2 md:flex"
            aria-keyshortcuts="Meta+K Control+K"
            title="Search"
          >
            <SearchIcon className="size-3.5" />
            <span className="sr-only">Search</span>
          </Button>
        )}
        {!authed && (
          <Link
            to="/auth/$authView"
            params={{ authView: "sign-in" }}
            className="inline-flex min-h-11 items-center rounded-full px-2 text-sm font-medium text-foreground-strong transition-colors hover:bg-fill-2 md:min-h-8"
          >
            Sign in
          </Link>
        )}
      </Row>
    </div>
  );
}
