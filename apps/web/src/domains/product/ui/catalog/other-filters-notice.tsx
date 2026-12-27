import type { ReactNode } from "react";

import { Alert, AlertDescription } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";

/** Says a Products view leaves out part of the List's search or filters. */
export function OtherFiltersNotice({
  children,
  onClear,
}: {
  readonly children: ReactNode;
  readonly onClear: () => void;
}) {
  return (
    <Alert data-slot="catalog-other-filters-notice">
      <AlertDescription>{children}</AlertDescription>
      <div data-slot="alert-action">
        <Button type="button" variant="outline" size="xs" onClick={onClear}>
          Clear filters
        </Button>
      </div>
    </Alert>
  );
}
