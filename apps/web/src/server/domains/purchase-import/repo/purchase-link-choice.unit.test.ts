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
        actKey: "session-link-act",
        completedAt: new Date(1_893_456_000_123),
        tiePriority: 0,
        receiptId: "run:session-receipt",
      },
      {
        checksum: "synthetic-checksum",
        judgment: { kind: "linked", event: "confirmation" },
        purpose: "member_decision",
        timestampMicros: "1893456000123567",
        actKey: "session-link-act",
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
    expect(
      hasAmbiguousMailOutcomeOrder(
        orderMailOutcomeHistory(tied),
        "synthetic-checksum",
      ),
    ).toBe(true);
  });

  it("matches a projection to its receipt across a millisecond boundary", () => {
    const judgment = { kind: "linked", event: "confirmation" };
    const ordered = orderMailOutcomeHistory([
      {
        checksum: "synthetic-checksum",
        judgment,
        purpose: "member_session",
        timestampMicros: "1893456000124000",
        actKey: "same-written-act",
        tiePriority: 0,
        receiptId: "run:session-receipt",
      },
      {
        checksum: "synthetic-checksum",
        judgment,
        purpose: "member_decision",
        timestampMicros: "1893456000123999",
        actKey: "same-written-act",
        tiePriority: 1,
        receiptId: "decision:projection",
      },
    ]);
    expect(ordered).toMatchObject([
      { purpose: "member_session", receiptId: "run:session-receipt" },
    ]);
  });

  it("preserves repeated same-judgment acts and does not reuse an older session link", () => {
    const linked = { kind: "linked", event: "confirmation" };
    const entries = [
      {
        checksum: "synthetic-checksum",
        judgment: linked,
        purpose: "member_session",
        timestampMicros: "1893456000123100",
        actKey: "earlier-session-act",
        tiePriority: 0,
        receiptId: "run:earlier-session-link",
      },
      {
        checksum: "synthetic-checksum",
        judgment: linked,
        purpose: "member_decision",
        timestampMicros: "1893456000123567",
        actKey: "earlier-session-act",
        tiePriority: 1,
        receiptId: "decision:earlier-projection",
      },
      {
        checksum: "synthetic-checksum",
        judgment: { kind: "unresolved", category: "identity_ambiguity" },
        purpose: "member_decision",
        timestampMicros: "1893456000123200",
        tiePriority: 1,
        receiptId: "decision:later-ambiguity",
      },
      {
        checksum: "synthetic-checksum",
        judgment: linked,
        purpose: "file_import",
        timestampMicros: "1893456000123300",
        actKey: "later-file-import-act",
        tiePriority: 0,
        receiptId: "run:later-file-import-link",
      },
      {
        checksum: "synthetic-checksum",
        judgment: linked,
        purpose: "member_decision",
        timestampMicros: "1893456000123567",
        actKey: "later-file-import-act",
        tiePriority: 1,
        receiptId: "decision:later-projection",
      },
    ];
    expect(
      orderMailOutcomeHistory(entries).map((entry) => [
        entry.judgment.kind,
        entry.purpose,
        entry.receiptId,
      ]),
    ).toEqual([
      ["linked", "file_import", "run:later-file-import-link"],
      ["unresolved", "member_decision", "decision:later-ambiguity"],
      ["linked", "member_session", "run:earlier-session-link"],
    ]);
  });

  it("ignores equal-time ambiguity on a different checksum", () => {
    const history = orderMailOutcomeHistory([
      {
        checksum: "current-checksum",
        judgment: { kind: "unresolved", question: "purchase_link" },
        purpose: "member_decision",
        timestampMicros: "1893456000123300",
        tiePriority: 1,
        receiptId: "decision:current",
      },
      {
        checksum: "older-checksum",
        judgment: { kind: "linked" },
        purpose: "member_session",
        timestampMicros: "1893456000123100",
        tiePriority: 0,
        receiptId: "run:older-link",
      },
      {
        checksum: "older-checksum",
        judgment: { kind: "unresolved", category: "identity_ambiguity" },
        purpose: "member_decision",
        timestampMicros: "1893456000123100",
        tiePriority: 1,
        receiptId: "decision:older-ambiguity",
      },
    ]);
    expect(hasAmbiguousMailOutcomeOrder(history, "current-checksum")).toBe(
      false,
    );
  });
});
