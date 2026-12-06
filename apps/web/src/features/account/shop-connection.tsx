import { getErrorMessage } from "@cubby/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import type { ShopStatus } from "~/contracts/shop.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  formatCountdown,
  useSecondClock,
} from "~/features/run/run-health-model";
import { shop } from "~/integrations/tanstack-query/generated/domains/shop.gen";
import { Row } from "~/ui/layout/row";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";
import { RecordPillHost } from "~/ui/records/record-pill";
import { StatusText } from "~/ui/text/status-text";

export function ShopConnection() {
  const client = useQueryClient();
  const options = shop.status.queryOptions();
  const status = useQuery(options);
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
      <StatusText tone="destructive">
        {getErrorMessage(status.error)}
      </StatusText>
    );
  return (
    <Stack gap="sm">
      <StatusText>
        {status.data.connected
          ? `Connected to Shop${status.data.accountEmail ? ` as ${status.data.accountEmail}` : ""}.`
          : "Shop is disconnected."}
      </StatusText>
      {status.data.issue && (
        <StatusText tone="destructive">{status.data.issue}</StatusText>
      )}
      {delay > 0 ? (
        <Row align="center" gap="sm" wrap>
          <StatusText>
            Shop is rate limited. Try again after{" "}
            {new Date(retryAtMs).toLocaleTimeString()} (
            {formatCountdown(retryAtMs, now)}).
          </StatusText>
          <Button
            size="sm"
            variant="outline"
            disabled={clearLimit.isPending}
            onClick={() => clearLimit.mutate()}
          >
            Retry now
          </Button>
        </Row>
      ) : null}
      {clearLimit.isError && (
        <StatusText tone="destructive">
          {getErrorMessage(clearLimit.error)}
        </StatusText>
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
      <Row align="center" gap="sm" wrap>
        {!device && !status.data.connected && (
          <Button disabled={start.isPending} onClick={() => start.mutate()}>
            Connect Shop
          </Button>
        )}
        {status.data.connected && (
          <>
            <Button
              disabled={sync.isPending}
              onClick={() => sync.mutate({ mode: "incremental" })}
            >
              Sync now
            </Button>
            <Button
              variant="outline"
              disabled={sync.isPending}
              onClick={() => sync.mutate({ mode: "backfill" })}
            >
              Backfill history
            </Button>
          </>
        )}
        {sync.data && (
          <StatusText>
            <RecordPillHost host="prose">
              Started Shop sync{" "}
              <EntityRefLink entity="run" id={sync.data.run} />.
            </RecordPillHost>
          </StatusText>
        )}
        {sync.isError && (
          <StatusText tone="destructive">
            {getErrorMessage(sync.error)}
          </StatusText>
        )}
        {device && pollFailed && (
          <Button variant="outline" onClick={() => poll()}>
            Check device sign-in
          </Button>
        )}
        {(status.data.connected || device) && (
          <Button
            variant="outline"
            disabled={disconnect.isPending}
            onClick={() => disconnect.mutate()}
          >
            {status.data.connected ? "Disconnect Shop" : "Cancel sign-in"}
          </Button>
        )}
      </Row>
    </Stack>
  );
}
