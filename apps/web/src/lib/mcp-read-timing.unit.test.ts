import { it, expect } from "vite-plus/test";

import { mcpReadTiming } from "./mcp-read-timing";
const span = (mcpStartMs: number, mcpEndMs: number) => ({
  mcpStartMs,
  mcpEndMs,
});
it("counts simultaneous reads once, including contained spans and idle gaps", () => {
  expect(
    mcpReadTiming([span(40, 50), span(12, 14), span(10, 30), span(20, 35)]),
  ).toEqual({ reads: 4, busyMs: 35, concurrent: true });
  expect(mcpReadTiming([span(0, 10), span(10, 12), span(16, 17)])).toEqual({
    reads: 3,
    busyMs: 13,
    concurrent: false,
  });
});
it("leaves absent, partial and invalid timing unknown", () => {
  for (const calls of [[], [span(3, 2)], [span(1, 2), {}]])
    expect(mcpReadTiming(calls)).toBeUndefined();
});
