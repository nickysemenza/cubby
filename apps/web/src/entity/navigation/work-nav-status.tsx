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

/** The Work row's trailing signal: a static warning glyph, then the needs-you count. */
export function WorkBadgeLink(link: BadgeLinkProps) {
  const { needsYou, stuck, behind } = useWorkNavStatus();
  const label = [
    stuck && "Background work stuck",
    behind && "May be out of date",
  ]
    .filter(Boolean)
    .join(", ");
  const badge =
    needsYou || stuck || behind ? (
      <span
        className={
          link.railLabel
            ? "absolute -top-1 -right-1 flex items-center"
            : "ml-auto flex shrink-0 items-center gap-1 pl-1 font-mono text-xs text-foreground-strong tabular-nums"
        }
      >
        {(stuck || behind) && <BadgeWarning label={label} />}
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

/**
 * One part of the same signal on the Work Overview tab: needs-you count and
 * stuck glyph from the single cached `workQueue.status` read.
 */
export function WorkTabStatus({ part }: { part: "overview" }) {
  const { needsYou, stuck } = useWorkNavStatus();
  if (part !== "overview" || (!needsYou && !stuck)) return null;
  return (
    <span className="inline-flex items-center gap-1">
      {stuck ? (
        <>
          <WarningIcon
            aria-hidden
            className="size-3.5 shrink-0 text-warning-ink"
          />
          <span className="sr-only">, background work stuck</span>
        </>
      ) : null}
      {needsYou ? (
        <span className="font-mono text-xs font-normal text-muted-foreground tabular-nums">
          <span aria-hidden="true">{formatCount(needsYou)}</span>
          <span className="sr-only">, {formatCount(needsYou)} need you</span>
        </span>
      ) : null}
    </span>
  );
}
