import { entityRoster } from "@cubby/schemas/entity-roster";
import type { ParsedShortcode } from "@cubby/shared";
import { countLabel } from "@cubby/shared/pluralize";
import { useState, type ReactNode } from "react";

import { RecordProposals } from "~/entity/suggestions/queue/record-proposals";
import { rowIdentity } from "~/ui/data-ink/table/row-activity";
import { Button } from "~/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";

/** Every entity's title field; other columns skip the identity read. */
const titleFields: ReadonlySet<string> = new Set(
  Object.values(entityRoster).map((entry) => entry.titleField),
);

/** Absent counts read as zero; a malformed one leaves the cell plain. */
function pendingSuggestionCount(record: unknown): number | null {
  if (typeof record !== "object" || record === null) return null;
  const count: unknown =
    "pendingSuggestionCount" in record
      ? record.pendingSuggestionCount
      : undefined;
  if (count === undefined) return 0;
  return typeof count === "number" && Number.isInteger(count) && count >= 0
    ? count
    : null;
}

export function ProposalCount({
  record,
  field,
  children,
}: {
  record: unknown;
  field?: string;
  children?: ReactNode;
}) {
  if (field !== undefined && !titleFields.has(field)) return children;
  const code = rowIdentity(record)?.parsed;
  if (
    !code ||
    (field !== undefined && field !== entityRoster[code.type].titleField)
  )
    return children;
  const count = pendingSuggestionCount(record);
  if (count === null) return children;
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1">
      <span className="min-w-0">{children}</span>
      {count > 0 ? <ProposalCountPopover code={code} count={count} /> : null}
    </span>
  );
}

function ProposalCountPopover({
  code,
  count,
}: {
  code: ParsedShortcode;
  count: number;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="outline"
            className="relative z-[1] shrink-0 tabular-nums"
            aria-label={countLabel(count, "pending suggestion")}
            onClick={(event) => event.stopPropagation()}
          />
        }
      >
        {count}
      </PopoverTrigger>
      <PopoverContent
        className="max-h-[70vh] w-[min(56rem,calc(100vw-2rem))] overflow-y-auto"
        onClick={(event) => event.stopPropagation()}
      >
        {open ? <RecordProposals id={code.shortcode} /> : null}
      </PopoverContent>
    </Popover>
  );
}
