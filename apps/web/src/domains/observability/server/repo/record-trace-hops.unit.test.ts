import { describe, expect, it } from "vite-plus/test";

import {
  assembleRecordHops,
  valuesEqual,
  type TraceEvent,
} from "~/domains/observability/server/repo/record-trace-hops";

const baseEvent = (
  overrides: Partial<TraceEvent> & Pick<TraceEvent, "kind" | "at" | "label">,
): TraceEvent => ({
  actor: null,
  clientName: null,
  route: null,
  reason: null,
  record: null,
  run: null,
  visible: true,
  changes: {},
  ids: [],
  follows: [],
  ...overrides,
});

describe("valuesEqual", () => {
  it("compares jsonb objects independent of key order", () => {
    expect(valuesEqual({ b: 2, a: 1 }, { a: 1, b: 2 })).toBe(true);
    expect(valuesEqual({ a: 1 }, { a: 2 })).toBe(false);
  });

  it("compares timestamps and strings strictly without date-prefix slicing", () => {
    expect(
      valuesEqual("2026-05-01T08:00:00.000Z", "2026-05-01T08:00:00.000Z"),
    ).toBe(true);
    expect(
      valuesEqual("2026-05-01T08:00:00.000Z", "2026-05-01T14:00:00.000Z"),
    ).toBe(false);
    expect(valuesEqual("1203", 12.03)).toBe(false);
  });
});

describe("assembleRecordHops", () => {
  it("leaves out hidden steps and never links across them", () => {
    const email = "00000000-0000-4000-8000-000000000001";
    const assembled = assembleRecordHops({
      entity: "purchase",
      auditsTruncated: false,
      rootRow: {},
      events: [
        baseEvent({
          kind: "evidence",
          at: "2026-05-01T10:00:00.000Z",
          label: "Order email",
          record: { entity: "email", id: email, shortcode: "EM-0001" },
          ids: [email],
          visible: false,
          source: "evidence",
        }),
        baseEvent({
          kind: "creation",
          at: "2026-05-01T10:05:00.000Z",
          label: "Created",
          follows: [email],
          source: "audit",
        }),
      ],
    });
    expect(assembled.hops).toMatchObject([
      { key: "h1", label: "Created", link: "none" },
    ]);
    expect(assembled.labelRefs).toEqual([]);
  });

  const notes = (
    minute: number,
    from: string | null,
    to: string,
    visible = true,
  ) =>
    baseEvent({
      kind: "update",
      at: new Date(Date.UTC(2026, 4, 1, 1, minute)).toISOString(),
      label: "Updated",
      visible,
      changes: { notes: { from, to } },
      source: "audit",
    });
  const createdAt = (minute: number, visible = true) =>
    baseEvent({
      kind: "creation",
      at: new Date(Date.UTC(2026, 4, 1, 1, minute)).toISOString(),
      label: "Created",
      visible,
      source: "audit",
    });

  it("keeps an intervening receipt and preserves links on folded writes", () => {
    const receiptId = "receipt-1";
    const assembled = assembleRecordHops({
      entity: "purchase",
      auditsTruncated: false,
      rootRow: { notes: "final" },
      events: [
        { ...notes(1, null, "first"), foldKey: "order-edit" },
        { ...notes(3, "first", "next"), foldKey: "order-edit" },
        {
          ...notes(3, "next", "final"),
          foldKey: "order-edit",
          follows: [receiptId],
        },
        baseEvent({
          kind: "update",
          at: new Date(Date.UTC(2026, 4, 1, 1, 2)).toISOString(),
          label: "Receipt",
          ids: [receiptId],
          source: "receipt",
        }),
      ],
    });
    expect(assembled.hops.map(({ label, link }) => ({ label, link }))).toEqual([
      { label: "Updated", link: "none" },
      { label: "Receipt", link: "inferred" },
      { label: "Updated", link: "recorded" },
    ]);
    expect(assembled.fieldHops).toEqual([
      expect.objectContaining({ field: "notes", hop: "h3" }),
    ]);
  });
  const notesOrigin = (events: TraceEvent[], auditsTruncated = false) =>
    assembleRecordHops({
      entity: "purchase",
      auditsTruncated,
      rootRow: { notes: "now" },
      events,
    }).fieldHops;

  it("never shows a replaced value that a hidden write set", () => {
    expect(
      notesOrigin([
        createdAt(0),
        notes(1, "first", "private", false),
        notes(2, "private", "now"),
      ]),
    ).toEqual([{ field: "notes", hop: "h2", link: "recorded", replaced: [] }]);
    // The same when the hidden write is the creation, fell outside the read, or
    // shares its time with a visible one, and when a receipt repeats the change.
    const born = { ...createdAt(0), changes: { notes: { to: "first" } } };
    const tied = [
      notes(1, "first", "private", false),
      notes(1, "first", "seen"),
    ];
    for (const origin of [
      notesOrigin([born, notes(2, "private", "now")], true),
      notesOrigin([born, ...tied, notes(2, "private", "now")]),
      notesOrigin([born, ...tied.toReversed(), notes(2, "private", "now")]),
      notesOrigin([
        createdAt(0, false),
        notes(2, "private", "now"),
        notes(3, "private", "now"),
      ]),
      notesOrigin([createdAt(0, false), notes(2, "private", "now")]),
      notesOrigin([createdAt(0), notes(2, "private", "now")], true),
    ])
      expect(origin).toMatchObject([{ field: "notes", replaced: [] }]);
  });

  it("keeps no name for a replaced link to an owner-only record", () => {
    const from = "00000000-0000-4000-8000-000000000002";
    const to = "00000000-0000-4000-8000-000000000003";
    const assembled = assembleRecordHops({
      entity: "purchase",
      auditsTruncated: false,
      rootRow: { vendorAccountId: to },
      events: [
        createdAt(0),
        baseEvent({
          kind: "update",
          at: "2026-05-01T02:00:00.000Z",
          label: "Updated",
          changes: { vendorAccountId: { from, to } },
          source: "audit",
        }),
      ],
    });
    expect(assembled.fieldHops).toEqual([
      {
        field: "vendorAccountId",
        hop: "h2",
        link: "recorded",
        replaced: [{ hop: null, text: null }],
      },
    ]);
    expect(assembled.labelRefs).toEqual([]);
  });

  it("lets a hidden write block older ones even when the cap drops it", () => {
    const later = Array.from({ length: 45 }, (_, index) =>
      baseEvent({
        kind: "update",
        at: new Date(Date.UTC(2026, 4, 1, 2, index)).toISOString(),
        label: "Updated",
        changes: { displayLabel: { from: null, to: `l${index}` } },
        source: "audit",
      }),
    );
    expect(
      notesOrigin([
        { ...createdAt(0), changes: { notes: { to: "now" } } },
        notes(1, "now", "now", false),
        ...later,
      ]),
    ).toEqual([]);
  });

  it("orders same-time writes by what fits, and stays silent when two do", () => {
    const fits = [notes(1, "a", "b"), notes(1, "b", "now")];
    for (const events of [fits, fits.toReversed()])
      expect(notesOrigin([createdAt(0), ...events])).toMatchObject([
        {
          field: "notes",
          hop: events[1] === fits[1] ? "h3" : "h2",
          link: "recorded",
        },
      ]);
    expect(
      notesOrigin([createdAt(0), notes(1, "a", "now"), notes(1, "b", "now")]),
    ).toEqual([]);
  });

  it("stops an older visible write from being named when a later hidden write touched the same field", () => {
    const assembled = assembleRecordHops({
      entity: "purchase",
      auditsTruncated: false,
      rootRow: { notes: "same-value", orderId: "ORD-1" },
      events: [
        baseEvent({
          kind: "creation",
          at: "2026-05-01T10:00:00.000Z",
          label: "Created",
          source: "audit",
        }),
        baseEvent({
          kind: "update",
          at: "2026-05-01T11:00:00.000Z",
          label: "Updated",
          actor: "Member",
          changes: { notes: { from: null, to: "same-value" } },
          source: "audit",
        }),
        baseEvent({
          kind: "update",
          at: "2026-05-01T12:00:00.000Z",
          label: "Updated",
          actor: "Other",
          visible: false,
          changes: {
            notes: { from: "same-value", to: "same-value" },
            orderId: { from: null, to: "ORD-1" },
          },
          source: "audit",
        }),
      ],
    });
    expect(assembled.fieldHops).toEqual([]);
    expect(assembled.hops).toHaveLength(2);
  });

  it("merges a createdRoot itemization receipt onto an Expense creation hop without keying off label", () => {
    const assembled = assembleRecordHops({
      entity: "expense",
      auditsTruncated: false,
      rootRow: { name: "Synthetic line" },
      events: [
        baseEvent({
          kind: "creation",
          at: "2026-05-01T10:00:00.000Z",
          label: "Created",
          ids: ["run-1"],
          source: "audit",
        }),
        baseEvent({
          kind: "update",
          at: "2026-05-01T10:00:01.000Z",
          label: "Custom label",
          route: "pi_browser_read",
          reason: "Scheduled repair",
          ids: ["receipt-1", "run-1"],
          follows: ["email-1"],
          source: "receipt",
          receiptRef: "receipt-1",
          createdRoot: true,
        }),
      ],
    });
    expect(assembled.hops).toHaveLength(1);
    expect(assembled.hops[0]).toMatchObject({
      kind: "creation",
      route: "pi_browser_read",
      reason: "Scheduled repair",
    });
  });

  it("keeps creation past the 40-hop cap, and infers from it only with the whole history read", () => {
    const updates = Array.from({ length: 45 }, (_, index) =>
      baseEvent({
        kind: "update",
        at: new Date(Date.UTC(2026, 4, 1, 1, index)).toISOString(),
        label: "Updated",
        changes: { notes: { from: `n${index}`, to: `n${index + 1}` } },
        source: "audit",
      }),
    );
    const input = {
      entity: "purchase" as const,
      auditsTruncated: true,
      rootRow: { notes: "n45", orderId: "INITIAL-ORDER" },
      events: [
        baseEvent({
          kind: "creation",
          at: "2026-05-01T00:00:00.000Z",
          label: "Created",
          source: "audit",
        }),
        ...updates,
      ],
    };
    const assembled = assembleRecordHops(input);
    expect(
      assembleRecordHops({ ...input, auditsTruncated: false }).fieldHops.find(
        (entry) => entry.field === "orderId",
      ),
    ).toMatchObject({ hop: "h1", link: "inferred" });
    expect(assembled.hops).toHaveLength(40);
    expect(assembled.hops[0]?.kind).toBe("creation");
    expect(assembled.fieldHops).toEqual([
      {
        field: "notes",
        hop: "h40",
        link: "recorded",
        replaced: expect.any(Array),
      },
    ]);
  });
});
