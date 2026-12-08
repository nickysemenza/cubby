import { Link } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";

export function ShortcodeNotFoundPage() {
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
        Nothing found for that code
      </EmptyState>
    </Page>
  );
}
