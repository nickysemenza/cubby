import {
  MEAL_KIND_LABELS,
  MEAL_SLOT_DURATION_MINUTES,
  MEAL_TYPE_LABELS,
  MEAL_TYPE_START_MINUTES,
  mealTypeValues,
  type MealType,
} from "@cubby/schemas/meal-classification";
import {
  TASK_STATUS_LABELS,
  TRADE_LABELS,
  tradeSchema,
} from "@cubby/schemas/task-fields";
import { sha256Hex } from "@cubby/shared/sha256";
import { TZDate } from "@date-fns/tz";
import ICAL from "ical.js";
import { z } from "zod";

import { serializeCalendarComponent } from "~/domains/calendar/server/service/ics";
import {
  HOUSEHOLD_TIMEZONE,
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";

import {
  CALDAV_COLLECTION_SPEC,
  calDavCollectionIn,
  calDavScopes,
  taskDueDays,
  type CalDavCollection,
  type CalDavComponent,
  type CalDavEventInput,
  type CalDavIdentityScope,
  type CalDavParsedInput,
  type CalDavResource,
  type CalDavTodoInput,
  type CalendarIdentity,
  type CalendarProjection,
  type TaskProjection,
} from "../repo/caldav-types";

function invalid(message: string): never {
  throw new Error(`Invalid CalDAV event: ${message}`);
}
function validDate(date: string): boolean {
  const value = new Date(`${date}T00:00:00Z`);
  return (
    !Number.isNaN(value.getTime()) &&
    // Round-trips a UTC-midnight plain date.
    value.toISOString().slice(0, 10) === date
  );
}
function plainDate(time: ICAL.Time): string {
  return time.toString().slice(0, 10);
}
function validateRawDates(body: string): void {
  for (const line of body.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
    if (!/^(DTSTART|DTEND|DUE|COMPLETED)[;:]/i.test(line)) continue;
    const value = line.slice(line.indexOf(":") + 1);
    const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(
      value,
    );
    if (!match || !validDate(`${match[1]}-${match[2]}-${match[3]}`))
      invalid("invalid date");
    if (match[4] && (+match[4] > 23 || +match[5]! > 59 || +match[6]! > 59))
      invalid("invalid time");
  }
}
/** The single editable component of one calendar object resource. */
function parseComponent(
  body: string,
  component: CalDavComponent,
): ICAL.Component {
  if (body.length > 1_000_000) invalid("request body is too large");
  validateRawDates(body);
  let calendar: ICAL.Component;
  try {
    calendar = new ICAL.Component(ICAL.parse(body));
  } catch {
    // SILENT: invalid() has return type `never` and always throws; it replaces
    // ICAL.parse's raw parser exception with a clearer client-facing message.
    invalid("malformed iCalendar");
  }
  if (calendar.name !== "vcalendar") invalid("VCALENDAR is required");
  if (calendar.hasProperty("method"))
    invalid("METHOD scheduling is unsupported");
  const components = calendar.getAllSubcomponents();
  if (
    components.length > 33 ||
    components.some(
      (node) => node.name !== component && node.name !== "vtimezone",
    )
  )
    invalid("unsupported calendar component");
  const items = calendar.getAllSubcomponents(component);
  if (items.length !== 1)
    invalid(`exactly one ${component.toUpperCase()} is required`);
  const item = items[0]!;
  if (item.getAllSubcomponents().some((node) => node.name !== "valarm"))
    invalid(`unsupported ${component.toUpperCase()} component`);
  return item;
}
/** Cubby stores one non-recurring, unscheduled record per resource. */
function rejectUnsupported(component: ICAL.Component): void {
  for (const property of [
    "rrule",
    "exrule",
    "rdate",
    "exdate",
    "attendee",
    "organizer",
    "recurrence-id",
    "request-status",
  ]) {
    if (component.hasProperty(property))
      invalid(`${property.toUpperCase()} is unsupported`);
  }
}
function propertyCounts(
  component: ICAL.Component,
  counts: { exactlyOne: string[]; atMostOne: string[] },
): void {
  for (const name of counts.exactlyOne) {
    if (component.getAllProperties(name).length !== 1)
      invalid(`exactly one ${name.toUpperCase()} is required`);
  }
  for (const name of counts.atMostOne) {
    if (component.getAllProperties(name).length > 1)
      invalid(`at most one ${name.toUpperCase()} is allowed`);
  }
}
function validateProperties(event: ICAL.Component): void {
  rejectUnsupported(event);
  propertyCounts(event, {
    exactlyOne: ["uid", "summary", "dtstart"],
    atMostOne: ["dtend", "duration"],
  });
  if (event.hasProperty("dtend") && event.hasProperty("duration"))
    invalid("DTEND and DURATION cannot both be present");
}
function identityProperties(component: ICAL.Component): {
  uid: string;
  summary: string;
  trade: CalDavEventInput["trade"];
} {
  const identity = z
    .object({
      uid: z.string().min(1).max(1024),
      summary: z.string().trim().min(1),
    })
    .safeParse({
      uid: component.getFirstPropertyValue("uid"),
      summary: component.getFirstPropertyValue("summary"),
    });
  if (!identity.success) invalid("UID and SUMMARY are required");
  const rawTrade = component.getFirstPropertyValue("x-cubby-trade");
  const classification =
    rawTrade == null ? undefined : tradeSchema.safeParse(rawTrade);
  if (classification && !classification.success)
    invalid("X-CUBBY-TRADE must be a valid Cubby trade");
  return {
    ...identity.data,
    trade: classification?.success ? classification.data : undefined,
  };
}
function timeProperty(event: ICAL.Component, name: string): ICAL.Time | null {
  const value = event.getFirstPropertyValue(name);
  if (value === null) return null;
  if (!(value instanceof ICAL.Time)) invalid(`invalid ${name.toUpperCase()}`);
  return value;
}
function durationProperty(event: ICAL.Component): ICAL.Duration | null {
  const value = event.getFirstPropertyValue("duration");
  if (value === null) return null;
  if (!(value instanceof ICAL.Duration) || value.toSeconds() <= 0)
    invalid("duration must be positive");
  return value;
}
function instant(
  time: ICAL.Time,
  event: ICAL.Component,
  property: string,
): Date {
  const parsedZone = z
    .string()
    .optional()
    .safeParse(event.getFirstProperty(property)?.getParameter("tzid"));
  if (!parsedZone.success) invalid("invalid timezone parameter");
  const timezone = parsedZone.data;
  if (time.zone === ICAL.Timezone.utcTimezone && !timezone)
    return time.toJSDate();
  const embedded =
    event.parent
      ?.getAllSubcomponents("vtimezone")
      .filter((zone) => zone.getFirstPropertyValue("tzid") === timezone) ?? [];
  if (embedded.length > 1) invalid("ambiguous embedded timezone");
  if (embedded[0] && timezone) {
    const resolved = time.clone();
    resolved.zone = new ICAL.Timezone({
      component: embedded[0],
      tzid: timezone,
    });
    return resolved.toJSDate();
  }
  const zone = timezone ?? HOUSEHOLD_TIMEZONE;
  try {
    // oxlint-disable-next-line cubby/no-inline-display-format -- validates the zone name
    new Intl.DateTimeFormat("en-US", { timeZone: zone }).format();
  } catch {
    // SILENT: invalid() has return type `never` and always throws; it replaces
    // the raw Intl exception with a clearer client-facing message.
    invalid(`unresolvable timezone ${zone}`);
  }
  const resolved = new TZDate(
    time.year,
    time.month - 1,
    time.day,
    time.hour,
    time.minute,
    time.second,
    zone,
  );
  if (!Number.isFinite(resolved.getTime())) invalid("unresolvable timezone");
  return new Date(resolved.getTime());
}
function endInstant(start: ICAL.Time, event: ICAL.Component): Date {
  const end = timeProperty(event, "dtend");
  if (end) {
    if (end.isDate) invalid("DTSTART and DTEND must have matching value types");
    return instant(end, event, "dtend");
  }
  const duration = durationProperty(event);
  if (!duration) invalid("DTEND or DURATION is required");
  // RFC durations apply nominal days first, then elapsed hours/minutes/seconds.
  const shifted = start.clone();
  shifted.adjust(duration.weeks * 7 + duration.days, 0, 0, 0);
  const result = instant(shifted, event, "dtstart");
  return new Date(
    result.getTime() +
      (duration.hours * 3600 + duration.minutes * 60 + duration.seconds) * 1000,
  );
}
function allDayEnd(start: ICAL.Time, event: ICAL.Component): string {
  const end = timeProperty(event, "dtend");
  if (end) {
    if (!end.isDate)
      invalid("DTSTART and DTEND must have matching value types");
    return plainDate(end);
  }
  const duration = durationProperty(event);
  if (!duration) return shiftPlainDate(plainDate(start), 1);
  if (duration.hours || duration.minutes || duration.seconds)
    invalid("all-day duration requires whole days");
  return shiftPlainDate(plainDate(start), duration.weeks * 7 + duration.days);
}
function nearestSlot(start: Date): MealType {
  const local = new TZDate(start.getTime(), HOUSEHOLD_TIMEZONE);
  const minutes =
    local.getHours() * 60 + local.getMinutes() + local.getSeconds() / 60;
  const slots: readonly MealType[] = mealTypeValues;
  return slots.reduce((best, slot) =>
    Math.abs(MEAL_TYPE_START_MINUTES[slot] - minutes) <
    Math.abs(MEAL_TYPE_START_MINUTES[best] - minutes)
      ? slot
      : best,
  );
}
/** Parses the collection's component into the fields canonical Cubby mutations represent. */
export function parseCalDavInput(
  body: string,
  collection: CalDavCollection,
): CalDavParsedInput {
  return CALDAV_COLLECTION_SPEC[collection].component === "vtodo"
    ? parseCalDavTodo(body)
    : parseCalDavEvent(body, collection);
}

/** Parses only the event fields represented by canonical Cubby mutations. */
export function parseCalDavEvent(
  body: string,
  collection: CalDavCollection,
): CalDavEventInput {
  const event = parseComponent(body, "vevent");
  validateProperties(event);
  const { uid, summary, trade } = identityProperties(event);
  const start = timeProperty(event, "dtstart");
  if (!start) invalid("DTSTART is required");
  if (start.isDate) {
    const startDate = plainDate(start);
    const endDateExclusive = allDayEnd(start, event);
    if (endDateExclusive <= startDate) invalid("duration must be positive");
    if (
      collection === "meals" &&
      endDateExclusive !== shiftPlainDate(startDate, 1)
    )
      invalid("an all-day meal must be one day");
    return {
      kind: "vevent",
      uid,
      trade,
      summary,
      startDate,
      endDateExclusive,
      mealType: null,
    };
  }
  const begins = instant(start, event, "dtstart");
  const ends = endInstant(start, event);
  if (!(ends.getTime() > begins.getTime()))
    invalid("duration must be positive");
  const startDate = householdLocalDate(begins);
  if (collection === "meals" && householdLocalDate(ends) !== startDate)
    invalid("a timed meal may not cross midnight");
  const endDateExclusive = shiftPlainDate(
    householdLocalDate(new Date(ends.getTime() - 1)),
    1,
  );
  return {
    kind: "vevent",
    uid,
    trade,
    summary,
    startDate,
    endDateExclusive,
    mealType: collection === "meals" ? nearestSlot(begins) : null,
  };
}

/** A reminder's household day: a timed value counts on its local date. */
function todoDay(todo: ICAL.Component, name: string): string | null {
  const time = timeProperty(todo, name);
  if (!time) return null;
  return time.isDate
    ? plainDate(time)
    : householdLocalDate(instant(time, todo, name));
}

/** Parses the reminder fields represented by canonical Cubby mutations. */
export function parseCalDavTodo(body: string): CalDavTodoInput {
  const todo = parseComponent(body, "vtodo");
  rejectUnsupported(todo);
  propertyCounts(todo, {
    exactlyOne: ["uid", "summary"],
    atMostOne: ["dtstart", "due", "completed", "status", "percent-complete"],
  });
  const { uid, summary, trade } = identityProperties(todo);
  const start = todoDay(todo, "dtstart");
  const due = todoDay(todo, "due");
  if (start && due && due < start) invalid("DUE cannot precede DTSTART");
  const first = start ?? due;
  const last = due ?? start;
  const status = todo.getFirstPropertyValue("status");
  const completedOn = todoDay(todo, "completed");
  // RFC 5545 STATUS decides; without it, a completion stamp or 100% does.
  const completed =
    typeof status === "string"
      ? status.toUpperCase() === "COMPLETED"
      : completedOn !== null ||
        Number(todo.getFirstPropertyValue("percent-complete")) === 100;
  return {
    kind: "vtodo",
    uid,
    trade,
    summary,
    dueStart: first,
    dueEnd: first && last && first < last ? last : null,
    completed,
    completedOn: completed ? completedOn : null,
  };
}

interface ResourceBounds {
  start: Date | null;
  end: Date | null;
}
function setDates(
  event: ICAL.Component,
  projection: CalendarProjection,
): ResourceBounds {
  if (projection.entity === "meal" && projection.mealType) {
    const start = householdDateTime(
      projection.date,
      MEAL_TYPE_START_MINUTES[projection.mealType],
    );
    const end = new Date(start.getTime() + MEAL_SLOT_DURATION_MINUTES * 60_000);
    event.addPropertyWithValue("dtstart", ICAL.Time.fromJSDate(start, true));
    event.addPropertyWithValue("dtend", ICAL.Time.fromJSDate(end, true));
    return { start, end };
  }
  const { begin, last } =
    projection.entity === "meal"
      ? { begin: projection.date, last: projection.date }
      : taskDueDays(projection);
  if (!begin || !last || last < begin)
    throw new Error("Calendar projection lacks valid event dates");
  const exclusive = shiftPlainDate(last, 1);
  event.addPropertyWithValue("dtstart", ICAL.Time.fromDateString(begin));
  event.addPropertyWithValue("dtend", ICAL.Time.fromDateString(exclusive));
  return { start: householdDateTime(begin), end: householdDateTime(exclusive) };
}

/**
 * When a reminder renders as completed, or null while open. A done task without
 * a completion date reports the epoch so its bytes stay deterministic.
 */
export function todoCompletedAt(projection: TaskProjection): Date | null {
  if (projection.status !== "done") return null;
  return projection.completedOn
    ? householdDateTime(projection.completedOn)
    : new Date(0);
}

/** Reminders show one due day, or a start and due day for a range. */
function setTodoDates(
  todo: ICAL.Component,
  projection: TaskProjection,
): ResourceBounds {
  const { begin, last } = taskDueDays(projection);
  const ranged = begin !== null && last !== null && begin < last;
  const first = ranged ? begin : last;
  if (ranged)
    todo.addPropertyWithValue("dtstart", ICAL.Time.fromDateString(begin));
  if (last) todo.addPropertyWithValue("due", ICAL.Time.fromDateString(last));
  return {
    start: first ? householdDateTime(first) : null,
    end: last ? householdDateTime(shiftPlainDate(last, 1)) : null,
  };
}
function setTodoStatus(todo: ICAL.Component, projection: TaskProjection) {
  const completedAt = todoCompletedAt(projection);
  if (!completedAt) {
    todo.addPropertyWithValue("status", "NEEDS-ACTION");
    return;
  }
  todo.addPropertyWithValue("status", "COMPLETED");
  todo.addPropertyWithValue("percent-complete", 100);
  todo.addPropertyWithValue(
    "completed",
    ICAL.Time.fromJSDate(completedAt, true),
  );
}

function renderCalDavDescription(
  projection: CalendarProjection,
  collection: CalDavCollection,
): string | null {
  if (projection.entity === "meal") {
    const lines: string[] = [];
    const header: string[] = [];
    if (projection.mealType && projection.name)
      header.push(MEAL_TYPE_LABELS[projection.mealType]);
    if (projection.mealKind !== "cooked")
      header.push(MEAL_KIND_LABELS[projection.mealKind]);
    if (header.length > 0) lines.push(header.join(" · "));
    if (projection.recipeNames.length > 0)
      lines.push(`Recipes: ${projection.recipeNames.join(", ")}`);
    const stats = [projection.kcalLabel, projection.costLabel].filter(
      (value): value is string => Boolean(value),
    );
    if (stats.length > 0) lines.push(stats.join(" · "));
    if (projection.macrosLabel) lines.push(`Macros: ${projection.macrosLabel}`);
    return lines.length > 0 ? lines.join("\n") : null;
  }
  if (CALDAV_COLLECTION_SPEC[collection].component === "vtodo") {
    const parts: string[] = [];
    if (projection.projectName) parts.push(projection.projectName);
    if (projection.trade) parts.push(TRADE_LABELS[projection.trade]);
    if (projection.status === "in_progress")
      parts.push(TASK_STATUS_LABELS.in_progress);
    if (collection === "reminders" && projection.assigneeName)
      parts.push(`Assigned: ${projection.assigneeName}`);
    if (projection.subjectProductName)
      parts.push(`Product: ${projection.subjectProductName}`);
    if (projection.subtaskCount > 0)
      parts.push(
        `${projection.doneSubtaskCount}/${projection.subtaskCount} subtasks`,
      );
    return parts.length > 0 ? parts.join(" · ") : null;
  }
  const lines: string[] = [];
  if (projection.projectName) lines.push(`Project: ${projection.projectName}`);
  if (projection.trade) lines.push(`Trade: ${TRADE_LABELS[projection.trade]}`);
  lines.push(`Status: ${TASK_STATUS_LABELS[projection.status]}`);
  if (projection.assigneeName)
    lines.push(`Assignee: ${projection.assigneeName}`);
  if (projection.parentTaskName)
    lines.push(`Parent: ${projection.parentTaskName}`);
  if (projection.subjectProductName)
    lines.push(`Product: ${projection.subjectProductName}`);
  if (projection.subtaskCount > 0)
    lines.push(
      `Subtasks: ${projection.doneSubtaskCount}/${projection.subtaskCount} done`,
    );
  return lines.join("\n");
}

/** Deterministic bytes: unrelated entity changes must not churn strong ETags. */
export async function renderCalDavResource(
  projection: CalendarProjection,
  identity: CalendarIdentity,
  origin: string,
): Promise<CalDavResource> {
  const collection = calDavCollectionIn(identity.scope, projection);
  const component = CALDAV_COLLECTION_SPEC[collection].component;
  const calendar = new ICAL.Component("vcalendar");
  calendar.addPropertyWithValue("version", "2.0");
  calendar.addPropertyWithValue("prodid", "-//Cubby//CalDAV//EN");
  calendar.addPropertyWithValue("calscale", "GREGORIAN");
  const item = new ICAL.Component(component);
  const uid = identity.uid;
  item.addPropertyWithValue("uid", uid);
  // Stable baseline; resource ETags, rather than unrelated updatedAt, drive DAV changes.
  item.addPropertyWithValue(
    "dtstamp",
    ICAL.Time.fromDateTimeString("1970-01-01T00:00:00Z"),
  );
  let bounds: ResourceBounds;
  if (component === "vtodo") {
    if (projection.entity !== "task")
      throw new Error("Only tasks render as reminders");
    bounds = setTodoDates(item, projection);
    item.addPropertyWithValue("summary", projection.name);
    item.addPropertyWithValue("url", `${origin}/tasks/${identity.shortcode}`);
    setTodoStatus(item, projection);
  } else {
    bounds = setDates(item, projection);
    const generatedName =
      projection.entity === "meal" && projection.mealType
        ? MEAL_TYPE_LABELS[projection.mealType]
        : "Meal";
    item.addPropertyWithValue("summary", projection.name ?? generatedName);
    item.addPropertyWithValue(
      "url",
      `${origin}/${projection.entity === "meal" ? "meals" : "tasks"}/${identity.shortcode}`,
    );
    item.addPropertyWithValue("transp", "TRANSPARENT");
  }
  const description = renderCalDavDescription(projection, collection);
  if (description) item.addPropertyWithValue("description", description);
  calendar.addSubcomponent(item);
  const body = serializeCalendarComponent(calendar);
  const etag = `"${await sha256Hex(body)}"`;
  return {
    collection,
    filename: identity.filename,
    uid,
    body,
    etag,
    start: bounds.start?.toISOString() ?? null,
    end: bounds.end?.toISOString() ?? null,
    projection,
  };
}

/** Every resource a record publishes: its event, reminder, and personal reminder. */
export async function renderCalDavResources(
  projection: CalendarProjection,
  identityFor: (scope: CalDavIdentityScope) => CalendarIdentity,
  origin: string,
  today?: string,
): Promise<CalDavResource[]> {
  return Promise.all(
    calDavScopes(projection, today).map((scope) =>
      renderCalDavResource(projection, identityFor(scope), origin),
    ),
  );
}
