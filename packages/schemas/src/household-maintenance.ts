import { z } from "zod";
import { operationReceiptKey, plainDate } from "./base-entity";
import {
  productShortcode,
  projectShortcode,
  taskShortcode,
} from "./identifier-fields";
import { tradeSchema } from "./task-fields";

/** Compare occurrence titles without changing the member's saved spelling. */
export const maintenanceNameKey = (name: string) => name.trim().toLowerCase();

const evidenceRef = operationReceiptKey.describe(
  "Stable reference to this occurrence's evidence. Identifies a replay and provides no authority.",
);

export const recordMaintenanceOccurrenceInput = z.strictObject({
  projectId: projectShortcode,
  name: z.string().trim().min(1).max(500),
  trade: tradeSchema,
  completedOn: plainDate,
  subjectProductId: productShortcode.optional(),
  evidenceRef,
  distinctFromTaskIds: z
    .array(taskShortcode)
    .min(1)
    .max(50)
    .optional()
    .describe(
      "When the evidence explicitly establishes separate same-day work, list every matching Task shortcode reviewed.",
    ),
});

export const correctMaintenanceOccurrenceInput = z.strictObject({
  projectId: projectShortcode,
  taskId: taskShortcode,
  evidenceRef,
});

const occurrenceIdentity = z.object({
  projectId: projectShortcode,
  taskId: taskShortcode,
});

export const maintenanceOccurrenceOut = z.discriminatedUnion("status", [
  occurrenceIdentity.extend({
    status: z.literal("created"),
    correction: correctMaintenanceOccurrenceInput,
  }),
  occurrenceIdentity.extend({
    status: z.literal("existing"),
    correction: correctMaintenanceOccurrenceInput,
  }),
  occurrenceIdentity.extend({ status: z.literal("corrected") }),
  z.object({
    status: z.literal("held"),
    projectId: projectShortcode,
    taskIds: z.array(taskShortcode).optional(),
    reason: z.enum([
      "project_missing",
      "subject_missing",
      "evidence_conflict",
      "ambiguous_same_day",
      "undated_candidate",
      "correction_unavailable",
      "task_changed",
      "task_has_dependencies",
    ]),
  }),
]);

export type RecordMaintenanceOccurrenceInput = z.input<
  typeof recordMaintenanceOccurrenceInput
>;
export type CorrectMaintenanceOccurrenceInput = z.input<
  typeof correctMaintenanceOccurrenceInput
>;
export type MaintenanceOccurrenceOut = z.output<
  typeof maintenanceOccurrenceOut
>;

export const maintenanceHistoryGroup = z.object({
  name: z.string(),
  subjectProductId: productShortcode.nullable(),
  subjectProductName: z.string().nullable(),
  taskIds: z.array(taskShortcode),
  completedDates: z.array(plainDate),
  undatedCompletions: z.number().int().nonnegative(),
  medianIntervalDays: z.number().positive().nullable(),
});

export const maintenanceHistoryOut = z.object({
  groups: z.array(maintenanceHistoryGroup),
  projectIds: z.array(projectShortcode),
});
