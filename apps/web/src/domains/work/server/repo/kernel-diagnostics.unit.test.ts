import type { ActorContext } from "@cubby/schemas/context";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vite-plus/test";

import { withCfEnv } from "~/server/cf-env";
import type { Database } from "~/server/db";

import { retryKernelWork } from "./kernel-diagnostics";

it("refuses to open a provider gate when the confirmed target names another provider", async () => {
  const idFromName = vi.fn(() => {
    throw new Error("The provider gate must not be accessed");
  });
  const env = fromPartial<Env>({ CRON_GATE: { idFromName } });
  await expect(
    withCfEnv(env, () =>
      retryKernelWork(
        fromPartial<Database>({}),
        { type: "pass", kind: "provider:example-one", key: "example-two" },
        fromPartial<ActorContext>({}),
      ),
    ),
  ).resolves.toEqual({ retried: false });
  expect(idFromName).not.toHaveBeenCalled();
});
