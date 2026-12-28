import { runShortcode, type RunShortcode } from "@cubby/schemas/identifiers";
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
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { z } from "zod";

import { verbDef } from "~/entity/actions/action-verbs";
import { entityActionRowTitle } from "~/entity/actions/entity-action-runtime";
import type {
  EntityActionHandles,
  EntityActionResolutionContext,
  EntityActionRow,
} from "~/entity/actions/entity-actions";
import { serverActionState } from "~/entity/actions/server-action-state";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { runHref } from "~/entity/routing/purchase-import-links";
import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { getAppErrorDetails } from "~/lib/error-utils";
import type { BulkActionResult } from "~/ui/data-ink/table/bulk-actions.types";
import { Alert, AlertDescription, AlertTitle } from "~/ui/primitives/alert";
import { Button } from "~/ui/primitives/button";
import { DropdownMenuItem } from "~/ui/primitives/dropdown-menu";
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
function findAvailableCommand(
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

const RUN_CACHE_OPERATIONS = new Set([
  "entity.list",
  "entity.detail",
  "run.work",
]);

function isRunCacheQueryKey(queryKey: readonly unknown[]): boolean {
  if (queryKey[0] !== "operation") return false;
  const op = queryKey[1];
  if (typeof op !== "string" || !RUN_CACHE_OPERATIONS.has(op)) return false;
  if (op === "run.work") return true;
  const payload = queryKey[2] === "infinite" ? queryKey[3] : queryKey[2];
  if (!payload || typeof payload !== "object") return false;
  const entity =
    (payload as { entity?: unknown; input?: { entity?: unknown } }).entity ??
    (payload as { input?: { entity?: unknown } }).input?.entity;
  return entity === "run";
}

function rowIdOf(row: unknown): string | null {
  if (typeof row !== "object" || row === null || !("availableCommands" in row))
    return null;
  const candidate = row as { id?: unknown; publicId?: unknown };
  if (typeof candidate.id === "string") return candidate.id;
  if (typeof candidate.publicId === "string") return candidate.publicId;
  return null;
}

/** One cached Run row and the read that holds it. */
interface CachedRunRow {
  query: string;
  row: object;
  /** Answers this read has received; null where paging adds one without re-reading. */
  answers: number | null;
}

/**
 * Every cached snapshot of the wanted Runs across known Run list (paged and
 * infinite `pages[].items`), detail and `run.work` reads, in one pass.
 */
function cachedRunRows(
  queryClient: QueryClient,
  wantedIds: ReadonlySet<string>,
): Map<string, CachedRunRow[]> {
  const found = new Map<string, CachedRunRow[]>();
  for (const query of queryClient.getQueryCache().getAll()) {
    if (!isRunCacheQueryKey(query.queryKey)) continue;
    const data: unknown = query.state.data;
    if (!data || typeof data !== "object") continue;
    const paged = "pages" in data && Array.isArray(data.pages);
    const containers: unknown[] = paged ? (data.pages as unknown[]) : [data];
    for (const container of containers) {
      if (!container || typeof container !== "object") continue;
      const rows: unknown[] = [container];
      if ("item" in container) rows.push(container.item);
      if ("items" in container && Array.isArray(container.items))
        rows.push(...(container.items as unknown[]));
      for (const row of rows) {
        const id = rowIdOf(row);
        if (id === null || !wantedIds.has(id)) continue;
        const snapshot = {
          query: query.queryHash,
          row: row as object,
          answers: paged ? null : query.state.dataUpdateCount,
        };
        const held = found.get(id);
        if (held) held.push(snapshot);
        else found.set(id, [snapshot]);
      }
    }
  }
  return found;
}

/**
 * Whether a read has answered since the confirmation was armed with a Run
 * that no longer offers the armed command. Snapshots already cached when it
 * was armed say nothing: they may be older than the selection.
 */
function armedRunsChanged(
  queryClient: QueryClient,
  pending: PendingRunConfirmation,
  verb: RunRowCommand,
): boolean {
  const live = cachedRunRows(queryClient, armedIds(pending.items));
  return pending.items.some(({ row: { id }, command }) =>
    (live.get(id) ?? []).some((snapshot) => {
      const known = pending.baseline
        .get(id)
        ?.some(
          (before) =>
            before.query === snapshot.query &&
            before.row === snapshot.row &&
            before.answers === snapshot.answers,
        );
      return (
        !known &&
        findAvailableCommand(snapshot.row, verb)?.revision !== command.revision
      );
    }),
  );
}

/**
 * Shared mutation for `run.command`. Navigates to a returned successor Run
 * and refreshes run-tagged queries.
 */
function useRunCommandMutation({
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
function useRunCommandConfirmation(commands: readonly RunCommand[]) {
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
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const parsedRunId = runShortcode.parse(runId);
  const visible = exclude?.length
    ? commands.filter((command) => !exclude.includes(command.id))
    : commands;
  const { armed, revisionNotice, arm, clear, dismissNotice } =
    useRunCommandConfirmation(visible);
  const mutation = useRunCommandMutation({
    onSuccess: () => clear(),
  });
  const wasArmedRef = useRef(false);

  // Move focus into the inline confirm when it opens, and restore it to the
  // trigger button when dismissed (Cancel, Escape, or revision shift).
  useEffect(() => {
    if (armed !== null) {
      wasArmedRef.current = true;
      cancelButtonRef.current?.focus();
      return;
    }
    if (wasArmedRef.current) {
      wasArmedRef.current = false;
      const trigger = triggerRef.current;
      if (trigger?.isConnected && !trigger.disabled) {
        trigger.focus();
      }
    }
  }, [armed]);

  // When rendered inside a keepMounted popover/menu (e.g. More actions),
  // disarm the inline confirm and clear notices when the menu closes.
  useEffect(() => {
    if (armed === null && revisionNotice === null) return;
    const root = rootRef.current;
    const menu = root?.closest<HTMLElement>(
      '[data-slot="popover-content"], [data-slot="dropdown-menu-content"], [role="menu"]',
    );
    if (!menu || typeof MutationObserver === "undefined") return;
    const isMenuClosed = () =>
      menu.hasAttribute("data-closed") ||
      menu.hasAttribute("hidden") ||
      menu.getAttribute("aria-hidden") === "true" ||
      (!menu.hasAttribute("data-open") &&
        getComputedStyle(menu).display === "none");
    const check = () => {
      if (!isMenuClosed()) return;
      wasArmedRef.current = false;
      clear();
      dismissNotice();
    };
    const observer = new MutationObserver(check);
    observer.observe(menu, {
      attributes: true,
      attributeFilter: [
        "data-closed",
        "data-open",
        "hidden",
        "aria-hidden",
        "style",
      ],
    });
    return () => observer.disconnect();
  }, [armed, revisionNotice, clear, dismissNotice]);

  if (visible.length === 0 && !revisionNotice && !mutation.isError) return null;

  const execute = (command: RunCommand) => {
    wasArmedRef.current = false;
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
      ref={rootRef}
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
              onClick={(event) => {
                if (command.confirm) {
                  triggerRef.current = event.currentTarget;
                  arm(command);
                } else {
                  execute(command);
                }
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
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              clear();
            }
          }}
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
                ref={cancelButtonRef}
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

const armedIds = (items: readonly ArmedRunCommand[]): ReadonlySet<string> =>
  new Set(items.map((item) => item.row.id));

interface PendingRunConfirmation {
  items: readonly ArmedRunCommand[];
  /** What the cache held for these Runs when the confirmation was armed. */
  baseline: ReadonlyMap<string, readonly CachedRunRow[]>;
  navigateSingle: boolean;
  resolve?: (result: BulkActionResult) => void;
}

function BulkSuccessorLinks({
  successors,
}: {
  successors: readonly RunShortcode[];
}) {
  if (successors.length === 0) return null;
  const shown = successors.slice(0, 5);
  const extra = successors.length - shown.length;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5">
      {shown.map((id) => (
        <EntityRefLink key={id} entity="run" id={id} />
      ))}
      {extra > 0 ? (
        <span className="text-xs text-muted-foreground">+{extra} more</span>
      ) : null}
    </div>
  );
}

/**
 * Entity action handles for Run row, bulk, inspector and header quick verbs.
 * Reads `availableCommands` exclusively and sends `run.command` with each
 * command's revision. Confirmable commands (single and bulk) open one
 * confirmation overlay that closes with an explanation if a later read shows
 * any armed run's revision changed. Once confirmed it stays open and locked
 * until the command settles, and a command that failed says why there. It
 * resolves only when the command ran or the member cancels, so bulk selection
 * never clears early.
 */
export function useRunVerbAction(verb: RunRowCommand): EntityActionHandles {
  const queryClient = useQueryClient();
  const mutation = useMutation(runOperations.command.mutationOptions());
  const [pendingConfirm, setPendingConfirm] =
    useState<PendingRunConfirmation | null>(null);
  // The confirmation awaiting an answer. Installed and taken synchronously, so
  // a promise settles once even when its dialog never renders.
  const pendingRef = useRef<PendingRunConfirmation | null>(null);
  const mountedRef = useRef(false);
  // One command at a time: a second click before the first answers is dropped.
  const runningRef = useRef(false);
  const [attempt, setAttempt] = useState<"waiting" | "working" | "failed">(
    "waiting",
  );

  /** Takes the open confirmation, so only one caller can answer it. */
  const takePending = useCallback(() => {
    const current = pendingRef.current;
    pendingRef.current = null;
    setPendingConfirm(null);
    return current;
  }, []);

  const dismissPending = useCallback(() => {
    takePending()?.resolve?.({ success: false });
  }, [takePending]);

  const armPending = (next: Omit<PendingRunConfirmation, "baseline">) => {
    dismissPending();
    if (!mountedRef.current) {
      next.resolve?.({ success: false });
      return;
    }
    const pending = {
      ...next,
      baseline: cachedRunRows(queryClient, armedIds(next.items)),
    };
    pendingRef.current = pending;
    setAttempt("waiting");
    setPendingConfirm(pending);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dismissPending();
    };
  }, [dismissPending]);

  const subscribeCache = useCallback(
    (onStoreChange: () => void) => {
      if (pendingConfirm === null) return () => {};
      return queryClient.getQueryCache().subscribe((event) => {
        if (isRunCacheQueryKey(event.query.queryKey)) onStoreChange();
      });
    },
    [pendingConfirm, queryClient],
  );

  const cacheStale = useSyncExternalStore(
    subscribeCache,
    () =>
      pendingConfirm !== null &&
      armedRunsChanged(queryClient, pendingConfirm, verb),
    () => false,
  );

  useEffect(() => {
    if (!cacheStale || pendingConfirm === null) return;
    // The command itself moves the revision, and a failure stays to be read.
    if (attempt !== "waiting") return;
    // A replaced confirmation was already settled by the one that replaced it.
    if (pendingRef.current !== pendingConfirm) return;
    const bulk = pendingConfirm.items.length > 1;
    dismissPending();
    toast.info(bulk ? BULK_REVISION_CHANGED_MESSAGE : REVISION_CHANGED_MESSAGE);
  }, [attempt, cacheStale, pendingConfirm, dismissPending]);

  /** `failure` when nothing ran; a partly finished batch reports itself. */
  const sendItems = async (
    items: readonly ArmedRunCommand[],
    navigateSingle: boolean,
  ): Promise<{ result: BulkActionResult; failure?: Error }> => {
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
        return { result: { success: true, succeededIds: [row.id] } };
      } catch (error) {
        return {
          result: { success: false, succeededIds: [] },
          failure:
            error instanceof Error
              ? error
              : new Error(getAppErrorDetails(error).message),
        };
      }
    }

    const succeededIds: string[] = [];
    const createdSuccessors: RunShortcode[] = [];
    const failures: Array<{ label: string; reason: string }> = [];
    const commandLabel = items[0]!.command.label;

    for (const { row, command } of items) {
      try {
        const result = await mutation.mutateAsync({
          runId: runShortcode.parse(row.id),
          command: command.id,
          revision: command.revision,
        });
        succeededIds.push(row.id);
        if (result.successor) {
          createdSuccessors.push(result.successor.publicId);
        }
      } catch (error) {
        failures.push({
          label: entityActionRowTitle(row, "run"),
          reason: getAppErrorDetails(error).message,
        });
      }
    }

    if (succeededIds.length > 0) {
      void invalidateOperationTags(queryClient, ripple.runOnly);
    }

    const successorDescription =
      createdSuccessors.length > 0 ? (
        <BulkSuccessorLinks successors={createdSuccessors} />
      ) : undefined;

    if (failures.length === 0) {
      toast.success(
        `${commandLabel} ran on ${countLabel(succeededIds.length, "run")}.`,
        successorDescription
          ? { description: successorDescription }
          : undefined,
      );
      return { result: { success: true, succeededIds } };
    }

    const detail = failures
      .slice(0, 3)
      .map((entry) => `${entry.label}: ${entry.reason}`)
      .join("; ");
    const extra = failures.length > 3 ? ` (+${failures.length - 3} more)` : "";
    const result = { success: false, succeededIds };
    if (succeededIds.length > 0) {
      toast.warning(
        `${commandLabel}: ${succeededIds.length} of ${items.length} succeeded, ${failures.length} failed — ${detail}${extra}`,
        successorDescription
          ? { description: successorDescription }
          : undefined,
      );
      return { result };
    }
    return {
      result,
      failure: new Error(
        `Couldn't ${commandLabel.toLowerCase()} ${countLabel(failures.length, "run")} — ${detail}${extra}`,
      ),
    };
  };

  const executeItems = async (
    items: readonly ArmedRunCommand[],
    navigateSingle: boolean,
  ): Promise<{ result: BulkActionResult; failure?: Error }> => {
    if (runningRef.current || items.length === 0)
      return { result: { success: false, succeededIds: [] } };
    runningRef.current = true;
    try {
      return await sendItems(items, navigateSingle);
    } finally {
      runningRef.current = false;
    }
  };

  /** A command that needs no confirmation has only the toast to fail in. */
  const executeNow = async (
    items: readonly ArmedRunCommand[],
    navigateSingle: boolean,
  ) => {
    const { result, failure } = await executeItems(items, navigateSingle);
    if (failure) showErrorToast(failure);
    return result;
  };

  /** Throws a failure for the dialog to show, unless the page has moved on. */
  const confirmPending = async () => {
    const target = pendingRef.current;
    if (!target) return;
    setAttempt("working");
    const { result, failure } = await executeItems(
      target.items,
      target.navigateSingle,
    );
    const stillOpen = pendingRef.current === target;
    if (failure) {
      if (!stillOpen) {
        showErrorToast(failure);
        return;
      }
      setAttempt("failed");
      throw failure;
    }
    if (stillOpen) takePending()?.resolve?.(result);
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
  const confirmTitle = isBulkConfirm
    ? `${primaryCommand?.label} ${countLabel(confirmCount, "run")}`
    : `Confirm ${primaryCommand?.label}`;
  const { icon: VerbIcon } = verbDef(verb);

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
        return new Promise<BulkActionResult>((resolve) => {
          armPending({
            items: armed,
            navigateSingle: rows.length === 1,
            resolve,
          });
        });
      }
      return executeNow(armed, rows.length === 1);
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
        <DropdownMenuItem
          variant={command.tone === "destructive" ? "destructive" : "default"}
          onClick={(event) => {
            event.stopPropagation();
            if (command.confirm) {
              armPending({
                items: [{ row, command }],
                navigateSingle: true,
              });
            } else {
              void executeNow([{ row, command }], true);
            }
          }}
        >
          <VerbIcon />
          {command.label}
        </DropdownMenuItem>
      ) : null;
    },
    dialog:
      pendingConfirm && primaryCommand ? (
        <Overlay
          open
          onOpenChange={(open) => {
            if (!open) dismissPending();
          }}
          title={confirmTitle}
          size="sm"
          primary={{
            label: isBulkConfirm
              ? `${primaryCommand.label} ${countLabel(confirmCount, "run")}`
              : primaryCommand.label,
            pendingLabel: "Working…",
            variant:
              primaryCommand.tone === "destructive" ? "destructive" : "default",
            // A failed command whose Run has since moved on cannot be repeated.
            disabled: attempt === "failed" && cacheStale,
            onClick: confirmPending,
          }}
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
            {attempt === "failed" && cacheStale ? (
              <p>
                {isBulkConfirm
                  ? BULK_REVISION_CHANGED_MESSAGE
                  : REVISION_CHANGED_MESSAGE}
              </p>
            ) : null}
          </div>
        </Overlay>
      ) : null,
  };
}
