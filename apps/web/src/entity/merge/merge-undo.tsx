import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { type ReactNode, useCallback, useRef, useState } from "react";
import { toast } from "sonner";

import type {
  LatestUndoableMergeInput,
  LatestUndoableMergeOut,
  UndoMergeInput,
  UndoMergeOut,
} from "~/contracts/merge-undo.contract";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { exactRippleTags } from "~/integrations/tanstack-query/cache-tags";
import { mergeUndo } from "~/integrations/tanstack-query/generated/domains/mergeUndo.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-details";

import { PurchaseSeparation } from "./purchase-separation";

export type MergeUndoTarget = {
  readonly entity: ShortcodeEntity;
  readonly survivorId: string;
  readonly receiptId: string;
};

type MergeUndoChangedRecord = Extract<
  UndoMergeOut,
  { status: "refused" }
>["changedRecords"][number];

type MergeUndoRefusal = {
  readonly reason: string;
  readonly changedRecords: readonly MergeUndoChangedRecord[];
};

export type MergeUndoState =
  | { readonly status: "idle" }
  | { readonly status: "pending" }
  | { readonly status: "undone"; readonly alreadyUndone: boolean }
  | { readonly status: "refused"; readonly refusal: MergeUndoRefusal }
  | { readonly status: "unavailable"; readonly reason: string }
  | { readonly status: "error"; readonly error: unknown };

export type MergeUndoOperations = {
  readonly undoMerge?: (input: UndoMergeInput) => Promise<UndoMergeOut>;
  readonly latestUndoableMerge?: (
    input: LatestUndoableMergeInput,
  ) => Promise<LatestUndoableMergeOut>;
};

type UndoOptions = {
  readonly notify?: boolean;
  readonly dismissToastId?: string;
  readonly expectedState?: string;
};

type UndoMerge = (
  target: MergeUndoTarget,
  options?: UndoOptions,
) => Promise<UndoMergeOut | null>;

type NotifyMergeSuccessParams = {
  readonly entity: ShortcodeEntity;
  readonly survivorId: string;
  readonly receiptId?: string | null;
  readonly deletedIds?: readonly string[];
  readonly message: ReactNode;
  readonly toastId?: string;
};

const IDLE_STATE: MergeUndoState = { status: "idle" };

/**
 * Plain refusal notice for a refused merge undo. Renders the server's
 * member-facing reason and links every changed entity through `<EntityRefLink />`
 * without ever exposing raw shortcodes, UUIDs, or database table names.
 */
export function MergeUndoRefusalNotice({
  refusal,
  className,
}: {
  readonly refusal: MergeUndoRefusal;
  readonly className?: string;
}) {
  const linkedRecords: Array<{
    readonly key: string;
    readonly entity: ShortcodeEntity;
    readonly id: string;
    readonly label: string | null;
    readonly detail: string;
  }> = [];
  const seenLinked = new Set<string>();
  const unlinkedDetails: string[] = [];
  const seenDetails = new Set<string>();

  for (const item of refusal.changedRecords) {
    if (item.entity && item.id) {
      const key = `${item.entity}:${item.id}`;
      if (seenLinked.has(key)) continue;
      seenLinked.add(key);
      linkedRecords.push({
        key,
        entity: item.entity,
        id: item.id,
        label: item.label ?? null,
        detail: item.detail,
      });
    } else if (item.detail && !seenDetails.has(item.detail)) {
      seenDetails.add(item.detail);
      unlinkedDetails.push(item.detail);
    }
  }

  return (
    <output
      data-testid="merge-undo-refusal"
      className={cn(
        "flex min-w-0 flex-col gap-1 text-xs text-warning-ink",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <WarningIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <span className="min-w-0 leading-snug break-words">
          {refusal.reason}
        </span>
      </div>
      {linkedRecords.length > 0 ? (
        <ul className="flex min-w-0 flex-col gap-1 pl-5">
          {linkedRecords.map((item) => (
            <li
              key={item.key}
              className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5"
            >
              <EntityRefLink
                entity={item.entity}
                id={item.id}
                name={item.label ?? undefined}
              />
              <span className="text-muted-foreground">{item.detail}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {unlinkedDetails.length > 0 ? (
        <ul className="flex min-w-0 flex-col gap-0.5 pl-5 text-muted-foreground">
          {unlinkedDetails.map((detail) => (
            <li key={detail} className="leading-snug break-words">
              {detail}
            </li>
          ))}
        </ul>
      ) : null}
    </output>
  );
}

function MergeUndoToastContent({
  message,
  target,
  undo,
  toastId,
  onSeparationOpenChange,
}: {
  readonly message: ReactNode;
  readonly target: MergeUndoTarget;
  readonly undo: UndoMerge;
  readonly toastId: string;
  readonly onSeparationOpenChange: (open: boolean) => void;
}) {
  const [clicked, setClicked] = useState(false);
  return (
    <div
      data-testid="merge-undo-toast"
      className="flex min-w-0 items-center justify-between gap-3"
    >
      <span className="min-w-0 break-words">{message}</span>
      {target.entity === "purchase" ? (
        <PurchaseMergeSeparation
          target={target}
          undo={undo}
          onOpenChange={onSeparationOpenChange}
          onSeparated={() => toast.dismiss(toastId)}
        />
      ) : (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={clicked}
          onClick={() => {
            setClicked(true);
            void undo(target, { dismissToastId: toastId });
          }}
        >
          {clicked ? "Undoing…" : "Undo"}
        </Button>
      )}
    </div>
  );
}

function PurchaseMergeSeparation({
  target,
  undo,
  ...props
}: {
  target: MergeUndoTarget;
  undo: UndoMerge;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSeparated?: () => void;
}) {
  return (
    <PurchaseSeparation
      key={target.receiptId}
      target={{
        purchaseId: parseShortcodeFor("purchase", target.survivorId),
        receiptId: target.receiptId,
      }}
      commit={async (expectedState) => {
        const result = await undo(target, { expectedState, notify: false });
        if (result?.status === "undone") return null;
        if (result?.status === "refused") {
          return <MergeUndoRefusalNotice refusal={result} />;
        }
        throw new Error(result?.reason ?? "Couldn’t confirm the separation.");
      }}
      {...props}
    />
  );
}

/**
 * Shared merge-undo hook reused across the Likely duplicates list, merge dialog
 * success toasts, and `/work/handled`. Owns calling `mergeUndo.undoMerge`,
 * resolving receipts via `mergeUndo.latestUndoableMerge` when a merge result does
 * not return one directly, invalidating caches, and presenting success or
 * refusal notices.
 */
export function useMergeUndo(options?: {
  readonly operations?: MergeUndoOperations;
  readonly onUndone?: (target: MergeUndoTarget, result: UndoMergeOut) => void;
}) {
  const queryClient = useQueryClient();
  const baseMutation = useMutation(mergeUndo.undoMerge.mutationOptions());
  const [statesByReceiptId, setStatesByReceiptId] = useState<
    ReadonlyMap<string, MergeUndoState>
  >(() => new Map());
  const operationsRef = useRef(options?.operations);
  operationsRef.current = options?.operations;
  const onUndoneRef = useRef(options?.onUndone);
  onUndoneRef.current = options?.onUndone;

  const setReceiptState = useCallback(
    (receiptId: string, next: MergeUndoState) => {
      setStatesByReceiptId((prev) => {
        const copy = new Map(prev);
        copy.set(receiptId, next);
        return copy;
      });
    },
    [],
  );

  const undo = useCallback<UndoMerge>(
    async (target, opts) => {
      if (target.entity === "purchase" && !opts?.expectedState) return null;
      const notify = opts?.notify ?? true;
      setReceiptState(target.receiptId, { status: "pending" });
      if (opts?.dismissToastId) toast.dismiss(opts.dismissToastId);

      try {
        const input: UndoMergeInput = {
          entity: target.entity,
          id: target.survivorId,
          receiptId: target.receiptId,
          ...(opts?.expectedState ? { expectedState: opts.expectedState } : {}),
        };
        const result = operationsRef.current?.undoMerge
          ? await operationsRef.current.undoMerge(input)
          : await baseMutation.mutateAsync(input);

        if (result.status === "undone") {
          setReceiptState(target.receiptId, {
            status: "undone",
            alreadyUndone: result.alreadyUndone,
          });
          if (target.entity !== "purchase") {
            void invalidateOperationTags(
              queryClient,
              exactRippleTags([["auditLog"], [target.entity]]),
            );
          }
          onUndoneRef.current?.(target, result);
          if (notify) {
            toast.success(
              result.alreadyUndone
                ? "Merge was already undone."
                : "Merge undone.",
              { id: `merge-undone:${target.receiptId}` },
            );
          }
          return result;
        }

        if (result.status === "refused") {
          const refusal: MergeUndoRefusal = {
            reason: result.reason,
            changedRecords: result.changedRecords,
          };
          setReceiptState(target.receiptId, { status: "refused", refusal });
          if (notify) {
            toast.error(<MergeUndoRefusalNotice refusal={refusal} />, {
              id: `merge-undo-refused:${target.receiptId}`,
              duration: 10_000,
            });
          }
          return result;
        }

        setReceiptState(target.receiptId, {
          status: "unavailable",
          reason: result.reason,
        });
        if (notify) {
          toast.error(result.reason, {
            id: `merge-undo-unavailable:${target.receiptId}`,
          });
        }
        return result;
      } catch (error) {
        setReceiptState(target.receiptId, { status: "error", error });
        if (notify) {
          showErrorToast(error, "Couldn’t undo merge");
        }
        if (target.entity === "purchase") throw error;
        return null;
      }
    },
    [baseMutation, queryClient, setReceiptState],
  );

  const notifyMergeSuccess = useCallback(
    async (params: NotifyMergeSuccessParams) => {
      let receiptId = params.receiptId ?? null;
      const isPurchase = params.entity === "purchase";
      const deletedIds = params.deletedIds?.toSorted() ?? [];
      if (
        !receiptId &&
        entityRoster[params.entity].mergeUndo &&
        (!isPurchase || deletedIds.length > 0)
      ) {
        try {
          const input: LatestUndoableMergeInput = {
            entity: params.entity,
            id: params.survivorId,
          };
          const latest = operationsRef.current?.latestUndoableMerge
            ? await operationsRef.current.latestUndoableMerge(input)
            : await mergeUndo.latestUndoableMerge.call(input);
          // The latest Purchase receipt can belong to another merge of the survivor.
          if (
            latest.status === "undoable" &&
            (!isPurchase ||
              (latest.donorIds.length === deletedIds.length &&
                latest.donorIds
                  .toSorted()
                  .every((id, index) => id === deletedIds[index])))
          ) {
            receiptId = latest.receiptId;
          }
        } catch {
          // SILENT: a lookup failure must never hide an accepted merge toast.
          receiptId = null;
        }
      }

      if (!receiptId) {
        toast.success(
          params.message,
          params.toastId ? { id: params.toastId } : undefined,
        );
        return;
      }

      const target: MergeUndoTarget = {
        entity: params.entity,
        survivorId: params.survivorId,
        receiptId,
      };
      const toastId = params.toastId ?? `merge-success:${receiptId}`;
      const content = (
        <MergeUndoToastContent
          message={params.message}
          target={target}
          undo={undo}
          toastId={toastId}
          onSeparationOpenChange={(open) => {
            // Keep the dialog mounted while the member reviews the preview.
            toast.success(content, {
              id: toastId,
              duration: open ? Infinity : 8_000,
              dismissible: !open,
            });
          }}
        />
      );
      toast.success(content, { id: toastId, duration: 8_000 });
    },
    [undo],
  );

  const stateFor = useCallback(
    (receiptId: string): MergeUndoState =>
      statesByReceiptId.get(receiptId) ?? IDLE_STATE,
    [statesByReceiptId],
  );

  return {
    undo,
    notifyMergeSuccess,
    stateFor,
    statesByReceiptId,
    isPending: [...statesByReceiptId.values()].some(
      (entry) => entry.status === "pending",
    ),
  };
}

/**
 * Shared Undo button / status control reused across the Likely duplicates list
 * and `/work/handled`. Works either controlled via a parent `useMergeUndo()`
 * hook or standalone with its own hook instance.
 */
export function MergeUndoControl({
  target,
  state: controlledState,
  onUndo,
  operations,
  initialUndone = false,
  disabled = false,
  inlineRefusal = false,
  className,
}: {
  readonly target: MergeUndoTarget;
  readonly state?: MergeUndoState;
  readonly onUndo?: UndoMerge;
  readonly operations?: MergeUndoOperations;
  readonly initialUndone?: boolean;
  readonly disabled?: boolean;
  readonly inlineRefusal?: boolean;
  readonly className?: string;
}) {
  const internal = useMergeUndo({ operations });
  const state =
    controlledState ??
    (initialUndone && internal.stateFor(target.receiptId).status === "idle"
      ? ({ status: "undone", alreadyUndone: true } as const)
      : internal.stateFor(target.receiptId));

  const handleClick = () => {
    if (onUndo) return void onUndo(target);
    return void internal.undo(target);
  };

  if (state.status === "undone") {
    return (
      <span
        data-testid={`merge-undone-${target.receiptId}`}
        className={cn("text-xs text-muted-foreground", className)}
      >
        {target.entity === "purchase" ? "Separated" : "Undone"}
      </span>
    );
  }

  return (
    <div className={cn("inline-flex flex-col items-end gap-1", className)}>
      {target.entity === "purchase" ? (
        <PurchaseMergeSeparation
          target={target}
          undo={onUndo ?? internal.undo}
          disabled={disabled || state.status === "pending"}
        />
      ) : (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={disabled || state.status === "pending"}
          onClick={handleClick}
        >
          {state.status === "pending" ? "Undoing…" : "Undo"}
        </Button>
      )}
      {inlineRefusal && state.status === "refused" ? (
        <MergeUndoRefusalNotice refusal={state.refusal} />
      ) : null}
    </div>
  );
}
