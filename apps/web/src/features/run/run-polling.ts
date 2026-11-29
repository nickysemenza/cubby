import {
  resolveWorkWindows,
  type WorkWindowPlan,
} from "@cubby/schemas/kernel/work-windows";
import { runWorkClass } from "@cubby/schemas/run-fields";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";

type PollingRun =
  | { status: string; cause?: string | null; trigger?: string | null }
  | undefined;

/** Only schedule another read when it can land within the saved work window. */
function routinePollInterval(
  interval: number,
  plan?: WorkWindowPlan,
): number | false {
  if (!plan?.windows.length) return false;
  const now = new Date();
  const { current } = resolveWorkWindows(now, plan);
  return current && now.getTime() + interval < current.end.getTime()
    ? interval
    : false;
}

/** A paused Run resumes through its controls or a reader update. */
export function runPollInterval(
  run: PollingRun,
  interval: number,
  plan?: WorkWindowPlan,
): number | false {
  if (run?.status !== "running") return false;
  return runWorkClass(run) === "immediate"
    ? interval
    : routinePollInterval(interval, plan);
}

/** The schedule is DO-local; only local boundary timers run while work is idle. */
export function useRunPolling() {
  const schedule = useQuery({
    ...machinery.workSchedule.queryOptions({}),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
  const plan = schedule.data;
  const windows = plan?.windows;
  const [boundary, setBoundary] = useState(0);
  useEffect(() => {
    if (!plan?.windows.length) return;
    const now = new Date();
    const state = resolveWorkWindows(now, plan);
    const next = state.current?.end ?? state.next.start;
    const timer = setTimeout(
      () => setBoundary((value) => value + 1),
      Math.max(1, next.getTime() - now.getTime()),
    );
    return () => clearTimeout(timer);
  }, [plan, boundary]);
  return {
    runPollInterval: (run: PollingRun, interval: number) =>
      runPollInterval(run, interval, plan),
    routinePollInterval: (interval: number) =>
      routinePollInterval(interval, plan),
    windows,
  };
}
