import { REMINDER_COMPLETED_WINDOW_DAYS } from "@cubby/schemas/calendar";
import type { CalendarFeedInspection } from "@cubby/schemas/calendar-feed-inspection";
import type { UserId } from "@cubby/schemas/identifiers";
import {
  mealShortcode,
  taskShortcode,
  userId,
} from "@cubby/schemas/identifiers";
import {
  MEAL_TYPE_LABELS,
  mealKindSchema,
  mealTypeSchema,
  type MealType,
} from "@cubby/schemas/meal-classification";
import {
  taskStatusSchema,
  tradeSchema,
  type TaskStatus,
  type Trade,
} from "@cubby/schemas/task-fields";
import { z } from "zod";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { effectiveTaskDueDate } from "~/lib/task-dates";

import type {
  CalDavCollection,
  CalDavComponent,
  CalDavIdentityScope,
} from "../operations/rpc";
import { UID_DOMAIN } from "./contracts";

export type { CalDavCollection, CalDavComponent, CalDavIdentityScope };

export type CalendarEntity = "task" | "meal";
type CalDavCountKey = keyof NonNullable<
  CalendarFeedInspection["caldav"]
>["counts"];

type CalDavCollectionVisibility = "all" | "mine" | "others";

interface CalDavCollectionSpec {
  displayName: string;
  component: CalDavComponent;
  entity: CalendarEntity;
  scope: CalDavIdentityScope;
  /** Who sees rows: every member, only the assignee, or everyone else plus unassigned. */
  visibility: CalDavCollectionVisibility;
  /** Apple CalDAV calendar-color (#RRGGBBFF). */
  color: string;
  countKey: CalDavCountKey;
}

/** Every per-collection decision: protocol, rendering, storage, and writes read this. */
export const CALDAV_COLLECTION_SPEC = {
  tasks: {
    displayName: "Cubby Tasks",
    component: "vevent",
    entity: "task",
    scope: "vevent",
    visibility: "all",
    color: "#0A84FFFF",
    countKey: "tasks",
  },
  "completed-tasks": {
    displayName: "Cubby Completed Tasks",
    component: "vevent",
    entity: "task",
    scope: "vevent",
    visibility: "all",
    color: "#8E8E93FF",
    countKey: "completedTasks",
  },
  meals: {
    displayName: "Cubby Meals",
    component: "vevent",
    entity: "meal",
    scope: "vevent",
    visibility: "all",
    color: "#34C759FF",
    countKey: "meals",
  },
  reminders: {
    displayName: "Cubby Reminders",
    component: "vtodo",
    entity: "task",
    scope: "reminders",
    visibility: "others",
    color: "#FF9F0AFF",
    countKey: "reminders",
  },
  "my-reminders": {
    displayName: "My Cubby Reminders",
    component: "vtodo",
    entity: "task",
    scope: "my-reminders",
    visibility: "mine",
    color: "#0A84FFFF",
    countKey: "myReminders",
  },
} as const satisfies Record<CalDavCollection, CalDavCollectionSpec>;

export function isCalDavCollection(value: string): value is CalDavCollection {
  return Object.hasOwn(CALDAV_COLLECTION_SPEC, value);
}
export const CALDAV_COLLECTION_NAMES = Object.keys(
  CALDAV_COLLECTION_SPEC,
).filter(isCalDavCollection);

/** Cubby-rendered UIDs per scope; client-created resources cannot claim them. */
export const CALDAV_UID_SUFFIX = {
  vevent: "",
  reminders: "-todo",
  "my-reminders": "-my-todo",
} as const satisfies Record<CalDavIdentityScope, string>;

export const calendarProjectionSchema = z.discriminatedUnion("entity", [
  z.object({
    entity: z.literal("task"),
    id: taskShortcode,
    name: z.string(),
    dueDate: z.string().nullable(),
    dueEndDate: z.string().nullable(),
    status: taskStatusSchema,
    completedOn: z.string().nullable(),
    topLevel: z.boolean(),
    assigneeUserId: userId.nullable(),
    assigneeName: z.string().nullable().default(null),
    projectName: z.string().nullable().default(null),
    trade: tradeSchema.nullable().default(null),
    subjectProductName: z.string().nullable().default(null),
    parentTaskName: z.string().nullable().default(null),
    subtaskCount: z.number().int().nonnegative().default(0),
    doneSubtaskCount: z.number().int().nonnegative().default(0),
    updatedAt: z.string(),
  }),
  z.object({
    entity: z.literal("meal"),
    id: mealShortcode,
    name: z.string().nullable(),
    date: z.string(),
    mealType: mealTypeSchema.nullable(),
    mealKind: mealKindSchema.default("cooked"),
    recipeNames: z.array(z.string()).default([]),
    kcalLabel: z.string().nullable().default(null),
    costLabel: z.string().nullable().default(null),
    macrosLabel: z.string().nullable().default(null),
    updatedAt: z.string(),
  }),
]);
export type CalendarProjection = z.infer<typeof calendarProjectionSchema>;
export type TaskProjection = Extract<CalendarProjection, { entity: "task" }>;
export type MealProjection = Extract<CalendarProjection, { entity: "meal" }>;
export const calDavMealTitle = (type: MealProjection["mealType"]) =>
  type ? MEAL_TYPE_LABELS[type] : "Meal";

/** The first and last household day a task occupies; both null when undated. */
export function taskDueDays(projection: TaskProjection): {
  begin: string | null;
  last: string | null;
} {
  return {
    begin: projection.dueDate ?? projection.dueEndDate,
    last: effectiveTaskDueDate({
      due: { start: projection.dueDate, end: projection.dueEndDate },
    }),
  };
}

/** Reminders carry open and recently done top-level work so check-offs round-trip without syncing years of history. */
const REMINDER_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "not_started",
  "in_progress",
  "done",
]);

function reminderCompletedDate(projection: TaskProjection): string | null {
  if (projection.completedOn) return projection.completedOn;
  const updated = new Date(projection.updatedAt);
  return Number.isNaN(updated.getTime()) ? null : householdLocalDate(updated);
}

function remindersEligible(projection: TaskProjection, today: string): boolean {
  if (!projection.topLevel || !REMINDER_STATUSES.has(projection.status))
    return false;
  if (projection.status !== "done") return true;
  const completedDate = reminderCompletedDate(projection);
  return (
    completedDate !== null &&
    completedDate >= shiftPlainDate(today, -REMINDER_COMPLETED_WINDOW_DAYS)
  );
}

/** Every identity scope a canonical record currently appears in. */
export function calDavScopes(
  projection: CalendarProjection,
  today = householdLocalDate(new Date()),
): CalDavIdentityScope[] {
  if (projection.entity === "meal") return ["vevent"];
  const scopes: CalDavIdentityScope[] = [];
  if (taskDueDays(projection).last) scopes.push("vevent");
  if (remindersEligible(projection, today)) {
    scopes.push("reminders");
    if (projection.assigneeUserId) scopes.push("my-reminders");
  }
  return scopes;
}

/** The one collection a record occupies within a scope. */
export function calDavCollectionIn(
  scope: CalDavIdentityScope,
  projection: CalendarProjection,
): CalDavCollection {
  if (scope !== "vevent") return scope;
  if (projection.entity === "meal") return "meals";
  return projection.status === "done" ? "completed-tasks" : "tasks";
}

/** The member whose assignee scoping applies to this resource, if any. */
export function calDavResourceOwner(
  collection: CalDavCollection,
  projection: CalendarProjection,
): UserId | null {
  return CALDAV_COLLECTION_SPEC[collection].visibility !== "all" &&
    projection.entity === "task"
    ? projection.assigneeUserId
    : null;
}

export interface CalendarIdentity {
  scope: CalDavIdentityScope;
  entity: CalendarEntity;
  shortcode: string;
  filename: string;
  uid: string;
}
export function defaultCalDavIdentity(
  scope: CalDavIdentityScope,
  projection: CalendarProjection,
): CalendarIdentity {
  return {
    scope,
    entity: projection.entity,
    shortcode: projection.id,
    filename: `${projection.id}.ics`,
    uid: `${projection.id}${CALDAV_UID_SUFFIX[scope]}@${UID_DOMAIN}`,
  };
}

export interface CalDavResource {
  collection: CalDavCollection;
  filename: string;
  uid: string;
  body: string;
  etag: string;
  /** Inclusive household-midnight bound; null for an undated reminder. */
  start: string | null;
  /** Exclusive household-midnight bound; null for an undated reminder. */
  end: string | null;
  projection: CalendarProjection;
}
export interface CalDavEventInput {
  kind: "vevent";
  trade?: Trade;
  uid: string;
  summary: string;
  startDate: string;
  endDateExclusive: string;
  mealType: MealType | null;
}
export interface CalDavTodoInput {
  kind: "vtodo";
  trade?: Trade;
  uid: string;
  summary: string;
  dueStart: string | null;
  dueEnd: string | null;
  completed: boolean;
  completedOn: string | null;
}
export type CalDavParsedInput = CalDavEventInput | CalDavTodoInput;
export interface CalDavWrite {
  actorId: UserId;
  collection: CalDavCollection;
  filename: string;
  expected: CalDavResource | null;
  input: CalDavParsedInput;
}
export class CalDavError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly condition?: string,
  ) {
    super(message);
  }
}
export interface CalDavBackend {
  authenticate(authorization: string | null): Promise<UserId | null>;
  ready(): boolean;
  /** Changes whenever any published resource changes. */
  ctag(): string;
  list(
    collection: CalDavCollection,
    actorId: UserId,
    range?: { start?: string; end?: string },
  ): CalDavResource[];
  get(
    collection: CalDavCollection,
    filename: string,
    actorId: UserId,
  ): CalDavResource | null;
  write(request: {
    actorId: UserId;
    collection: CalDavCollection;
    filename: string;
    input: CalDavParsedInput;
    ifMatch: string | null;
    ifNoneMatch: string | null;
    body: string | null;
  }): Promise<{ status: number; etag?: string }>;
}
