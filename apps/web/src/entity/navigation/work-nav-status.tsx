import { backgroundWork } from "@cubby/schemas/background-work";
import { workStatus } from "@cubby/schemas/work-status";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useEffect, useMemo } from "react";

import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import {
  readShellBadgeSnapshot,
  writeShellBadgeSnapshot,
} from "~/lib/read-consistency";
import { StageGlyph } from "~/ui/domain/state-badge";
import { WarningIcon } from "~/ui/icons/warning.gen";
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
function useWorkNavStatus(useSessionSnapshot = false) {
  const hydrated = useHydrated();
  const statusOptions = workQueue.status.queryOptions({});
  const statusBehind = useBadgeMayBeStale(statusOptions.queryKey);
  const snapshot = useMemo(
    () =>
      useSessionSnapshot
        ? readShellBadgeSnapshot("workQueue.status", workStatus)
        : undefined,
    [useSessionSnapshot],
  );
  const status = useQuery({
    ...statusOptions,
    enabled: hydrated,
    refetchInterval: false,
    ...(snapshot
      ? {
          initialData: snapshot.data,
          initialDataUpdatedAt: snapshot.updatedAt,
        }
      : {}),
  });
  useEffect(() => {
    if (useSessionSnapshot && status.data && status.dataUpdatedAt > 0) {
      writeShellBadgeSnapshot(
        "workQueue.status",
        status.data,
        status.dataUpdatedAt,
      );
    }
  }, [useSessionSnapshot, status.data, status.dataUpdatedAt]);
  // The count is the last good publication; Home and Work say how old.
  if (!hydrated)
    return {
      alerts: undefined,
      stuck: false,
      stuckCount: undefined,
      behind: false,
      stuckUnavailable: false,
    };
  const stuckUnavailable =
    status.isError ||
    Boolean(
      status.data &&
      (!status.data.sources.runsAvailable ||
        !status.data.sources.providersAvailable),
    );
  return {
    alerts: status.data?.alertCount,
    stuck: Boolean(status.data?.stuckCount),
    stuckCount: status.data?.stuckCount,
    stuckUnavailable,
    behind:
      status.isError ||
      (status.data !== undefined &&
        (statusBehind || status.data.alertCount === null)),
  };
}

/** Re-read live work only while something is running; idle, it never polls. */
const RUNNING_REFRESH_MS = 20_000;

type ShellWork = {
  /** Background work items running right now; undefined until the read lands. */
  running: number | undefined;
  /** Ready or waiting items behind them. */
  queued: number | undefined;
  partial: boolean;
  /** Work that cannot finish on its own. */
  stuck: number | undefined;
  stuckUnavailable: boolean;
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
  const nav = useWorkNavStatus(true);
  const snapshot = useMemo(
    () =>
      readShellBadgeSnapshot(
        "machinery.backgroundWork",
        backgroundWork,
        (data) =>
          data.groups.some((group) => group.state === "active")
            ? RUNNING_REFRESH_MS
            : 60_000,
      ),
    [],
  );
  const work = useQuery({
    ...machinery.backgroundWork.queryOptions({}),
    enabled: hydrated,
    ...(snapshot
      ? {
          initialData: snapshot.data,
          initialDataUpdatedAt: snapshot.updatedAt,
        }
      : {}),
    refetchInterval: (query) =>
      query.state.data?.groups.some((group) => group.state === "active")
        ? RUNNING_REFRESH_MS
        : false,
    refetchIntervalInBackground: false,
  });
  useEffect(() => {
    if (work.data && work.dataUpdatedAt > 0) {
      writeShellBadgeSnapshot(
        "machinery.backgroundWork",
        work.data,
        work.dataUpdatedAt,
      );
    }
  }, [work.data, work.dataUpdatedAt]);
  const groups =
    hydrated && !work.isError && work.data?.sources?.runsAvailable
      ? work.data.groups
      : undefined;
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
    partial: Boolean(
      hydrated &&
      (work.isError ||
        work.data?.partialReason ||
        work.data?.sources?.runsTruncated ||
        work.data?.sources?.runsAvailable === false ||
        work.data?.sources?.passesAvailable === false),
    ),
    stuck: nav.stuckCount,
    stuckUnavailable: nav.stuckUnavailable,
  };
}

function workPhrases({
  running = 0,
  queued = 0,
  partial,
  stuck = 0,
  stuckUnavailable,
}: ShellWork) {
  const prefix = partial ? "At least " : "";
  return [
    running > 0 ? `${prefix}${formatCount(running)} running` : null,
    queued > 0 ? `${prefix}${formatCount(queued)} queued` : null,
    partial && !running && !queued ? "Queue incomplete" : null,
    stuck > 0
      ? `${stuckUnavailable ? "At least " : ""}${formatCount(stuck)} stuck`
      : null,
    stuckUnavailable ? "Stuck count needs a refresh" : null,
  ].filter((phrase) => phrase !== null);
}

/**
 * Pin background work below the scrolling tree. Needs you has its own badge
 * on the Work row. The collapsed rail shows only the status icon.
 */
export function ShellWorkStatus({ variant }: { variant: "line" | "rail" }) {
  const status = useShellWork();
  const phrases = workPhrases(status);
  const active = (status.running ?? 0) > 0;
  const label = phrases.join(", ");
  if (phrases.length === 0) return null;
  if (variant === "rail") {
    return (
      <Link
        to="/work"
        aria-label={`Background work: ${label}`}
        title={label}
        className="mx-auto flex size-7 items-center justify-center rounded-well hover:bg-sidebar-accent"
      >
        {((status.stuck ?? 0) > 0 || status.stuckUnavailable) && !active ? (
          <WarningIcon aria-hidden className="size-3.5 text-warning-ink" />
        ) : (
          <StageGlyph stage={active ? "working" : "ended"} />
        )}
      </Link>
    );
  }
  return (
    <div className="flex min-h-7 min-w-0 items-center px-2 text-xs text-muted-foreground">
      <Link
        to="/work"
        aria-label={`Background work: ${label}`}
        className="flex min-w-0 items-center gap-1.5 rounded-well font-mono tabular-nums hover:text-foreground"
      >
        <StageGlyph stage={active ? "working" : "ended"} />
        <span className="min-w-0 truncate">
          {workPhrases({ ...status, stuck: 0 }).join(" · ")}
          {status.stuck ? (
            <span className="text-warning-ink">
              {(status.running ?? 0) + (status.queued ?? 0) > 0 ||
              status.partial ||
              status.stuckUnavailable
                ? " · "
                : ""}
              {status.stuckUnavailable ? "At least " : ""}
              {formatCount(status.stuck)} stuck
            </span>
          ) : null}
        </span>
      </Link>
    </div>
  );
}

/**
 * The Work row's trailing signal: the Priority count as a citron badge with
 * its own ink. A count that may be out of date dims quietly instead of
 * growing a warning glyph; the row's tooltip says why.
 */
export function WorkBadgeLink(link: BadgeLinkProps) {
  const { alerts, behind } = useWorkNavStatus(true);
  const badge =
    alerts != null && alerts > 0 ? (
      <span
        className={cn(
          link.railLabel
            ? "absolute -top-1.5 -right-1.5 flex items-center"
            : "ml-auto flex shrink-0 items-center pl-1",
          behind && "opacity-60",
        )}
      >
        {/* Attention is citron: the live Priority count, never a domain hue. */}
        <Badge
          variant="signal"
          size={link.railLabel ? "xs" : "sm"}
          radius="full"
          className={cn(
            "font-mono tabular-nums",
            link.railLabel && "ring-2 ring-sidebar",
          )}
        >
          <BadgeCount
            count={alerts}
            noun={alerts === 1 ? "priority alert" : "priority alerts"}
          />
        </Badge>
      </span>
    ) : null;
  return <BadgeLink {...link} badge={badge} stale={behind} />;
}

/** The System row's trailing signal: a warning glyph while background work is stuck. */
export function SystemBadgeLink(link: BadgeLinkProps) {
  const { stuck } = useWorkNavStatus(true);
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

/** The Work tab's Priority count from the single cached `workQueue.status` read. */
export function WorkTabStatus() {
  const { alerts } = useWorkNavStatus();
  if (!alerts) return null;
  return (
    <Badge
      variant="signal"
      size="sm"
      radius="full"
      className="font-mono tabular-nums"
    >
      <span aria-hidden="true">{formatCount(alerts)}</span>
      <span className="sr-only">
        , {formatCount(alerts)}{" "}
        {alerts === 1 ? "priority alert" : "priority alerts"}
      </span>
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
