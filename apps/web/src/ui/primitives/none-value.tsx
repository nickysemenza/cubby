import { cn } from "cn";
import { useContext, type FC } from "react";

import { formatText } from "~/lib/display-format";
import { DenseCellContext } from "~/ui/data-ink/stacked-value";

interface NoneValueProps {
  className?: string;
  /** Hover text explaining why the value is absent. */
  title?: string;
}

/** The one muted tone of the empty mark, shared by named-state siblings. */
export const NONE_VALUE_TONE = "text-muted-foreground/60";

/**
 * The one empty mark. A desktop table cell reads as a faint dash, named "Not
 * recorded" for assistive tech; inside an editable cell's trigger the dash
 * gives way to "Add…" while the row is hovered or the trigger is focused,
 * without adding a pointer target. Named states (loading, failed, not
 * applicable, unknown) render their own words and never come through here.
 */
export const NoneValue: FC<NoneValueProps> = ({ className, title }) => {
  const cell = useContext(DenseCellContext);
  if (cell)
    return (
      <span
        data-none-value=""
        title={title}
        className={cn(NONE_VALUE_TONE, "select-none", className)}
      >
        <span
          aria-hidden
          className="in-[[data-cell-edit-trigger]:focus]:hidden in-data-cell-edit-trigger:in-[tr:hover]:hidden"
        >
          {formatText(undefined)}
        </span>
        <span className="sr-only">Not recorded</span>
        <span
          aria-hidden
          className="hidden in-[[data-cell-edit-trigger]:focus]:inline in-data-cell-edit-trigger:in-[tr:hover]:inline"
        >
          Add…
        </span>
      </span>
    );
  return (
    <span
      data-none-value=""
      title={title}
      className={cn(NONE_VALUE_TONE, "select-none", className)}
    >
      {formatText(undefined)}
    </span>
  );
};
