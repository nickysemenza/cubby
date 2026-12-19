import { describe, expect, it } from "vite-plus/test";

import { networkEdgeAriaLabel } from "./network-flow-canvas";

describe("networkEdgeAriaLabel", () => {
  const labels = new Map<string, string>([
    ["SYN-001", "Alpha Node"],
    ["SYN-002", "Beta Node"],
    ["SYN-003", "   "],
  ]);

  it("uses human node labels instead of raw entity IDs", () => {
    const label = networkEdgeAriaLabel(
      { source: "SYN-001", target: "SYN-002" },
      labels,
    );
    expect(label).toBe("Alpha Node to Beta Node");
    expect(label).not.toContain("SYN-001");
    expect(label).not.toContain("SYN-002");
  });

  it("prefers an explicit caller ariaLabel when provided", () => {
    expect(
      networkEdgeAriaLabel(
        {
          source: "SYN-001",
          target: "SYN-002",
          ariaLabel: "Shared pairing between Alpha Node and Beta Node",
        },
        labels,
      ),
    ).toBe("Shared pairing between Alpha Node and Beta Node");
  });

  it("never falls back to raw entity IDs when endpoint labels are missing or blank", () => {
    const missingTarget = networkEdgeAriaLabel(
      { source: "SYN-001", target: "SYN-999" },
      labels,
    );
    expect(missingTarget).toBe("Connection from Alpha Node");
    expect(missingTarget).not.toContain("SYN-999");

    const missingSource = networkEdgeAriaLabel(
      { source: "SYN-003", target: "SYN-002" },
      labels,
    );
    expect(missingSource).toBe("Connection to Beta Node");
    expect(missingSource).not.toContain("SYN-003");

    const missingBoth = networkEdgeAriaLabel(
      { source: "SYN-888", target: "SYN-999" },
      labels,
    );
    expect(missingBoth).toBe("Connection");
    expect(missingBoth).not.toContain("SYN-888");
    expect(missingBoth).not.toContain("SYN-999");
  });
});
