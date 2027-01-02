import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import type { DetailHeaderAction } from "~/entity/entity-detail/detail-slots";
import { task } from "~/integrations/tanstack-query/generated/domains/task.gen";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";

export const MaintenanceUndoAction: DetailHeaderAction<"task"> = ({
  record,
}) => <MaintenanceUndoButton key={record.id} record={record} />;

const MaintenanceUndoButton: DetailHeaderAction<"task"> = ({ record }) => {
  const input = { taskId: record.id };
  const available = useQuery({
    ...task.maintenanceUndoAvailable.queryOptions(input),
    enabled: record.status === "done",
  });
  const [confirming, setConfirming] = useState(false);
  const undo = useMutation(
    task.undoMaintenanceOccurrence.mutationOptions({
      onSuccess: (result) => {
        if (result.status === "corrected")
          toast.success("Maintenance log undone.");
      },
      onSettled: () => setConfirming(false),
    }),
  );
  const held = undo.data?.status === "held" ? undo.data.reason : null;
  const heldMessage = held
    ? held === "task_has_dependencies"
      ? "This Task now has linked records. Remove or unlink those records before undoing this maintenance log."
      : held === "task_changed"
        ? "This Task changed after the log was saved. Refresh the page to review the changes before editing or deleting it directly."
        : "The original maintenance log is no longer available. Refresh the page to check the current state, or delete this Task directly if it is no longer needed."
    : null;

  if (
    record.status !== "done" ||
    !available.data ||
    undo.data?.status === "corrected"
  )
    return null;
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          undo.reset();
          setConfirming(true);
        }}
      >
        Undo maintenance log
      </Button>
      {undo.error || heldMessage ? (
        <ActionFailureNotice
          title="Couldn't undo the maintenance log"
          error={undo.error}
          messages={heldMessage ? [heldMessage] : undefined}
        />
      ) : null}
      <ConfirmDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!undo.isPending) setConfirming(open);
        }}
        title="Undo maintenance log?"
        description="Remove the Task created by this maintenance log. Cubby checks for later edits and linked records before removing it."
        action="Undo maintenance log"
        pending={undo.isPending}
        pendingAction="Undoing…"
        irreversible={false}
        onConfirm={() => undo.mutate(input)}
      />
    </>
  );
};
