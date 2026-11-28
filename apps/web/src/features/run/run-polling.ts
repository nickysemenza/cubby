import { resolveWorkWindows } from "@cubby/schemas/kernel/work-windows";
import { runWorkClass } from "@cubby/schemas/run-fields";

/** Only schedule another read when it can land within the current work window. */
export function routinePollInterval(interval: number): number | false {
  const now = new Date();
  const { current } = resolveWorkWindows(now);
  return current && now.getTime() + interval < current.end.getTime()
    ? interval
    : false;
}

/** A paused Run resumes through its controls or a reader update. */
export function runPollInterval(
  run:
    | { status: string; cause?: string | null; trigger?: string | null }
    | undefined,
  interval: number,
): number | false {
  if (run?.status !== "running") return false;
  return runWorkClass(run) === "immediate"
    ? interval
    : routinePollInterval(interval);
}
