import type {
  OnChangeFn,
  RowData,
  RowSelectionState,
} from "@tanstack/react-table";
import { functionalUpdate } from "@tanstack/react-table";
import { useCallback, useRef, useState } from "react";

import {
  type BulkAction,
  type BulkActionsConfig,
  resolveBulkActionAvailability,
} from "./bulk-actions.types";
import type { CubbyRow as Row } from "./table-features";

interface UseBulkActionsOptions<TData extends RowData> {
  config: BulkActionsConfig<TData>;
  selection?: {
    rowSelection: RowSelectionState;
    onRowSelectionChange: OnChangeFn<RowSelectionState>;
  };
}

const supportsSelectionCount = <TData extends RowData>(
  action: BulkAction<TData>,
  count: number,
) =>
  count > 0 &&
  (action.minSelection == null || count >= action.minSelection) &&
  (action.maxSelection == null || count <= action.maxSelection);

export interface UseBulkActionsReturn<TData extends RowData> {
  rowSelection: RowSelectionState;
  onRowSelectionChange: OnChangeFn<RowSelectionState>;
  selectedCount: number;
  getAvailableActions: (selectedRows: Row<TData>[]) => BulkAction<TData>[];
  executeAction: (
    action: BulkAction<TData>,
    selectedRows: Row<TData>[],
  ) => Promise<void>;
  isExecuting: boolean;
  currentAction: BulkAction<TData> | null;
  clearSelection: () => void;
}

export function useBulkActions<TData extends RowData>({
  config,
  selection,
}: UseBulkActionsOptions<TData>): UseBulkActionsReturn<TData> {
  const [localSelection, setLocalSelection] = useState<RowSelectionState>({});
  const rowSelection = selection?.rowSelection ?? localSelection;
  const setRowSelection = selection?.onRowSelectionChange ?? setLocalSelection;
  const selectionRef = useRef(rowSelection);
  selectionRef.current = rowSelection;
  const [isExecuting, setIsExecuting] = useState(false);
  const [currentAction, setCurrentAction] = useState<BulkAction<TData> | null>(
    null,
  );

  const selectedCount = Object.keys(rowSelection).filter(
    (k) => rowSelection[k],
  ).length;

  const onRowSelectionChange: OnChangeFn<RowSelectionState> = useCallback(
    (updater) => {
      // Table updaters read live rows. Resolve at the event boundary, before
      // optimistic deletion can remove a row while React replays an update.
      const next = functionalUpdate(updater, selectionRef.current);
      selectionRef.current = next;
      setRowSelection(next);
    },
    [setRowSelection],
  );

  const getAvailableActions = useCallback(
    (selectedRows: Row<TData>[]) => {
      return config.actions.filter((action) => {
        const count = selectedRows.length;
        if (!supportsSelectionCount(action, count)) return false;
        return (
          resolveBulkActionAvailability(action, selectedRows).status !==
          "hidden"
        );
      });
    },
    [config.actions],
  );

  const executeAction = useCallback(
    async (action: BulkAction<TData>, selectedRows: Row<TData>[]) => {
      if (
        !supportsSelectionCount(action, selectedRows.length) ||
        resolveBulkActionAvailability(action, selectedRows).status !==
          "available"
      ) {
        return;
      }

      setIsExecuting(true);
      setCurrentAction(action);
      const actedRowIds = new Set(selectedRows.map((row) => row.id));

      try {
        const result = await action.onExecute(selectedRows);

        if (
          !action.preserveSelection &&
          config.clearSelectionOnComplete !== false
        ) {
          if (result.succeededIds !== undefined) {
            const succeeded = new Set(result.succeededIds);
            if (succeeded.size > 0) {
              // Keep unsuccessful rows selected while clearing only the rows
              // that succeeded; selections added mid-flight survive.
              onRowSelectionChange((current) =>
                Object.fromEntries(
                  Object.entries(current).filter(([id]) => !succeeded.has(id)),
                ),
              );
            }
          } else if (result.success) {
            // Another row can be selected while the write/refetch is pending.
            // Completion owns only the selection that this action received.
            onRowSelectionChange((current) =>
              Object.fromEntries(
                Object.entries(current).filter(([id]) => !actedRowIds.has(id)),
              ),
            );
          }
        }
      } finally {
        setIsExecuting(false);
        setCurrentAction(null);
      }
    },
    [config.clearSelectionOnComplete, onRowSelectionChange],
  );

  const clearSelection = useCallback(() => {
    onRowSelectionChange({});
  }, [onRowSelectionChange]);

  return {
    rowSelection,
    onRowSelectionChange,
    selectedCount,
    getAvailableActions,
    executeAction,
    isExecuting,
    currentAction,
    clearSelection,
  };
}
