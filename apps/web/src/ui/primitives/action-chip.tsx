import { AddIcon } from "~/ui/icons/add.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { cn } from "cn";
import type { ReactNode } from "react";

import { Badge } from "~/ui/primitives/badge";

/** What confirming a pending decision does to a record. */
export type ActionOutcome = "create" | "link" | "change" | "remove";

const OUTCOMES = {
  create: {
    Icon: AddIcon,
    ink: "text-action-create",
    surface: "bg-action-create-surface",
  },
  link: {
    Icon: LinkIcon,
    ink: "text-action-link",
    surface: "bg-action-link-surface",
  },
  change: {
    Icon: EditIcon,
    ink: "text-action-change",
    surface: "bg-action-change-surface",
  },
  remove: {
    Icon: DeleteIcon,
    ink: "text-action-remove",
    surface: "bg-destructive-surface",
  },
} as const;

/** A decorative outcome mark; the words beside it carry the meaning. */
export function ActionGlyph({
  outcome,
  className,
}: {
  outcome: ActionOutcome;
  className?: string;
}) {
  const { Icon, ink } = OUTCOMES[outcome];
  return (
    <Icon
      aria-hidden
      data-action-outcome={outcome}
      className={cn("size-3 shrink-0", ink, className)}
    />
  );
}

/** The value or verb a pending decision would apply, in its action colour. */
export function ActionChip({
  outcome,
  children,
  className,
}: {
  outcome: ActionOutcome;
  children: ReactNode;
  className?: string;
}) {
  const { ink, surface } = OUTCOMES[outcome];
  return (
    <Badge
      variant="secondary"
      className={cn("max-w-full min-w-0 shrink gap-1", surface, ink, className)}
    >
      <ActionGlyph outcome={outcome} />
      <span className="min-w-0 truncate">{children}</span>
    </Badge>
  );
}
