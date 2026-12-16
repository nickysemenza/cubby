import { describe, expect, it } from "vite-plus/test";

import {
  mailRunEndedTransiently,
  orderKeyAdmissionGroups,
} from "./mail-run-membership";

const failed = (failureCode: string | null, dispatchError: string | null) => ({
  status: "failed",
  failureCode,
  dispatchError,
});

describe("mailRunEndedTransiently", () => {
  it("releases transient settlements, runner crashes and transient write faults", () => {
    for (const ended of [
      failed("agent_transient", null),
      failed("job_failed", "synthetic runner failure"),
      failed(
        "agent_failed",
        "HouseholdWriteBusyError: Cubby is applying other changes; try again in a moment.",
      ),
      failed("agent_failed", "ClaimLapsedError: synthetic claim lapsed"),
      failed("agent_failed", "DATABASE_WRITE_OUTCOME_UNCERTAIN"),
      failed("agent_failed", 'write failed {"code":"08006"}'),
      failed("agent_failed", "SQLSTATE 25P04"),
    ])
      expect(mailRunEndedTransiently(ended)).toBe(true);
  });

  it("keeps verdicts, member aborts and runs that did not fail", () => {
    for (const ended of [
      failed("agent_failed", "synthetic coordinator verdict"),
      failed("agent_failed", "order 080061 was not found"),
      failed("agent_aborted", "HouseholdWriteBusyError"),
      { status: "needs_review", failureCode: null, dispatchError: null },
      {
        status: "completed",
        failureCode: "agent_transient",
        dispatchError: null,
      },
    ])
      expect(mailRunEndedTransiently(ended)).toBe(false);
  });
});

describe("orderKeyAdmissionGroups", () => {
  const email = (id: string, ...keys: string[]) => ({ id, keys });
  const admit = (
    rows: ReturnType<typeof email>[],
    held: readonly string[] = [],
  ) => {
    const { deferred, groups } = orderKeyAdmissionGroups(
      rows,
      (row) => row.keys,
      new Set(held),
    );
    return {
      deferred: deferred.map((row) => row.id),
      groups: groups.map((group) => group.map((row) => row.id)),
    };
  };

  it("admits one order's confirmation and shipping notice together", () => {
    expect(
      admit([
        email("ship-a", "SYN-100"),
        email("other", "SYN-200"),
        email("confirm-a", "SYN-100"),
        email("unkeyed"),
      ]),
    ).toEqual({
      deferred: [],
      groups: [["ship-a", "confirm-a"], ["other"], ["unkeyed"]],
    });
  });

  it("joins orders an Email prints together, transitively", () => {
    expect(
      admit([
        email("a", "SYN-1"),
        email("b", "SYN-2"),
        email("both", "SYN-2", "SYN-1"),
        email("c", "SYN-3"),
      ]).groups,
    ).toEqual([["a", "b", "both"], ["c"]]);
  });

  it("defers an Email whose order a live Mail import is researching", () => {
    expect(
      admit(
        [email("ship", "SYN-100"), email("refund", "SYN-300", "SYN-100")],
        ["SYN-100"],
      ),
    ).toEqual({ deferred: ["ship", "refund"], groups: [] });
  });

  it("defers every Email joined to a held order, transitively", () => {
    expect(
      admit(
        [
          email("confirm", "SYN-5"),
          email("other", "SYN-7"),
          email("bridge", "SYN-5", "SYN-6"),
          email("ship", "SYN-6", "SYN-100"),
        ],
        ["SYN-100"],
      ),
    ).toEqual({
      deferred: ["confirm", "bridge", "ship"],
      groups: [["other"]],
    });
  });
});
