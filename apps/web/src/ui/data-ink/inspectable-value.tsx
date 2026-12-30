import { cn } from "cn";
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { copyTextWithToast } from "~/lib/clipboard";
import { Button } from "~/ui/primitives/button";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "~/ui/primitives/popover";

const PREVIEW_DELAY = 300;
const triggerClass =
  "max-w-full cursor-help rounded-sm text-left underline decoration-muted-foreground/50 decoration-dotted underline-offset-4 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring";

/** Explicit readable/raw pairs only; essential information stays in the label. */
export function InspectableValue({
  children,
  value,
  className,
}: {
  children: ReactNode;
  value: string;
  className?: string;
}) {
  const [activated, setActivated] = useState(false);
  const [mode, setMode] = useState<"closed" | "preview" | "pinned">("closed");
  const triggerId = useId();
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const restoreFocus = useRef(false);
  const mountedTrigger = useRef<HTMLButtonElement>(null);

  const cancelHover = () => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
  };
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  useLayoutEffect(() => {
    if (!activated || !restoreFocus.current) return;
    restoreFocus.current = false;
    mountedTrigger.current?.focus({ preventScroll: true });
  }, [activated]);

  // Mount only a plain button at rest so repeated table cells pay zero Popover fibers.
  if (!activated) {
    return (
      <button
        id={triggerId}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={false}
        className={cn(triggerClass, className)}
        onPointerEnter={(event) => {
          cancelHover();
          const trigger = event.currentTarget;
          if (
            event.pointerType === "touch" ||
            trigger.closest("[data-table-scrolling]")
          )
            return;
          hoverTimer.current = setTimeout(() => {
            if (
              !trigger.isConnected ||
              trigger.closest("[data-table-scrolling]")
            )
              return;
            setActivated(true);
            setMode("preview");
          }, PREVIEW_DELAY);
        }}
        onPointerLeave={cancelHover}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) {
            cancelHover();
            restoreFocus.current = true;
            setActivated(true);
            setMode("preview");
          }
        }}
        onClick={(event) => {
          cancelHover();
          restoreFocus.current = event.currentTarget === document.activeElement;
          setActivated(true);
          setMode("pinned");
        }}
      >
        {children}
        <span className="sr-only"> — inspect raw value</span>
      </button>
    );
  }
  return (
    <Popover
      open={mode !== "closed"}
      triggerId={triggerId}
      onOpenChange={(next, details) => {
        if (!next && details.reason === "trigger-hover" && mode === "pinned")
          return;
        if (details.reason === "trigger-press") {
          // A press pins a preview even when the primitive proposes closing it.
          setMode(mode === "pinned" ? "closed" : "pinned");
          return;
        }
        setMode(next ? "preview" : "closed");
      }}
    >
      <PopoverTrigger
        id={triggerId}
        ref={mountedTrigger}
        openOnHover={mode !== "pinned"}
        delay={PREVIEW_DELAY}
        closeDelay={150}
        onFocus={(event) => {
          // Pointer focus must not turn a hover preview into a toggle before click.
          const from = event.relatedTarget;
          if (
            from instanceof Element &&
            from.closest('[data-slot="popover-content"]')
          )
            return;
          if (
            mode !== "pinned" &&
            event.currentTarget.matches(":focus-visible")
          )
            setMode("preview");
        }}
        className={cn(triggerClass, className)}
      >
        {children}
        <span className="sr-only"> — inspect raw value</span>
      </PopoverTrigger>
      <PopoverContent align="start" initialFocus={false}>
        <PopoverTitle className="text-xs text-muted-foreground">
          Raw value
        </PopoverTitle>
        <code className="text-xs break-all whitespace-pre-wrap select-text">
          {value}
        </code>
        <Button
          variant="outline"
          size="sm"
          onClick={() => copyTextWithToast(value, "Raw value copied")}
        >
          Copy raw value
        </Button>
      </PopoverContent>
    </Popover>
  );
}
