/**
 * Evaluates Cubby's server-provided quiet hours window without hardcoding any
 * timezone or hour boundaries in the extension.
 */

export type QuietHoursWindow = {
  timeZone: string;
  startHour: number;
  endHour: number;
};

/**
 * Whether `now` falls inside `window`. A missing window, invalid timezone, or
 * equal start/end hours (`startHour === endHour`) disables quiet hours.
 */
export function isQuietHoursNow(
  window: QuietHoursWindow | null | undefined,
  now = new Date(),
): boolean {
  if (!window) return false;
  const { timeZone, startHour, endHour } = window;
  if (
    !timeZone ||
    !Number.isInteger(startHour) ||
    !Number.isInteger(endHour) ||
    startHour < 0 ||
    startHour > 23 ||
    endHour < 0 ||
    endHour > 23 ||
    startHour === endHour
  )
    return false;
  let hour: number;
  try {
    const formatted = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      hourCycle: "h23",
    }).format(now);
    hour = Number.parseInt(formatted, 10);
  } catch {
    return false;
  }
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return false;
  return startHour > endHour
    ? hour >= startHour || hour < endHour
    : hour >= startHour && hour < endHour;
}
