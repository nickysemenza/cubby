import { testShortcode } from "@cubby/schemas/testing";
import { expect, it } from "vite-plus/test";

import { series } from "./plot-readout.fixtures";
import { resolveReportHighlight } from "./plot-report-linking";

it("does not attribute an outing to a member based on a scope-free wellness payload", () => {
  const member = testShortcode("ledgerParty", "viewed");
  const other = testShortcode("ledgerParty", "highlighted");
  const outingId = testShortcode("outing", "synthetic");
  const result = resolveReportHighlight(
    { id: "sleep-after-concerts", member },
    {
      sourcePanelId: "p1",
      dimension: "ledgerPartyId",
      key: other,
      label: "Highlighted member",
      series: series({}),
      value: 1,
      dateBasis: "health_day",
    },
    {
      events: {
        events: [
          {
            outingId,
            name: "Synthetic concert",
            kind: "concert",
            start: "2026-08-01",
            end: "2026-08-01",
            attendedSetDates: ["2026-08-01"],
          },
        ],
      },
    },
  );
  expect(result.status).toBe("incompatible");
  expect(result.evidenceItems).toEqual([]);
});
