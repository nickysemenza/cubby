import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";

import type { SettingsMemberTarget } from "~/domains/account/ui/settings-member-scope";
import {
  instantFigure,
  isStalledSince,
  pagesInLastHour,
  SourceSyncCard,
  SyncDayStrip,
  type SyncFigure,
  type SyncJob,
  type SyncJobState,
  SyncLiveLine,
} from "~/domains/account/ui/source-sync-card";
import {
  formatCountdown,
  useSecondClock,
} from "~/domains/run/ui/run-health-model";
import type {
  ShopBackfillStatus,
  ShopConnectionStatus,
} from "~/domains/shop/shop.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { shop } from "~/integrations/tanstack-query/generated/domains/shop.gen";
import { formatCalendarDay, formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Button } from "~/ui/primitives/button";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

type ShopSyncHealth = NonNullable<ShopConnectionStatus["syncHealth"]>;

const BACKFILL_POLL_INTERVAL_MS = 5_000;
const BACKFILL_WAIT_OVERDUE_MS = 60_000;
const BACKFILL_HEARTBEAT_OVERDUE_MS = 2 * 60_000;

function isRunningBackfillOverdue(
  backfill: ShopBackfillStatus | null,
  referenceNowMs: number,
): boolean {
  if (backfill?.status !== "running") return false;
  if (backfill.waitingUntil) {
    const waitingMs = Date.parse(backfill.waitingUntil);
    return (
      Number.isFinite(waitingMs) &&
      waitingMs + BACKFILL_WAIT_OVERDUE_MS <= referenceNowMs
    );
  }
  const lastTouch = backfill.lastPageAt ?? backfill.startedAt;
  if (!lastTouch) return false;
  const lastTouchMs = Date.parse(lastTouch);
  return (
    Number.isFinite(lastTouchMs) &&
    lastTouchMs + BACKFILL_HEARTBEAT_OVERDUE_MS <= referenceNowMs
  );
}

function isPausedBackfill(backfill: ShopBackfillStatus | null): boolean {
  return Boolean(
    backfill &&
    (backfill.status === "paused" ||
      backfill.status === "paused_auth" ||
      backfill.status === "paused_offline"),
  );
}

function isFailedBackfill(backfill: ShopBackfillStatus | null): boolean {
  return Boolean(
    backfill &&
    (backfill.status === "failed" || backfill.status === "dispatch_failed"),
  );
}

/** Records the traversal has read; Shop never says how many remain. */
function backfillProgress(backfill: ShopBackfillStatus): SyncFigure {
  const orders = backfill.nativeOrders + backfill.emailOrders;
  return {
    value: countLabel(orders, "order", { formatted: true }),
    detail: [
      ...(backfill.standaloneShipments > 0
        ? [
            countLabel(backfill.standaloneShipments, "shipment", {
              formatted: true,
            }),
          ]
        : []),
      countLabel(backfill.pagesFetched, "page", { formatted: true }),
    ].join(" · "),
  };
}

function routineState(input: {
  retryAtMs: number;
  now: number;
  synced: boolean;
}): SyncJobState {
  const { retryAtMs, now, synced } = input;
  if (retryAtMs > now)
    return {
      label: "Rate limited",
      stage: "waiting",
      reason: `Retry at ${formatInstant(new Date(retryAtMs).toISOString(), "clock")} (${formatCountdown(retryAtMs, now)})`,
    };
  return synced
    ? { label: "Healthy", stage: "done" }
    : { label: "Connected", stage: "ended" };
}

function backfillState(input: {
  connected: boolean;
  backfill: ShopBackfillStatus;
  nextPageAtMs: number | null;
  backfillRetryAtMs: number | null;
  now: number;
}): SyncJobState {
  const { connected, backfill, nextPageAtMs, backfillRetryAtMs, now } = input;
  const inTime = (untilMs: number) =>
    formatCountdown(untilMs, now).replace(/^\+/u, "");
  if (backfill.status === "paused_auth")
    return { label: "Reconnect required", stage: "needs_you" };
  if (isPausedBackfill(backfill) || !connected)
    return { label: "Paused", stage: "needs_you" };
  if (backfillRetryAtMs !== null)
    return {
      label: "Waiting for Shop",
      stage: "waiting",
      reason: `Retry in ${inTime(backfillRetryAtMs)}`,
    };
  if (isFailedBackfill(backfill)) return { label: "Failed", stage: "stuck" };
  if (backfill.status === "completed")
    return { label: "Complete", stage: "done" };
  if (backfill.status !== "running")
    return { label: backfill.status.replaceAll("_", " "), stage: "ended" };
  if (nextPageAtMs !== null)
    return {
      label: "Running",
      stage: "working",
      reason: `Next page in ${inTime(nextPageAtMs)}`,
    };
  return {
    label: "Running",
    stage: "working",
    stalled: isStalledSince(backfill.lastPageAt ?? backfill.startedAt, now),
  };
}

/** The account's lifetime rate limits from Shop (an HTTP 429 or its
 * `rate_limited` reply), and when the last one came if it is on record. */
function accountLimits(
  syncHealth: ShopSyncHealth,
  displayNow: number | undefined,
): SyncFigure {
  const { upstream429Count, localDeferralCount, lastUpstream429At } =
    syncHealth;
  const detail = `rate limits ${formatCount(upstream429Count)} · deferrals ${formatCount(localDeferralCount)}, all time`;
  if (lastUpstream429At) {
    const last = instantFigure(lastUpstream429At, displayNow, detail);
    return { ...last, value: <>Last rate limit {last.value}</> };
  }
  return {
    value: upstream429Count > 0 ? "Last one not recorded" : "No rate limits",
    detail,
  };
}

/** The last household day a window covers; `windowTo` is the midnight after it. */
const lastDayOf = (window: { windowTo: string }) =>
  formatInstant(new Date(Date.parse(window.windowTo) - 1), "dateShort");

function routineJob(
  syncHealth: ShopSyncHealth | null,
  state: SyncJobState,
  displayNow: number | undefined,
): SyncJob {
  const latest = syncHealth?.latestIncremental ?? null;
  const days = syncHealth?.incrementalDays ?? [];
  const today = days.at(-1);
  return {
    name: "Routine sync",
    state,
    moved: instantFigure(latest?.completedAt, displayNow),
    progress: latest
      ? {
          value: lastDayOf(latest),
          detail: "read through",
        }
      : undefined,
    pace: today
      ? {
          value: countLabel(today.count, "page", { formatted: true }),
          detail: "today",
        }
      : undefined,
    limits: syncHealth ? accountLimits(syncHealth, displayNow) : undefined,
    history: <SyncDayStrip caption="Pages a day" days={days} unit="pages" />,
  };
}

function backfillPace(backfill: ShopBackfillStatus, now: number): SyncFigure {
  if (backfill.status === "running")
    return backfill.activity.length > 0
      ? {
          value: countLabel(pagesInLastHour(backfill.activity, now), "page", {
            formatted: true,
          }),
          detail: "in the last hour",
        }
      : { value: "Not measured", detail: "from the next page on" };
  return backfill.startedAt && backfill.endedAt
    ? {
        value: formatDuration(
          Date.parse(backfill.endedAt) - Date.parse(backfill.startedAt),
        ),
        detail: "start to finish",
      }
    : { value: "Not running" };
}

function backfillJob(input: {
  backfill: ShopBackfillStatus;
  state: SyncJobState;
  latestBackfill: ShopSyncHealth["latestBackfill"];
  displayNow: number | undefined;
  now: number;
}): SyncJob {
  const { backfill, state, latestBackfill, displayNow, now } = input;
  const running = backfill.status === "running";
  const facts = [
    backfill.oldestPlacedAt
      ? `Oldest order seen ${formatInstant(backfill.oldestPlacedAt, "dateShort")}`
      : running && backfill.pagesFetched === 0
        ? "Scanning for the first orders"
        : null,
    latestBackfill && backfill.scope !== "all"
      ? `Latest backfill window ${formatInstant(latestBackfill.windowFrom, "dateShort")} – ${lastDayOf(latestBackfill)}`
      : null,
  ].filter((fact) => fact !== null);
  return {
    name:
      backfill.scope === "all"
        ? "History backfill"
        : backfill.from && backfill.to
          ? `Backfill (${formatCalendarDay(backfill.from, "dateShort")} – ${formatCalendarDay(backfill.to, "dateShort")})`
          : "Backfill",
    state,
    moved: instantFigure(
      backfill.lastPageAt ?? backfill.endedAt,
      displayNow,
      backfill.lastPageAt ? "last page" : undefined,
    ),
    progress: backfillProgress(backfill),
    pace: backfillPace(backfill, now),
    limits: {
      value:
        backfill.upstream429Count > 0
          ? countLabel(backfill.upstream429Count, "rate limit", {
              formatted: true,
            })
          : "No rate limits",
      detail: `deferrals ${formatCount(backfill.localDeferralCount)}, this Run`,
    },
    about: (
      <RecordPillHost host="prose">
        <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <EntityRefLink
            entity="run"
            id={backfill.run}
            name={
              backfill.scope === "all"
                ? "Shop history backfill"
                : "Shop backfill"
            }
          />
          {backfill.unresolvedOrders > 0 ? (
            <span className="font-medium text-warning-ink">
              {formatCount(backfill.unresolvedOrders)} unresolved
            </span>
          ) : null}
          {facts.map((fact) => (
            <span key={fact}>{fact}</span>
          ))}
        </span>
      </RecordPillHost>
    ),
    history: running ? (
      <SyncLiveLine
        activity={backfill.activity}
        now={displayNow ?? now}
        label="Records read"
      />
    ) : undefined,
  };
}

function ShopSyncSection({
  data,
  delay,
  retryAtMs,
  waitingUntilMs,
  now,
  displayNow,
  syncPending,
  onSync,
}: {
  data: ShopConnectionStatus;
  delay: number;
  retryAtMs: number;
  waitingUntilMs: number;
  now: number;
  displayNow: number | undefined;
  syncPending: boolean;
  onSync: (input: { mode: "incremental" | "backfill"; from?: string }) => void;
}) {
  const syncHealth = data.syncHealth;
  const backfill = syncHealth?.backfill ?? null;
  const backfillPaused = isPausedBackfill(backfill);
  const backfillFailed = isFailedBackfill(backfill);
  const showDisconnectedBackfill =
    !data.connected &&
    Boolean(backfill && (backfill.status === "running" || backfillPaused));
  if (!data.connected && !showDisconnectedBackfill) return null;

  // The second clock stands still between waits, so ages read the display clock.
  const clock = Math.max(now, displayNow ?? now);
  const hasPageWait = Number.isFinite(waitingUntilMs) && waitingUntilMs > 0;
  const nextPageAtMs =
    hasPageWait && waitingUntilMs > now ? waitingUntilMs : null;
  const effectiveRetryAtMs = Math.max(waitingUntilMs, retryAtMs);
  const backfillRetryAtMs =
    hasPageWait &&
    backfill?.failureCode === "rate_limited" &&
    effectiveRetryAtMs > now
      ? effectiveRetryAtMs
      : null;
  const jobs: SyncJob[] = [
    ...(data.connected
      ? [
          routineJob(
            syncHealth,
            routineState({
              retryAtMs,
              now,
              synced: Boolean(syncHealth?.latestIncremental),
            }),
            displayNow,
          ),
        ]
      : []),
    ...(backfill
      ? [
          backfillJob({
            backfill,
            state: backfillState({
              connected: data.connected,
              backfill,
              nextPageAtMs,
              backfillRetryAtMs,
              now: clock,
            }),
            latestBackfill: syncHealth?.latestBackfill ?? null,
            displayNow,
            now: clock,
          }),
        ]
      : []),
  ];
  const resumeDatedBackfill =
    backfillPaused && backfill?.scope === "dated" && Boolean(backfill.from);
  const backfillButtonLabel =
    backfillPaused && (backfill?.scope === "all" || resumeDatedBackfill)
      ? "Resume backfill"
      : "Backfill history";
  const backfillOverdue = isRunningBackfillOverdue(backfill, displayNow ?? now);
  const backfillDisabled =
    syncPending ||
    (backfill?.scope === "all" &&
      backfill.status === "running" &&
      !backfillOverdue);
  const showBackfillIssue =
    (backfillPaused || backfillFailed) && Boolean(backfill?.issue);

  return (
    <>
      <SourceSyncCard
        name="Shop"
        jobs={jobs}
        sourcesLinkLabel="Shop source & sync detail"
        sourcesSource="shop"
        actions={
          data.connected ? (
            <>
              <Button
                size="sm"
                disabled={syncPending || delay > 0}
                onClick={() => onSync({ mode: "incremental" })}
              >
                Sync now
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={backfillDisabled || delay > 0}
                onClick={() =>
                  onSync(
                    resumeDatedBackfill && backfill?.from
                      ? { mode: "backfill", from: backfill.from }
                      : { mode: "backfill" },
                  )
                }
              >
                {backfillButtonLabel}
              </Button>
            </>
          ) : undefined
        }
      />
      {showBackfillIssue && backfill?.issue && (
        <StatusText tone={backfillFailed ? "destructive" : "warning"}>
          {backfill.issue}
        </StatusText>
      )}
    </>
  );
}

export function ShopConnection({
  target,
}: {
  target?: SettingsMemberTarget;
} = {}) {
  const client = useQueryClient();
  const isOther = Boolean(target && !target.isSelf);
  const targetShortcode = isOther ? target?.shortcode : undefined;
  const memberInput = useMemo(
    () => (targetShortcode ? { member: targetShortcode } : undefined),
    [targetShortcode],
  );
  const options = shop.status.queryOptions(memberInput);
  const status = useQuery({
    ...options,
    refetchInterval: (query) =>
      query.state.data?.connected &&
      query.state.data.syncHealth?.backfill?.status === "running"
        ? BACKFILL_POLL_INTERVAL_MS
        : false,
  });
  const displayNow = useDisplayNow();
  const { refetch } = status;
  const onSuccess = (data: ShopConnectionStatus) =>
    client.setQueryData(options.queryKey, data);
  const start = useMutation(shop.startDevice.mutationOptions({ onSuccess }));
  const {
    mutate: poll,
    isPending: polling,
    isError: pollFailed,
    reset: resetPoll,
  } = useMutation(shop.pollDevice.mutationOptions({ onSuccess }));
  const sync = useMutation(
    shop.syncNow.mutationOptions({
      onSuccess: () => {
        void refetch();
      },
    }),
  );
  const disconnect = useMutation(
    shop.disconnect.mutationOptions({
      onSuccess: (data) => {
        sync.reset();
        onSuccess(data);
      },
    }),
  );
  const device = isOther ? null : status.data?.device;
  useEffect(() => {
    if (isOther || !device || polling || pollFailed) return;
    const timer = setTimeout(
      () => poll(),
      Math.max(250, device.nextPollAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [device, isOther, poll, polling, pollFailed]);
  const delay = status.data?.retryAfterMs ?? 0;
  const retryAtMs = delay > 0 ? status.dataUpdatedAt + delay : 0;
  const backfill = status.data?.syncHealth?.backfill ?? null;
  const waitingUntilMs =
    backfill?.status === "running" && backfill.waitingUntil
      ? Date.parse(backfill.waitingUntil)
      : 0;
  const now = useSecondClock(
    delay > 0 || (Number.isFinite(waitingUntilMs) && waitingUntilMs > 0),
  );
  useEffect(() => {
    if (!retryAtMs) return;
    const timer = setTimeout(
      () => void refetch(),
      Math.max(0, retryAtMs - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [retryAtMs, refetch]);

  if (status.isPending)
    return <StatusText>Checking Shop connection…</StatusText>;
  if (status.isError)
    return (
      <InlineLoadFailure
        title="the Shop connection"
        error={status.error}
        onRetry={() => void refetch()}
      />
    );

  const data = status.data;

  return (
    <Stack gap="sm">
      <Row align="center" justify="between" gap="sm" wrap>
        <StatusText>
          {data.connected
            ? `Connected as ${data.accountEmail ?? "Shop account"}.`
            : "Not connected."}
        </StatusText>
        {(data.connected || device) && (
          <Button
            size="sm"
            variant="outline"
            disabled={disconnect.isPending}
            onClick={() => disconnect.mutate(memberInput)}
          >
            {data.connected ? "Disconnect Shop" : "Cancel sign-in"}
          </Button>
        )}
      </Row>

      {data.issue && <StatusText tone="destructive">{data.issue}</StatusText>}

      {!isOther && device && (
        <StatusText>
          Open{" "}
          <a
            className="underline"
            href={device.verificationUrl}
            target="_blank"
            rel="noreferrer"
          >
            Shop verification
          </a>{" "}
          and enter <strong>{device.userCode}</strong>.
        </StatusText>
      )}

      {!data.connected && isOther && (
        <StatusText>
          Sign in as {target?.name ?? "this member"} to connect Shop.
        </StatusText>
      )}

      {!isOther && !device && !data.connected && (
        <Row align="center" gap="sm" wrap>
          <Button
            disabled={start.isPending || polling}
            onClick={() => {
              resetPoll();
              start.mutate();
            }}
          >
            Connect Shop
          </Button>
        </Row>
      )}

      {!isOther && device && pollFailed && (
        <Row align="center" gap="sm" wrap>
          <Button variant="outline" onClick={() => poll()}>
            Check device sign-in
          </Button>
        </Row>
      )}

      <ShopSyncSection
        data={data}
        delay={delay}
        retryAtMs={retryAtMs}
        waitingUntilMs={waitingUntilMs}
        now={now}
        displayNow={displayNow}
        syncPending={sync.isPending}
        onSync={(input) =>
          sync.mutate({
            ...input,
            ...(isOther && target ? { member: target.shortcode } : {}),
          })
        }
      />

      {sync.data && (
        <StatusText>
          <RecordPillHost host="prose">
            Started Shop sync{" "}
            <EntityRefLink entity="run" id={sync.data.run} name="Shop sync" />.
          </RecordPillHost>
        </StatusText>
      )}
      {sync.isError && (
        <ActionFailureNotice
          title="Couldn't start the Shop sync"
          error={sync.error}
          onRetry={
            sync.variables
              ? () => sync.variables && sync.mutate(sync.variables)
              : undefined
          }
        />
      )}
    </Stack>
  );
}
