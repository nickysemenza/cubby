import { z } from "zod";

/** The household's zone; window starts are wall-clock hours in it. */
export const WORK_WINDOW_TIME_ZONE = "America/Los_Angeles";

export const workWindowSpecSchema = z.object({
  startHour: z.int().min(0).max(23),
  startMinute: z.int().min(0).max(59),
  durationMinutes: z.int().min(2).max(1440),
  opens: z.array(z.enum(["mail.new", "maintenance.daily"])),
});
export type WorkWindowSpec = z.infer<typeof workWindowSpecSchema>;
type WorkWindowOpening = WorkWindowSpec["opens"][number];

const windowsSchema = z.array(workWindowSpecSchema).min(1).max(720);
const editedWindows = windowsSchema.superRefine((windows, ctx) => {
  if (!windows.some((window) => window.opens.includes("maintenance.daily")))
    ctx.addIssue({
      code: "custom",
      message: "Keep daily maintenance in at least one window.",
    });
  // Check ordinary days and both Pacific clock transitions, including midnight.
  for (const day of ["2026-03-08", "2026-11-01", "2026-01-12"]) {
    const occurrences = windowsAround(new Date(day + "T12:00:00Z"), windows, 1);
    if (
      occurrences.some((w, i) => i > 0 && occurrences[i - 1]!.end > w.start)
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "Work windows overlap, including across midnight or a daylight-saving change.",
      });
      return;
    }
  }
});
/**
 * A window a member opened now, once: it admits routine claims and runs its
 * openings like a scheduled window, under its own occurrence id.
 */
const oneOffWorkWindowSchema = z.object({
  start: z.iso.datetime(),
  durationMinutes: z.int().min(2).max(40),
  opens: z.array(z.enum(["mail.new"])),
});
type OneOffWorkWindow = z.infer<typeof oneOffWorkWindowSchema>;

export const DEFAULT_HISTORY_ROWS_PER_WINDOW = 200;
const historyRowsPerWindow = z.int().positive().max(10000).optional();
export const workScheduleSchema = z.object({
  version: z.int().positive(),
  windows: windowsSchema,
  historyRowsPerWindow,
  /** Absent reads as none. */
  oneOff: z.array(oneOffWorkWindowSchema).max(16).optional(),
});
export const editWorkScheduleSchema = z.object({
  expectedVersion: z.int().positive(),
  windows: editedWindows,
  historyRowsPerWindow,
});
export type WorkSchedule = z.infer<typeof workScheduleSchema>;
export type EditWorkSchedule = z.infer<typeof editWorkScheduleSchema>;
/** The windows a resolver reads: the daily schedule plus one-off windows. */
export type WorkWindowPlan = {
  readonly windows: readonly WorkWindowSpec[];
  readonly oneOff?: readonly OneOffWorkWindow[];
};

export const openWorkWindowInputSchema = z.object({
  durationMinutes: oneOffWorkWindowSchema.shape.durationMinutes.default(40),
  opens: oneOffWorkWindowSchema.shape.opens.default(["mail.new"]),
});
export type OpenWorkWindowInput = z.input<typeof openWorkWindowInputSchema>;
export const openWorkWindowResultSchema = z.object({
  /** False when a window already admitted routine work; nothing was added. */
  opened: z.boolean(),
  occurrence: z.string(),
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  opens: z.array(z.enum(["mail.new", "maintenance.daily"])),
  schedule: workScheduleSchema,
});
export type OpenWorkWindowResult = z.infer<typeof openWorkWindowResultSchema>;

/**
 * Routine work runs only here. New mail is discovered at both openings and
 * daily maintenance starts in the morning one. Add bounded backfill windows
 * as further entries.
 */
export const WORK_WINDOW_SCHEDULE: WorkWindowSpec[] = [
  {
    startHour: 7,
    startMinute: 0,
    durationMinutes: 40,
    opens: ["mail.new", "maintenance.daily"],
  },
  { startHour: 19, startMinute: 0, durationMinutes: 40, opens: ["mail.new"] },
];

/**
 * A routine claim is admitted only while at least this much of its window
 * remains: one kernel claim lease, so an admitted page settles at or shortly
 * after the window closes.
 */
export const ROUTINE_ADMISSION_MARGIN_MS = 90_000;

/** How a unit of work is scheduled. Immediate work ignores the windows. */
export type WorkClass = "routine" | "immediate";

export type WorkWindow = {
  readonly start: Date;
  readonly end: Date;
  /** The last instant a routine claim is admitted (`end` less the margin). */
  readonly admitUntil: Date;
  /** The household-zone date of `start`, `YYYY-MM-DD`. */
  readonly householdDate: string;
  /** Stable id of this occurrence: household date and start hour. */
  readonly occurrence: string;
  readonly opens: readonly WorkWindowOpening[];
};

export type WorkWindowState = {
  readonly observedAt: Date;
  /** The window containing `observedAt`, if any. */
  readonly current: WorkWindow | null;
  /** The first window starting after `observedAt`. */
  readonly next: WorkWindow;
};

const partsFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: WORK_WINDOW_TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function zoneParts(at: Date) {
  const parts: Record<string, number> = {};
  for (const part of partsFormat.formatToParts(at))
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour! % 24,
    minute: parts.minute!,
    second: parts.second!,
  };
}

/** Milliseconds the zone's wall clock is ahead of UTC at `at`. */
function zoneOffsetMs(at: Date): number {
  const p = zoneParts(at);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The instant the zone's clock reads the configured hour and minute on a civil date. A skipped
 * hour resolves past the gap and a repeated one to its first occurrence.
 */
function zonedStart(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
) {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const before = wall - zoneOffsetMs(new Date(wall - 86_400_000));
  const after = wall - zoneOffsetMs(new Date(wall + 86_400_000));
  // The pre-transition offset selects the first repeated time and shifts
  // skipped times forward by the size of the gap.
  if (
    before === after ||
    zoneOffsetMs(new Date(before)) === wall - before ||
    zoneOffsetMs(new Date(after)) !== wall - after
  )
    return new Date(before);
  return new Date(after);
}

const pad = (n: number) => String(n).padStart(2, "0");

const workWindowOccurrence = (householdDate: string, spec: WorkWindowSpec) =>
  `${householdDate}T${pad(spec.startHour)}${spec.startMinute ? ":" + pad(spec.startMinute) : ""}`;

function windowOn(
  year: number,
  month: number,
  day: number,
  spec: WorkWindowSpec,
): WorkWindow {
  const start = zonedStart(year, month, day, spec.startHour, spec.startMinute);
  const end = new Date(start.getTime() + spec.durationMinutes * 60_000);
  const householdDate = `${year}-${pad(month)}-${pad(day)}`;
  return {
    start,
    end,
    admitUntil: new Date(end.getTime() - ROUTINE_ADMISSION_MARGIN_MS),
    householdDate,
    occurrence: workWindowOccurrence(householdDate, spec),
    opens: spec.opens,
  };
}

/** Windows on the civil dates around `at`, in start order. */
function windowsAround(
  at: Date,
  schedule: readonly WorkWindowSpec[],
  days: number,
): WorkWindow[] {
  const today = zoneParts(at);
  const windows: WorkWindow[] = [];
  for (let offset = -1; offset <= days; offset++) {
    const civil = new Date(
      Date.UTC(today.year, today.month - 1, today.day + offset),
    );
    for (const spec of schedule)
      windows.push(
        windowOn(
          civil.getUTCFullYear(),
          civil.getUTCMonth() + 1,
          civil.getUTCDate(),
          spec,
        ),
      );
  }
  return windows.sort((a, b) => a.start.getTime() - b.start.getTime());
}

/**
 * A one-off window's occurrence carries its household date first, so opening
 * receipts prune with the scheduled ones, and a suffix no scheduled
 * occurrence has, so it never takes a scheduled occurrence's start receipt.
 */
function oneOffWindow(spec: OneOffWorkWindow): WorkWindow {
  const start = new Date(spec.start);
  const end = new Date(start.getTime() + spec.durationMinutes * 60_000);
  const p = zoneParts(start);
  const householdDate = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  return {
    start,
    end,
    admitUntil: new Date(end.getTime() - ROUTINE_ADMISSION_MARGIN_MS),
    householdDate,
    occurrence: `${householdDate}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}-oneoff`,
    opens: spec.opens,
  };
}

const DEFAULT_PLAN: WorkWindowPlan = { windows: WORK_WINDOW_SCHEDULE };

/**
 * The windows that contain or follow `at`, in order: the window containing
 * `at` first when there is one.
 */
export function upcomingWorkWindows(
  at: Date,
  count: number,
  plan: WorkWindowPlan = DEFAULT_PLAN,
): WorkWindow[] {
  const schedule = plan.windows;
  if (!schedule.length) throw new Error("Work window schedule is empty");
  const upcoming = [
    ...windowsAround(at, schedule, Math.ceil(count / schedule.length) + 1),
    ...(plan.oneOff ?? []).map(oneOffWindow),
  ]
    .filter((window) => window.end > at)
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  return upcoming.slice(0, count);
}

/** The current and next windows as seen at `now`. */
export function resolveWorkWindows(
  now: Date,
  plan: WorkWindowPlan = DEFAULT_PLAN,
): WorkWindowState {
  const [first, second] = upcomingWorkWindows(now, 2, plan);
  const current = first && first.start <= now ? first : null;
  return { observedAt: now, current, next: current ? second! : first! };
}

/**
 * When routine work that becomes free at `free` may first be claimed: `free`
 * itself inside a window's admission period, else the next window's start.
 */
export function routineEligibleAt(
  free: Date,
  plan: WorkWindowPlan = DEFAULT_PLAN,
): Date {
  for (const window of upcomingWorkWindows(free, 3, plan)) {
    if (free < window.admitUntil)
      return free < window.start ? window.start : free;
  }
  throw new Error("No admitting work window follows this instant");
}

/** When work of `workClass` that becomes free at `free` may be claimed. */
export const eligibleAt = (
  free: Date,
  workClass: WorkClass,
  plan: WorkWindowPlan = DEFAULT_PLAN,
): Date => (workClass === "routine" ? routineEligibleAt(free, plan) : free);
