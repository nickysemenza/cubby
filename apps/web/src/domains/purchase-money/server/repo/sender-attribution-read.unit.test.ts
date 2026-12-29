import { describe, expect, it } from "vite-plus/test";

import { buildSenderAttributions } from "./sender-attribution-read";

describe("buildSenderAttributions", () => {
  it("recognizes a legacy uppercase exclusion on accepted evidence", () => {
    const sender = "orders@synthetic.example";
    expect(
      buildSenderAttributions(
        [
          {
            code: "VN-TEST01",
            name: "Synthetic Vendor",
            senders: [],
            policies: { [sender.toUpperCase()]: "excluded" },
          },
        ],
        [{ sender, evidenceCount: 1, vendorIds: ["VN-TEST01"] }],
        [sender],
      ),
    ).toEqual([expect.objectContaining({ sender, state: "excluded" })]);
  });
});
