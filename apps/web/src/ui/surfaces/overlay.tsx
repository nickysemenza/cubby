import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { cn } from "cn";
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";

import { useIsMobile } from "~/lib/hooks/use-mobile";
import { Alert } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "~/ui/primitives/dialog";
import { Kbd } from "~/ui/primitives/kbd";
import { Sheet, SheetContent, SheetTitle } from "~/ui/primitives/sheet";
import { Spinner } from "~/ui/primitives/spinner";

import { useContinuumKeys } from "./peek-popover";

type OverlayAction = {
  label: string;
  pendingLabel?: string;
  pending?: boolean;
  disabled?: boolean;
  variant?: ComponentProps<typeof Button>["variant"];
} &
  /** Native submission preserves Enter, browser validation and form ownership. */
  (
    | { form: string; onClick?: never }
    | { form?: never; onClick: () => void | Promise<void> }
  );

function PhoneActionBar({
  title,
  cancel,
  cancelLabel,
  busy,
  submitLabel,
  destructive,
  submitProps,
}: {
  title: ReactNode;
  cancel: () => void;
  cancelLabel?: string;
  busy: boolean;
  submitLabel?: string;
  destructive: boolean;
  submitProps: {
    form: string | undefined;
    onClick: (() => void) | undefined;
    disabled: boolean | undefined;
  };
}) {
  return (
    <div className="flex min-h-[52px] shrink-0 items-center justify-between gap-2 border-b px-3 py-1">
      <button
        type="button"
        onClick={cancel}
        disabled={busy}
        className="min-h-11 max-w-[35%] min-w-11 rounded-chip text-sm break-words text-primary outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:opacity-50"
      >
        {cancelLabel ?? "Cancel"}
      </button>
      <DialogTitle className="min-w-0 flex-1 truncate text-center text-base font-semibold tracking-[-0.01em]">
        {title}
      </DialogTitle>
      <button
        type={submitProps.form ? "submit" : "button"}
        {...submitProps}
        className={cn(
          "inline-flex min-h-11 max-w-[35%] min-w-11 items-center justify-center gap-1 rounded-chip text-sm font-semibold break-words outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:opacity-50",
          destructive ? "text-destructive" : "text-primary",
        )}
      >
        {busy && <Spinner size="sm" aria-hidden="true" />}
        {submitLabel}
      </button>
    </div>
  );
}

function overlayBodyClassName(
  bodyMode: "scroll" | "form",
  hasTrailingBar: boolean,
) {
  if (bodyMode === "form") return "min-h-0 min-w-0 flex-1 flex flex-col";
  return cn(
    "min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4",
    !hasTrailingBar && "pb-[calc(1rem+env(safe-area-inset-bottom))]",
  );
}

function OverlayActionsBar({
  primary,
  cancelLabel,
  busy,
  cancel,
  submitProps,
  submitLabel,
  sheet,
  hasFooter,
}: {
  primary?: OverlayAction;
  cancelLabel?: string;
  busy: boolean;
  cancel: () => void;
  submitProps: {
    form: string | undefined;
    onClick: (() => void) | undefined;
    disabled: boolean | undefined;
  };
  submitLabel?: string;
  sheet: boolean;
  hasFooter: boolean;
}) {
  return (
    <div
      data-slot="overlay-actions"
      className={cn(
        "flex shrink-0 items-center justify-end gap-2 border-t border-hairline-soft px-4 py-2",
        !hasFooter && "pb-[calc(0.5rem+env(safe-area-inset-bottom))]",
        !sheet && !hasFooter && "rounded-b-sheet",
      )}
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={cancel}
        disabled={busy}
      >
        {cancelLabel ?? "Cancel"}
      </Button>
      {primary && (
        <Button
          type={primary.form ? "submit" : "button"}
          {...submitProps}
          variant={primary.variant}
          size="sm"
        >
          {busy && <Spinner size="sm" aria-hidden="true" />}
          {submitLabel}
        </Button>
      )}
    </div>
  );
}

/** Ordinary modal and workspace panel presentation. The owner supplies actions
 * directly; a child form never registers or relocates its footer through effects. */
export function Overlay({
  open,
  onOpenChange,
  title,
  description,
  size = "sm",
  placement = "dialog",
  finalFocus,
  keepMounted,
  trigger,
  primary,
  pending = false,
  onCancel,
  cancelLabel,
  summary,
  error,
  footer,
  bodyMode = "scroll",
  className,
  "data-theme": theme,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  size?: ComponentProps<typeof DialogContent>["size"];
  placement?: "dialog" | "panel";
  finalFocus?: ComponentProps<typeof DialogContent>["finalFocus"];
  /** Retain dialog contents while temporarily showing another surface. */
  keepMounted?: boolean;
  trigger?: ReactNode;
  primary?: OverlayAction;
  /** Whole-body writes without a primary button also block user dismissal. */
  pending?: boolean;
  onCancel?: () => void;
  cancelLabel?: string;
  summary?: ReactNode;
  error?: ReactNode;
  /** Auxiliary content for read-only or independent-row surfaces. */
  footer?: ReactNode;
  bodyMode?: "scroll" | "form";
  className?: string;
  /** Carry a locally scoped appearance across the portal. */
  "data-theme"?: "light" | "dark";
  children?: ReactNode;
}) {
  const isMobile = useIsMobile();
  const [running, setRunning] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const runningRef = useRef(false);
  useEffect(() => {
    if (!open) setActionError(null);
  }, [open]);
  const diagnostic = actionError ?? error;
  const busy = pending || primary?.pending === true || running;
  const blocked = () => busy || runningRef.current;
  const cancel = () => {
    if (blocked()) return;
    if (onCancel) onCancel();
    else onOpenChange(false);
  };
  const run = async () => {
    if (blocked() || primary?.disabled) return;
    runningRef.current = true;
    setRunning(true);
    setActionError(null);
    try {
      await primary?.onClick?.();
    } catch (failure) {
      setActionError(getErrorMessage(failure));
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  };
  const phoneActions = isMobile && primary != null;
  const hasActionsBar = Boolean(
    (primary && !phoneActions) || (!primary && cancelLabel),
  );
  const hasFooter = Boolean(footer);
  const sheet = size !== "viewport" && (isMobile || placement === "panel");
  const submitLabel = busy
    ? (primary?.pendingLabel ?? "Saving…")
    : primary?.label;
  const submitDisabled = busy || primary?.disabled;
  const submitProps = {
    form: primary?.form,
    onClick: primary?.form ? undefined : run,
    disabled: submitDisabled,
  };
  const Content = sheet ? SheetContent : DialogContent;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && blocked()) return;
        if (next) setActionError(null);
        onOpenChange(next);
      }}
    >
      {trigger}
      <Content
        {...(sheet
          ? { side: isMobile ? ("bottom" as const) : ("right" as const) }
          : { size, keepMounted, instant: size === "viewport" })}
        finalFocus={finalFocus}
        data-theme={theme}
        showCloseButton={!phoneActions}
        closeDisabled={busy}
        aria-busy={busy || undefined}
        className={cn(
          "flex flex-col gap-0 overflow-visible p-0",
          isMobile &&
            "data-[side=bottom]:overflow-visible data-[side=bottom]:pb-0",
          phoneActions &&
            "data-[side=bottom]:h-[var(--app-viewport-height,100dvh)] data-[side=bottom]:rounded-t-none data-[side=bottom]:border-t-0",
          placement === "panel" && "max-h-[90dvh] md:max-h-none",
          className,
        )}
      >
        {phoneActions ? (
          <PhoneActionBar
            title={title}
            cancel={cancel}
            cancelLabel={cancelLabel}
            busy={busy}
            submitLabel={submitLabel}
            destructive={primary.variant === "destructive"}
            submitProps={submitProps}
          />
        ) : (
          <header
            className={cn(
              "shrink-0 space-y-1 border-b border-hairline-soft py-3 pr-12 pl-4",
              !sheet && "rounded-t-sheet",
            )}
          >
            <DialogTitle>{title}</DialogTitle>
            {description && (
              <DialogDescription>{description}</DialogDescription>
            )}
          </header>
        )}
        <div
          className={overlayBodyClassName(bodyMode, hasActionsBar || hasFooter)}
        >
          {phoneActions && description && (
            <DialogDescription className="px-4 pt-3">
              {description}
            </DialogDescription>
          )}
          {children}
          {summary && (
            <div className="shrink-0 px-4 py-2 text-xs text-muted-foreground">
              {summary}
            </div>
          )}
          {diagnostic && (
            <Alert
              variant="destructive"
              tabIndex={0}
              aria-label="Error details"
              className="mx-4 my-2 max-h-[30dvh] w-auto shrink-0 overflow-y-auto overscroll-contain [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {diagnostic}
            </Alert>
          )}
        </div>
        {hasActionsBar && (
          <OverlayActionsBar
            primary={primary}
            cancelLabel={cancelLabel}
            busy={busy}
            cancel={cancel}
            submitProps={submitProps}
            submitLabel={submitLabel}
            sheet={sheet}
            hasFooter={hasFooter}
          />
        )}
        {footer && (
          <div
            data-slot="overlay-footer"
            className="shrink-0 border-t px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]"
          >
            {footer}
          </div>
        )}
      </Content>
    </Dialog>
  );
}

/**
 * Level 2 of the detail continuum: a 44% right slide-over sheet that holds a
 * record's full inspector over the list. J/K keep stepping the list's current
 * row underneath, Esc closes, and ⌘Enter or the footer CTA opens the dossier.
 */
export function NestedSheet({
  open,
  title,
  onClose,
  onPrev,
  onNext,
  onOpenFull,
  showCloseButton = true,
  children,
}: {
  open: boolean;
  /** The sheet's accessible title ("Product PRD-4K7M"). */
  title: string;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  /** Absent when the record has no dossier route. */
  onOpenFull?: () => void;
  /** Defaults to true; pass false when the child renders its own close chrome (e.g. SidePanel). */
  showCloseButton?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useContinuumKeys(ref, open, { onPrev, onNext, onOpenFull });
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        ref={ref}
        side="right"
        variant="floating"
        showCloseButton={showCloseButton}
        data-nested-sheet=""
        className="p-0"
      >
        <SheetTitle className="sr-only">{title}</SheetTitle>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {children}
        </div>
        {onOpenFull ? (
          <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-well px-4 py-2">
            <Button size="sm" onClick={onOpenFull}>
              Open record{" "}
              <Kbd className="bg-primary-foreground/20 text-primary-foreground">
                ⌘↵
              </Kbd>
            </Button>
          </footer>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
