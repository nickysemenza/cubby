import type { DeviceInstallBundle } from "@cubby/schemas/device-fields";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type DeviceInstallShortcode,
  type DeviceShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { entityListFor } from "~/entity/entity-list";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { device } from "~/integrations/tanstack-query/generated/domains/device.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { formatInstant, formatRelative } from "~/lib/date-format";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { Alert, AlertDescription } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { Switch } from "~/ui/primitives/switch";
import { Stack } from "~/ui/surfaces/stack";

const BUNDLE_LABEL: Record<DeviceInstallBundle, string> = {
  release: "Release",
  dev: "Dev",
  cli: "CLI",
  simulator: "Simulator",
  e2e: "E2E",
};

export function deviceInstallsQueryOptions(deviceId: DeviceShortcode) {
  return entityListFor("deviceInstall").queryOptions({
    filters: { deviceId: [deviceId] },
    sort: [{ orderBy: "lastSeenAt", direction: "desc" }],
    pagination: { pageIndex: 0, pageSize: 50 },
  });
}

export const DeviceInstalls: DetailSlotComponent<"device"> = ({ record }) => {
  const queryClient = useQueryClient();
  const deviceCode = parseShortcodeFor("device", record.id);
  const installsQuery = useQuery(deviceInstallsQueryOptions(deviceCode));
  const installs = installsQuery.data?.items ?? [];

  const invalidate = () => {
    void invalidateOperationTags(queryClient, ripple.device);
  };

  const setAllPaused = useMutation({
    ...device.setAllPaused.mutationOptions(),
    onSuccess: invalidate,
  });

  const updateInstall = useMutation({
    ...entityMutationOptionsFactory("deviceInstall", "update")(),
    onSuccess: invalidate,
  });

  const anyActive = installs.some((install) => !install.remotePaused);
  const anyPaused = installs.some((install) => install.remotePaused);

  const handleToggleInstall = (
    installId: DeviceInstallShortcode,
    remotePaused: boolean,
  ) => {
    updateInstall.mutate({
      id: installId,
      data: { remotePaused },
    });
  };

  return (
    <Stack gap="sm">
      {installs.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {anyActive && (
            <Button
              variant="outline"
              size="sm"
              disabled={setAllPaused.isPending}
              onClick={() =>
                setAllPaused.mutate({
                  deviceId: deviceCode,
                  remotePaused: true,
                })
              }
            >
              Pause all
            </Button>
          )}
          {anyPaused && (
            <Button
              variant="outline"
              size="sm"
              disabled={setAllPaused.isPending}
              onClick={() =>
                setAllPaused.mutate({
                  deviceId: deviceCode,
                  remotePaused: false,
                })
              }
            >
              Resume all
            </Button>
          )}
        </div>
      )}
      {setAllPaused.error && (
        <Alert variant="destructive">
          <AlertDescription>{setAllPaused.error.message}</AlertDescription>
        </Alert>
      )}
      {updateInstall.error && (
        <Alert variant="destructive">
          <AlertDescription>{updateInstall.error.message}</AlertDescription>
        </Alert>
      )}
      <RecordList
        state={
          installsQuery.isPending
            ? { status: "pending", rows: 2 }
            : installsQuery.isError
              ? {
                  status: "error",
                  error: installsQuery.error,
                  title: "Could not load installs",
                  onRetry: () => {
                    void installsQuery.refetch();
                  },
                }
              : { status: "success" }
        }
        empty="No app installs are registered on this device yet."
      >
        {installs.map((install) => {
          const installCode = parseShortcodeFor("deviceInstall", install.id);
          const displayName =
            fieldValueOf(install.fields.displayName) ?? installCode;
          const updateRequired = fieldValueOf(install.fields.updateRequired);
          const inactive = fieldValueOf(install.fields.inactive);

          const details: string[] = [];
          if (install.bundle) details.push(BUNDLE_LABEL[install.bundle]);
          if (install.appVersion) details.push(`v${install.appVersion}`);
          if (install.lastSeenAt) {
            details.push(`Seen ${formatRelative(install.lastSeenAt)}`);
          } else {
            details.push("Never seen");
          }
          if (install.pushRegistered) {
            details.push(
              install.backgroundAlerts ? "Push alerts on" : "Push ready",
            );
          }
          if (!install.automaticWork) details.push("Manual work only");
          if (updateRequired) details.push("Update required");

          const dotState = install.remotePaused
            ? "skipped"
            : updateRequired
              ? "warning"
              : inactive
                ? "not_reached"
                : "done";

          return (
            <RecordRow
              key={install.id}
              leading={
                <RecordDot
                  state={dotState}
                  label={
                    install.remotePaused
                      ? "Paused"
                      : updateRequired
                        ? "Update required"
                        : inactive
                          ? "Inactive"
                          : "Active"
                  }
                />
              }
              primary={
                <EntityRefLink
                  entity="deviceInstall"
                  id={installCode}
                  name={displayName}
                />
              }
              secondary={
                <span
                  title={
                    install.lastSeenAt
                      ? formatInstant(install.lastSeenAt, "dateShortTime")
                      : undefined
                  }
                >
                  {details.join(" · ")}
                </span>
              }
              trailing={
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>{install.remotePaused ? "Paused" : "Active"}</span>
                  <Switch
                    size="sm"
                    checked={!install.remotePaused}
                    disabled={updateInstall.isPending || setAllPaused.isPending}
                    aria-label={`${install.remotePaused ? "Resume" : "Pause"} ${displayName}`}
                    onCheckedChange={(active) =>
                      handleToggleInstall(installCode, !active)
                    }
                  />
                </label>
              }
              clip={false}
            />
          );
        })}
      </RecordList>
    </Stack>
  );
};
