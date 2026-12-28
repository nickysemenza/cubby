import { runShortcode } from "@cubby/schemas/identifiers";
import {
  RUN_ROW_COMMANDS,
  runCommand,
  runCommandRefusals,
  type RunCommand,
  type RunCommandId,
} from "@cubby/schemas/run-commands";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  type QueryClient,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { VerbMenuItem } from "~/entity/actions/action-verb-ui";
import { entityActionRowTitle } from "~/entity/actions/entity-action-runtime";
import type {
  EntityActionHandles,
  EntityActionResolutionContext,
  EntityActionRow,
} from "~/entity/actions/entity-actions";
import { serverActionState } from "~/entity/actions/server-action-state";
import { runHref } from "~/entity/routing/purchase-import-links";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { getAppErrorDetails } from "~/lib/error-utils";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { Overlay } from "~/ui/surfaces/overlay";

export type RunRowCommand = (typeof RUN_ROW_COMMANDS)[number];

const rowCommandFields = z.object({
  availableCommands: z.array(runCommand).optional(),
  commandRefusals: runCommandRefusals.nullish(),
});

/** Reads the server's offered commands from a Run record or list row. */
export function readAvailableCommands(row: unknown): RunCommand[] {
  const parsed = rowCommandFields.safeParse(row);
  return parsed.success ? (parsed.data.availableCommands ?? []) : [];
}

/** Finds one offered command by id on a Run record or list row. */
export function findAvailableCommand(
  row: unknown,
  id: RunCommandId,
): RunCommand | undefined {
  return readAvailableCommands(row).find((command) => command.id === id);
}

function refusalReasonFor(row: unknown, verb: RunRowCommand): string | null {
  const parsed = rowCommandFields.safeParse(row);
  if (parsed.success && parsed.data.commandRefusals?.[verb]) {
    return parsed.data.commandRefusals[verb];
  }
  return serverActionState(row, verb)?.reason ?? null;
}

const REVISION_CHANGED_MESSAGE =
  "This run changed while you were confirming. Review the current actions before trying again.";

const BULK_REVISION_CHANGED_MESSAGE =
  "One or more selected runs changed while you were confirming. Review the current actions before trying again.";

/**
 * Looks up the freshest cached Run snapshot for `runId` across detail and list
 * queries in TanStack Query so row-menu, bulk, inspector and header confirms
 * all react when the run's revision shifts.
 */
function findLiveRunInCache(queryClient: QueryClient, runId: string): unknown {
  let freshest: { updatedAt: number; row: unknown } | undefined;
  const consider = (row: unknown, updatedAt: number) => {
    if (
      typeof row !== "object" ||
      row === null ||
      (row as { id?: unknown }).id !== runId ||
      !("availableCommands" in row)
    ) {
      return;
    }
    if (!freshest || updatedAt >= freshest.updatedAt) {
      freshest = { updatedAt, row };
    }
  };
  for (const query of queryClient.getQueryCache().getAll()) {
    const data = query.state.data;
    if (!data || typeof data !== "object") continue;
    const updatedAt = query.state.dataUpdatedAt;
    consider(data, updatedAt);
    if ("item" in data) consider((data as { item?: unknown }).item, updatedAt);
    if ("items" in data && Array.isArray((data as { items?: unknown }).items)) {
      for (const item of (data as { items: unknown[] }).items) {
        consider(item, updatedAt);
      }
    }
  }
  return freshest?.row;
}

/**
 * Shared mutation for `run.command`. Navigates to a returned successor Run
 * and refreshes run-tagged queries.
 */
export function useRunCommandMutation({
  onSuccess,
}: {
  onSuccess?: () => void;
} = {}) {
  const queryClient = useQueryClient();
  return useMutation(
    runOperations.command.mutationOptions({
      onSuccess: ({ successor }) => {
        onSuccess?.();
        void invalidateOperationTags(queryClient, ripple.runOnly);
        if (successor) window.location.assign(runHref(successor.publicId));
      },
    }),
  );
}

/**
 * Tracks an open 2-step confirmation against the live `availableCommands`
 * list. When the armed command's revision changes or it disappears, the
 * confirm step closes automatically with a short explanation.
 */
export function useRunCommandConfirmation(commands: readonly RunCommand[]) {
  const [armed, setArmed] = useState<RunCommand | null>(null);
  const [revisionNotice, setRevisionNotice] = useState<string | null>(null);

  if (armed !== null) {
    const current = commands.find((command) => command.id === armed.id);
    if (!current || current.revision !== armed.revision) {
      setArmed(null);
      setRevisionNotice(REVISION_CHANGED_MESSAGE);
    }
  }

  return {
    armed,
    revisionNotice,
    arm: (command: RunCommand) => {
      setRevisionNotice(null);
      setArmed((current) => (current?.id === command.id ? null : command));
    },
    clear: () => setArmed(null),
    dismissNotice: () => setRevisionNotice(null),
  };
}

/**
 * Renders the Run commands offered by `availableCommands`, sending `id` and
 * `revision` through `run.command`. Commands with `confirm: true` open a
 * two-step confirmation that closes with an explanation if the revision shifts.
 */
export function RunCommands({
  runId,
  commands,
  exclude,
  onExecuted,
}: {
  runId: string;
  commands: readonly RunCommand[];
  exclude?: readonly RunCommandId[];
  onExecuted?: (command: RunCommand) => void;
}) {
  const parsedRunId = runShortcode.parse(runId);
  const visible = exclude?.length
    ? commands.filter((command) => !exclude.includes(command.id))
    : commands;
  const { armed, revisionNotice, arm, clear } =
    useRunCommandConfirmation(visible);
  const mutation = useRunCommandMutation({
    onSuccess: () => clear(),
  });

  if (visible.length === 0 && !revisionNotice && !mutation.isError) return null;

  const execute = (command: RunCommand) => {
    clear();
    mutation.mutate(
      {
        runId: parsedRunId,
        command: command.id,
        revision: command.revision,
      },
      {
        onSuccess: () => onExecuted?.(command),
      },
    );
  };

  return (
    <div
      data-testid="run-commands"
      className="flex min-w-0 flex-col gap-2 empty:hidden"
    >
      {visible.length > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {visible.map((command) => (
            <Button
              key={command.id}
              type="button"
              size="sm"
              variant={
                armed?.id === command.id
                  ? "default"
                  : command.tone === "primary"
                    ? "default"
                    : command.tone === "destructive"
                      ? "destructive"
                      : "outline"
              }
              aria-pressed={
                command.confirm ? armed?.id === command.id : undefined
              }
              disabled={mutation.isPending}
              onClick={() => {
                if (command.confirm) arm(command);
                else execute(command);
              }}
            >
              {command.label}
            </Button>
          ))}
        </div>
      ) : null}

      {armed ? (
        <Alert
          variant="warning"
          data-testid="run-command-confirm"
          className="px-2.5 py-2 text-xs"
        >
          <AlertTitle className="text-xs">Confirm {armed.label}</AlertTitle>
          <AlertDescription className="mt-1 space-y-2 text-xs">
            <p className="text-foreground">{armed.description}</p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={
                  armed.tone === "destructive" ? "destructive" : "default"
                }
                disabled={mutation.isPending}
                onClick={() => execute(armed)}
              >
                {mutation.isPending
                  ? "Working…"
                  : `Confirm ${armed.label.toLowerCase()}`}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={mutation.isPending}
                onClick={clear}
              >
                Cancel
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {revisionNotice ? (
        <Alert
          variant="info"
          data-testid="run-command-revision-notice"
          className="px-2.5 py-2 text-xs"
        >
          <AlertDescription className="text-xs text-foreground">
            {revisionNotice}
          </AlertDescription>
        </Alert>
      ) : null}

      {mutation.isError ? (
        <ActionFailureNotice
          title="Couldn't change the run"
          error={mutation.error}
        />
      ) : null}
    </div>
  );
}

interface ArmedRunCommand {
  row: EntityActionRow;
  command: RunCommand;
}

interface PendingRunConfirmation {
  items: readonly ArmedRunCommand[];
  navigateSingle: boolean;
}

/**
 * Entity action handles for Run row, bulk, inspector and header quick verbs.
 * Reads `availableCommands` exclusively and sends `run.command` with each
 * command's revision. Confirmable commands (single and bulk) open one
 * confirmation overlay that closes with an explanation if any armed run's
 * revision shifts in cached data.
 */
export function useRunVerbAction(verb: RunRowCommand): EntityActionHandles {
  const queryClient = useQueryClient();
  const mutation = useMutation(runOperations.command.mutationOptions());
  const [pendingConfirm, setPendingConfirm] =
    useState<PendingRunConfirmation | null>(null);

  const subscribeCache = useCallback(
    (onStoreChange: () => void) => {
      if (pendingConfirm === null) return () => {};
      return queryClient.getQueryCache().subscribe(onStoreChange);
    },
    [pendingConfirm, queryClient],
  );

  // Derive whether any armed run shifted in the query cache without setting
  // state during render. Works for header, inspector, bulk bar and row menus.
  const cacheStale = useSyncExternalStore(
    subscribeCache,
    () => {
      if (pendingConfirm === null) return false;
      for (const item of pendingConfirm.items) {
        const liveRow = findLiveRunInCache(queryClient, item.row.id);
        if (liveRow === undefined) continue;
        const current = findAvailableCommand(liveRow, verb);
        if (!current || current.revision !== item.command.revision) {
          return true;
        }
      }
      return false;
    },
    () => false,
  );

  useEffect(() => {
    if (!cacheStale || pendingConfirm === null) return;
    const bulk = pendingConfirm.items.length > 1;
    setPendingConfirm(null);
    toast.info(bulk ? BULK_REVISION_CHANGED_MESSAGE : REVISION_CHANGED_MESSAGE);
  }, [cacheStale, pendingConfirm]);

  const executeItems = async (
    items: readonly ArmedRunCommand[],
    navigateSingle: boolean,
  ): Promise<{ success: boolean }> => {
    if (items.length === 0) return { success: false };

    if (items.length === 1) {
      const { row, command } = items[0]!;
      try {
        const result = await mutation.mutateAsync({
          runId: runShortcode.parse(row.id),
          command: command.id,
          revision: command.revision,
        });
        void invalidateOperationTags(queryClient, ripple.runOnly);
        if (navigateSingle && result.successor) {
          window.location.assign(runHref(result.successor.publicId));
        }
        return { success: true };
      } catch (error) {
        showErrorToast(error);
        return { success: false };
      }
    }

    let succeeded = 0;
    const failures: Array<{ label: string; reason: string }> = [];
    const commandLabel = items[0]!.command.label;

    for (const { row, command } of items) {
      try {
        await mutation.mutateAsync({
          runId: runShortcode.parse(row.id),
          command: command.id,
          revision: command.revision,
        });
        succeeded += 1;
      } catch (error) {
        failures.push({
          label: entityActionRowTitle(row, "run"),
          reason: getAppErrorDetails(error).message,
        });
      }
    }

    if (succeeded > 0) {
      void invalidateOperationTags(queryClient, ripple.runOnly);
    }

    if (failures.length === 0) {
      toast.success(`${commandLabel} ran on ${countLabel(succeeded, "run")}.`);
      return { success: true };
    }

    const detail = failures
      .slice(0, 3)
      .map((entry) => `${entry.label}: ${entry.reason}`)
      .join("; ");
    const extra = failures.length > 3 ? ` (+${failures.length - 3} more)` : "";
    if (succeeded > 0) {
      toast.warning(
        `${commandLabel}: ${succeeded} of ${items.length} succeeded, ${failures.length} failed — ${detail}${extra}`,
      );
    } else {
      toast.error(
        `Couldn't ${commandLabel.toLowerCase()} ${countLabel(failures.length, "run")} — ${detail}${extra}`,
      );
    }
    return { success: false };
  };

  const prepareRows = (rows: readonly EntityActionRow[]) => {
    const armed: ArmedRunCommand[] = [];
    const unavailable: Array<{ label: string; reason: string }> = [];
    for (const row of rows) {
      const command = findAvailableCommand(row, verb);
      if (command) {
        armed.push({ row, command });
      } else {
        unavailable.push({
          label: entityActionRowTitle(row, "run"),
          reason:
            refusalReasonFor(row, verb) ??
            "This action is not available for this run.",
        });
      }
    }
    return { armed, unavailable };
  };

  const primaryCommand = pendingConfirm?.items[0]?.command;
  const confirmCount = pendingConfirm?.items.length ?? 0;
  const isBulkConfirm = confirmCount > 1;
  const uniqueDescriptions = pendingConfirm
    ? [...new Set(pendingConfirm.items.map((item) => item.command.description))]
    : [];

  return {
    run: async (rows) => {
      if (rows.length === 0) return { success: false };
      const { armed, unavailable } = prepareRows(rows);
      if (armed.length === 0) {
        if (unavailable.length > 0) {
          toast.error(
            unavailable
              .slice(0, 3)
              .map((entry) => `${entry.label}: ${entry.reason}`)
              .join("; "),
          );
        }
        return { success: false };
      }
      if (armed.some((item) => item.command.confirm)) {
        setPendingConfirm({
          items: armed,
          navigateSingle: rows.length === 1,
        });
        return { success: true };
      }
      return executeItems(armed, rows.length === 1);
    },
    availability: ({ rows }: EntityActionResolutionContext) => {
      if (rows.length === 0) return { status: "available" };
      const refused = rows.find(
        (row) => findAvailableCommand(row, verb) === undefined,
      );
      if (!refused) {
        const first = findAvailableCommand(rows[0]!, verb);
        return { status: "available", tone: first?.tone };
      }
      const reason = refusalReasonFor(refused, verb);
      return reason ? { status: "disabled", reason } : { status: "hidden" };
    },
    rowMenuItem: (row) => {
      const command = findAvailableCommand(row, verb);
      return command ? (
        <VerbMenuItem
          verb={verb}
          onSelect={(event) => {
            event.stopPropagation();
            if (command.confirm) {
              setPendingConfirm({
                items: [{ row, command }],
                navigateSingle: true,
              });
            } else {
              void executeItems([{ row, command }], true);
            }
          }}
        />
      ) : null;
    },
    dialog:
      pendingConfirm && primaryCommand ? (
        <Overlay
          open
          onOpenChange={(open) => {
            if (!open && !mutation.isPending) setPendingConfirm(null);
          }}
          title={
            isBulkConfirm
              ? `${primaryCommand.label} ${countLabel(confirmCount, "run")}`
              : `Confirm ${primaryCommand.label}`
          }
          size="sm"
          footer={
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={mutation.isPending}
                onClick={() => setPendingConfirm(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant={
                  primaryCommand.tone === "destructive"
                    ? "destructive"
                    : "default"
                }
                disabled={mutation.isPending}
                onClick={() => {
                  const target = pendingConfirm;
                  setPendingConfirm(null);
                  void executeItems(target.items, target.navigateSingle);
                }}
              >
                {mutation.isPending
                  ? "Working…"
                  : isBulkConfirm
                    ? `${primaryCommand.label} ${countLabel(confirmCount, "run")}`
                    : primaryCommand.label}
              </Button>
            </div>
          }
        >
          <div className="space-y-2 text-sm text-foreground">
            {uniqueDescriptions.map((description) => (
              <p key={description}>{description}</p>
            ))}
            {isBulkConfirm ? (
              <ul className="space-y-1 border-t border-border pt-2 text-xs text-muted-foreground">
                {pendingConfirm.items.slice(0, 5).map(({ row, command }) => (
                  <li key={row.id} className="flex justify-between gap-2">
                    <span className="truncate font-medium text-foreground">
                      {entityActionRowTitle(row, "run")}
                    </span>
                    {uniqueDescriptions.length > 1 ? (
                      <span className="shrink-0">{command.description}</span>
                    ) : null}
                  </li>
                ))}
                {pendingConfirm.items.length > 5 ? (
                  <li>+{pendingConfirm.items.length - 5} more runs</li>
                ) : null}
              </ul>
            ) : null}
          </div>
        </Overlay>
      ) : null,
  };
}
