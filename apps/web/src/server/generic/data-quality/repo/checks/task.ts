import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { task } from "~/server/db/schema";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadTaskQualityRecords = qualityRecords("task", task, {
  status: task.status,
  completedOn: task.completedOn,
  dueDate: task.dueDate,
  dueEndDate: task.dueEndDate,
  trade: effectiveFieldSql<string | null>("task", "trade", "Task"),
});

/** Bump when the rules or their declared scoring metadata change. */
const TASK_QUALITY_RULES_VERSION = 4;
export const taskChecks = defineStoredEntityChecks({
  entity: "task",
  table: task,
  rulesVersion: TASK_QUALITY_RULES_VERSION,
  load: loadTaskQualityRecords,
  facts: { completedOn: "completion date" },
  checks: {
    task_due_range: {
      when: { dueDate: present, dueEndDate: present },
      pass: {
        custom: {
          label: "due end date on or after due date",
          test: (r) => r.dueEndDate! >= r.dueDate!,
        },
      },
    },
    task_trade: { pass: { trade: present } },
    task_completed_on: {
      when: { status: "done" },
      pass: { completedOn: present },
    },
    task_lifecycle: {
      pass: { any: [{ status: "done" }, { completedOn: null }] },
    },
  },
});
