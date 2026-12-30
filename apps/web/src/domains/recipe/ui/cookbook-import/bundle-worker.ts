/* oxlint-disable unicorn/require-post-message-target-origin -- Dedicated Worker postMessage takes transfer options, not a Window target origin. */
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { z } from "zod";

import {
  bundleResponseSchema,
  type BundleRequest,
} from "./bundle-worker-protocol";

type BundleValue = Exclude<
  z.output<typeof bundleResponseSchema>,
  { error: string }
>;

export class CookbookBundleWorker {
  private readonly worker = new Worker(
    new URL("./bundle.worker.ts", import.meta.url),
    { type: "module" },
  );
  private sequence = 0;
  private closedError: Error | undefined;
  private readonly pending = new Map<
    number,
    { resolve: (value: BundleValue) => void; reject: (error: Error) => void }
  >();
  constructor() {
    this.worker.addEventListener("message", (event: MessageEvent<unknown>) => {
      const result = bundleResponseSchema.safeParse(event.data);
      if (!result.success) {
        this.close(new Error("Invalid cookbook Worker response"));
        return;
      }
      const response = result.data;
      const pending = this.pending.get(response.id);
      this.pending.delete(response.id);
      if ("error" in response) pending?.reject(new Error(response.error));
      else pending?.resolve(response);
    });
    this.worker.addEventListener("messageerror", () =>
      this.close(new Error("Could not read cookbook Worker response")),
    );
    this.worker.addEventListener("error", (error) =>
      this.close(new Error(error.message)),
    );
  }
  private request(
    request:
      | Omit<Extract<BundleRequest, { op: "open" }>, "id">
      | Omit<Extract<BundleRequest, { op: "image" }>, "id">,
  ) {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = ++this.sequence;
    return new Promise<BundleValue>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ ...request, id });
      } catch (error) {
        this.pending.delete(id);
        reject(
          error instanceof Error
            ? error
            : new Error(getErrorMessage(error), { cause: error }),
        );
      }
    });
  }
  async open(file: File) {
    const response = await this.request({ op: "open", file });
    if (!("metadata" in response)) {
      throw new Error("Expected cookbook bundle metadata");
    }
    return response.metadata;
  }
  async readImage(path: string) {
    const response = await this.request({ op: "image", path });
    if (!("bytes" in response)) {
      throw new Error("Expected cookbook bundle image bytes");
    }
    return response.bytes;
  }
  close(
    error = new Error(
      "Bundle import cancelled; choose the .cookbook file again to continue",
    ),
  ) {
    if (this.closedError) return;
    this.closedError = error;
    this.worker.terminate();
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
