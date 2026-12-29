import { expect, it } from "vite-plus/test";

import { buildPurchaseTraceEvidence } from "./record-trace-purchase";

it("labels email fallback timestamps as evidence and orders simultaneous events deterministically", () => {
  const email = {
    entity: "email",
    shortcode: "EML-1A2B",
    label: "Synthetic email",
  };
  const purchase = {
    entity: "purchase",
    shortcode: "PUR-9A1B",
    label: "Synthetic receipt",
  };
  const capturedAt = "2026-12-02T17:14:00.000Z";
  const linkedAt = "2026-12-02T17:14:08.000Z";
  const result = buildPurchaseTraceEvidence(
    [
      {
        step: {
          ...purchase,
          stage: "booking",
          relation: "Selected record",
          isRoot: true,
          at: linkedAt,
        },
        receiptEmail: false,
        receiptEmailReceivedAt: null,
        receiptRun: false,
      },
      {
        step: {
          ...email,
          stage: "evidence",
          relation: "Order email",
          isRoot: false,
          at: capturedAt,
        },
        receiptEmail: true,
        receiptEmailReceivedAt: null,
        receiptRun: false,
      },
    ],
    [
      {
        key: "h1",
        kind: "evidence",
        at: linkedAt,
        label: "Order email",
        actor: null,
        clientName: null,
        route: null,
        reason: null,
        fields: [],
        link: "none",
        record: email,
      },
    ],
    [],
  );

  expect(result.intake.map(({ kind, at }) => [kind, at])).toEqual([
    ["email_captured", capturedAt],
    ["email_evidence", linkedAt],
    ["purchase_booked", linkedAt],
  ]);
});
