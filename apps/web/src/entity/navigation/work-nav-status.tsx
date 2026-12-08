import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { useQuery } from "@tanstack/react-query";

import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import {
  type DispatchStatus,
  DispatchWidget,
} from "~/ui/machinery/dispatch-widget";
import { BackgroundRefreshStatus } from "~/ui/primitives/background-refresh-status";

import {
  BadgeCount,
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
  if (!hydrated)
    return { needsYou: undefined, stuck: false, stuckCount: 0, behind: false };
  return {
    needsYou: status.data?.needsYouCount,
    stuck: Boolean(status.data?.stuckCount),
    stuckCount: status.data?.stuckCount ?? 0,
    behind: status.isError || (status.data !== undefined && statusBehind),
  };
}

/** Re-read live work only while something is running; idle, it never polls. */
const RUNNING_REFRESH_MS = 20_000;

/**
 * The sidebar Dispatch card's signals: running and queued background work
 * from `machinery.backgroundWork` (the same read System → Pipelines shows) and
 * the Needs-you and stuck counts from `workQueue.status`. While work is
 * running the read refreshes, since the database is awake anyway; once the
 * household is idle it stops, so the shell never keeps a scale-to-zero
 * database awake.
 */
function useDispatchStatus(): DispatchStatus {
  const hydrated = useHydrated();
  const nav = useWorkNavStatus();
  const work = useQuery({
    ...machinery.backgroundWork.queryOptions({}),
    refetchInterval: (query) =>
      query.state.data?.groups.some((group) => group.state === "active")
        ? RUNNING_REFRESH_MS
        : false,
    refetchIntervalInBackground: false,
  });
  const groups = hydrated ? work.data?.groups : undefined;
  let running: number | undefined;
  let queued: number | undefined;
  if (groups) {
    running = 0;
    queued = 0;
    for (const group of groups) {
      if (group.state === "active") running += group.count;
      else queued += group.count;
    }
  }
  return {
    running,
    queued,
    needsYou: nav.needsYou,
    stuck: nav.stuckCount,
    behind: nav.behind || (hydrated && work.isError),
  };
}

/** The sidebar's pinned live-work card, or its rail mark when collapsed. */
export function ShellDispatch({ variant }: { variant: "card" | "rail" }) {
  const status = useDispatchStatus();
  return (
    <DispatchWidget
      variant={variant}
      status={status}
      refreshStatus={<BackgroundRefreshStatus compact />}
    />
  );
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
            <span className="size-2 rounded-full bg-signal ring-2 ring-sidebar">
              <span className="sr-only">{formatCount(needsYou)} need you</span>
            </span>
          ) : (
            // Attention is citron: the live Needs-you count, never a domain hue.
            <span
              className={
                needsYou > 0
                  ? "rounded-full bg-signal px-1.5 leading-4 font-semibold text-signal-ink"
                  : undefined
              }
            >
              <BadgeCount count={needsYou} noun="need you" />
            </span>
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
