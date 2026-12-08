import { NetworkIcon } from "@phosphor-icons/react/dist/csr/Network";
import type { MouseEvent, ReactNode } from "react";
import { useContext, useState } from "react";

import { useIsMobile } from "~/lib/hooks/use-mobile";
import { DenseCellContext } from "~/ui/data-ink/stacked-value";
import { Button } from "~/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";
import { Overlay } from "~/ui/surfaces/overlay";

import { CELL_RAIL_BUTTON_CLASS, renderCellFrame } from "./cell-frame";

function stopRowInteraction(event: MouseEvent<HTMLButtonElement>) {
  event.stopPropagation();
}

const inspectLabel = (title: string) => `Inspect ${title.toLocaleLowerCase()}`;

/** The whole summary is the control. Only valid when the summary is inert. */
function SummaryTrigger({
  title,
  summary,
  onClick,
}: {
  title: string;
  summary: ReactNode;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={inspectLabel(title)}
      className="inline-flex min-h-7 max-w-full items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-primary max-md:min-h-11"
      onClick={(event) => {
        stopRowInteraction(event);
        onClick?.();
      }}
    >
      {summary}
    </button>
  );
}

/**
 * Icon-only rail control beside the summary, sharing the cell rail's size and
 * tone so every cell affordance reads as one family. Spread
 * onto a `Button` (also as a Base UI `render` element, which merges its own
 * handlers with `onClick`).
 */
const iconTriggerProps = (title: string) => ({
  size: "icon" as const,
  variant: "ghost" as const,
  className: CELL_RAIL_BUTTON_CLASS,
  "aria-label": inspectLabel(title),
  onClick: stopRowInteraction,
});

const iconTriggerGlyph = <NetworkIcon className="size-3" />;

/**
 * A dense table-cell entry point for evidence that belongs to related rows.
 * The body mounts only while open so a list does not start one relation query
 * per visible row. Desktop keeps the context beside the cell; phones use a
 * bottom sheet with the platform's 44px trigger floor.
 *
 * `trigger` picks what is clickable. `"summary"` wraps the summary in the
 * control and is only valid for inert content (a status pill). A summary that
 * carries its own links, edit trigger, or buttons must use `"icon"`, which
 * renders the summary as a sibling of an icon-only control: interactive
 * content inside a `<button>` is invalid HTML and React reports it as a
 * hydration error.
 */
export function TableCellWorkbench(props: WorkbenchProps) {
  const cell = useContext(DenseCellContext);
  if (props.trigger === "icon") {
    // The desktop cell owns the active rail. Its value keeps the same parent
    // as the rail appears, including when focus is inside the summary.
    return renderCellFrame(
      {
        overlay: true,
        children: props.summary,
        trailing: () => <WorkbenchControl {...props} />,
      },
      cell,
    );
  }
  return <WorkbenchControl {...props} />;
}

type WorkbenchProps = {
  title: string;
  description?: string;
  summary: ReactNode;
  children: ReactNode;
  trigger?: "summary" | "icon";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

function WorkbenchControl({
  title,
  description,
  summary,
  children,
  trigger,
  open: controlledOpen,
  onOpenChange,
}: WorkbenchProps) {
  const isMobile = useIsMobile();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const icon = trigger === "icon";
  if (isMobile) {
    return (
      <>
        {icon ? (
          <Button
            {...iconTriggerProps(title)}
            onClick={(event) => {
              stopRowInteraction(event);
              setOpen(true);
            }}
          >
            {iconTriggerGlyph}
          </Button>
        ) : (
          <SummaryTrigger
            title={title}
            summary={summary}
            onClick={() => setOpen(true)}
          />
        )}
        <Overlay
          placement="panel"
          open={open}
          onOpenChange={setOpen}
          title={title}
          description={description}
          className="md:max-w-2xl"
        >
          {open ? children : null}
        </Overlay>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          icon ? (
            <Button {...iconTriggerProps(title)} />
          ) : (
            <button
              type="button"
              aria-label={inspectLabel(title)}
              className="inline-flex min-h-7 max-w-full items-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-primary"
              onClick={stopRowInteraction}
            />
          )
        }
      >
        {icon ? iconTriggerGlyph : summary}
      </PopoverTrigger>
      <WorkbenchPopoverContent title={title} description={description}>
        {open ? children : null}
      </WorkbenchPopoverContent>
    </Popover>
  );
}

function WorkbenchPopoverContent({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <PopoverContent
      align="start"
      className="w-[min(42rem,calc(100vw-2rem))] p-0"
    >
      <PopoverHeader className="border-b border-border px-4 py-3">
        <PopoverTitle>{title}</PopoverTitle>
        {description ? (
          <p className="text-xs text-muted-foreground">{description}</p>
        ) : null}
      </PopoverHeader>
      <div className="max-h-[min(36rem,70vh)] overflow-y-auto p-4">
        {children}
      </div>
    </PopoverContent>
  );
}
