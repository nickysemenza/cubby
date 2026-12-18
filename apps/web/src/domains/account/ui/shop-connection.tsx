import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import {
  SourceSyncStrip,
  type SourceSyncState,
} from "~/domains/account/ui/source-sync-strip";
import {
  formatCountdown,
  useSecondClock,
} from "~/domains/run/ui/run-health-model";
import type { ShopStatus } from "~/domains/shop/shop.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { shop } from "~/integrations/tanstack-query/generated/domains/shop.gen";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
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

export function ShopConnection() {
  const client = useQueryClient();
  const options = shop.status.queryOptions();
  const status = useQuery(options);
  const overview = useQuery({
    ...observability.sourcesOverview.queryOptions({}),
    enabled: Boolean(status.data?.connected),
  });
  const displayNow = useDisplayNow();
  const onSuccess = (data: ShopStatus) =>
    client.setQueryData(options.queryKey, data);
  const start = useMutation(shop.startDevice.mutationOptions({ onSuccess }));
  const {
    mutate: poll,
    isPending: polling,
    isError: pollFailed,
  } = useMutation(shop.pollDevice.mutationOptions({ onSuccess }));
  const sync = useMutation(shop.syncNow.mutationOptions());
  const clearLimit = useMutation(
    shop.clearRateLimit.mutationOptions({ onSuccess }),
  );
  const disconnect = useMutation(
    shop.disconnect.mutationOptions({ onSuccess }),
  );
  const device = status.data?.device;
  useEffect(() => {
    if (!device || polling || pollFailed) return;
    const timer = setTimeout(
      () => poll(),
      Math.max(250, device.nextPollAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [device, poll, polling, pollFailed]);
  const delay = status.data?.retryAfterMs ?? 0;
  const retryAtMs = delay > 0 ? status.dataUpdatedAt + delay : 0;
  const now = useSecondClock(delay > 0);
  const { refetch } = status;
  useEffect(() => {
    if (!delay) return;
    const timer = setTimeout(() => void refetch(), delay);
    return () => clearTimeout(timer);
  }, [delay, refetch]);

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

  const timeline = overview.data?.data?.shopTimeline ?? null;
  const latestIncremental = timeline?.recentWindows.find(
    (w) => w.mode === "incremental",
  );
  const latestBackfill = timeline?.recentWindows.find(
    (w) => w.mode === "backfill",
  );
  const activeRetryAt = timeline?.activeRetryAt ?? null;

  const stripStatus: SourceSyncState =
    delay > 0
      ? {
          label: "Rate limited",
          stage: "waiting",
          reason: formatCountdown(retryAtMs, now),
        }
      : activeRetryAt
        ? {
            label: "Retrying",
            stage: "waiting",
            reason:
              displayNow === undefined
                ? formatInstant(activeRetryAt, "clock")
                : formatCompactRelative(activeRetryAt, displayNow),
          }
        : latestIncremental || latestBackfill
          ? { label: "Healthy", stage: "done" }
          : { label: "Connected", stage: "ended" };

  const facts: Fact[] = [];
  if (latestIncremental) {
    facts.push({
      label: "Last sync",
      value:
        displayNow === undefined
          ? formatInstant(latestIncremental.completedAt, "monthDayTime")
          : formatCompactRelative(latestIncremental.completedAt, displayNow),
      title: formatInstant(latestIncremental.completedAt, "timestampExact"),
      className: "font-mono tabular-nums",
    });
  }
  if (latestBackfill) {
    facts.push({
      label: "Latest backfill window",
      value: `${formatInstant(latestBackfill.windowFrom, "dateShort")} – ${formatInstant(latestBackfill.windowTo, "dateShort")}`,
      className: "font-mono tabular-nums",
    });
  }
  if (timeline) {
    facts.push({
      label: "Rate limits",
      value: `${formatCount(timeline.totalUpstream429s)} 429s · ${formatCount(timeline.totalLocalDeferrals)} deferrals`,
      className: "font-mono tabular-nums",
      tone: timeline.totalUpstream429s > 0 ? "warning" : undefined,
    });
  }

  return (
    <Stack gap="sm">
      <Row align="center" justify="between" gap="sm" wrap>
        <StatusText>
          {status.data.connected
            ? `Connected as ${status.data.accountEmail ?? "Shop account"}.`
            : "Not connected."}
        </StatusText>
        {(status.data.connected || device) && (
          <Button
            size="sm"
            variant="outline"
            disabled={disconnect.isPending}
            onClick={() => disconnect.mutate()}
          >
            {status.data.connected ? "Disconnect Shop" : "Cancel sign-in"}
          </Button>
        )}
      </Row>

      {status.data.issue && (
        <StatusText tone="destructive">{status.data.issue}</StatusText>
      )}

      {device && (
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

      {!device && !status.data.connected && (
        <Row align="center" gap="sm" wrap>
          <Button disabled={start.isPending} onClick={() => start.mutate()}>
            Connect Shop
          </Button>
        </Row>
      )}

      {device && pollFailed && (
        <Row align="center" gap="sm" wrap>
          <Button variant="outline" onClick={() => poll()}>
            Check device sign-in
          </Button>
        </Row>
      )}

      {status.data.connected && (
        <SourceSyncStrip
          status={stripStatus}
          facts={facts}
          sourcesLinkLabel="Shop sync log"
          sourcesView="history"
          actions={
            <>
              <Button
                size="sm"
                disabled={sync.isPending}
                onClick={() => sync.mutate({ mode: "incremental" })}
              >
                Sync now
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={sync.isPending}
                onClick={() => sync.mutate({ mode: "backfill" })}
              >
                Backfill history
              </Button>
              {delay > 0 ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={clearLimit.isPending}
                  onClick={() => clearLimit.mutate()}
                >
                  Clear rate limit
                </Button>
              ) : null}
            </>
          }
        />
      )}

      {clearLimit.isError && (
        <ActionFailureNotice
          title="Couldn't clear the limit"
          error={clearLimit.error}
        />
      )}
      {sync.data && (
        <StatusText>
          <RecordPillHost host="prose">
            Started Shop sync <EntityRefLink entity="run" id={sync.data.run} />.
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
