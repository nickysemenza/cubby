import { cn } from "cn";
import { Fragment, type ReactNode } from "react";

type PageHeaderProps = {
  /** Omitted only where the shell already names the page (a hub tab). */
  title?: ReactNode;
  /** Heading element level; defaults to `h1`. Use `h3` inside specimens/previews. */
  headingAs?: "h1" | "h2" | "h3";
  /**
   * `stacked`: facts on their own line under the title (record details, Home).
   * `inline`: facts beside the title on one row (list and tool pages).
   */
  layout: "stacked" | "inline";
  /** Wayfinding above the title: a record's trail, a tool page's parent. */
  breadcrumb?: ReactNode;
  /** A small identity thumbnail beside the title block. */
  media?: ReactNode;
  /** One status chip beside the title. */
  status?: ReactNode;
  /**
   * Quiet facts joined by middots; a value the reader scans for is wrapped in
   * `<strong>` and reads in foreground weight ("Last purchase <strong>Oct
   * 12</strong>").
   */
  facts?: readonly ReactNode[];
  /** One muted sentence under the title (Home). */
  description?: ReactNode;
  /** Inline only: page-owned query tools between identity and actions. */
  tools?: ReactNode;
  /** Inline only: content before the identity, such as saved-view tabs on a hub tab. */
  lead?: ReactNode;
  /** Edit and one ink primary; anything further belongs in overflow. */
  actions?: ReactNode;
  /** Full-width content under the header: key numbers, saved-view tabs. */
  below?: ReactNode;
  className?: string;
  "data-testid"?: string;
};

/**
 * Every page's identity. The parts are optional; their look is not: a 20px
 * semibold title, a 12px facts line, actions on the right that wrap before
 * squeezing the title.
 */
export function PageHeader({
  title,
  headingAs: Heading = "h1",
  layout,
  breadcrumb,
  media,
  status,
  facts,
  description,
  tools,
  lead,
  actions,
  below,
  className,
  "data-testid": testId,
}: PageHeaderProps) {
  const factLine = facts?.length ? <FactLine facts={facts} /> : null;
  const actionGroup = actions != null && (
    <div className="flex max-w-full flex-wrap items-center gap-1 print:hidden">
      {actions}
    </div>
  );
  const heading = title != null && (
    <Heading className="min-w-0 heading-page wrap-anywhere">{title}</Heading>
  );
  if (layout === "inline") {
    return (
      <header
        data-slot="page-header"
        data-layout="inline"
        data-testid={testId}
        className={cn("min-w-0", className)}
      >
        {breadcrumb != null && (
          <div className="mb-1 min-w-0 text-xs/4 wrap-anywhere text-muted-foreground">
            {breadcrumb}
          </div>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          {lead}
          {(heading || status != null || factLine) && (
            <div
              data-slot="page-header-identity"
              className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
            >
              {heading}
              {status}
              {factLine}
            </div>
          )}
          {tools != null && (
            <div className="flex min-w-0 flex-1 items-center gap-1 max-md:basis-full md:min-w-64 max-md:[&:has([data-workbench-utilities]:empty):not(:has([data-workbench-controls]:not(:empty)))]:hidden">
              {tools}
            </div>
          )}
          {actionGroup && (
            <div className="ml-auto max-w-full min-w-0">{actionGroup}</div>
          )}
        </div>
        {below}
      </header>
    );
  }
  return (
    <header
      data-slot="page-header"
      data-layout="stacked"
      data-testid={testId}
      className={cn("min-w-0", className)}
    >
      <div className="min-w-0">
        {breadcrumb != null && (
          <div className="min-w-0 text-xs/4 wrap-anywhere text-muted-foreground">
            {breadcrumb}
          </div>
        )}
        {/* Identity has a minimum basis so actions wrap before the title. */}
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-[1_1_20rem] items-start gap-2">
            {media != null && <div className="shrink-0">{media}</div>}
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
              {heading}
              {status}
            </div>
          </div>
          {actionGroup && (
            <div className="max-w-full min-w-0 max-sm:basis-full">
              {actionGroup}
            </div>
          )}
        </div>
        {factLine && <div className="mt-0.5">{factLine}</div>}
        {description != null && (
          <p className="min-w-0 text-sm/5 wrap-anywhere text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {below}
    </header>
  );
}

function FactLine({ facts }: { facts: readonly ReactNode[] }) {
  return (
    <p className="flex min-w-0 flex-wrap items-center text-xs/4 text-muted-foreground [&_.money]:font-mono [&_strong]:font-semibold [&_strong]:text-foreground">
      {facts.map((fact, index) => (
        // Facts are positional; the caller's order is their identity.
        // eslint-disable-next-line react/no-array-index-key
        <Fragment key={index}>
          {index > 0 && (
            <span aria-hidden className="whitespace-pre">
              {" · "}
            </span>
          )}
          <span className="inline-flex max-w-full min-w-0 items-center gap-1 wrap-anywhere [&_.money]:whitespace-nowrap">
            {fact}
          </span>
        </Fragment>
      ))}
    </p>
  );
}

export function PageBand({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "px-2 pt-2 pb-3 md:mb-3 md:flex md:min-h-(--app-sidebar-header-height) md:flex-col md:justify-center md:border-b md:border-border md:bg-sidebar md:px-4 md:py-1",
        className,
      )}
    >
      {children}
    </div>
  );
}

export type PageLayout = "contained" | "full" | "viewport";

interface PageWrapperProps {
  children: ReactNode;
  className?: string;
  layout?: PageLayout;
}

export const PageWrapper = ({
  children,
  className,
  layout = "contained",
}: PageWrapperProps) => {
  return (
    <div
      className={cn(
        "w-full min-w-0",
        // The ordinary reading measure caps at 80rem (90rem on large screens).
        // Dense tables opt into `full`; immersive tools reserve the viewport
        // between the shell's fixed top and bottom chrome.
        layout === "contained" &&
          "mx-auto max-w-7xl px-2 pt-2 md:px-4 2xl:max-w-[90rem]",
        layout === "viewport" &&
          "h-[calc(100dvh-var(--app-chrome-top)-var(--app-chrome-bottom)-var(--app-hub-row,0px))] overflow-hidden",
        className,
      )}
    >
      {children}
    </div>
  );
};
