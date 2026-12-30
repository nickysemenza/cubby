import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import {
  PARCEL_STORED_DELIVERY_CAP,
  type ParcelStatusOut,
} from "@cubby/schemas/parcel";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useId, useState } from "react";

import type { SettingsMemberTarget } from "~/domains/account/ui/settings-member-scope";
import {
  SourceSyncStrip,
  type SourceSyncState,
} from "~/domains/account/ui/source-sync-strip";
import {
  formatCountdown,
  useSecondClock,
} from "~/domains/run/ui/run-health-model";
import { parcel } from "~/integrations/tanstack-query/generated/domains/parcel.gen";
import { formatCompactRelative, formatInstant } from "~/lib/date-format";
import { useDisplayNow } from "~/lib/hooks/use-display-now";
import { formatCount } from "~/lib/number-format";
import type { Fact } from "~/ui/domain/facts";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { StatusText } from "~/ui/primitives/status-text";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

const PARCEL_WEB = "https://web.parcelapp.net";

function ParcelWebLink({ children }: { children: string }) {
  return (
    <a className="underline" href={PARCEL_WEB} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

/** Paste a key (new connection or replacement); Parcel checks it before Cubby keeps it. */
function ParcelKeyForm({
  connected,
  householdDefault,
  ledgerPartyId,
  onDone,
  onCancel,
}: {
  connected: boolean;
  householdDefault: boolean;
  ledgerPartyId?: LedgerPartyShortcode;
  onDone: (status: ParcelStatusOut) => void;
  onCancel?: () => void;
}) {
  const keyId = useId();
  const defaultId = useId();
  const [apiKey, setApiKey] = useState("");
  const [isDefault, setIsDefault] = useState(householdDefault);
  const connect = useMutation(
    parcel.connect.mutationOptions({
      onSuccess: (status) => {
        setApiKey("");
        onDone(status);
      },
    }),
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    connect.mutate({
      ...(ledgerPartyId ? { ledgerPartyId } : {}),
      apiKey: apiKey.trim(),
      ...(!connected && { isHouseholdDefault: isDefault }),
    });
  };
  return (
    <form onSubmit={submit}>
      <Stack gap="sm">
        <Stack gap="xs">
          <Label htmlFor={keyId}>Parcel API key</Label>
          <Input
            id={keyId}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder="Paste the key"
          />
          <StatusText>
            Copy it from <ParcelWebLink>Parcel on the web</ParcelWebLink> under
            Settings → API. Cubby checks it with one read and never shows it
            again.
          </StatusText>
        </Stack>
        {!connected && (
          <Label htmlFor={defaultId}>
            <Checkbox
              id={defaultId}
              checked={isDefault}
              onCheckedChange={(checked) => setIsDefault(checked)}
            />
            Household default: register everyone's packages here
          </Label>
        )}
        <Row align="center" gap="sm" wrap>
          <Button
            type="submit"
            size="sm"
            disabled={connect.isPending || apiKey.trim().length < 16}
          >
            {connected ? "Save new key" : "Connect Parcel"}
          </Button>
          {onCancel && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={connect.isPending}
              onClick={onCancel}
            >
              Cancel
            </Button>
          )}
        </Row>
        {connect.isError && (
          <ActionFailureNotice
            title="Couldn't connect Parcel"
            error={connect.error}
          />
        )}
      </Stack>
    </form>
  );
}

function capFact(status: ParcelStatusOut): Fact {
  const recent = status.recentDeliveryCount;
  return {
    label: "Deliveries",
    value: `${recent === null ? "—" : formatCount(recent)} recent / ${PARCEL_STORED_DELIVERY_CAP} cap`,
    className: "font-mono tabular-nums",
    tone: status.capReachedAt
      ? "destructive"
      : status.capWarning
        ? "warning"
        : undefined,
  };
}

export function ParcelConnection({
  target,
}: {
  target?: SettingsMemberTarget;
} = {}) {
  const client = useQueryClient();
  const defaultId = useId();
  const isOther = Boolean(target && !target.isSelf);
  const ledgerPartyId = isOther && target ? target.shortcode : undefined;
  const memberInput = ledgerPartyId ? { ledgerPartyId } : undefined;
  const options = parcel.status.queryOptions(memberInput);
  const status = useQuery(options);
  const displayNow = useDisplayNow();
  const [updatingKey, setUpdatingKey] = useState(false);
  const onSuccess = (data: ParcelStatusOut) => {
    client.setQueryData(options.queryKey, data);
  };
  const onHouseholdDefaultChanged = (data: ParcelStatusOut) => {
    onSuccess(data);
    // Household default is mutually exclusive across members; refresh only sibling columns.
    const [prefix, operation] = options.queryKey;
    const ownKey = JSON.stringify(options.queryKey);
    void client.refetchQueries({
      predicate: (query) =>
        query.queryKey[0] === prefix &&
        query.queryKey[1] === operation &&
        JSON.stringify(query.queryKey) !== ownKey,
    });
  };
  const sync = useMutation(
    parcel.syncNow.mutationOptions({
      onSuccess: (data) => onSuccess(data.status),
    }),
  );
  const setDefault = useMutation(
    parcel.setHouseholdDefault.mutationOptions({
      onSuccess: onHouseholdDefaultChanged,
    }),
  );
  const clearLimit = useMutation(
    parcel.clearRateLimit.mutationOptions({ onSuccess }),
  );
  const disconnect = useMutation(
    parcel.disconnect.mutationOptions({
      onSuccess: (data) => {
        sync.reset();
        clearLimit.reset();
        setDefault.reset();
        setUpdatingKey(false);
        onHouseholdDefaultChanged(data);
      },
    }),
  );
  const delay = status.data?.retryAfterMs ?? 0;
  const retryAtMs = delay > 0 ? status.dataUpdatedAt + delay : 0;
  const now = useSecondClock(delay > 0);
  const { refetch } = status;
  useEffect(() => {
    if (!retryAtMs) return;
    const timer = setTimeout(
      () => void refetch(),
      Math.max(0, retryAtMs - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [retryAtMs, refetch]);

  if (status.isPending)
    return <StatusText>Checking Parcel connection…</StatusText>;
  if (status.isError)
    return (
      <InlineLoadFailure
        title="the Parcel connection"
        error={status.error}
        onRetry={() => void refetch()}
      />
    );

  const data = status.data;
  if (!data.connected)
    return (
      <Stack gap="sm">
        <StatusText>
          Not connected. Parcel follows carrier tracking numbers and your Amazon
          deliveries scan by scan.
        </StatusText>
        <ParcelKeyForm
          connected={false}
          householdDefault={data.isHouseholdDefault}
          ledgerPartyId={ledgerPartyId}
          onDone={onHouseholdDefaultChanged}
        />
      </Stack>
    );

  const relative = (at: string, format: "monthDayTime" | "clock") =>
    displayNow === undefined
      ? formatInstant(at, format)
      : formatCompactRelative(at, displayNow);

  const stripStatus: SourceSyncState =
    delay > 0
      ? {
          label: "Rate limited",
          stage: "waiting",
          reason: formatCountdown(retryAtMs, now),
        }
      : data.capReachedAt
        ? {
            label: "Cap paused",
            stage: "needs_you",
            reason: "Parcel's store is full",
          }
        : data.lastSyncedAt
          ? { label: "Healthy", stage: "done" }
          : { label: "Connected", stage: "ended" };

  const facts: Fact[] = [
    {
      label: "Last sync",
      value: data.lastSyncedAt
        ? relative(data.lastSyncedAt, "monthDayTime")
        : "Not yet",
      title: data.lastSyncedAt
        ? formatInstant(data.lastSyncedAt, "timestampExact")
        : undefined,
      className: "font-mono tabular-nums",
    },
    capFact(data),
    {
      label: "Read quota",
      value: `${formatCount(data.quotas.read.used)}/${formatCount(data.quotas.read.limit)} hr`,
      className: "font-mono tabular-nums",
      tone: data.quotas.read.remaining === 0 ? "warning" : undefined,
    },
    {
      label: "Add quota",
      value: `${formatCount(data.quotas.add.used)}/${formatCount(data.quotas.add.limit)} day`,
      className: "font-mono tabular-nums",
      tone: data.quotas.add.remaining === 0 ? "warning" : undefined,
    },
    {
      label: "Burst polling",
      value:
        data.burstActive && data.burstUntil
          ? `Every 15 min, until ${relative(data.burstUntil, "clock")}`
          : "Off",
      title: data.burstUntil
        ? formatInstant(data.burstUntil, "timestampExact")
        : undefined,
    },
  ];
  const canClearCapPause = data.capReachedAt !== null && delay === 0;

  return (
    <Stack gap="sm">
      <Row align="center" justify="between" gap="sm" wrap>
        <StatusText>
          {data.accountLabel
            ? `Connected as ${data.accountLabel}.`
            : "Connected."}
        </StatusText>
        <Button
          size="sm"
          variant="outline"
          disabled={disconnect.isPending}
          onClick={() => disconnect.mutate(memberInput)}
        >
          Disconnect Parcel
        </Button>
      </Row>

      {data.issue && <StatusText tone="destructive">{data.issue}</StatusText>}

      {data.capReachedAt ? (
        <StatusText tone="destructive" as="p">
          Parcel's {PARCEL_STORED_DELIVERY_CAP}-delivery store is full, so Cubby
          stopped adding packages. Clear completed deliveries in{" "}
          <ParcelWebLink>Parcel (web.parcelapp.net)</ParcelWebLink>, then clear
          the rate limit here.
        </StatusText>
      ) : data.capWarning ? (
        <StatusText tone="warning" as="p">
          Parcel holds {formatCount(data.recentDeliveryCount ?? 0)} recent
          deliveries, near its {PARCEL_STORED_DELIVERY_CAP} cap. Clear completed
          deliveries in{" "}
          <ParcelWebLink>Parcel (web.parcelapp.net)</ParcelWebLink>.
        </StatusText>
      ) : null}

      <SourceSyncStrip
        status={stripStatus}
        facts={facts}
        sourcesLinkLabel="Parcel source & sync detail"
        sourcesSource="parcel"
        actions={
          <>
            <Button
              size="sm"
              disabled={sync.isPending || delay > 0}
              onClick={() =>
                sync.mutate(ledgerPartyId ? { ledgerPartyId } : {})
              }
            >
              Sync now
            </Button>
            {delay > 0 ? (
              <StatusText>
                Rate limit enforced — next eligible retry at{" "}
                <span className="font-mono tabular-nums">
                  {formatInstant(new Date(retryAtMs).toISOString(), "clock")} (
                  {formatCountdown(retryAtMs, now)})
                </span>
                .
              </StatusText>
            ) : canClearCapPause ? (
              <Button
                size="sm"
                variant="outline"
                disabled={clearLimit.isPending}
                onClick={() => clearLimit.mutate(memberInput)}
              >
                Clear rate limit
              </Button>
            ) : null}
            {!updatingKey && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setUpdatingKey(true)}
              >
                Update key
              </Button>
            )}
          </>
        }
      />

      <Label htmlFor={defaultId}>
        <Checkbox
          id={defaultId}
          checked={data.isHouseholdDefault}
          disabled={setDefault.isPending}
          onCheckedChange={(checked) =>
            setDefault.mutate({
              isHouseholdDefault: checked,
              ...(ledgerPartyId ? { ledgerPartyId } : {}),
            })
          }
        />
        Household default: register everyone's packages here
      </Label>

      {updatingKey && (
        <ParcelKeyForm
          connected
          householdDefault={data.isHouseholdDefault}
          ledgerPartyId={ledgerPartyId}
          onDone={(next) => {
            onHouseholdDefaultChanged(next);
            setUpdatingKey(false);
          }}
          onCancel={() => setUpdatingKey(false)}
        />
      )}

      {sync.data?.summary && (
        <StatusText>
          {sync.data.summary.error
            ? `Parcel sync finished with an error: ${sync.data.summary.error}`
            : `Synced ${formatCount(sync.data.summary.deliveriesSeen)} deliveries: ${formatCount(sync.data.summary.updatedShipments)} updated, ${formatCount(sync.data.summary.standaloneShipments)} new, ${formatCount(sync.data.summary.registeredCount)} registered.`}
        </StatusText>
      )}
      {sync.isError && (
        <ActionFailureNotice
          title="Couldn't sync Parcel"
          error={sync.error}
          onRetry={() => sync.mutate(ledgerPartyId ? { ledgerPartyId } : {})}
        />
      )}
      {setDefault.isError && (
        <ActionFailureNotice
          title="Couldn't change the household default"
          error={setDefault.error}
        />
      )}
      {clearLimit.isError && (
        <ActionFailureNotice
          title="Couldn't clear the limit"
          error={clearLimit.error}
        />
      )}
      {disconnect.isError && (
        <ActionFailureNotice
          title="Couldn't disconnect Parcel"
          error={disconnect.error}
        />
      )}
    </Stack>
  );
}
