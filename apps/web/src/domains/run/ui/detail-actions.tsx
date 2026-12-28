import { RUN_ROW_COMMANDS } from "@cubby/schemas/run-commands";

import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { RunSentryAction } from "~/entity/entity-detail/report-slot";
import { copyTextWithToast } from "~/lib/clipboard";
import { CopyIcon } from "~/ui/icons/copy.gen";
import { Button } from "~/ui/primitives/button";

import { PhotoRunGroupingAction } from "./photo-run-detail";
import { readAvailableCommands, RunCommands } from "./run-commands";
import { formatRunErrorReport } from "./run-console-shared";
import { useRun } from "./run-lineage";

/**
 * The Run header's More menu actions: every server command not already shown
 * as a quick header verb, photo grouping when eligible, error copy, and the
 * Sentry link.
 */
export const RunDetailActions: DetailSlotComponent<"run"> = ({ record }) => {
  const runQuery = useRun(record.id);
  const run = runQuery.data;
  const commands = run?.availableCommands ?? readAvailableCommands(record);
  const errorReport = run ? formatRunErrorReport(run) : null;

  return (
    <>
      <RunCommands
        runId={record.id}
        commands={commands}
        exclude={RUN_ROW_COMMANDS}
      />
      {run?.purpose === "photo_inventory" ? (
        <PhotoRunGroupingAction run={run} />
      ) : null}
      {errorReport ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() =>
            void copyTextWithToast(errorReport, "Copied Run error")
          }
        >
          <CopyIcon className="size-3.5" aria-hidden="true" />
          Copy error
        </Button>
      ) : null}
      <RunSentryAction error={record.dispatchError} />
    </>
  );
};
