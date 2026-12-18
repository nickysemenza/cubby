import { cn } from "cn";
import type { ReactNode } from "react";

import { DomainDot, type SunroomDomainTone } from "~/ui/domain/icon-tile";
import { Skeleton } from "~/ui/primitives/skeleton";
import { Panel } from "~/ui/surfaces/panel";

import "~/ui/data-ink/table/record-workspace.css";

/**
 * One Today section on the canvas: a plain title with an optional quiet link
 * beside it, then hairline sheets. No tray wraps the sheets. The section
 * title is the page's second level, so it reads a step above the 14px
 * headings inside the sheets below it.
 */
export function TodaySection({
  id,
  title,
  domain,
  count,
  action,
  className,
  children,
}: {
  id: string;
  title: ReactNode;
  /** Optional Sunroom domain hue dot beside the section title. */
  domain?: SunroomDomainTone;
  /** A short badge or figure after the title. */
  count?: ReactNode;
  /** A quiet link to the full page, named for where it goes. */
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className={cn("flex min-w-0 flex-col gap-1.5", className)}
    >
      <div className="flex min-h-7 min-w-0 items-baseline justify-between gap-2 px-0.5">
        <div className="flex min-w-0 items-baseline gap-2">
          {domain ? (
            <DomainDot domain={domain} className="size-2 self-center" />
          ) : null}
          <h2
            id={id}
            className="truncate text-[0.9375rem]/5 font-[650] tracking-[-0.015em] text-foreground-strong"
          >
            {title}
          </h2>
          {count}
        </div>
        {action ? (
          <div className="flex shrink-0 items-center text-xs text-muted-foreground [&_a]:rounded-sm [&_a]:outline-none [&_a]:hover:text-foreground [&_a]:hover:underline [&_a]:focus-visible:ring-2 [&_a]:focus-visible:ring-ring max-md:[&_a]:inline-flex max-md:[&_a]:min-h-11 max-md:[&_a]:items-center">
            {action}
          </div>
        ) : null}
      </div>
      {children}
    </section>
  );
}

/**
 * One hairline Today sheet. Section headings inside it (Coming up, Arriving,
 * What changed, Cubby handled, nutrition, Your views) read at 14px over a
 * soft hairline, so every sheet title sits one step under its section.
 */
export function HomeCard({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <Panel
      tone="default"
      flush
      className={cn(
        "px-3.5 py-2.5 [&_[data-slot=section-heading]]:border-hairline-soft [&_[data-slot=section-heading]_h2]:text-sm/4.5 [&_[data-slot=section-heading]_h2]:tracking-[-0.01em] [&_[data-slot=section-heading]_h2]:text-foreground-strong",
        className,
      )}
    >
      {children}
    </Panel>
  );
}

/** Home's ruled rows: one 32px line each, a hairline under every row. */
export function HomeList({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <ul aria-label={label} className="min-w-0">
      {children}
    </ul>
  );
}

export function HomeRow({
  leading,
  trailing,
  className,
  children,
}: {
  /** A quiet 52px label column: a day, a meal slot, a month. */
  leading?: ReactNode;
  trailing?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <li
      className={cn(
        "flex min-h-(--table-row-height) min-w-0 items-center gap-2 border-b border-hairline-soft text-sm last:border-b-0 max-md:min-h-11",
        className,
      )}
    >
      {leading != null && (
        <span className="w-13 shrink-0 truncate text-xs text-muted-foreground">
          {leading}
        </span>
      )}
      <span className="flex min-w-0 flex-1 items-center gap-1">{children}</span>
      {trailing != null && (
        <span className="flex shrink-0 items-center gap-2 text-right tabular-nums">
          {trailing}
        </span>
      )}
    </li>
  );
}

/**
 * One ledger line with nothing to open: a name, its one-line digest and the
 * figure on the right. Without a digest the name takes its place.
 */
export function HomeLedgerLine({
  name,
  digest,
  figure,
}: {
  name: ReactNode;
  digest?: ReactNode;
  figure?: ReactNode;
}) {
  return (
    <li className="record-ledger-line">
      <span
        className={cn(
          "record-ledger-name flex items-center gap-1.5",
          digest == null && "col-span-2",
        )}
      >
        {name}
      </span>
      {digest != null && <span className="record-ledger-digest">{digest}</span>}
      <span className="record-ledger-figure col-start-3 text-right">
        {figure}
      </span>
    </li>
  );
}

export function HomeRowsLoading({
  label,
  rows = 3,
}: {
  label: string;
  rows?: number;
}) {
  return (
    <output aria-label={label} className="block">
      {Array.from({ length: rows }, (_, index) => (
        <span
          key={index}
          className="flex min-h-8 items-center border-b border-hairline-soft last:border-b-0 max-md:min-h-11"
        >
          <Skeleton className="h-4 w-3/5" />
        </span>
      ))}
    </output>
  );
}
