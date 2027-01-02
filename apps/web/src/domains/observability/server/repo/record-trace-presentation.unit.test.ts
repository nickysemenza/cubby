import { describe, expect, it } from "vite-plus/test";

import {
  buildRecordTracePresentation,
  isRawShortcodeText,
} from "./record-trace-presentation";

describe("record-trace-presentation", () => {
  it("detects raw shortcodes and replaces them with human fallbacks", () => {
    expect(isRawShortcodeText("PUR-9A1B")).toBe(true);
    expect(isRawShortcodeText("Order receipt")).toBe(false);

    const presentation = buildRecordTracePresentation({
      root: { entity: "purchase", shortcode: "PUR-9A1B", label: "Bakery" },
      hops: [
        {
          key: "h0",
          kind: "evidence",
          at: "2026-09-20T16:00:00.000Z",
          label: "EML-1A2B",
          actor: "Member",
          clientName: "Member",
          route: "order_export",
          reason: "Order export",
          fields: ["statedTotal"],
          link: "none",
          record: {
            entity: "email",
            shortcode: "EML-1A2B",
            label: "EML-1A2B",
          },
        },
        {
          key: "h1",
          kind: "creation",
          at: "2026-09-20T16:01:00.000Z",
          label: "Booked purchase",
          actor: "Cubby",
          clientName: "Web",
          route: null,
          reason: "Matched order",
          fields: [],
          link: "recorded",
          record: {
            entity: "purchase",
            shortcode: "PUR-9A1B",
            label: "Bakery",
          },
        },
        {
          key: "h2",
          kind: "update",
          at: "2026-09-20T16:02:00.000Z",
          label: "Updated category",
          actor: null,
          clientName: null,
          route: null,
          reason: null,
          fields: [],
          link: "inferred",
        },
        {
          key: "h3",
          kind: "settlement",
          at: "2026-09-20T16:03:00.000Z",
          label: "Settled",
          actor: null,
          clientName: null,
          route: null,
          reason: null,
          fields: [],
          link: "recorded",
        },
      ],
    });

    expect(presentation.steps[0]?.label).toBe("Order export");
    expect(presentation.steps[0]?.clientName).toBeNull();
    expect(presentation.steps[0]?.routeLabel).toBeNull();
    expect(presentation.steps[0]?.record?.displayLabel).toBe("Email");
    expect(presentation.steps[1]?.record?.isCurrentRecord).toBe(true);
    expect(presentation.steps[2]?.incomingConnector).toBe("dashed");
    expect(presentation.steps[2]?.accessibilitySentence).toContain("inferred");
    expect(presentation.foldHiddenCount).toBe(1);
    expect(presentation.compactRows).toEqual([
      { kind: "step", id: "0:h0", stepKey: "h0" },
      { kind: "fold", id: "__fold__:1", hiddenCount: 1, label: "+1 more" },
      { kind: "step", id: "2:h2", stepKey: "h2" },
      { kind: "step", id: "3:h3", stepKey: "h3" },
    ]);
    expect(presentation.blocks[0]?.kind).toBe("records");
  });
});
