import { runShortcode } from "@cubby/schemas/identifiers";
import {
  RUN_ROW_COMMANDS,
  runCommand,
  runCommandRefusals,
  type RunCommand,
  type RunCommandId,
} from "@cubby/schemas/run-commands";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { VerbMenuItem } from "~/entity/actions/action-verb-ui";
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

/**
 * Entity action handles for Run row, bulk, inspector and header quick verbs.
 * Reads `availableCommands` exclusively and sends `run.command` with each
 * command's revision. Single-record confirmable commands open a confirmation
 * overlay that closes with an explanation if the command revision changes.
 */
export function useRunVerbAction(verb: RunRowCommand): EntityActionHandles {
  const queryClient = useQueryClient();
  const mutation = useMutation(
    runOperations.command.mutationOptions({
      onSuccess: () => {
        void invalidateOperationTags(queryClient, ripple.runOnly);
      },
    }),
  );
  const [pendingConfirm, setPendingConfirm] = useState<{
    runId: string;
    command: RunCommand;
    row: EntityActionRow;
  } | null>(null);
  const [liveRows, setLiveRows] = useState<readonly EntityActionRow[]>([]);

  // If the record updates while the confirm overlay is open and the revision
  // changes or the command disappears, close it with a short explanation.
  if (pendingConfirm !== null) {
    const liveRow = liveRows.find((row) => row.id === pendingConfirm.runId);
    if (liveRow) {
      const current = findAvailableCommand(liveRow, verb);
      if (!current || current.revision !== pendingConfirm.command.revision) {
        setPendingConfirm(null);
        toast.info(REVISION_CHANGED_MESSAGE);
      }
    }
  }

  const executeOne = async (row: EntityActionRow, navigate: boolean) => {
    const command = findAvailableCommand(row, verb);
    if (!command) return false;
    const result = await mutation.mutateAsync({
      runId: runShortcode.parse(row.id),
      command: command.id,
      revision: command.revision,
    });
    if (navigate && result.successor) {
      window.location.assign(runHref(result.successor.publicId));
    }
    return true;
  };

  return {
    run: async (rows) => {
      if (rows.length === 0) return { success: false };
      if (rows.length === 1) {
        const row = rows[0]!;
        const command = findAvailableCommand(row, verb);
        if (!command) return { success: false };
        if (command.confirm) {
          setPendingConfirm({ runId: row.id, command, row });
          return { success: true };
        }
        return { success: await executeOne(row, true) };
      }
      let success = true;
      for (const row of rows) {
        success = (await executeOne(row, false)) && success;
      }
      return { success };
    },
    availability: ({ rows }: EntityActionResolutionContext) => {
      // Keep the latest row snapshots visible so revision checks stay current.
      if (
        pendingConfirm !== null &&
        rows.length > 0 &&
        rows !== liveRows &&
        rows.some((row) => row.id === pendingConfirm.runId)
      ) {
        setLiveRows(rows);
      }
      if (rows.length === 0) return { status: "available" };
      const refused = rows.find(
        (row) => findAvailableCommand(row, verb) === undefined,
      );
      if (!refused) return { status: "available" };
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
              setPendingConfirm({ runId: row.id, command, row });
            } else {
              void executeOne(row, true).catch(showErrorToast);
            }
          }}
        />
      ) : null;
    },
    dialog: pendingConfirm ? (
      <Overlay
        open
        onOpenChange={(open) => {
          if (!open && !mutation.isPending) setPendingConfirm(null);
        }}
        title={pendingConfirm.command.label}
        description={pendingConfirm.command.description}
        pending={mutation.isPending}
        error={mutation.error?.message}
        primary={{
          label: `Confirm ${pendingConfirm.command.label.toLowerCase()}`,
          pendingLabel: "Working…",
          pending: mutation.isPending,
          variant:
            pendingConfirm.command.tone === "destructive"
              ? "destructive"
              : "default",
          onClick: async () => {
            const { runId, command } = pendingConfirm;
            const result = await mutation.mutateAsync({
              runId: runShortcode.parse(runId),
              command: command.id,
              revision: command.revision,
            });
            setPendingConfirm(null);
            if (result.successor) {
              window.location.assign(runHref(result.successor.publicId));
            }
          },
        }}
      >
        <p className="text-sm text-muted-foreground">
          {pendingConfirm.command.description}
        </p>
      </Overlay>
    ) : null,
  };
}
