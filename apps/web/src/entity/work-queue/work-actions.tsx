import type { WorkAction, WorkSourceActionId } from "@cubby/schemas/work-queue";
import { Link } from "@tanstack/react-router";
import { type ComponentType, type ReactNode, useState } from "react";

import type { ProblemActionHandlers } from "~/entity/problems/problem-actions";
import { Button } from "~/ui/primitives/button";

import type { WorkActionProps } from "./work-action-props";

export type { WorkActionProps } from "./work-action-props";

/**
 * The client half of every work source's declared actions: a component that
 * performs it, built from the triggers below. Problem handlers are shaped by
 * their declarations (`ProblemActionHandlers`); other sources' actions by
 * `WorkSourceActionId`. The owning feature fills both lazily
 * (`features/registry.tsx`).
 */
export type WorkActionTable = {
  readonly problems: ProblemActionHandlers;
  readonly sources: Readonly<
    Record<WorkSourceActionId, ComponentType<WorkActionProps>>
  >;
};

const stop = (event: { stopPropagation: () => void }) =>
  event.stopPropagation();

/** A declared guided flow: the button opens the domain's dialog. */
export function WorkActionDialogTrigger({
  action,
  children,
}: {
  action: WorkAction;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={(event) => {
          stop(event);
          setOpen(true);
        }}
      >
        {action.label}
      </Button>
      {open ? children(() => setOpen(false)) : null}
    </>
  );
}

/** A declared action that continues in another page. */
export function WorkActionLink({
  action,
  href,
}: {
  action: WorkAction;
  href: string;
}) {
  return (
    <Button
      variant="ghost"
      size="xs"
      nativeButton={false}
      onClick={stop}
      render={<Link to={href} />}
    >
      {action.label}
    </Button>
  );
}
