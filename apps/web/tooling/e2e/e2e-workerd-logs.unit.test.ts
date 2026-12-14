import { describe, expect, it } from "vite-plus/test";

import { harnessExplorerUrl, sanitizeWorkerdLogs } from "./e2e-workerd-logs";

describe("workerd log attachments", () => {
  it("preserves message, level, and timestamp", () => {
    const [log] = sanitizeWorkerdLogs([
      {
        timestamp: 1,
        level: "error",
        message: "connect localhost:5432 failed",
      },
    ]);
    expect(log).toEqual({
      timestamp: 1,
      level: "error",
      message: "connect localhost:5432 failed",
    });
  });

  it("points at the harness's local explorer", () => {
    expect(harnessExplorerUrl("http://localhost:8787")).toBe(
      "http://localhost:8787/cdn-cgi/local/explorer",
    );
  });
});
