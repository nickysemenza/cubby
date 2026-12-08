import { WarningIcon } from "@phosphor-icons/react/dist/csr/Warning";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import { RunningPulse } from "~/ui/machinery/running-pulse";
import { BackgroundRefreshStatus } from "~/ui/primitives/background-refresh-status";
import { Badge } from "~/ui/primitives/badge";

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

type ShellWork = {
  /** Background work items running right now; undefined until the read lands. */
  running: number | undefined;
  /** Ready or waiting items behind them. */
  queued: number | undefined;
  /** Work that cannot finish on its own. */
  stuck: number;
};

/**
 * Running and queued background work from `machinery.backgroundWork` (the
 * same read System → Pipelines shows) and the stuck count from
 * `workQueue.status`. While work is running the read refreshes, since the
 * database is awake anyway; once the household is idle it stops, so the shell
 * never keeps a scale-to-zero database awake.
 */
function useShellWork(): ShellWork {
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
  return { running, queued, stuck: nav.stuckCount };
}

function workPhrases({ running = 0, queued = 0, stuck }: ShellWork) {
  return [
    running > 0 ? `${formatCount(running)} running` : null,
    queued > 0 ? `${formatCount(queued)} queued` : null,
    stuck > 0 ? `${formatCount(stuck)} stuck` : null,
  ].filter((phrase) => phrase !== null);
}

/**
 * The sidebar's quiet background-work line, pinned under the scrolling tree:
 * `● 1 running · 3 queued`, a stuck count in warning ink, and the shell's
 * refresh status. Needs you lives on the Work row's own count, so this line
 * never repeats it; when everything is idle it renders nothing. The rail
 * variant keeps only the running dot.
 */
export function ShellWorkStatus({ variant }: { variant: "line" | "rail" }) {
  const status = useShellWork();
  const phrases = workPhrases(status);
  const active = (status.running ?? 0) > 0;
  const label = phrases.join(", ");
  if (variant === "rail") {
    if (phrases.length === 0) return null;
    return (
      <Link
        to="/work"
        aria-label={`Background work: ${label}`}
        title={label}
        className="mx-auto flex size-7 items-center justify-center rounded-well hover:bg-sidebar-accent"
      >
        {status.stuck > 0 && !active ? (
          <WarningIcon aria-hidden className="size-3.5 text-warning-ink" />
        ) : (
          <RunningPulse active={active} animate={false} />
        )}
      </Link>
    );
  }
  return (
    // Empty (idle, nothing refreshing) collapses to nothing.
    <div className="flex min-h-7 min-w-0 items-center justify-between gap-2 px-2 text-xs text-muted-foreground empty:hidden">
      {phrases.length > 0 ? (
        <Link
          to="/work"
          aria-label={`Background work: ${label}`}
          className="flex min-w-0 items-center gap-1.5 rounded-well font-mono tabular-nums hover:text-foreground"
        >
          <RunningPulse active={active} animate={false} />
          <span className="min-w-0 truncate">
            {workPhrases({ ...status, stuck: 0 }).join(" · ")}
            {status.stuck > 0 ? (
              <span className="text-warning-ink">
                {(status.running ?? 0) + (status.queued ?? 0) > 0 ? " · " : ""}
                {formatCount(status.stuck)} stuck
              </span>
            ) : null}
          </span>
        </Link>
      ) : null}
      <BackgroundRefreshStatus compact />
    </div>
  );
}

/**
 * The Work row's trailing signal: the Needs-you count as a citron badge with
 * its own ink. A count that may be out of date dims quietly instead of
 * growing a warning glyph; the row's tooltip says why.
 */
export function WorkBadgeLink(link: BadgeLinkProps) {
  const { needsYou, behind } = useWorkNavStatus();
  const badge =
    needsYou !== undefined && needsYou > 0 ? (
      <span
        className={cn(
          link.railLabel
            ? "absolute -top-1.5 -right-1.5 flex items-center"
            : "ml-auto flex shrink-0 items-center pl-1",
          behind && "opacity-60",
        )}
      >
        {/* Attention is citron: the live Needs-you count, never a domain hue. */}
        <Badge
          variant="signal"
          size={link.railLabel ? "xs" : "sm"}
          radius="full"
          className={cn(
            "font-mono tabular-nums",
            link.railLabel && "ring-2 ring-sidebar",
          )}
        >
          <BadgeCount count={needsYou} noun="waiting on you" />
        </Badge>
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
    <Badge
      variant="signal"
      size="sm"
      radius="full"
      className="font-mono tabular-nums"
    >
      <span aria-hidden="true">{formatCount(needsYou)}</span>
      <span className="sr-only">, {formatCount(needsYou)} waiting on you</span>
    </Badge>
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
