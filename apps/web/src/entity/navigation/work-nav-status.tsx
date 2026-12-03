import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { useQuery } from "@tanstack/react-query";

import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatCount } from "~/lib/number-format";
import { useHydrated } from "~/ui/hooks/use-hydrated";

/**
 * Quiet by default: healthy work shows nothing at any backlog size, and a failed
 * read claims nothing here because the page itself says the status is unknown.
 * It never polls; this read must not keep a scale-to-zero database awake.
 * Shell chrome renders before any page loader's reads settle, so the signal
 * stays empty until hydration even when a page streamed the same reads.
 */
function useWorkNavStatus() {
  const hydrated = useHydrated();
  const { data } = useQuery({
    ...workQueue.status.queryOptions({}),
    refetchInterval: false,
  });
  // Home's Needs-you read: one cached query, one count.
  const needsYou = useQuery({
    ...machinery.needsYou.queryOptions({ summary: true }),
    refetchInterval: false,
  });
  // The count is the last good publication; Home and Work say how old.
  if (!hydrated) return { needsYou: 0, stuck: false, behind: false };
  return {
    needsYou: needsYou.data?.count ?? 0,
    stuck: Boolean(data?.stuckCount),
    behind: needsYou.isError,
  };
}

/** The Work row's trailing signal: a static warning glyph, then the needs-you count. */
export function WorkNavStatus() {
  const { needsYou, stuck, behind } = useWorkNavStatus();
  if (!needsYou && !stuck && !behind) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1 pl-1 font-mono text-xs text-foreground-strong tabular-nums">
      {stuck || behind ? (
        <>
          <WarningIcon
            aria-hidden
            className="size-3.5 shrink-0 text-warning-ink"
          />
          <span className="sr-only">
            {[
              stuck ? "background work stuck" : null,
              behind ? "needs you out of date" : null,
            ]
              .filter(Boolean)
              .join(", ")}
          </span>
        </>
      ) : null}
      {needsYou ? (
        <>
          <span aria-hidden="true">{formatCount(needsYou)}</span>
          <span className="sr-only">{formatCount(needsYou)} need you</span>
        </>
      ) : null}
    </span>
  );
}

/**
 * One part of the same signal on a Work tab: Overview carries the needs-you
 * count, Background the stuck glyph. Same cached reads, no extra request.
 */
export function WorkTabStatus({ part }: { part: "needsYou" | "stuck" }) {
  const { needsYou, stuck } = useWorkNavStatus();
  if (part === "needsYou") {
    if (!needsYou) return null;
    return (
      <span className="font-mono text-xs font-normal text-muted-foreground tabular-nums">
        <span aria-hidden="true">{formatCount(needsYou)}</span>
        <span className="sr-only">, {formatCount(needsYou)} need you</span>
      </span>
    );
  }
  if (!stuck) return null;
  return (
    <>
      <WarningIcon aria-hidden className="size-3.5 shrink-0 text-warning-ink" />
      <span className="sr-only">, background work stuck</span>
    </>
  );
}

/** The collapsed rail's form of the same signal, labelled for its icon-only link. */
export function WorkNavDot() {
  const { needsYou, stuck, behind } = useWorkNavStatus();
  if (!needsYou && !stuck && !behind) return null;
  return (
    <span
      className={`absolute top-1 right-1 size-1.5 rounded-full ${stuck || behind ? "bg-warning-ink" : "bg-foreground-strong"}`}
    >
      <span className="sr-only">
        {[
          needsYou ? `${formatCount(needsYou)} need you` : null,
          stuck ? "background work stuck" : null,
          behind ? "needs you out of date" : null,
        ]
          .filter(Boolean)
          .join(", ")}
      </span>
    </span>
  );
}
