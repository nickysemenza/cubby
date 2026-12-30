import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";

import type { SettingsMemberTarget } from "~/domains/account/ui/settings-member-scope";
import {
  SourceSyncStrip,
  type SourceSyncState,
} from "~/domains/account/ui/source-sync-strip";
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
import {
  formatCalendarDay,
  formatCompactRelative,
  formatInstant,
} from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import type { Fact } from "~/ui/domain/facts";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Button } from "~/ui/primitives/button";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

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

function formatBackfillProgressCounts(backfill: ShopBackfillStatus): string {
  const orders = backfill.nativeOrders + backfill.emailOrders;
  const parts = [
    `${formatCount(orders)} ${orders === 1 ? "order" : "orders"}`,
    ...(backfill.standaloneShipments > 0
      ? [
          `${formatCount(backfill.standaloneShipments)} ${backfill.standaloneShipments === 1 ? "shipment" : "shipments"}`,
        ]
      : []),
    `${formatCount(backfill.pagesFetched)} ${backfill.pagesFetched === 1 ? "page" : "pages"}`,
    ...(backfill.unresolvedOrders > 0
      ? [`${formatCount(backfill.unresolvedOrders)} unresolved`]
      : []),
  ];
  return parts.join(" · ");
}

function backfillStateLabel(backfill: ShopBackfillStatus): string {
  switch (backfill.status) {
    case "running":
      return "Running";
    case "paused_auth":
      return "Reconnect required";
    case "paused":
    case "paused_offline":
      return "Paused";
    case "completed":
      return "Complete";
    case "failed":
    case "dispatch_failed":
      return "Failed";
    default:
      return backfill.status.replaceAll("_", " ");
  }
}

function deriveShopStripState(input: {
  connected: boolean;
  retryAtMs: number;
  nextPageAtMs: number | null;
  backfillRetryAtMs: number | null;
  now: number;
  backfill: ShopBackfillStatus | null;
  hasCompletedSync: boolean;
}): SourceSyncState {
  const {
    connected,
    retryAtMs,
    nextPageAtMs,
    backfillRetryAtMs,
    now,
    backfill,
    hasCompletedSync,
  } = input;
  if (!connected && backfill) {
    return {
      label:
        backfill.status === "paused_auth"
          ? "Reconnect required"
          : "Backfill paused",
      stage: "needs_you",
    };
  }
  if (backfillRetryAtMs !== null) {
    const retryIn = formatCountdown(backfillRetryAtMs, now);
    return {
      label: "Waiting for Shop",
      stage: "waiting",
      reason: `Retry in ${retryIn.replace(/^\+/u, "")}`,
    };
  }
  if (retryAtMs > now) {
    return {
      label: "Rate limited",
      stage: "waiting",
      reason: `Retry at ${formatInstant(new Date(retryAtMs).toISOString(), "clock")} (${formatCountdown(retryAtMs, now)})`,
    };
  }
  if (backfill?.status === "running") {
    const label =
      backfill.scope === "all" ? "Backfilling history" : "Backfilling";
    if (nextPageAtMs !== null) {
      return {
        label,
        stage: "waiting",
        reason: `Next page in ${formatCountdown(nextPageAtMs, now)}`,
      };
    }
    return { label, stage: "working" };
  }
  if (isPausedBackfill(backfill)) {
    return {
      label:
        backfill?.status === "paused_auth"
          ? "Reconnect required"
          : "Backfill paused",
      stage: "needs_you",
    };
  }
  if (isFailedBackfill(backfill)) {
    return {
      label: "Backfill failed",
      stage: "stuck",
    };
  }
  return hasCompletedSync
    ? { label: "Healthy", stage: "done" }
    : { label: "Connected", stage: "ended" };
}

function backfillFacts(
  backfill: ShopBackfillStatus,
  displayNow: number | undefined,
  waitingForShop = false,
): Fact[] {
  const scopeLabel =
    backfill.scope === "all"
      ? "History backfill"
      : backfill.from && backfill.to
        ? `Backfill (${formatCalendarDay(backfill.from, "dateShort")} – ${formatCalendarDay(backfill.to, "dateShort")})`
        : "Backfill";
  const endedSummary =
    backfill.status === "completed" && backfill.endedAt
      ? displayNow === undefined
        ? formatInstant(backfill.endedAt, "monthDayTime")
        : formatCompactRelative(backfill.endedAt, displayNow)
      : null;
  const paused = isPausedBackfill(backfill);
  const failed = isFailedBackfill(backfill);
  const oldestValue = backfill.oldestPlacedAt
    ? formatInstant(backfill.oldestPlacedAt, "dateShort")
    : backfill.status === "running" && backfill.pagesFetched === 0
      ? "Scanning…"
      : "—";
  return [
    {
      label: scopeLabel,
      value: (
        <RecordPillHost host="prose">
          <span className="inline-flex flex-wrap items-baseline gap-1.5">
            {!waitingForShop && (
              <>
                <span>{backfillStateLabel(backfill)}</span>
                <span aria-hidden>·</span>
              </>
            )}
            <span className="font-mono tabular-nums">
              {formatBackfillProgressCounts(backfill)}
            </span>
            {endedSummary ? (
              <>
                <span aria-hidden>·</span>
                <span className="font-mono tabular-nums">{endedSummary}</span>
              </>
            ) : null}
            <EntityRefLink
              entity="run"
              id={backfill.run}
              name={
                backfill.scope === "all"
                  ? "Shop history backfill"
                  : "Shop backfill"
              }
            />
          </span>
        </RecordPillHost>
      ),
      title: backfill.endedAt
        ? formatInstant(backfill.endedAt, "timestampExact")
        : backfill.lastPageAt
          ? `Last page ${formatInstant(backfill.lastPageAt, "timestampExact")}`
          : undefined,
      tone:
        paused || backfill.unresolvedOrders > 0
          ? "warning"
          : failed
            ? "destructive"
            : undefined,
    },
    {
      label: "Oldest order seen",
      value: oldestValue,
      title: backfill.oldestPlacedAt
        ? formatInstant(backfill.oldestPlacedAt, "timestampExact")
        : undefined,
      className: "font-mono tabular-nums",
    },
  ];
}

function buildShopFacts(
  data: ShopConnectionStatus,
  displayNow: number | undefined,
  waitingForShop: boolean,
): Fact[] {
  const syncHealth = data.syncHealth;
  const backfill = syncHealth?.backfill ?? null;
  if (!data.connected) {
    return backfill ? backfillFacts(backfill, displayNow) : [];
  }
  const latestIncremental = syncHealth?.latestIncremental ?? null;
  const latestBackfill = syncHealth?.latestBackfill ?? null;
  return [
    {
      label: "Last sync",
      value: latestIncremental
        ? displayNow === undefined
          ? formatInstant(latestIncremental.completedAt, "monthDayTime")
          : formatCompactRelative(latestIncremental.completedAt, displayNow)
        : "Not yet",
      title: latestIncremental
        ? formatInstant(latestIncremental.completedAt, "timestampExact")
        : undefined,
      className: "font-mono tabular-nums",
    },
    ...(backfill ? backfillFacts(backfill, displayNow, waitingForShop) : []),
    ...(latestBackfill && backfill?.scope !== "all"
      ? [
          {
            label: "Latest backfill window",
            value: `${formatInstant(latestBackfill.windowFrom, "dateShort")} – ${formatInstant(latestBackfill.windowTo, "dateShort")}`,
            className: "font-mono tabular-nums",
          },
        ]
      : []),
    ...(syncHealth
      ? [
          {
            label: "Rate limits",
            value: `${formatCount(syncHealth.upstream429Count)} 429s · ${formatCount(syncHealth.localDeferralCount)} deferrals`,
            className: "font-mono tabular-nums",
            tone:
              syncHealth.upstream429Count > 0
                ? ("warning" as const)
                : undefined,
          },
        ]
      : []),
  ];
}

function ShopSyncStripSection({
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

  const hasCompletedSync = Boolean(
    syncHealth?.latestIncremental ||
    syncHealth?.latestBackfill ||
    backfill?.status === "completed",
  );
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
  const stripStatus = deriveShopStripState({
    connected: data.connected,
    retryAtMs,
    nextPageAtMs,
    backfillRetryAtMs,
    now,
    backfill,
    hasCompletedSync,
  });
  const facts = buildShopFacts(data, displayNow, backfillRetryAtMs !== null);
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
      <SourceSyncStrip
        status={stripStatus}
        facts={facts}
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

      <ShopSyncStripSection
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
