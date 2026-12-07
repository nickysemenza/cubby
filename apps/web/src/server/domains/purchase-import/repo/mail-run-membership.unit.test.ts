import { describe, expect, it } from "vitest";

import { mailRunEndedTransiently } from "./mail-run-membership";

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
