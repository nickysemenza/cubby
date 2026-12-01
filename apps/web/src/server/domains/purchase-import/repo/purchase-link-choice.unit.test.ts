import { describe, expect, it } from "vitest";

import {
  hasAmbiguousMailOutcomeOrder,
  orderMailOutcomeHistory,
} from "~/server/domains/purchase-import/repo/purchase-link-choice";

describe("mail outcome history ordering", () => {
  it("orders sub-millisecond timestamps and keeps the Member-session receipt", () => {
    const entries = [
      {
        checksum: "synthetic-checksum",
        judgment: { kind: "unresolved", category: "identity_ambiguity" },
        purpose: "member_decision",
        timestampMicros: "1893456000123100",
        completedAt: new Date(1_893_456_000_123),
        tiePriority: 1,
        receiptId: "decision:ambiguity",
      },
      {
        checksum: "synthetic-checksum",
        judgment: {
          kind: "unresolved",
          category: "identity_ambiguity",
          question: "purchase_link",
        },
        purpose: "member_decision",
        timestampMicros: "1893456000123200",
        completedAt: new Date(1_893_456_000_123),
        tiePriority: 1,
        receiptId: "decision:question",
      },
      {
        checksum: "synthetic-checksum",
        judgment: { kind: "linked", event: "confirmation" },
        purpose: "member_session",
        timestampMicros: "1893456000123300",
        completedAt: new Date(1_893_456_000_123),
        tiePriority: 0,
        receiptId: "run:session-receipt",
      },
      {
        checksum: "synthetic-checksum",
        judgment: { kind: "linked", event: "confirmation" },
        purpose: "member_decision",
        timestampMicros: "1893456000123300",
        completedAt: new Date(1_893_456_000_123),
        tiePriority: 1,
        receiptId: "decision:projection",
      },
    ];
    expect(
      new Set(entries.map((entry) => entry.completedAt.getTime())).size,
    ).toBe(1);
    expect(
      orderMailOutcomeHistory(entries).map((entry) => entry.purpose),
    ).toEqual(["member_session", "member_decision", "member_decision"]);
    expect(
      orderMailOutcomeHistory(entries).map((entry) => entry.judgment),
    ).toEqual([
      entries[2]?.judgment,
      entries[1]?.judgment,
      entries[0]?.judgment,
    ]);
  });

  it("fails closed when different outcomes share the same database timestamp", () => {
    const tied = [
      {
        checksum: "synthetic-checksum",
        judgment: { kind: "linked" },
        purpose: "member_session",
        timestampMicros: "1893456000123456",
        tiePriority: 0,
        receiptId: "run:linked",
      },
      {
        checksum: "synthetic-checksum",
        judgment: { kind: "unresolved", category: "identity_ambiguity" },
        purpose: "member_decision",
        timestampMicros: "1893456000123456",
        tiePriority: 1,
        receiptId: "decision:ambiguity",
      },
    ];
    expect(hasAmbiguousMailOutcomeOrder(orderMailOutcomeHistory(tied))).toBe(
      true,
    );
  });
});
