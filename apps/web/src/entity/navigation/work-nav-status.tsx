import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { useQuery } from "@tanstack/react-query";

import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { formatCount } from "~/lib/number-format";
import { useHydrated } from "~/ui/hooks/use-hydrated";

import {
  BadgeLink,
  BadgeWarning,
  useBadgeMayBeStale,
  type BadgeLinkProps,
} from "./badge-link";

/**
 * A missed publication or refresh failure preserves the last count.
 * It never polls; this read must not keep a scale-to-zero database awake.
 * Shell chrome renders before any page loader's reads settle, so the signal
 * stays empty until hydration even when a page streamed the same reads.
 */
function useWorkNavStatus() {
  const hydrated = useHydrated();
  const statusOptions = workQueue.status.queryOptions({});
  const statusBehind = useBadgeMayBeStale(statusOptions.queryKey);
  const status = useQuery({
    ...statusOptions,
    refetchInterval: false,
  });
  // The count is the last good publication; Home and Work say how old.
  if (!hydrated) return { needsYou: undefined, stuck: false, behind: false };
  return {
    needsYou: status.data?.needsYouCount,
    stuck: Boolean(status.data?.stuckCount),
    behind: status.isError || (status.data !== undefined && statusBehind),
  };
}

/** The Needs-you row's trailing signal: the needs-you count, and a glyph while it may be stale. */
export function WorkBadgeLink(link: BadgeLinkProps) {
  const { needsYou, behind } = useWorkNavStatus();
  const badge =
    needsYou || behind ? (
      <span
        className={
          link.railLabel
            ? "absolute -top-1 -right-1 flex items-center"
            : "ml-auto flex shrink-0 items-center gap-1 pl-1 font-mono text-xs text-foreground-strong tabular-nums"
        }
      >
        {behind && <BadgeWarning label="May be out of date" />}
        {needsYou !== undefined &&
          (needsYou > 0 || (behind && !link.railLabel)) &&
          (link.railLabel ? (
            <span className="size-1.5 rounded-full bg-foreground-strong">
              <span className="sr-only">{formatCount(needsYou)} need you</span>
            </span>
          ) : (
            <>
              <span aria-hidden="true">{formatCount(needsYou)}</span>
              <span className="sr-only">{formatCount(needsYou)} need you</span>
            </>
          ))}
      </span>
    ) : null;
  return <BadgeLink {...link} badge={badge} stale={behind} />;
}

/** The System row's trailing signal: a warning glyph while background work is stuck. */
export function SystemBadgeLink(link: BadgeLinkProps) {
  const { stuck } = useWorkNavStatus();
  const badge = stuck ? (
    <span
      className={
        link.railLabel
          ? "absolute -top-1 -right-1 flex items-center"
          : "ml-auto flex shrink-0 items-center pl-1"
      }
    >
      <BadgeWarning label="Background work stuck" />
    </span>
  ) : null;
  return <BadgeLink {...link} badge={badge} />;
}

/** The Needs-you tab's count from the single cached `workQueue.status` read. */
export function WorkTabStatus() {
  const { needsYou } = useWorkNavStatus();
  if (!needsYou) return null;
  return (
    <span className="font-mono text-xs font-normal text-muted-foreground tabular-nums">
      <span aria-hidden="true">{formatCount(needsYou)}</span>
      <span className="sr-only">, {formatCount(needsYou)} need you</span>
    </span>
  );
}

/** The Pipelines tab's stuck glyph from the same read. */
export function StuckTabStatus() {
  const { stuck } = useWorkNavStatus();
  if (!stuck) return null;
  return (
    <>
      <WarningIcon aria-hidden className="size-3.5 shrink-0 text-warning-ink" />
      <span className="sr-only">, background work stuck</span>
    </>
  );
}
