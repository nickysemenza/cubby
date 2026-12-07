import { describe, expect, it } from "vitest";

import { assertMemberMutationReconciled } from "./api";
import type { Outcome } from "./define";

const scope = { kind: "purchaseEvent", key: "synthetic-scope-1" } as const;

function makeOutcome(
  status: Outcome["status"],
  extra: Partial<Pick<Outcome, "error" | "gaps">> = {},
): Outcome {
  return {
    scope,
    status,
    gaps: extra.gaps ?? [],
    ...(extra.error !== undefined ? { error: extra.error } : {}),
  };
}

describe("assertMemberMutationReconciled", () => {
  const opts = { recordLabel: "purchase", scopeLabel: "purchase event" };

  it("allows applied outcomes for member edits", () => {
    expect(() =>
      assertMemberMutationReconciled(
        [makeOutcome("applied")],
        { channel: "web" },
        opts,
      ),
    ).not.toThrow();
  });

  it("refuses failed and conflict outcomes for every actor", () => {
    expect(() =>
      assertMemberMutationReconciled(
        [makeOutcome("failed", { error: "scope boom" })],
        { channel: "system" },
        opts,
      ),
    ).toThrow("scope boom");
    expect(() =>
      assertMemberMutationReconciled(
        [makeOutcome("conflict")],
        { channel: "web" },
        opts,
      ),
    ).toThrow("The purchase event changed while applying the decision.");
  });

  it("refuses clean and unblocked waiting outcomes for non-system edits", () => {
    expect(() =>
      assertMemberMutationReconciled(
        [makeOutcome("clean")],
        { channel: "web" },
        opts,
      ),
    ).toThrow("not applied");
    expect(() =>
      assertMemberMutationReconciled(
        [makeOutcome("waiting")],
        { channel: "mcp" },
        opts,
      ),
    ).toThrow("not applied");
  });

  it("allows clean and waiting outcomes for system callers", () => {
    expect(() =>
      assertMemberMutationReconciled(
        [makeOutcome("clean"), makeOutcome("waiting")],
        { channel: "system" },
        opts,
      ),
    ).not.toThrow();
  });

  it("allows waiting outcomes with gaps unless refuseGaps is set", () => {
    const waitingWithGap = makeOutcome("waiting", {
      gaps: [
        {
          kind: "decision",
          input: "Transfer legs do not match.",
          workClass: "member_hold",
          holdKind: "settlement_conflict",
          cause: "transfer.synthetic-conflict",
          roster: "stable",
          actor: "you",
          since: "2026-01-01T00:00:00.000Z",
          until: null,
          actions: [],
          inputHash: null,
        },
      ],
    });
    expect(() =>
      assertMemberMutationReconciled(
        [waitingWithGap],
        { channel: "web" },
        opts,
      ),
    ).not.toThrow();
    expect(() =>
      assertMemberMutationReconciled(
        [waitingWithGap],
        { channel: "web" },
        { ...opts, refuseGaps: true },
      ),
    ).toThrow("Transfer legs do not match.");
  });
});
