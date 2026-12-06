import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vitest";

import * as cfEnv from "~/server/cf-env";

import { ackWakeRecovery, armWakeRecovery } from "./wake-recovery";

describe("urgent wake recovery transport", () => {
  it("retries arming with one token and keeps a failed acknowledgement retryable", async () => {
    vi.useFakeTimers();
    const arm = vi
      .fn()
      .mockRejectedValueOnce(new Error("Synthetic lost RPC response"))
      .mockResolvedValue(undefined);
    const ack = vi.fn().mockRejectedValue(new Error("Synthetic DO outage"));
    const stub = fromPartial({ armWakeRecovery: arm, ackWakeRecovery: ack });
    const namespace = vi
      .spyOn(cfEnv, "getHouseholdMachineryNamespace")
      .mockReturnValue(
        fromPartial<
          NonNullable<ReturnType<typeof cfEnv.getHouseholdMachineryNamespace>>
        >({
          idFromName: (name: string) =>
            name as unknown as ReturnType<
              NonNullable<
                ReturnType<typeof cfEnv.getHouseholdMachineryNamespace>
              >["idFromName"]
            >,
          get: () => stub,
          getByName: () => stub,
        }),
      );
    try {
      const at = new Date(Date.now() + 60_000);
      const promise = armWakeRecovery({
        source: "synthetic.deadline",
        at,
        ring: true,
      });
      await vi.runAllTimersAsync();
      const token = await promise;
      expect(token).toBeTypeOf("string");
      if (!token) throw new Error("Missing recovery token");
      expect(arm).toHaveBeenCalledTimes(2);
      expect(arm.mock.calls[0]?.[0]).toEqual({
        token,
        admitted: true,
        at: at.toISOString(),
        ring: true,
      });
      expect(arm.mock.calls[1]?.[0]).toEqual(arm.mock.calls[0]?.[0]);
      await expect(ackWakeRecovery([token])).rejects.toThrow(
        "Synthetic DO outage",
      );
      arm.mockRejectedValue(new Error("Synthetic DO outage"));
      const unavailable = armWakeRecovery({
        source: "synthetic.member",
        at: null,
      });
      await vi.runAllTimersAsync();
      await expect(unavailable).resolves.toBeUndefined();
    } finally {
      namespace.mockRestore();
      vi.useRealTimers();
    }
  });
});
