// Zod only: the Worker RPC types and cron health read this shape, and the
// rest of `calendar.ts` reaches the entity read schemas.
import { z } from "zod";

const calendarFeedDocumentInspection = z.object({
  etag: z.string(),
  generatedAt: z.iso.datetime(),
  revision: z.number().int().nonnegative(),
  itemCount: z.number().int().nonnegative(),
  byteLength: z.number().int().nonnegative(),
});

export const calDavCollectionSchema = z.enum([
  "tasks",
  "completed-tasks",
  "meals",
  "reminders",
  "my-reminders",
]);

export const calendarFeedInspectionOut = z.object({
  schemaVersion: z.literal(1),
  inspectedAt: z.iso.datetime(),
  runtime: z.literal("durable-object"),
  origin: z.url(),
  object: z.object({
    id: z.string().nullable(),
    jurisdiction: z.string().nullable(),
  }),
  tokenConfigured: z.boolean(),
  snapshot: z
    .object({
      revision: z.number().int().nonnegative(),
      changeSeq: z.number().int().nonnegative().optional(),
      generatedAt: z.iso.datetime().nullable(),
    })
    .nullable(),
  dirty: z
    .object({
      reason: z.string(),
      sequence: z.number().int().nonnegative(),
    })
    .nullable(),
  alarmAt: z.iso.datetime().nullable(),
  feeds: z.object({
    meals: calendarFeedDocumentInspection.nullable(),
    tasks: calendarFeedDocumentInspection.nullable(),
    all: calendarFeedDocumentInspection.nullable(),
  }),
  caldav: z
    .object({
      counts: z.object({
        tasks: z.number().int().nonnegative(),
        completedTasks: z.number().int().nonnegative(),
        meals: z.number().int().nonnegative(),
        reminders: z.number().int().nonnegative(),
        myReminders: z.number().int().nonnegative(),
      }),
      uncertainWrites: z.array(
        z.object({
          collection: calDavCollectionSchema,
          filename: z.string(),
          shortcode: z.string().nullable(),
          startedAt: z.iso.datetime(),
        }),
      ),
      refreshFailedAt: z.iso.datetime().nullable(),
      ready: z.boolean(),
    })
    .nullable()
    .optional(),
});
export type CalendarFeedInspection = z.infer<typeof calendarFeedInspectionOut>;
export type CalendarFeedDocumentInspection = z.infer<
  typeof calendarFeedDocumentInspection
>;
