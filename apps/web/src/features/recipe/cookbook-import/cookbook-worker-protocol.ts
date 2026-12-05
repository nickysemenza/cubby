import type {
  BookLayout,
  BookOutline,
  DecisionRequest,
  DecisionResponse,
  Estimate,
  Extraction,
  ExtractOptions,
  Progress,
  StructuredCallRequest,
  StructuredCallResponse,
} from "@cubby/recipebridge/cookbook";

/** Image bytes + MIME type transferred across the worker boundary. */
export type WorkerImageData = {
  bytes: Uint8Array;
  mime: string;
};

/** Metadata, outline, layout, optional estimate, and optional cover from opening a book. */
export type OpenedBookInfo = {
  outline: BookOutline;
  estimate?: Estimate;
  layout: BookLayout;
  sha256: string;
  cover?: WorkerImageData;
};

/** Main-thread -> Worker commands (each expects one `{ id, ok, ... }` reply). */
export type CookbookWorkerCommand =
  | {
      id: number;
      op: "open_epub";
      file: Blob;
      label: string;
      options: ExtractOptions;
    }
  | {
      id: number;
      op: "open_pdf";
      file: Blob;
      label: string;
      options: ExtractOptions;
    }
  | {
      id: number;
      op: "extract";
      options: ExtractOptions;
    }
  | {
      id: number;
      op: "read_image";
      path: string;
    }
  | {
      id: number;
      op: "cancel";
    };

/** Main-thread -> Worker replies to worker-initiated RPC callbacks. */
type CookbookWorkerRpcReply =
  | {
      kind: "rpc_structured_reply";
      rpcId: number;
      response: StructuredCallResponse;
    }
  | {
      kind: "rpc_structured_reply";
      rpcId: number;
      error: string;
    }
  | {
      kind: "rpc_decide_reply";
      rpcId: number;
      response: DecisionResponse;
    }
  | {
      kind: "rpc_decide_reply";
      rpcId: number;
      error: string;
    };

/** Every message sent from the main thread to `cookbook.worker.ts`. */
export type CookbookWorkerInboundMessage =
  | CookbookWorkerCommand
  | CookbookWorkerRpcReply;

/** Command results mapped by command `op`. */
export type CookbookWorkerCommandResultMap = {
  open_epub: OpenedBookInfo;
  open_pdf: OpenedBookInfo;
  extract: Extraction;
  read_image: WorkerImageData | null;
  cancel: null;
};

export type CookbookWorkerCommandResult =
  CookbookWorkerCommandResultMap[keyof CookbookWorkerCommandResultMap];

/** Worker -> Main-thread command response. */
type CookbookWorkerCommandResponse =
  | {
      id: number;
      ok: true;
      result: CookbookWorkerCommandResult;
    }
  | {
      id: number;
      ok: false;
      error: string;
    };

/** Worker -> Main-thread RPC calls and progress events during extraction. */
type CookbookWorkerEventMessage =
  | {
      kind: "rpc_structured";
      rpcId: number;
      request: StructuredCallRequest;
    }
  | {
      kind: "rpc_decide";
      rpcId: number;
      request: DecisionRequest;
      imageBytes?: Uint8Array;
      imageMime?: string;
    }
  | {
      kind: "progress";
      progress: Progress;
    };

/** Every message sent from `cookbook.worker.ts` back to the main thread. */
export type CookbookWorkerOutboundMessage =
  | CookbookWorkerCommandResponse
  | CookbookWorkerEventMessage;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Runtime guard for messages arriving inside `cookbook.worker.ts`. */
export function isCookbookWorkerInboundMessage(
  value: unknown,
): value is CookbookWorkerInboundMessage {
  if (!isRecord(value)) return false;

  if (typeof value.op === "string" && typeof value.id === "number") {
    switch (value.op) {
      case "open_epub":
      case "open_pdf":
        return (
          value.file instanceof Blob &&
          typeof value.label === "string" &&
          isRecord(value.options)
        );
      case "extract":
        return isRecord(value.options);
      case "read_image":
        return typeof value.path === "string";
      case "cancel":
        return true;
      default:
        return false;
    }
  }

  if (
    (value.kind === "rpc_structured_reply" ||
      value.kind === "rpc_decide_reply") &&
    typeof value.rpcId === "number"
  ) {
    return typeof value.error === "string" || isRecord(value.response);
  }

  return false;
}

/** Runtime guard for messages arriving on the main thread from `cookbook.worker.ts`. */
export function isCookbookWorkerOutboundMessage(
  value: unknown,
): value is CookbookWorkerOutboundMessage {
  if (!isRecord(value)) return false;

  if (typeof value.id === "number" && typeof value.ok === "boolean") {
    if (value.ok) return "result" in value;
    return typeof value.error === "string";
  }

  if (value.kind === "rpc_structured") {
    return typeof value.rpcId === "number" && isRecord(value.request);
  }

  if (value.kind === "rpc_decide") {
    return (
      typeof value.rpcId === "number" &&
      isRecord(value.request) &&
      (value.imageBytes === undefined ||
        value.imageBytes instanceof Uint8Array) &&
      (value.imageMime === undefined || typeof value.imageMime === "string")
    );
  }

  if (value.kind === "progress") {
    return isRecord(value.progress);
  }

  return false;
}

/** Copy a wasm-owned `Progress` object into a plain structured-cloneable snapshot. */
export function cloneProgress(progress: Progress): Progress {
  return {
    phase: progress.phase,
    done: progress.done,
    total: progress.total,
    in_flight: progress.in_flight,
    failed: progress.failed,
    cached: progress.cached,
    recipes_so_far: progress.recipes_so_far,
    cost_so_far_usd: progress.cost_so_far_usd,
    elapsed_ms: progress.elapsed_ms,
    eta: {
      remaining_low_ms: progress.eta.remaining_low_ms,
      remaining_high_ms: progress.eta.remaining_high_ms,
      projected_cost_usd: progress.eta.projected_cost_usd,
    },
    active_models: [...progress.active_models],
  };
}

/**
 * Strip any wasm-bindgen proxy wrappers by round-tripping through JSON,
 * guaranteeing a plain structured-cloneable value for `postMessage`.
 */
export function toPlainJson<T>(value: T): T {
  // SAFETY: `JSON.parse(JSON.stringify(value))` preserves the exact JSON value
  // structure while removing wasm-owned object wrappers before postMessage.
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Copy bytes into a fresh standalone `ArrayBuffer` safe to transfer via `postMessage`. */
export function copyToTransferableUint8Array(
  bytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(bytes.byteLength);
  const copy = new Uint8Array(buffer);
  copy.set(bytes);
  return copy;
}

/** Extract a human-readable message from an unknown thrown value (including Rust string errors). */
export function toWorkerErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
