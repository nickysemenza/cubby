import { Link, useLocation } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";

import { looksLikeShortcode } from "./looks-like-shortcode";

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
