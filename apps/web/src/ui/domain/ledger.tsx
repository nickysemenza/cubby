import { cn } from "cn";
import { createContext, type HTMLAttributes, useContext } from "react";

import "./ledger.css";

const LedgerContext = createContext<"facts" | "records" | "columns" | null>(
  null,
);
const LedgerRowContext = createContext(false);

export const useInLedger = () => useContext(LedgerContext) !== null;
export const useInLedgerRow = () => useContext(LedgerRowContext);

/** Shared row geometry; record links, editing, commands and evidence stay with callers. */
export function Ledger({
  as: Component = "ul",
  variant = "records",
  className,
  ...props
}: HTMLAttributes<HTMLElement> & {
  as?: "ul" | "dl" | "div";
  /** `columns`: records whose facts align under a header (see `RecordList` `columns`). */
  variant?: "facts" | "records" | "columns";
}) {
  return (
    <div className="ledger-container min-w-0">
      <LedgerContext.Provider value={variant}>
        <Component
          data-ledger={variant}
          className={cn("ledger", className)}
          {...props}
        />
      </LedgerContext.Provider>
    </div>
  );
}

export function LedgerRow({
  as: Component = "li",
  className,
  children,
  ...props
}: HTMLAttributes<HTMLElement> & { as?: "li" | "div" }) {
  // A row outside a Ledger loses its subgrid columns and misaligns silently.
  const ledger = useContext(LedgerContext);
  if (import.meta.env.DEV && ledger === null) {
    throw new Error("LedgerRow must render inside a Ledger");
  }
  return (
    <LedgerRowContext.Provider value={true}>
      <Component className={cn("ledger-row", className)} {...props}>
        {children}
      </Component>
    </LedgerRowContext.Provider>
  );
}

/** Native tags keep description-list semantics; slot names express alignment, not behavior. */
export function LedgerCell({
  as: Component = "span",
  slot,
  className,
  ...props
}: HTMLAttributes<HTMLElement> & {
  as?: "span" | "div" | "dt" | "dd";
  slot:
    | "leading"
    | "primary"
    | "secondary"
    | "trailing"
    | "actions"
    | "detail"
    | "facts"
    | "group";
}) {
  return (
    <Component
      data-ledger-slot={slot}
      className={cn("min-w-0", className)}
      {...props}
    />
  );
}
