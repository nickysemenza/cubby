import { type ReactNode, Suspense } from "react";

import { Input } from "~/ui/primitives/input";

/**
 * A record picker suspends until its entity's metadata is here. Holding the
 * field's place keeps that wait out of the dialog and page around it.
 */
export function PickerBoundary({
  controlId,
  children,
}: {
  controlId: string;
  children: ReactNode;
}) {
  return (
    <Suspense
      fallback={<Input id={controlId} disabled placeholder="Loading…" />}
    >
      {children}
    </Suspense>
  );
}
