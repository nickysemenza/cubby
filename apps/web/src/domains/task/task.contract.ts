import { taskFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/task";
import {
  correctMaintenanceOccurrenceInput,
  maintenanceHistoryOut,
  maintenanceOccurrenceOut,
  recordMaintenanceOccurrenceInput,
} from "@cubby/schemas/household-maintenance";
import { taskShortcode } from "@cubby/schemas/identifiers";
import * as schemas from "@cubby/schemas/project";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

const maintenanceRecordInput = z.strictObject({ taskId: taskShortcode });

export const taskContract = defineContract(
  "task",
  {
    maintenanceHistory: query({
      exposure: "capability",
      description:
        "Observed household maintenance cadence from exact Task titles and optional subject Products. Uses only explicitly recorded completedOn dates on done Tasks; deadlines and purchase dates never establish completion. Returns all supporting dates and undated-completion counts.",
      input: schemas.taskFiltersSchema,
      output: maintenanceHistoryOut,
      cache: { tags: [["task"], ["project"], ["product"]] },
    }),
    recordMaintenanceOccurrence: mutation({
      exposure: "capability",
      description:
        "Record one verified, dated household maintenance completion in its Project. Reuse the same evidenceRef and facts on retry. When a same-day match is held, review every listed Task against the original evidence. If the evidence establishes separate work, retry with the returned distinctFrom unchanged. A created result includes a correction input. Read back the returned Task independently.",
      input: recordMaintenanceOccurrenceInput,
      output: maintenanceOccurrenceOut,
      invalidates: ["task"],
    }),
    correctMaintenanceOccurrence: mutation({
      exposure: "capability",
      destructive: true,
      description:
        "Withdraw an erroneous Task created by record_maintenance_occurrence when the member explicitly requests it. Send the correction input returned by that operation unchanged. The writer holds corrections if the Task changed or acquired dependencies. Read back the Task independently to verify removal.",
      input: correctMaintenanceOccurrenceInput,
      output: maintenanceOccurrenceOut,
      invalidates: ["task"],
    }),
    maintenanceUndoAvailable: query({
      input: maintenanceRecordInput,
      output: z.boolean(),
      cache: { tags: [["task"]] },
    }),
    undoMaintenanceOccurrence: mutation({
      note: "The Task record has its saved receipt. Connected apps use correctMaintenanceOccurrence.",
      input: maintenanceRecordInput,
      output: maintenanceOccurrenceOut,
      invalidates: ["task"],
    }),
    listActionable: query({
      exposure: "capability",
      description:
        "Unblocked tasks you can act on now — live, not done, and blocked by nothing — plus blocked tasks with transitive why-chains explaining what's in the way (a manual blocked flag, a blocking task, or a blocking project, nearest blocker first).",
      input: schemas.taskFiltersSchema.optional(),
      output: schemas.actionableTasksOut.extend({
        next: z.array(taskFieldEnvelopeSchemas.detail),
        later: z.array(taskFieldEnvelopeSchemas.detail),
        blocked: z.array(
          schemas.blockedTaskOut.extend({
            task: taskFieldEnvelopeSchemas.detail,
          }),
        ),
      }),
    }),
    summary: query({
      exposure: "capability",
      description:
        "Task counts in one cheap call: totalOpen, next (unblocked and actionable now), later, inbox (no project), overdue, dueThisWeek (rolling 7 days), blocked. Size the backlog before paging entity_read.list(task).",
      input: z.undefined(),
      output: schemas.taskSummaryOut,
    }),
    bulkReorder: mutation({
      native: true,
      note: "Board drag ordering",
      command: { label: "Reorder tasks", confirmation: null },
      input: schemas.taskBulkReorderInput,
      output: schemas.taskBulkMutationOut.extend({
        items: z.array(taskFieldEnvelopeSchemas.detail),
      }),
      invalidates: ["task"],
    }),
  },
  { exposure: "view", mcpToolGroup: "entity" },
);
