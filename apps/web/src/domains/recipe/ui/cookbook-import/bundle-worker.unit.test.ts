import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { CookbookBundleWorker } from "./bundle-worker";

describe("CookbookBundleWorker", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("rejects in-flight and later requests after termination", async () => {
    const port = new EventTarget();
    const postMessage = vi.fn();
    const terminate = vi.fn();
    vi.stubGlobal("Worker", function Worker() {
      return Object.assign(port, { postMessage, terminate });
    });
    const worker = new CookbookBundleWorker();
    const pending = worker.readImage("pages/cover.jpg");
    worker.close(new Error("Synthetic cancellation"));

    await expect(pending).rejects.toThrow("Synthetic cancellation");
    await expect(worker.readImage("pages/next.jpg")).rejects.toThrow(
      "Synthetic cancellation",
    );
    await expect(worker.open(new File([], "fixture.cookbook"))).rejects.toThrow(
      "Synthetic cancellation",
    );
    worker.close();
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it("fails pending requests if the worker response cannot be decoded", async () => {
    const port = new EventTarget();
    const terminate = vi.fn();
    vi.stubGlobal("Worker", function Worker() {
      return Object.assign(port, { postMessage: vi.fn(), terminate });
    });
    const worker = new CookbookBundleWorker();
    const first = worker.readImage("first.jpg");
    const second = worker.readImage("second.jpg");
    port.dispatchEvent(new Event("messageerror"));

    await expect(first).rejects.toThrow(
      "Could not read cookbook Worker response",
    );
    await expect(second).rejects.toThrow(
      "Could not read cookbook Worker response",
    );
    expect(terminate).toHaveBeenCalledOnce();
  });
});
