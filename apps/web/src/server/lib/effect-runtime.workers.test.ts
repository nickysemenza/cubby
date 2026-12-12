import { tracing } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

import { traced } from "./effect-runtime";

const activeSpan = () => tracing.getActiveSpan?.();

// Failure modes: a query or subrequest a program starts lands outside its
// span; a span stays active after its program ended.
it("runs a program's work inside its own Cloudflare span", async () => {
  // The runtime resolves the tracing module on a later turn than its import.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const outside = activeSpan();
  await traced("synthetic.outer", {}, async () => {
    const outer = activeSpan();
    expect(outer).toBeDefined();
    expect(outer).not.toBe(outside);
    await Promise.resolve();
    expect(activeSpan()).toBe(outer);
    await traced("synthetic.inner", {}, async () => {
      expect(activeSpan()).toBeDefined();
      expect(activeSpan()).not.toBe(outer);
    });
    expect(activeSpan()).toBe(outer);
  });
  expect(activeSpan()).toBe(outside);
});
