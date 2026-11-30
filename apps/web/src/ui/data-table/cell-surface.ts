import { cva } from "class-variance-authority";
import { createContext, useContext } from "react";

/**
 * Where a shared cell value or editor is drawn. Table cells and detail facts
 * ledgers provide their surface; every other host is `inline`. A shared
 * component picks its variant from this, never from an ancestor selector.
 */
export type CellSurface = "inline" | "table" | "ledger";

const CellSurfaceContext = createContext<CellSurface>("inline");

export const CellSurfaceProvider = CellSurfaceContext.Provider;

export const useCellSurface = (): CellSurface => useContext(CellSurfaceContext);

/**
 * Wrapper for a value with a separate icon-only edit control. Inline, the
 * group hugs its value and the control sits right after it. A table cell has
 * no width to spare, so there the control overlays the value's trailing edge:
 * a reserved but invisible pencil squeezes narrow money and date columns.
 */
export const cellEditGroup = cva(
  "group/cell-edit relative flex min-w-0 items-center",
  {
    variants: {
      surface: { inline: "gap-1", ledger: "gap-1", table: "w-full" },
    },
  },
);

/** The separate edit control inside {@link cellEditGroup}. */
export const cellEditPencil = cva(
  "size-5 shrink-0 justify-center rounded-sm p-0 opacity-0 transition-opacity group-hover/cell-edit:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
  {
    variants: {
      surface: {
        inline: "",
        ledger: "in-[.ledger-row:hover]:opacity-100",
        table: "absolute inset-y-0 right-0 my-auto pointer-coarse:static",
      },
    },
  },
);
