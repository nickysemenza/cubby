import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type DeviceInstallShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { useMutation, useQuery } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { devicePush } from "~/integrations/tanstack-query/generated/domains/devicePush.gen";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { Alert, AlertDescription } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { Stack } from "~/ui/surfaces/stack";

import { deviceInstallsQueryOptions } from "./installs";

function InstallPushTestRow({
  installId,
  displayName,
  backgroundAlerts,
  pushLastError,
}: {
  installId: DeviceInstallShortcode;
  displayName: string;
  backgroundAlerts: boolean;
  pushLastError: string | null;
}) {
  const test = useMutation(devicePush.test.mutationOptions());
  const feedback = test.data
    ? test.data.accepted
      ? "Accepted by APNs. Check the device for delivery."
      : test.data.error
    : test.error
      ? test.error.message
      : pushLastError;

  return (
    <RecordRow
      primary={
        <EntityRefLink
          entity="deviceInstall"
          id={installId}
          name={displayName}
        />
      }
      secondary={
        <Stack gap="xs">
          <span>
            {backgroundAlerts
              ? "Registered with background alerts enabled."
              : "Registered for notifications."}
          </span>
          {feedback && (
            <output role={test.error ? "alert" : undefined}>{feedback}</output>
          )}
        </Stack>
      }
      trailing={
        <Button
          variant="outline"
          size="sm"
          disabled={test.isPending}
          onClick={() => test.mutate({ deviceInstallId: installId })}
        >
          {test.isPending ? "Sending…" : "Send test"}
        </Button>
      }
      clip={false}
    />
  );
}

export const DeviceNotifications: DetailSlotComponent<"device"> = ({
  record,
}) => {
  const deviceCode = parseShortcodeFor("device", record.id);
  const installsQuery = useQuery(deviceInstallsQueryOptions(deviceCode));
  const registeredInstalls = (installsQuery.data?.items ?? []).filter(
    (install) => install.pushRegistered,
  );

  return (
    <RecordList
      state={
        installsQuery.isPending
          ? { status: "pending", rows: 1 }
          : installsQuery.isError
            ? {
                status: "error",
                error: installsQuery.error,
                title: "Could not load notification registrations",
                onRetry: () => {
                  void installsQuery.refetch();
                },
              }
            : { status: "success" }
      }
      empty="Enable notifications in the Cubby app on this device."
    >
      {registeredInstalls.map((install) => {
        const installCode = parseShortcodeFor("deviceInstall", install.id);
        return (
          <InstallPushTestRow
            key={install.id}
            installId={installCode}
            displayName={
              fieldValueOf(install.fields.displayName) ?? installCode
            }
            backgroundAlerts={install.backgroundAlerts}
            pushLastError={install.pushLastError}
          />
        );
      })}
    </RecordList>
  );
};

export const DeviceInstallNotifications: DetailSlotComponent<
  "deviceInstall"
> = ({ record }) => {
  const test = useMutation(devicePush.test.mutationOptions());
  const installCode = parseShortcodeFor("deviceInstall", record.id);
  const errorText = test.error
    ? test.error.message
    : test.data && !test.data.accepted
      ? test.data.error
      : !test.data
        ? record.pushLastError
        : null;
  return (
    <Stack gap="sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-foreground-secondary">
          {record.pushRegistered
            ? "Registered for notifications."
            : "Enable notifications in the Cubby app on this install."}
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={!record.pushRegistered || test.isPending}
          onClick={() => test.mutate({ deviceInstallId: installCode })}
        >
          {test.isPending ? "Sending…" : "Send test notification"}
        </Button>
      </div>
      {test.data?.accepted && (
        <Alert variant="success">
          <AlertDescription>
            <output>Accepted by APNs. Check the device for delivery.</output>
          </AlertDescription>
        </Alert>
      )}
      {errorText && (
        <Alert variant="destructive">
          <AlertDescription>{errorText}</AlertDescription>
        </Alert>
      )}
    </Stack>
  );
};
