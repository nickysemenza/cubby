import type { CalendarFeedInspection } from "@cubby/schemas/calendar";
import type { UserId } from "@cubby/schemas/identifiers";
import {
  mealShortcode,
  taskShortcode,
  userId,
} from "@cubby/schemas/identifiers";
import type { MealType } from "@cubby/schemas/meal-classification";
import { mealTypeSchema } from "@cubby/schemas/meal-classification";
import {
  taskStatusSchema,
  type TaskStatus,
  type Trade,
} from "@cubby/schemas/task-fields";
import { z } from "zod";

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

interface CalDavCollectionSpec {
  displayName: string;
  component: CalDavComponent;
  entity: CalendarEntity;
  scope: CalDavIdentityScope;
  /** Each authenticated user sees only rows assigned to their household member. */
  perUser: boolean;
  countKey: CalDavCountKey;
}

/** Every per-collection decision: protocol, rendering, storage, and writes read this. */
export const CALDAV_COLLECTION_SPEC = {
  tasks: {
    displayName: "Cubby Tasks",
    component: "vevent",
    entity: "task",
    scope: "vevent",
    perUser: false,
    countKey: "tasks",
  },
  "completed-tasks": {
    displayName: "Cubby Completed Tasks",
    component: "vevent",
    entity: "task",
    scope: "vevent",
    perUser: false,
    countKey: "completedTasks",
  },
  meals: {
    displayName: "Cubby Meals",
    component: "vevent",
    entity: "meal",
    scope: "vevent",
    perUser: false,
    countKey: "meals",
  },
  reminders: {
    displayName: "Cubby Reminders",
    component: "vtodo",
    entity: "task",
    scope: "reminders",
    perUser: false,
    countKey: "reminders",
  },
  "my-reminders": {
    displayName: "My Cubby Reminders",
    component: "vtodo",
    entity: "task",
    scope: "my-reminders",
    perUser: true,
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
    updatedAt: z.string(),
  }),
  z.object({
    entity: z.literal("meal"),
    id: mealShortcode,
    name: z.string().nullable(),
    date: z.string(),
    mealType: mealTypeSchema.nullable(),
    updatedAt: z.string(),
  }),
]);
export type CalendarProjection = z.infer<typeof calendarProjectionSchema>;
export type TaskProjection = Extract<CalendarProjection, { entity: "task" }>;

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

/** Reminders carry open and done top-level work so a check-off can round-trip. */
export const REMINDER_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "not_started",
  "in_progress",
  "done",
]);
function remindersEligible(projection: TaskProjection): boolean {
  return projection.topLevel && REMINDER_STATUSES.has(projection.status);
}

/** Every identity scope a canonical record currently appears in. */
export function calDavScopes(
  projection: CalendarProjection,
): CalDavIdentityScope[] {
  if (projection.entity === "meal") return ["vevent"];
  const scopes: CalDavIdentityScope[] = [];
  if (taskDueDays(projection).last) scopes.push("vevent");
  if (remindersEligible(projection)) {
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

/** The member whose personal collection holds this resource, if any. */
export function calDavResourceOwner(
  collection: CalDavCollection,
  projection: CalendarProjection,
): UserId | null {
  return CALDAV_COLLECTION_SPEC[collection].perUser &&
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
