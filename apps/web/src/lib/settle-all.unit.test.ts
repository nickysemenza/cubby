import { expect, it, vi } from "vite-plus/test";

import { settleAll } from "./settle-all";

it("waits for every read before failing and runs a lazy query once", async () => {
  const slow = Promise.withResolvers<string>();
  const failure = Promise.reject(new Error("synthetic failure"));
  const onSettled = vi.fn();
  const all = settleAll([failure, slow.promise]).finally(onSettled);
  all.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(onSettled).not.toHaveBeenCalled();
  slow.resolve("done");
  await expect(all).rejects.toThrow("synthetic failure");

  const execute = vi.fn();
  const lazy = {
    // oxlint-disable-next-line unicorn/no-thenable -- models a Drizzle query, which runs on each `then`.
    then: (resolve: (value: number) => void) => {
      execute();
      resolve(7);
    },
  };
  expect(await settleAll([lazy, "plain"])).toEqual([7, "plain"]);
  expect(execute).toHaveBeenCalledTimes(1);
});
