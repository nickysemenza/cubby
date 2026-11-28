import { AsyncLocalStorage } from "node:async_hooks";

import {
  WORK_WINDOW_SCHEDULE,
  type WorkSchedule,
} from "@cubby/schemas/kernel/work-windows";

type ScheduleContext = {
  load: () => Promise<WorkSchedule>;
  snapshot?: Promise<WorkSchedule>;
};
const schedules = new AsyncLocalStorage<ScheduleContext>();

export const withWorkScheduleReader = <T>(
  load: ScheduleContext["load"],
  run: () => Promise<T>,
): Promise<T> => schedules.run({ load }, run);

declare const __CF_WORKERS__: boolean | undefined;

export function readWorkSchedule(): Promise<WorkSchedule> {
  const context = schedules.getStore();
  if (context)
    return (context.snapshot ??= Promise.resolve().then(context.load));
  if (typeof __CF_WORKERS__ !== "undefined" && __CF_WORKERS__)
    return Promise.reject(new Error("Missing invocation work schedule reader"));
  return Promise.resolve({ version: 1, windows: WORK_WINDOW_SCHEDULE });
}

export function setWorkScheduleSnapshot(saved: WorkSchedule): void {
  const context = schedules.getStore();
  if (context) context.snapshot = Promise.resolve(saved);
}
