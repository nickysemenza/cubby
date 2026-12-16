/* oxlint-disable unicorn/require-post-message-target-origin -- Dedicated Worker postMessage takes transfer options, not a Window target origin. */
import type {
  DecisionRequest,
  DecisionResponse,
  Extraction,
  ExtractOptions,
  Progress,
  StructuredCallRequest,
  StructuredCallResponse,
} from "@cubby/recipebridge/cookbook";

import { normalizeCookbookExtraction } from "~/lib/recipe-normalization";

import {
  isCookbookWorkerOutboundMessage,
  toWorkerErrorMessage,
  type CookbookWorkerCommand,
  type CookbookWorkerCommandResult,
  type CookbookWorkerCommandResultMap,
  type CookbookWorkerInboundMessage,
  type OpenedBookInfo,
  type WorkerImageData,
} from "./cookbook-worker-protocol";

export type {
  OpenedBookInfo,
  WorkerImageData,
} from "./cookbook-worker-protocol";

/** Callbacks the main thread supplies to bridge server RPCs and UI progress during extraction. */
export type CookbookExtractCallbacks = {
  callStructured: (
    req: StructuredCallRequest,
  ) => Promise<StructuredCallResponse>;
  decide: (
    req: DecisionRequest,
    image?: WorkerImageData,
  ) => Promise<DecisionResponse>;
  onProgress: (progress: Progress) => void;
};

/** Minimal Worker interface so unit tests can inject an in-memory transport without module mocks. */
export type CookbookWorkerPort = {
  postMessage: (message: unknown, options?: StructuredSerializeOptions) => void;
  addEventListener: {
    (type: "message", listener: (event: MessageEvent<unknown>) => void): void;
    (type: "error", listener: (event: ErrorEvent) => void): void;
  };
  terminate: () => void;
};

type CommandPayloadMap = {
  [K in CookbookWorkerCommand["op"]]: Omit<
    Extract<CookbookWorkerCommand, { op: K }>,
    "id" | "op"
  >;
};

/**
 * Main-thread client for `cookbook.worker.ts`. Owns one Dedicated Web Worker
 * holding one opened EPUB or text-layer PDF cookbook handle off the UI thread.
 */
/**
 * Strip explicit `undefined` own-properties before posting an RPC reply to the
 * cookbook worker so `serde_wasm_bindgen` sees omitted fields rather than
 * `key: undefined` entries (without a `JSON.stringify`/`JSON.parse` round-trip).
 */
const stripUndefined = <T>(value: T): T => {
  if (Array.isArray(value)) {
    // SAFETY: mapping an array preserves its runtime type `T` with undefined
    // object properties omitted recursively.
    return value.map((item: unknown) => stripUndefined(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = stripUndefined(v);
    }
    // SAFETY: omitting `undefined` keys preserves the declared optional-field
    // shape of `T`.
    return out as T;
  }
  return value;
};

export class CookbookExtractionWorker {
  private readonly worker: CookbookWorkerPort;
  private sequence = 0;
  private closed = false;
  private activeExtractCallbacks: CookbookExtractCallbacks | undefined;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: CookbookWorkerCommandResult) => void;
      reject: (error: Error) => void;
    }
  >();

  constructor(
    worker: CookbookWorkerPort = new Worker(
      new URL("./cookbook.worker.ts", import.meta.url),
      { type: "module" },
    ),
  ) {
    this.worker = worker;

    this.worker.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (!isCookbookWorkerOutboundMessage(event.data)) {
        this.close(new Error("Invalid cookbook worker message"));
        return;
      }

      const message = event.data;
      if ("id" in message) {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.ok) entry?.resolve(message.result);
        else entry?.reject(new Error(message.error));
        return;
      }

      const callbacks = this.activeExtractCallbacks;
      if (!callbacks) return;

      if (message.kind === "progress") {
        callbacks.onProgress(message.progress);
        return;
      }

      if (message.kind === "rpc_structured") {
        void callbacks.callStructured(message.request).then(
          (response) => {
            this.post({
              kind: "rpc_structured_reply",
              rpcId: message.rpcId,
              response: stripUndefined(response),
            });
          },
          (error: unknown) => {
            this.post({
              kind: "rpc_structured_reply",
              rpcId: message.rpcId,
              error: toWorkerErrorMessage(error),
            });
          },
        );
        return;
      }

      const image: WorkerImageData | undefined =
        message.imageBytes !== undefined
          ? {
              bytes: message.imageBytes,
              mime: message.imageMime ?? "application/octet-stream",
            }
          : undefined;

      void callbacks.decide(message.request, image).then(
        (response) => {
          this.post({
            kind: "rpc_decide_reply",
            rpcId: message.rpcId,
            response: stripUndefined(response),
          });
        },
        (error: unknown) => {
          this.post({
            kind: "rpc_decide_reply",
            rpcId: message.rpcId,
            error: toWorkerErrorMessage(error),
          });
        },
      );
    });

    this.worker.addEventListener("error", (event) => {
      this.close(new Error(event.message || "Cookbook worker crashed"));
    });
  }

  private post(message: CookbookWorkerInboundMessage) {
    if (this.closed) return;
    this.worker.postMessage(message);
  }

  private sendCommand<K extends CookbookWorkerCommand["op"]>(
    op: K,
    payload: CommandPayloadMap[K],
  ): Promise<CookbookWorkerCommandResultMap[K]> {
    if (this.closed) {
      return Promise.reject(new Error("Cookbook worker is closed"));
    }
    const id = ++this.sequence;
    return new Promise<CookbookWorkerCommandResultMap[K]>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => {
          // SAFETY: `cookbook.worker.ts` pairs each command `id` with the result
          // type declared in `CookbookWorkerCommandResultMap` for its `op`.
          resolve(value as CookbookWorkerCommandResultMap[K]);
        },
        reject,
      });
      // SAFETY: combining `id`, `op`, and `CommandPayloadMap[K]` produces the
      // exact discriminated union member of `CookbookWorkerCommand`.
      this.worker.postMessage({ id, op, ...payload } as CookbookWorkerCommand);
    });
  }

  openEpub(
    file: Blob,
    label: string,
    options: ExtractOptions,
  ): Promise<OpenedBookInfo> {
    return this.sendCommand("open_epub", { file, label, options });
  }

  openPdf(
    file: Blob,
    label: string,
    options: ExtractOptions,
  ): Promise<OpenedBookInfo> {
    return this.sendCommand("open_pdf", { file, label, options });
  }

  async extract(
    options: ExtractOptions,
    callbacks: CookbookExtractCallbacks,
  ): Promise<Extraction> {
    if (this.activeExtractCallbacks) {
      throw new Error("Cookbook extraction is already in flight");
    }
    this.activeExtractCallbacks = callbacks;
    try {
      const extraction = await this.sendCommand("extract", { options });
      return normalizeCookbookExtraction(extraction);
    } finally {
      this.activeExtractCallbacks = undefined;
    }
  }

  readImage(path: string): Promise<WorkerImageData | null> {
    return this.sendCommand("read_image", { path });
  }

  async cancel(): Promise<void> {
    await this.sendCommand("cancel", {});
  }

  close(error = new Error("Cookbook worker closed")) {
    if (this.closed) return;
    this.closed = true;
    this.activeExtractCallbacks = undefined;
    this.worker.terminate();
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
