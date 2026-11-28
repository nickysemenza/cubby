import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vitest";

import { withCfEnv } from "~/server/cf-env";
import { readWorkSchedule } from "~/server/kernel/work-schedule-context";
import { admittingWorkWindow } from "~/server/kernel/work-window";

it("keeps unrelated invocations independent and closes routine admission when schedule storage fails", async () => {
  const load = vi.fn(async () => {
    throw new Error("synthetic schedule outage");
  });
  const env = fromPartial<Env>({
    DB_FRESHNESS: { getByName: () => ({ readWorkSchedule: load }) },
  });
  await withCfEnv(env, async () => {});
  expect(load).not.toHaveBeenCalled();
  await withCfEnv(env, async () => {
    expect(
      await admittingWorkWindow(new Date("2030-01-16T15:05:00Z")),
    ).toBeNull();
    await expect(readWorkSchedule()).rejects.toThrow(
      "synthetic schedule outage",
    );
  });
  expect(load).toHaveBeenCalledOnce();
  vi.stubGlobal("__CF_WORKERS__", true);
  try {
    await expect(readWorkSchedule()).rejects.toThrow(
      "Missing invocation work schedule reader",
    );
    expect(
      await admittingWorkWindow(new Date("2030-01-16T15:05:00Z")),
    ).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});
