import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type DeviceInstallShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { useMutation } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { devicePush } from "~/integrations/tanstack-query/generated/domains/devicePush.gen";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { Alert, AlertDescription } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { Stack } from "~/ui/surfaces/stack";

import { useDeviceInstalls } from "./installs";

const APNS_ACCEPTED_MESSAGE =
  "Accepted by APNs. Check the device for delivery.";

function usePushTest(pushLastError: string | null) {
  const test = useMutation(devicePush.test.mutationOptions());
  const errorText = test.error
    ? test.error.message
    : test.data && !test.data.accepted
      ? test.data.error
      : !test.data
        ? pushLastError
        : null;
  const accepted = test.data?.accepted === true;
  const feedback = accepted ? APNS_ACCEPTED_MESSAGE : errorText;
  return { test, accepted, errorText, feedback };
}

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
  const { test, accepted, errorText } = usePushTest(pushLastError);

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
          {accepted && <output>{APNS_ACCEPTED_MESSAGE}</output>}
          {errorText && (
            <ActionFailureNotice
              title="Couldn't send test notification"
              error={test.error ?? undefined}
              messages={test.error ? undefined : [errorText]}
            />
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
  const { installs, isLoading, error, retry } = useDeviceInstalls(deviceCode);
  const registeredInstalls = installs.filter(
    (install) => install.pushRegistered,
  );

  return (
    <RecordList
      state={
        isLoading
          ? { status: "pending", rows: 1 }
          : error
            ? {
                status: "error",
                error,
                title: "Could not load notification registrations",
                onRetry: retry,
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
  const installCode = parseShortcodeFor("deviceInstall", record.id);
  const { test, accepted, errorText } = usePushTest(record.pushLastError);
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
      {accepted && (
        <Alert variant="success">
          <AlertDescription>
            <output>{APNS_ACCEPTED_MESSAGE}</output>
          </AlertDescription>
        </Alert>
      )}
      {errorText && (
        <ActionFailureNotice
          title="Couldn't send test notification"
          error={test.error ?? undefined}
          messages={test.error ? undefined : [errorText]}
        />
      )}
    </Stack>
  );
};
