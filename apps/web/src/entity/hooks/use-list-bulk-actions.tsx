import type { Entity } from "@cubby/schemas/entity";
import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { type EntityActionDefinition } from "~/entity/actions/entity-action-definition";
import { useRedundantOverrideBulkActions } from "~/entity/fields/field-resolution";
import { generatedBrowserCrudEntities } from "~/entity/generated/entity-routes.gen";
import type {
  BulkAction,
  BulkActionsConfig,
} from "~/ui/data-ink/table/bulk-actions.types";
import { resolveBulkActionAvailability } from "~/ui/data-ink/table/bulk-actions.types";
import {
  BulkActionBar,
  type BulkActionBarProps,
} from "~/ui/data-ink/table/bulk/bulk-action-bar";
import { tableMoneyTotals } from "~/ui/data-ink/table/bulk/table-money";
import type {
  CubbyRow as Row,
  CubbyTable as Table,
} from "~/ui/data-ink/table/table-features";
import {
  type UseBulkActionsReturn,
  useBulkActions,
} from "~/ui/data-ink/table/use-bulk-actions";
import { showErrorToast } from "~/ui/primitives/error-details";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";

import { verbBulkAction } from "../actions/action-verb-ui";
import {
  type EntityActionsEntry,
  useEntityActions,
} from "../actions/entity-actions";

/**
 * A list with no registered actions must keep a stable `config`: the hook
 * rebuilds its arrays every render (each definition's `use()` is a hook), so
 * an empty result has to collapse to one module value or the memo below churns
 * on every render for every list in the app.
 */
const NO_ENTITY_ACTION_DEFINITIONS: readonly EntityActionDefinition[] = [];

export function useListBulkActions<TData extends { id: string }>({
  entity,
  bulkActions,
  additionalActions,
  onInspectRow,
  includeCatalogActions = true,
  selectable = true,
  listActions,
}: {
  entity: Entity;
  bulkActions?: BulkActionsConfig<TData>;
  /** Surface-owned lifecycle definitions resolved by the same catalog. */
  additionalActions?: readonly EntityActionDefinition[];
  /** Presentation-only action for the one checked canonical record. */
  onInspectRow?: (row: Row<TData>) => void;
  /** Embedded specialist tables may keep their contextual action vocabulary. */
  includeCatalogActions?: boolean;
  /**
   * False removes checkbox selection and the bulk bar while keeping the row
   * `…` menu. `includeCatalogActions: false` is not this: it empties the
   * registry, so the row menu loses Edit/Copy/Delete with it.
   */
  selectable?: boolean;
  listActions?: readonly string[];
}) {
  const inspectAction = useMemo<BulkAction<TData> | null>(
    () =>
      onInspectRow
        ? verbBulkAction<TData>("inspect", {
            maxSelection: 1,
            preserveSelection: true,
            recordDemand: "identity",
            onExecute: async (rows) => {
              const selected = rows[0];
              if (!selected) return { success: false };
              onInspectRow(selected);
              return { success: true };
            },
          })
        : null,
    [onInspectRow],
  );
  const registered = useEntityActions<TData>(
    entity,
    includeCatalogActions ? undefined : NO_ENTITY_ACTION_DEFINITIONS,
    additionalActions,
    listActions,
  );
  const registeredActions = registered.selectionActions;
  const editableEntity = generatedBrowserCrudEntities.find(
    (candidate) => candidate === entity,
  );
  const [reset, setReset] = useState<{
    summary: string;
    resolve: (approved: boolean) => void;
  } | null>(null);
  const confirmReset = useCallback(
    (summary: string) =>
      new Promise<boolean>((resolve) => setReset({ summary, resolve })),
    [],
  );
  const redundantOverrideActions = useRedundantOverrideBulkActions<TData>(
    editableEntity,
    confirmReset,
    listActions,
  );

  const config = useMemo((): BulkActionsConfig<TData> | undefined => {
    if (!selectable) return undefined;
    if (
      !bulkActions &&
      !inspectAction &&
      !redundantOverrideActions.length &&
      registeredActions.length === 0
    )
      return undefined;
    return {
      ...bulkActions,
      // Copy leads and delete trails: the cheap, reversible action sits where
      // the pointer already is, the destructive one stays furthest from it.
      // Declared actions sit between the generic copy and the surface's own —
      // the entity-wide vocabulary before the local additions, matching the row
      // menu in `createActionsColumn`.
      actions: [
        ...(inspectAction ? [inspectAction] : []),
        ...registeredActions,
        ...redundantOverrideActions,
        ...(bulkActions?.actions ?? []),
      ],
    };
  }, [
    bulkActions,
    inspectAction,
    registeredActions,
    redundantOverrideActions,
    selectable,
  ]);
  const emptyConfig = useMemo<BulkActionsConfig<TData>>(
    () => ({ actions: [] }),
    [],
  );
  const state = useBulkActions({ config: config ?? emptyConfig });

  const latestRowActions = useRef(registered);
  latestRowActions.current = registered;
  const rowActions = useMemo<EntityActionsEntry>(
    () => ({
      entity,
      rowMenuItems: (row) => latestRowActions.current.rowMenuItems(row),
      rowQuickAction: (row) => latestRowActions.current.rowQuickAction(row),
    }),
    [entity],
  );
  // Stable for the component's life — `entity` is constant by
  // `useEntityActions`' own invariant, and reading the items through a ref
  // stops a fresh closure each render from invalidating the context for every
  // actions cell in the table.

  return {
    config,
    state,
    enableRowSelection: config !== undefined,
    rowSelection: config ? state.rowSelection : {},
    onRowSelectionChange: config ? state.onRowSelectionChange : undefined,
    /**
     * The registry half, from THIS hook's `useEntityActions` instance.
     *
     * It has to be the same instance the bar's actions came from: an action
     * stages its rows in the hook that owns its dialog, so resolving the bar
     * here and the dialogs somewhere else leaves every bulk action opening
     * nothing at all. Surfaces publish these rather than letting `RTable`
     * resolve its own — `RTable` only falls back when nobody does.
     */
    rowActions,
    /** The same instance's selection commands, which a batch row sends per member. */
    selectionCommands: registered.selectionActionItems,
    actionDialogs: (
      <>
        {registered.dialogs}
        {reset && (
          <ConfirmDialog
            open
            title="Use inherited values?"
            description={reset.summary}
            action="Use inherited values"
            irreversible={false}
            onOpenChange={(open) => {
              if (!open) {
                reset.resolve(false);
                setReset(null);
              }
            }}
            onConfirm={() => {
              reset.resolve(true);
              setReset(null);
            }}
          />
        )}
      </>
    ),
  };
}

export function ListBulkActionBar<TData extends { id: string }>({
  table,
  config,
  state,
  selectAllMatching,
  resolveSelectedRows,
  disabled = false,
  closedGroupUnselectedCount = 0,
}: {
  table: Table<TData>;
  config?: BulkActionsConfig<TData>;
  state: UseBulkActionsReturn<TData>;
  selectAllMatching?: BulkActionBarProps<TData>["selectAllMatching"];
  resolveSelectedRows?: (ids: string[]) => Promise<Row<TData>[]>;
  disabled?: boolean;
  closedGroupUnselectedCount?: number;
}) {
  const [isResolving, setIsResolving] = useState(false);
  const selectionKey = JSON.stringify(
    Object.keys(state.rowSelection)
      .filter((id) => state.rowSelection[id])
      .sort(),
  );
  const liveSelection = useRef(selectionKey);
  liveSelection.current = selectionKey;
  const liveActions = useRef(config?.actions);
  liveActions.current = config?.actions;
  if (!config) return null;
  const selectedRows: Row<TData>[] = table.getSelectedRowModel().rows;
  const incomplete = selectedRows.length !== state.selectedCount;
  // Loaded roster rows may be display projections. Resolve complete records
  // before evaluating eligibility even when every selected identity is loaded.
  const requiresResolution = incomplete || resolveSelectedRows !== undefined;
  return (
    <BulkActionBar
      selectedCount={state.selectedCount}
      selectedRows={selectedRows}
      closedGroupUnselectedCount={closedGroupUnselectedCount}
      moneyTotals={
        incomplete
          ? undefined
          : tableMoneyTotals(table.getVisibleLeafColumns(), selectedRows)
      }
      actions={
        requiresResolution
          ? config.actions.filter(
              (action) =>
                (action.minSelection ?? 1) <= state.selectedCount &&
                (action.maxSelection ?? Infinity) >= state.selectedCount,
            )
          : state.getAvailableActions(selectedRows)
      }
      selectionIncomplete={requiresResolution}
      onExecute={async (action, rows) => {
        if (
          !requiresResolution ||
          (!incomplete && action.recordDemand === "identity")
        )
          return state.executeAction(action, rows);
        if (!resolveSelectedRows) return;
        const snapshot = selectionKey;
        setIsResolving(true);
        try {
          const resolved = await resolveSelectedRows(
            Object.keys(state.rowSelection).filter(
              (id) => state.rowSelection[id],
            ),
          );
          if (liveSelection.current !== snapshot)
            throw new Error(
              "Selection changed while checking the action. Select the records again.",
            );
          const admitted = liveActions.current?.find(
            ({ id }) => id === action.id,
          );
          if (!admitted)
            throw new Error("This action is no longer available on the list.");
          const availability = resolveBulkActionAvailability(
            admitted,
            resolved,
          );
          if (availability.status !== "available") {
            toast.error(
              availability.status === "disabled"
                ? availability.reason
                : "This action is unavailable for the complete selection.",
            );
            return;
          }
          await state.executeAction(admitted, resolved);
        } catch (error) {
          showErrorToast(error);
        } finally {
          setIsResolving(false);
        }
      }}
      onClearSelection={state.clearSelection}
      isExecuting={state.isExecuting || isResolving}
      currentAction={state.currentAction}
      selectAllMatching={selectAllMatching}
      disabled={disabled || (incomplete && !resolveSelectedRows)}
    />
  );
}
