/**
 * The work-window schedule (ADR 0030): the one owner of when routine
 * background work may run. Windows start on whole household-zone hours
 * because the hourly cron opens them. Every function is pure over absolute
 * instants, so the scheduler, the kernel claim, the next-wake offer and the
 * Background Work status read resolve the same windows.
 */

/** The household's zone; window starts are wall-clock hours in it. */
export const WORK_WINDOW_TIME_ZONE = "America/Los_Angeles";

/** What a window's opening starts besides draining routine work. */
type WorkWindowOpening = "mail.new" | "maintenance.daily";

export type WorkWindowSpec = {
  /** Household-zone hour, 0–23; the hourly cron opens the window then. */
  readonly startHour: number;
  readonly durationMinutes: number;
  readonly opens: readonly WorkWindowOpening[];
};

/**
 * Routine work runs only here. New mail is discovered at both openings and
 * daily maintenance starts in the morning one. Add bounded backfill windows
 * as further entries.
 */
export const WORK_WINDOW_SCHEDULE: readonly WorkWindowSpec[] = [
  {
    startHour: 7,
    durationMinutes: 40,
    opens: ["mail.new", "maintenance.daily"],
  },
  { startHour: 19, durationMinutes: 40, opens: ["mail.new"] },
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
 * The instant the zone's clock reads `hour`:00 on a civil date. A skipped
 * hour resolves past the gap and a repeated one to its first occurrence.
 */
function zonedHour(year: number, month: number, day: number, hour: number) {
  const wall = Date.UTC(year, month - 1, day, hour);
  let guess = wall - zoneOffsetMs(new Date(wall));
  guess = wall - zoneOffsetMs(new Date(guess));
  const earlier = guess - 3_600_000;
  if (wall - zoneOffsetMs(new Date(earlier)) === earlier)
    return new Date(earlier);
  return new Date(guess);
}

const pad = (n: number) => String(n).padStart(2, "0");

function windowOn(
  year: number,
  month: number,
  day: number,
  spec: WorkWindowSpec,
): WorkWindow {
  const start = zonedHour(year, month, day, spec.startHour);
  const end = new Date(start.getTime() + spec.durationMinutes * 60_000);
  const householdDate = `${year}-${pad(month)}-${pad(day)}`;
  return {
    start,
    end,
    admitUntil: new Date(end.getTime() - ROUTINE_ADMISSION_MARGIN_MS),
    householdDate,
    occurrence: `${householdDate}T${pad(spec.startHour)}`,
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
 * The windows that contain or follow `at`, in order: the window containing
 * `at` first when there is one.
 */
export function upcomingWorkWindows(
  at: Date,
  count: number,
  schedule: readonly WorkWindowSpec[] = WORK_WINDOW_SCHEDULE,
): WorkWindow[] {
  if (!schedule.length) throw new Error("Work window schedule is empty");
  const upcoming = windowsAround(
    at,
    schedule,
    Math.ceil(count / schedule.length) + 1,
  ).filter((window) => window.end > at);
  return upcoming.slice(0, count);
}

/** The current and next windows as seen at `now`. */
export function resolveWorkWindows(
  now: Date,
  schedule: readonly WorkWindowSpec[] = WORK_WINDOW_SCHEDULE,
): WorkWindowState {
  const [first, second] = upcomingWorkWindows(now, 2, schedule);
  const current = first && first.start <= now ? first : null;
  return { observedAt: now, current, next: current ? second! : first! };
}

/**
 * When routine work that becomes free at `free` may first be claimed: `free`
 * itself inside a window's admission period, else the next window's start.
 */
export function routineEligibleAt(
  free: Date,
  schedule: readonly WorkWindowSpec[] = WORK_WINDOW_SCHEDULE,
): Date {
  for (const window of upcomingWorkWindows(free, 3, schedule)) {
    if (free < window.admitUntil)
      return free < window.start ? window.start : free;
  }
  throw new Error("No admitting work window follows this instant");
}

/** When work of `workClass` that becomes free at `free` may be claimed. */
export const eligibleAt = (
  free: Date,
  workClass: WorkClass,
  schedule: readonly WorkWindowSpec[] = WORK_WINDOW_SCHEDULE,
): Date => (workClass === "routine" ? routineEligibleAt(free, schedule) : free);

/**
 * The window a scheduled invocation for `scheduledTime` opens: the one whose
 * start falls in the same household-zone hour. Null for every other hour.
 * A retried or duplicate invocation of the occurrence resolves the same
 * window, so its `occurrence` keys idempotent openings.
 */
export function windowOpenedAt(
  scheduledTime: Date,
  schedule: readonly WorkWindowSpec[] = WORK_WINDOW_SCHEDULE,
): WorkWindow | null {
  const hourStart = new Date(
    Math.floor(scheduledTime.getTime() / 3_600_000) * 3_600_000,
  );
  return (
    windowsAround(scheduledTime, schedule, 1).find(
      (window) => window.start.getTime() === hourStart.getTime(),
    ) ?? null
  );
}
