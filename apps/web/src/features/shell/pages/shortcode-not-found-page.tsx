import {
  LEGACY_SHORTCODE_PREFIX,
  PUBLIC_SHORTCODE_PREFIXES,
} from "@cubby/shared";
import { Link, useLocation } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";

export function looksLikeShortcode(value: string) {
  const upper = value.toUpperCase();
  return (
    [
      ...PUBLIC_SHORTCODE_PREFIXES,
      ...Object.keys(LEGACY_SHORTCODE_PREFIX),
    ].some((prefix) => upper.startsWith(prefix)) ||
    /^[A-Z]{1,8}-[A-Za-z0-9]{4,5}$/u.test(value)
  );
}

export function ShortcodeNotFoundPage() {
  const pathname = useLocation({ select: (location) => location.pathname });
  const isCode = looksLikeShortcode(pathname.slice(1));
  return (
    <Page variant="list" title="Not found">
      <EmptyState
        size="page"
        description="This address doesn't match anything in Cubby."
        action={
          <Button
            variant="outline"
            render={<Link to="/" />}
            nativeButton={false}
          >
            Back to Today
          </Button>
        }
      >
        {isCode ? "Nothing found for that code" : "Page not found"}
      </EmptyState>
    </Page>
  );
}
