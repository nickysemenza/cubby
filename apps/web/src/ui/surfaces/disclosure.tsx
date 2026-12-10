import { Collapsible } from "@base-ui/react/collapsible";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { cn } from "cn";
import { createContext, useContext, type ReactNode } from "react";

/**
 * Open state for a disclosure. Children mount only while open; `keepMounted`
 * is the caller's explicit acceptance of eager work. Drafts that must survive
 * closing belong to their form owner.
 */
export interface DisclosureState {
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  keepMounted?: boolean;
}

/**
 * A record sheet is a dossier: nothing on it folds. Inside `Unfolded`, every
 * `Disclosure` but a trace (raw diagnostics, technical details, transcripts)
 * prints its summary as a label above its open body. Overlays opened from the
 * sheet (dialogs, popovers, sheets) reset it, so editors keep their folds.
 */
const UnfoldedContext = createContext(false);

export function Unfolded({
  value = true,
  children,
}: {
  value?: boolean;
  children: ReactNode;
}) {
  return (
    <UnfoldedContext.Provider value={value}>
      {children}
    </UnfoldedContext.Provider>
  );
}

/** Root shared with `Section`, whose heading row owns its own trigger layout. */
export function DisclosureRoot({
  state,
  className,
  children,
}: {
  state: DisclosureState;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Collapsible.Root
      defaultOpen={state.defaultOpen ?? false}
      open={state.open}
      onOpenChange={(open) => state.onOpenChange?.(open)}
      className={className}
    >
      {children}
    </Collapsible.Root>
  );
}

/** The chevron and label; `data-panel-open` on the trigger turns the chevron. */
export function DisclosureTrigger({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <Collapsible.Trigger
      className={cn(
        "group/disclosure -my-1 flex min-h-11 min-w-0 items-center gap-1.5 rounded-sm py-1 text-left outline-none hover:text-foreground-strong focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0",
        className,
      )}
    >
      <CaretRightIcon
        aria-hidden
        className="size-3 shrink-0 text-muted-foreground transition-transform duration-(--brand-motion-fast) ease-cozy group-data-[panel-open]/disclosure:rotate-90"
      />
      <span className="min-w-0 break-words">{children}</span>
    </Collapsible.Trigger>
  );
}

export function DisclosureBody({
  keepMounted,
  className,
  children,
}: {
  keepMounted?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Collapsible.Panel
      keepMounted={keepMounted}
      className={cn(
        "transition-opacity duration-(--brand-motion-fast) ease-cozy data-ending-style:opacity-0 data-ending-style:duration-(--brand-motion-exit) data-starting-style:opacity-0",
        className,
      )}
    >
      {children}
    </Collapsible.Panel>
  );
}

/**
 * One collapsible detail: a sentence-case summary row with a chevron, an
 * optional quiet `meta` (count, status) and `aside` controls that sit beside
 * the trigger rather than inside it, so using them never toggles the body.
 */
export function Disclosure({
  summary,
  meta,
  aside,
  trace = false,
  keepFolded = false,
  className,
  children,
  ...state
}: DisclosureState & {
  summary: ReactNode;
  meta?: ReactNode;
  aside?: ReactNode;
  /** Raw diagnostics, technical details or a transcript: it folds even on a record sheet. */
  trace?: boolean;
  /** Keep this auxiliary drawer folded even inside an `Unfolded` record dossier. */
  keepFolded?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const unfolded = useContext(UnfoldedContext) && !trace && !keepFolded;
  const summaryRow = (label: ReactNode) => (
    <div
      data-slot="disclosure-summary"
      className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm font-medium text-foreground"
    >
      {label}
      {meta != null && (
        <span className="font-mono text-xs font-normal text-muted-foreground tabular-nums">
          {meta}
        </span>
      )}
      {aside != null && (
        <div className="ml-auto flex flex-wrap items-center gap-2">{aside}</div>
      )}
    </div>
  );
  if (unfolded)
    return (
      <div className={cn("min-w-0", className)}>
        {summaryRow(<span className="min-w-0 break-words">{summary}</span>)}
        <div className="pt-1">{children}</div>
      </div>
    );
  return (
    <DisclosureRoot state={state} className={cn("min-w-0", className)}>
      {summaryRow(<DisclosureTrigger>{summary}</DisclosureTrigger>)}
      <DisclosureBody keepMounted={state.keepMounted} className="pt-1 pl-4.5">
        {children}
      </DisclosureBody>
    </DisclosureRoot>
  );
}
