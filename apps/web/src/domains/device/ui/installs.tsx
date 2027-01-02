import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  type DeviceInstallShortcode,
  type DeviceShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import { entityMutationOptionsFactory } from "~/entity/entity-contracts";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { HeldRows } from "~/entity/entity-detail/page/held-rows";
import { overviewRows } from "~/entity/entity-detail/plan/plan-detail-page";
import { entityListFor } from "~/entity/entity-list";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { createImageColumn } from "~/entity/table/column-helpers";
import {
  ListWorkbench,
  useBoundedListWorkbench,
} from "~/entity/table/list-workbench";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { device } from "~/integrations/tanstack-query/generated/domains/device.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { RecordDot, type RecordDotState } from "~/ui/domain/record-list";
import { Button } from "~/ui/primitives/button";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { NoneValue } from "~/ui/primitives/none-value";
import { Switch } from "~/ui/primitives/switch";
import { Stack } from "~/ui/surfaces/stack";

type DeviceInstallRow = ListRowOf<"deviceInstall">;

const helper = createCubbyColumnHelper<DeviceInstallRow>();

function installStatus(install: DeviceInstallRow): {
  state: RecordDotState;
  label: string;
} {
  const updateRequired = fieldValueOf(install.fields.updateRequired);
  const inactive = fieldValueOf(install.fields.inactive);
  if (install.remotePaused) return { state: "skipped", label: "Paused" };
  if (updateRequired) return { state: "warning", label: "Update required" };
  if (inactive) return { state: "not_reached", label: "Inactive" };
  return { state: "done", label: "Active" };
}

function pushStatusLabel(install: DeviceInstallRow): string | null {
  if (!install.pushRegistered) return null;
  return install.backgroundAlerts ? "Alerts on" : "Ready";
}

export function useDeviceInstalls(deviceId: DeviceShortcode) {
  const query = useInfiniteQuery(
    entityListFor("deviceInstall").infiniteQueryOptions({
      filters: { deviceId: [deviceId] },
      sort: [{ orderBy: "lastSeenAt", direction: "desc" }],
      pagination: { pageIndex: 0, pageSize: 50 },
    }),
  );
  const { fetchNextPage, hasNextPage, isError, isFetching } = query;

  useEffect(() => {
    if (hasNextPage && !isError && !isFetching) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [fetchNextPage, hasNextPage, isError, isFetching]);

  const isLoading = query.isPending || (hasNextPage && !isError);
  const installs = query.data?.pages.flatMap((page) => page.items) ?? [];

  return {
    installs,
    isLoading,
    error: query.error,
    retry: () => {
      if (query.isFetchNextPageError)
        void fetchNextPage({ cancelRefetch: false });
      else void query.refetch();
    },
  };
}

export const DeviceInstalls: DetailSlotComponent<"device"> = ({
  record,
  place,
}) => {
  const queryClient = useQueryClient();
  useEntityMetadata("deviceInstall");
  const deviceCode = parseShortcodeFor("device", record.id);
  const { installs, isLoading, error, retry } = useDeviceInstalls(deviceCode);

  const invalidate = useCallback(() => {
    void invalidateOperationTags(queryClient, ripple.device);
  }, [queryClient]);

  const setAllPaused = useMutation({
    ...device.setAllPaused.mutationOptions(),
    onSuccess: invalidate,
  });

  const runSetAllPaused = useCallback(
    (remotePaused: boolean) => {
      setAllPaused.mutate(
        { deviceId: deviceCode, remotePaused },
        {
          onSuccess: () => {
            toast.success(
              remotePaused ? "Paused all installs." : "Resumed all installs.",
              {
                action: {
                  label: "Undo",
                  onClick: () =>
                    setAllPaused.mutate({
                      deviceId: deviceCode,
                      remotePaused: !remotePaused,
                    }),
                },
              },
            );
          },
        },
      );
    },
    [deviceCode, setAllPaused],
  );

  const updateInstall = useMutation({
    ...entityMutationOptionsFactory("deviceInstall", "update")(),
    onSuccess: invalidate,
  });

  const anyActive = installs.some((install) => !install.remotePaused);
  const anyPaused = installs.some((install) => install.remotePaused);
  const pausePending = updateInstall.isPending || setAllPaused.isPending;

  const handleToggleInstall = useCallback(
    (installId: DeviceInstallShortcode, remotePaused: boolean) => {
      updateInstall.mutate({
        id: installId,
        data: { remotePaused },
      });
    },
    [updateInstall],
  );

  const embeddedColumns = useMemo(
    () =>
      (
        entityMetadata(queryClient, "deviceInstall").summary.list
          .embeddedColumns ?? []
      ).filter((column) => column !== "deviceId"),
    [queryClient],
  );

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<DeviceInstallRow>((add) => {
        add(
          createImageColumn(helper, {
            imageRef: (install) => ({
              entityKind: "deviceInstall",
              entityId: install.id,
            }),
          }),
        );
        add(
          helper.accessor(
            (install) => fieldValueOf(install.fields.displayName) ?? install.id,
            {
              id: "displayName",
              header: "Install",
              cell: ({ row }) => {
                const install = row.original;
                const installCode = parseShortcodeFor(
                  "deviceInstall",
                  install.id,
                );
                const displayName =
                  fieldValueOf(install.fields.displayName) ?? installCode;
                return (
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <RecordDot {...installStatus(install)} />
                    <EntityRefLink
                      entity="deviceInstall"
                      id={installCode}
                      name={displayName}
                    />
                  </span>
                );
              },
            },
          ),
        );
        createEntityDisplayColumns<DeviceInstallRow>(
          queryClient,
          "deviceInstall",
          helper,
          createCubbyColumnCollection<DeviceInstallRow>((override) => {
            override(
              helper.accessor("remotePaused", {
                id: "remotePaused",
                header: "Paused",
                // Room for the state and its whole switch.
                minSize: 128,
                enableSorting: true,
                cell: ({ row }) => {
                  const install = row.original;
                  const installCode = parseShortcodeFor(
                    "deviceInstall",
                    install.id,
                  );
                  const displayName =
                    fieldValueOf(install.fields.displayName) ?? installCode;
                  return (
                    <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                      <Switch
                        size="sm"
                        checked={Boolean(install.remotePaused)}
                        disabled={pausePending}
                        aria-label={`${install.remotePaused ? "Resume" : "Pause"} ${displayName}`}
                        onCheckedChange={(paused) =>
                          handleToggleInstall(installCode, paused)
                        }
                      />
                      <span>{install.remotePaused ? "Paused" : "Active"}</span>
                    </span>
                  );
                },
              }),
            );
          }),
          {
            only: embeddedColumns,
            skipSpecialized: true,
          },
        ).visit(add);
        add(
          helper.accessor((install) => pushStatusLabel(install), {
            id: "push",
            header: "Push",
            cell: ({ getValue }) => getValue() ?? <NoneValue />,
          }),
        );
      }),
    [embeddedColumns, handleToggleInstall, pausePending, queryClient],
  );

  const drawn = overviewRows(place?.rows ?? null, installs.length);
  const visibleInstalls = useMemo(
    () => (drawn === null ? installs : installs.slice(0, drawn)),
    [drawn, installs],
  );

  const workbench = useBoundedListWorkbench({
    entity: "deviceInstall",
    data: visibleInstalls,
    columns,
    getRowId: (row) => row.id,
  });

  return (
    <Stack gap="sm">
      {!isLoading && !error && installs.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {anyActive && (
            <Button
              variant="outline"
              size="sm"
              disabled={setAllPaused.isPending}
              onClick={() => runSetAllPaused(true)}
            >
              Pause all
            </Button>
          )}
          {anyPaused && (
            <Button
              variant="outline"
              size="sm"
              disabled={setAllPaused.isPending}
              onClick={() => runSetAllPaused(false)}
            >
              Resume all
            </Button>
          )}
        </div>
      )}
      {(
        [
          ["all-installs", "Couldn't update installs", setAllPaused.error],
          ["one-install", "Couldn't update install", updateInstall.error],
        ] as const
      ).map(([scope, title, mutationError]) =>
        mutationError ? (
          <ActionFailureNotice
            key={scope}
            title={title}
            error={mutationError}
          />
        ) : null,
      )}
      {isLoading ? (
        <LoadingLine label="Loading installs…" />
      ) : error ? (
        <InlineLoadFailure title="installs" error={error} onRetry={retry} />
      ) : installs.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No app installs are registered on this device yet.
        </p>
      ) : (
        <ListWorkbench
          model={workbench}
          mode="embedded"
          toolbarMode="none"
          showColumnMenu={false}
          ariaLabel="Installs"
          heldRows={
            drawn === null
              ? undefined
              : {
                  note: <HeldRows drawn={drawn} total={installs.length} />,
                  total: installs.length,
                }
          }
        />
      )}
    </Stack>
  );
};
