import { type ComponentProps, Suspense, useCallback } from "react";

import type {
  EntityEditDialog as EntityEditDialogComponent,
  EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";

const LazyEntityEditDialog = browserOnlyLazy<
  ComponentProps<typeof EntityEditDialogComponent>
>(
  import.meta.env.SSR
    ? null
    : () =>
        import("~/entity/editing/entity-edit-dialog").then(
          ({ EntityEditDialog }) => ({
            default: EntityEditDialog,
          }),
        ),
);

export function RequestedEntityDialog({
  request,
  setRequest,
}: {
  request: EntityEditDialogRequest | null;
  setRequest: (request: EntityEditDialogRequest | null) => void;
}) {
  const onOpenChange = useCallback(
    (open: boolean) => {
      if (!open) setRequest(null);
    },
    [setRequest],
  );
  if (!request) return null;
  return (
    <Suspense fallback={null}>
      <LazyEntityEditDialog
        open
        onOpenChange={onOpenChange}
        request={request}
      />
    </Suspense>
  );
}
