import { expect, test } from "@playwright/test";
import { connect, launch, type Harness } from "./harness.ts";

type NativeReply = { ok: boolean; error?: string; data: unknown };

function nativeCommand(
  harness: Harness,
  command: string,
  payload: Record<string, unknown>,
) {
  return harness.worker.evaluate(
    ({ command, payload }) =>
      (
        globalThis as unknown as {
          nativeCommand: (c: string, p: unknown) => Promise<NativeReply>;
        }
      ).nativeCommand(command, payload),
    { command, payload },
  );
}

test("native inspectUrl reports guarded tab load and settle timings", async () => {
  const harness = await launch("consented", { nativeProbe: true });
  try {
    const url = "https://shop.example/";
    await harness.serve(
      url,
      `<!doctype html><main><h1>Synthetic Store</h1><p>${"Catalog details ".repeat(12)}</p></main>`,
    );
    await connect(harness);

    const local = await nativeCommand(harness, "inspectUrl", { url });
    expect(local, local.error).toMatchObject({
      ok: true,
      data: {
        loadMs: expect.any(Number),
        settleMs: expect.any(Number),
        dom: { ready: true, settled: true, primaryChars: expect.any(Number) },
        snapshot: { pageUrl: url },
      },
    });
  } finally {
    await harness.cleanup();
  }
});
