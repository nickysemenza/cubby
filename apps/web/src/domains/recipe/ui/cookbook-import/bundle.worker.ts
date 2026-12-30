/* oxlint-disable unicorn/require-post-message-target-origin -- This module runs in a DedicatedWorker; postMessage transfers bytes and has no Window target origin. */
import { openCookbookBundle } from "./bundle";
import { bundleRequestSchema } from "./bundle-worker-protocol";
import { toWorkerErrorMessage } from "./cookbook-worker-protocol";

let bundle: Awaited<ReturnType<typeof openCookbookBundle>> | undefined;
self.addEventListener("message", (event: MessageEvent<unknown>) => {
  void (async () => {
    const parsed = bundleRequestSchema.safeParse(event.data);
    if (!parsed.success) {
      const data = event.data;
      if (
        typeof data === "object" &&
        data !== null &&
        "id" in data &&
        typeof data.id === "number" &&
        Number.isInteger(data.id)
      ) {
        self.postMessage({
          id: data.id,
          error: "Invalid cookbook Worker request",
        });
      } else {
        // No request ID can be correlated. The client rejects all pending work.
        self.postMessage({ error: "Invalid cookbook Worker request" });
      }
      return;
    }
    const request = parsed.data;
    try {
      if (request.op === "open") {
        bundle = await openCookbookBundle(request.file);
        self.postMessage({ id: request.id, metadata: bundle.metadata });
      } else {
        if (!bundle)
          throw new Error("Choose the original .cookbook file again");
        const bytes = await bundle.readImage(request.path);
        self.postMessage(
          { id: request.id, bytes },
          { transfer: [bytes.buffer] },
        );
      }
    } catch (error) {
      self.postMessage({
        id: request.id,
        error: toWorkerErrorMessage(error),
      });
    }
  })();
});

self.addEventListener("messageerror", () => {
  self.postMessage({ error: "Could not read cookbook Worker request" });
});
