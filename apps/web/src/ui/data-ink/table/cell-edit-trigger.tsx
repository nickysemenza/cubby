"use client";

import { cva } from "class-variance-authority";
import { cn } from "cn";
import * as React from "react";

import { useHydrated } from "~/lib/hooks/use-hydrated";
import { EditIcon } from "~/ui/icons/edit.gen";

import {
  cellEditGroup,
  cellEditPencil,
  type CellSurface,
  useCellSurface,
} from "./cell-surface";
import { useRowActive } from "./row-activity";

interface CellEditTriggerProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** React 19 ref-as-prop (forwardRef is deprecated). */
  ref?: React.Ref<HTMLButtonElement>;
  /** Open the editor on click or keyboard activation. */
  onStartEdit: () => void;
  /** The children are the whole control (an icon-only pencil trigger). */
  hidePencilIcon?: boolean;
}

const triggerVariants = cva(
  "group relative inline-flex max-w-full min-w-0 items-center gap-1 rounded-sm",
  {
    variants: {
      surface: {
        inline: "hover:bg-muted",
        ledger: "hover:bg-muted",
        // A table shows no hover box; the pencil reveal marks the cell.
        table: "",
      },
      // A value stays selectable so it can be copied out of the cell.
      content: { value: "text-left", icon: "select-none" },
    },
    // A value starts on the same edge as the plain values and links beside
    // it, so the trigger's own padding is pulled back out.
    compoundVariants: [
      { surface: "inline", content: "value", class: "px-2 py-1" },
      {
        surface: "ledger",
        content: "value",
        class: "-ms-2 max-w-[calc(100%+0.5rem)] px-2 py-0.5",
      },
      {
        surface: "table",
        content: "value",
        class: "-mx-1 max-w-[calc(100%+0.5rem)] px-1 py-0.5",
      },
    ],
  },
);

/** A ledger has room to wrap a long name; elsewhere a value is one line. */
const valueVariants = cva("min-w-0", {
  variants: {
    surface: {
      inline: "truncate",
      ledger: "line-clamp-3 break-words",
      table: "truncate",
    },
  },
});

/**
 * The hover pencil of a value trigger: a sibling after the value, except in a
 * table cell, where it overlays the value's trailing edge on hover on a sheet
 * backing so it never collides with truncated text. Touch has no hover, so
 * there it is always shown in flow.
 */
const pencilVariants = cva(
  "pointer-events-none flex size-5 shrink-0 items-center justify-center rounded-sm opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 pointer-coarse:opacity-100",
  {
    variants: {
      surface: {
        inline: "",
        // Out of flow, so an unseen pencil never narrows a fact's value.
        ledger:
          "absolute inset-y-0 left-full my-auto -ml-2 pointer-coarse:static pointer-coarse:ml-0",
        table:
          "absolute inset-y-0 right-0.5 my-auto bg-sheet/95 pointer-coarse:static pointer-coarse:bg-transparent",
      },
    },
  },
);

function surfaceClasses(surface: CellSurface) {
  const focus =
    "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";
  return {
    value: cn(triggerVariants({ surface, content: "value" }), focus),
    icon: cn(triggerVariants({ surface, content: "icon" }), focus),
    label: valueVariants({ surface }),
    pencil: pencilVariants({ surface }),
  };
}

const triggerClasses = {
  table: surfaceClasses("table"),
  inline: surfaceClasses("inline"),
  ledger: surfaceClasses("ledger"),
};

export const cellEditPencilIcon = (
  <EditIcon className="size-3 text-muted-foreground" />
);
const coarsePencilIcon = (
  <EditIcon className="size-3 text-muted-foreground pointer-coarse:text-hairline" />
);

export function useCellEditTriggerPresentation() {
  return {
    hydrated: useHydrated(),
    rowActive: useRowActive(),
    surface: useCellSurface(),
  };
}

type TriggerPresentation = ReturnType<typeof useCellEditTriggerPresentation>;

/**
 * The shared display-mode trigger for editable cells: click or Enter/Space to
 * edit, hover-revealed pencil, and a focus ring.
 *
 * This is a real button. Callers with links or popovers render that rich
 * content beside a pencil-only trigger instead of nesting controls.
 */
export function CellEditTrigger(props: CellEditTriggerProps) {
  const presentation = useCellEditTriggerPresentation();
  return renderCellEditTrigger(props, presentation);
}

/** Build the button directly when the caller already owns the cell's render. */
export function renderCellEditTrigger(
  {
    ref,
    onStartEdit,
    hidePencilIcon,
    className,
    children,
    ...rest
  }: CellEditTriggerProps,
  { rowActive, surface }: TriggerPresentation,
) {
  // Idle table rows skip the hover pencil entirely; see row-activity.
  const classes = triggerClasses[surface];
  const buttonClass = hidePencilIcon ? classes.icon : classes.value;
  return (
    <button
      type="button"
      ref={ref}
      data-cell-edit-trigger=""
      className={className ? cn(buttonClass, className) : buttonClass}
      onClick={(e) => {
        // stopPropagation kept so a trigger click never bubbles to the row's
        // onClick (navigate/open).
        e.stopPropagation();
        e.currentTarget.focus();
        onStartEdit();
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        onStartEdit();
      }}
      {...rest}
    >
      {hidePencilIcon ? (
        rowActive && children
      ) : (
        <>
          <span className={classes.label}>{children}</span>
          {rowActive && (
            <span data-cell-edit-pencil aria-hidden className={classes.pencil}>
              {cellEditPencilIcon}
            </span>
          )}
        </>
      )}
    </button>
  );
}

const INTERACTIVE = "a, button, input, select, textarea, [role='button']";

/**
 * Whether a click on a value drawn beside its edit control means "edit". A
 * link or popover in the value keeps its own click, and so does selected text.
 */
export function clickEditsValue(event: React.MouseEvent<HTMLElement>) {
  const { target, currentTarget } = event;
  return (
    target instanceof Element &&
    // A portal's click bubbles through React but is not on the value.
    currentTarget.contains(target) &&
    target.closest(INTERACTIVE) === null &&
    window.getSelection()?.isCollapsed !== false
  );
}

export type EditTriggerMode = "wrap" | "pencil" | "pencil-wrap";

export function renderCellEditDisplay(
  {
    mode,
    ref,
    onStartEdit,
    children,
    pencilLabel,
    highlightCoarsePencil,
  }: {
    mode: EditTriggerMode;
    ref: React.Ref<HTMLButtonElement>;
    onStartEdit: () => void;
    children: React.ReactNode;
    pencilLabel?: string;
    highlightCoarsePencil?: boolean;
  },
  presentation: TriggerPresentation,
) {
  if (mode === "wrap") {
    return renderCellEditTrigger({ ref, onStartEdit, children }, presentation);
  }

  const { hydrated, surface } = presentation;
  return (
    <span className={cellEditGroup({ surface })}>
      {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- the pencil beside it is the same action by keyboard. */}
      <span
        // A fact edits where it is read; a table row's click opens the row.
        onClick={
          surface === "ledger"
            ? (event) => {
                if (clickEditsValue(event)) onStartEdit();
              }
            : undefined
        }
        className={cn(
          mode === "pencil-wrap"
            ? "min-w-0 break-words whitespace-pre-wrap"
            : "min-w-0 truncate",
          surface === "ledger" && "cursor-text rounded-chip hover:bg-row-hover",
        )}
      >
        {children}
      </span>
      {(hydrated || surface !== "table") &&
        renderCellEditTrigger(
          {
            ref,
            onStartEdit,
            hidePencilIcon: true,
            "aria-label": pencilLabel ?? "Edit value",
            className: cellEditPencil({ surface }),
            children: highlightCoarsePencil
              ? coarsePencilIcon
              : cellEditPencilIcon,
          },
          presentation,
        )}
    </span>
  );
}
