import { cn } from "cn";
import { type ReactNode, useId } from "react";

import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";

import {
  DisclosureBody,
  DisclosureRoot,
  DisclosureTrigger,
} from "./disclosure";

import "./section-frame.css";

export interface SectionFrameProps {
  /** The DOM id: what a link to this section lands on. */
  id?: string;
  title: string;
  /** `side`: the quieter heading of a side column. */
  place?: "main" | "side";
  /** Beside the title: how many rows it holds. */
  count?: ReactNode;
  /** One line that stands for the body while the section is folded shut. */
  summary?: ReactNode;
  /** Quiet commands at the heading's end: Add, View all, Why. */
  actions?: ReactNode;
  /** The body has nothing to show yet, so a loading line holds its place. */
  loading?: boolean;
  /** A failed read. It shows above whatever did load. */
  failure?: { error: unknown; onRetry: () => void } | null;
  /**
   * Folds the body under its heading. Pass it for as long as the section can
   * fold: `pinned` holds it open without a trigger, so the body stays the same
   * instance where the fold does not apply.
   */
  fold?: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    keepMounted?: boolean;
    pinned?: boolean;
  };
  /** The body draws its own heading, so the frame only names the region. */
  untitled?: boolean;
  /** Stays mounted without being drawn: another tab is open. */
  hidden?: boolean;
  children?: ReactNode;
}

/**
 * One section of a record: a heading with its count and commands, then the
 * body. Frames stack on one shared surface and rule themselves from each
 * other, so a section never draws its own card.
 */
export function SectionFrame({
  id,
  title,
  place = "main",
  count,
  summary,
  actions,
  loading = false,
  failure,
  fold,
  untitled = false,
  hidden = false,
  children,
}: SectionFrameProps) {
  const titleId = useId();
  const Heading = place === "main" ? "h2" : "h3";
  const open = fold === undefined || fold.pinned === true || fold.open;
  const shut = !open && summary != null;
  const heading = (
    <div
      data-slot="section-frame-heading"
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
    >
      <Heading
        id={titleId}
        className={cn(
          "min-w-0 font-semibold wrap-anywhere text-foreground-strong",
          place === "main" ? "text-base/5" : "text-sm/5",
        )}
      >
        {fold && !fold.pinned ? (
          <DisclosureTrigger>{title}</DisclosureTrigger>
        ) : (
          title
        )}
      </Heading>
      {count != null ? (
        <span className="-ms-1 font-mono text-xs/5 text-muted-foreground tabular-nums">
          {count}
        </span>
      ) : null}
      {/* Beside the title where there is room, else its own line under the title's text. */}
      {shut ? (
        <div
          data-slot="section-frame-summary"
          className={cn(
            "order-last min-w-0 basis-full truncate ps-4.5 text-xs text-muted-foreground tabular-nums empty:hidden",
            place === "main" &&
              "md:order-none md:flex-1 md:basis-0 md:ps-0 md:text-end",
          )}
        >
          {summary}
        </div>
      ) : null}
      {actions != null ? (
        <div
          data-slot="section-frame-actions"
          className="-my-1 ms-auto flex max-w-full min-w-0 flex-wrap items-center gap-1 empty:hidden"
        >
          {actions}
        </div>
      ) : null}
    </div>
  );
  const body = (
    <div
      data-slot="section-frame-body"
      className={cn(
        "min-w-0 empty:hidden",
        !untitled && (place === "main" ? "mt-2.5" : "mt-2"),
      )}
    >
      {failure ? (
        <InlineLoadFailure error={failure.error} onRetry={failure.onRetry} />
      ) : null}
      {loading ? <LoadingLine /> : children}
    </div>
  );
  return (
    <section
      id={id}
      tabIndex={-1}
      aria-label={untitled ? title : undefined}
      aria-labelledby={untitled ? undefined : titleId}
      aria-busy={loading || undefined}
      data-detail-section
      data-section-title={title}
      data-place={place}
      hidden={hidden}
      className="section-frame"
    >
      {fold ? (
        <DisclosureRoot state={{ ...fold, open }}>
          {untitled && fold.pinned ? null : heading}
          {!open && failure ? (
            <div
              className={cn("min-w-0", place === "main" ? "mt-2.5" : "mt-2")}
            >
              <InlineLoadFailure
                error={failure.error}
                onRetry={failure.onRetry}
              />
            </div>
          ) : null}
          <DisclosureBody keepMounted={fold.keepMounted}>{body}</DisclosureBody>
        </DisclosureRoot>
      ) : (
        <>
          {untitled ? null : heading}
          {body}
        </>
      )}
    </section>
  );
}
