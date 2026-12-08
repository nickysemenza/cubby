/* oxlint-disable unicorn/require-post-message-target-origin -- This module runs in a DedicatedWorker; postMessage transfers bytes and has no Window target origin. */
import type {
  Book,
  DecisionRequest,
  DecisionResponse,
  Estimate,
  ExtractOptions,
  Progress,
  StructuredCallRequest,
  StructuredCallResponse,
} from "@cubby/recipebridge/cookbook";

import { normalizeCookbookExtraction } from "~/lib/recipe-normalization";

import {
  cloneProgress,
  copyToTransferableUint8Array,
  isCookbookWorkerInboundMessage,
  toPlainJson,
  toWorkerErrorMessage,
  type CookbookWorkerCommand,
  type CookbookWorkerOutboundMessage,
  type OpenedBookInfo,
  type WorkerImageData,
} from "./cookbook-worker-protocol";
import { extractTextLayerPdf } from "./pdf-pages";
import { prepareImageForTriage } from "./triage-image";

type CookbookWasmModule = typeof import("@cubby/recipebridge/cookbook");

type PendingRpc<T> = {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
};

let wasmLoading: Promise<CookbookWasmModule> | undefined;
let currentBook: Book | undefined;
let rpcSequence = 0;

const pendingStructuredRpcs = new Map<
  number,
  PendingRpc<StructuredCallResponse>
>();
const pendingDecideRpcs = new Map<number, PendingRpc<DecisionResponse>>();

function loadCookbookWasm(): Promise<CookbookWasmModule> {
  if (wasmLoading) return wasmLoading;
  const attempt = import("@cubby/recipebridge/cookbook");
  wasmLoading = attempt;
  void attempt.catch(() => {
    // SILENT: the caller receives the rejection; clear cache so a retry can succeed.
    if (wasmLoading === attempt) wasmLoading = undefined;
  });
  return attempt;
}

function post(
  message: CookbookWorkerOutboundMessage,
  transfer: Transferable[] = [],
) {
  if (transfer.length > 0) {
    self.postMessage(message, { transfer });
  } else {
    self.postMessage(message);
  }
}

function inspectOpenedBook(
  book: Book,
  options: ExtractOptions,
): { info: OpenedBookInfo; transfer: Transferable[] } {
  const outline = toPlainJson(book.outline());
  const layout = book.layout();
  const sha256 = book.sha256();

  let estimate: Estimate | undefined;
  try {
    estimate = toPlainJson(book.estimate(options));
  } catch {
    // SILENT: estimates are advisory; extraction can still proceed if pricing fails.
  }

  let cover: WorkerImageData | undefined;
  const transfer: Transferable[] = [];
  const coverRef = book.cover();
  if (coverRef) {
    const rawCover = book.read_image(coverRef.path);
    if (rawCover) {
      const bytes = copyToTransferableUint8Array(rawCover);
      cover = { bytes, mime: book.image_mime(coverRef.path) ?? coverRef.mime };
      transfer.push(bytes.buffer);
    }
  }

  return {
    info: {
      outline,
      ...(estimate !== undefined ? { estimate } : {}),
      layout,
      sha256,
      ...(cover !== undefined ? { cover } : {}),
    },
    transfer,
  };
}

function replaceBook(next: Book) {
  currentBook?.free();
  currentBook = next;
}

function rejectPendingRpcs(error: Error) {
  for (const pending of pendingStructuredRpcs.values()) pending.reject(error);
  pendingStructuredRpcs.clear();
  for (const pending of pendingDecideRpcs.values()) pending.reject(error);
  pendingDecideRpcs.clear();
}

async function handleCommand(command: CookbookWorkerCommand) {
  try {
    switch (command.op) {
      case "open_epub": {
        const [wasm, buffer] = await Promise.all([
          loadCookbookWasm(),
          command.file.arrayBuffer(),
        ]);
        const nextBook = wasm.open_book(new Uint8Array(buffer), command.label);
        replaceBook(nextBook);
        const { info, transfer } = inspectOpenedBook(nextBook, command.options);
        post({ id: command.id, ok: true, result: info }, transfer);
        return;
      }

      case "open_pdf": {
        const [wasm, buffer] = await Promise.all([
          loadCookbookWasm(),
          command.file.arrayBuffer(),
        ]);
        const { pages, metadata } = await extractTextLayerPdf(
          new Uint8Array(buffer),
          command.label,
        );
        const nextBook = wasm.open_pages(pages, metadata);
        replaceBook(nextBook);
        const { info, transfer } = inspectOpenedBook(nextBook, command.options);
        post({ id: command.id, ok: true, result: info }, transfer);
        return;
      }

      case "extract": {
        const book = currentBook;
        if (!book) throw new Error("No cookbook is open in this worker");

        const callStructured = (
          request: StructuredCallRequest,
        ): Promise<StructuredCallResponse> => {
          const rpcId = ++rpcSequence;
          return new Promise<StructuredCallResponse>((resolve, reject) => {
            pendingStructuredRpcs.set(rpcId, { resolve, reject });
            post({
              kind: "rpc_structured",
              rpcId,
              request: toPlainJson(request),
            });
          });
        };

        const decide = async (
          request: DecisionRequest,
        ): Promise<DecisionResponse> => {
          const rpcId = ++rpcSequence;
          const plainRequest = toPlainJson(request);
          const transfer: Transferable[] = [];
          let imageBytes: Uint8Array<ArrayBuffer> | undefined;
          let imageMime: string | undefined;

          if (plainRequest.kind === "triage_image") {
            const raw = book.read_image(plainRequest.path);
            if (raw) {
              const rawMime =
                book.image_mime(plainRequest.path) ?? plainRequest.mime;
              const prepared = await prepareImageForTriage(raw, rawMime);
              imageBytes = copyToTransferableUint8Array(prepared.bytes);
              imageMime = prepared.mime;
              transfer.push(imageBytes.buffer);
            }
          }

          return new Promise<DecisionResponse>((resolve, reject) => {
            pendingDecideRpcs.set(rpcId, { resolve, reject });
            post(
              {
                kind: "rpc_decide",
                rpcId,
                request: plainRequest,
                ...(imageBytes !== undefined ? { imageBytes, imageMime } : {}),
              },
              transfer,
            );
          });
        };

        const onProgress = (progress: Progress) => {
          post({ kind: "progress", progress: cloneProgress(progress) });
        };

        try {
          const extraction = await book.extract_structured(
            toPlainJson(command.options),
            callStructured,
            decide,
            onProgress,
          );
          const plain = normalizeCookbookExtraction(toPlainJson(extraction));
          post({ id: command.id, ok: true, result: plain });
        } finally {
          rejectPendingRpcs(
            new Error("Extraction finished before RPC settled"),
          );
        }
        return;
      }

      case "read_image": {
        const book = currentBook;
        if (!book) throw new Error("No cookbook is open in this worker");
        const raw = book.read_image(command.path);
        if (!raw) {
          post({ id: command.id, ok: true, result: null });
          return;
        }
        const bytes = copyToTransferableUint8Array(raw);
        const mime =
          book.image_mime(command.path) ?? "application/octet-stream";
        post({ id: command.id, ok: true, result: { bytes, mime } }, [
          bytes.buffer,
        ]);
        return;
      }

      case "cancel": {
        currentBook?.cancel();
        post({ id: command.id, ok: true, result: null });
        return;
      }
    }
  } catch (error) {
    post({
      id: command.id,
      ok: false,
      error: toWorkerErrorMessage(error),
    });
  }
}

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (!isCookbookWorkerInboundMessage(event.data)) return;
  const message = event.data;

  if ("kind" in message) {
    if (message.kind === "rpc_structured_reply") {
      const pending = pendingStructuredRpcs.get(message.rpcId);
      pendingStructuredRpcs.delete(message.rpcId);
      if ("error" in message) pending?.reject(new Error(message.error));
      else pending?.resolve(toPlainJson(message.response));
      return;
    }

    const pending = pendingDecideRpcs.get(message.rpcId);
    pendingDecideRpcs.delete(message.rpcId);
    if ("error" in message) pending?.reject(new Error(message.error));
    else pending?.resolve(toPlainJson(message.response));
    return;
  }

  void handleCommand(message);
});
