import type {
  BookOutline,
  DecisionRequest,
  DecisionResponse,
  Estimate,
  Extraction,
  Progress,
  StructuredCallRequest,
  StructuredCallResponse,
} from "@cubby/recipebridge/cookbook";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vitest";

import { normalizeCookbookExtraction } from "~/lib/recipe-normalization";

import {
  CookbookExtractionWorker,
  type CookbookWorkerPort,
  type OpenedBookInfo,
} from "./cookbook-worker";
import {
  cloneProgress,
  copyToTransferableUint8Array,
  isCookbookWorkerInboundMessage,
  isCookbookWorkerOutboundMessage,
  toPlainJson,
  toWorkerErrorMessage,
  type CookbookWorkerInboundMessage,
  type CookbookWorkerOutboundMessage,
} from "./cookbook-worker-protocol";
import { extractOptions } from "./options";

function createFakeWorkerPort() {
  const messageListeners: Array<(event: MessageEvent<unknown>) => void> = [];
  const errorListeners: Array<(event: ErrorEvent) => void> = [];
  const sent: Array<{
    message: unknown;
    options?: StructuredSerializeOptions;
  }> = [];
  let terminated = false;

  const port: CookbookWorkerPort = {
    postMessage(message, options) {
      sent.push({ message, options });
    },
    addEventListener(
      type: "message" | "error",
      listener:
        | ((event: MessageEvent<unknown>) => void)
        | ((event: ErrorEvent) => void),
    ) {
      if (type === "message") {
        messageListeners.push(
          listener as (event: MessageEvent<unknown>) => void,
        );
      } else {
        errorListeners.push(listener as (event: ErrorEvent) => void);
      }
    },
    terminate() {
      terminated = true;
    },
  };

  return {
    port,
    sent,
    isTerminated: () => terminated,
    emitMessage(data: unknown) {
      for (const listener of messageListeners) {
        listener({ data } as MessageEvent<unknown>);
      }
    },
    emitError(message: string) {
      for (const listener of errorListeners) {
        listener({ message } as ErrorEvent);
      }
    },
  };
}

const sampleOutline: BookOutline = {
  source: {
    label: "sample.epub",
    sha256: "c".repeat(64),
    title: "Synthetic Cookbook",
    authors: ["Pat Chef"],
    identifiers: ["urn:isbn:9780000000002"],
    subjects: ["Baking"],
    spine_docs: 4,
    lines: 120,
    layout: "reflowable",
  },
  cover: undefined,
  chapters: ["Breads", "Soups"],
  nav_recipe_titles: 12,
  chunks: 3,
  lines: 120,
};

const sampleEstimate: Estimate = {
  chunks: 3,
  lines: 120,
  chars: 4200,
  cache_hits: 0,
  input_tokens: 1800,
  output_tokens: 900,
  calls_low: 3,
  calls_high: 4,
  wall_ms_low: 4000,
  wall_ms_high: 9000,
  cost_usd_low: 0.02,
  cost_usd_high: 0.05,
  ladder: ["gpt-6-luna", "gpt-6.1-terra"],
  concurrency: 4,
  assumptions: ["Synthetic estimate"],
};

const sampleProgress: Progress = {
  phase: "extract",
  done: 1,
  total: 3,
  in_flight: 2,
  failed: 0,
  cached: 0,
  recipes_so_far: 4,
  cost_so_far_usd: 0.01,
  elapsed_ms: 1200,
  eta: {
    remaining_low_ms: 2000,
    remaining_high_ms: 4000,
    projected_cost_usd: 0.03,
  },
  active_models: ["gpt-6-luna"],
};

describe("cookbook worker protocol helpers", () => {
  it("clones Progress into an independent plain object", () => {
    const source: Progress = {
      ...sampleProgress,
      eta: { ...sampleProgress.eta },
      active_models: [...sampleProgress.active_models],
    };
    const cloned = cloneProgress(source);
    source.eta.remaining_low_ms = 999_999;
    source.active_models.push("mutated-model");

    expect(cloned).toEqual(sampleProgress);
  });

  it("copies slices into a standalone transferable Uint8Array", () => {
    const backing = new Uint8Array([10, 20, 30, 40, 50]);
    const slice = backing.subarray(1, 4);
    const copied = copyToTransferableUint8Array(slice);

    expect(copied).toEqual(new Uint8Array([20, 30, 40]));
    expect(copied.byteOffset).toBe(0);
    expect(copied.buffer.byteLength).toBe(3);
    expect(copied.buffer).not.toBe(backing.buffer);
  });

  it("round-trips values to plain JSON and formats unknown errors", () => {
    const wrapped = Object.assign(Object.create({ hidden: true }), {
      title: "Soup",
      nested: [1, 2],
    });
    const plain = toPlainJson(wrapped);
    expect(Object.getPrototypeOf(plain)).toBe(Object.prototype);
    expect(plain).toEqual({ title: "Soup", nested: [1, 2] });
    expect(toWorkerErrorMessage(new Error("boom"))).toBe("boom");
    expect(toWorkerErrorMessage("cancelled")).toBe("cancelled");
  });

  it("validates inbound and outbound protocol messages", () => {
    const blob = new Blob([new Uint8Array([1, 2, 3])]);
    const openMsg: CookbookWorkerInboundMessage = {
      id: 1,
      op: "open_epub",
      file: blob,
      label: "book.epub",
      options: extractOptions("book.epub"),
    };
    const decideReply: CookbookWorkerInboundMessage = {
      kind: "rpc_decide_reply",
      rpcId: 7,
      response: { kind: "section", class: "single_recipe" },
    };
    const progressEvent: CookbookWorkerOutboundMessage = {
      kind: "progress",
      progress: sampleProgress,
    };

    expect(isCookbookWorkerInboundMessage(openMsg)).toBe(true);
    expect(isCookbookWorkerInboundMessage(decideReply)).toBe(true);
    expect(isCookbookWorkerInboundMessage({ op: "open_epub", id: 1 })).toBe(
      false,
    );
    expect(isCookbookWorkerOutboundMessage(progressEvent)).toBe(true);
    expect(
      isCookbookWorkerOutboundMessage({ id: 1, ok: true, result: null }),
    ).toBe(true);
    expect(isCookbookWorkerOutboundMessage({ id: 1, ok: false })).toBe(false);
  });
});

describe("CookbookExtractionWorker", () => {
  it("sends open_epub / open_pdf / read_image / cancel commands and resolves typed results", async () => {
    const fake = createFakeWorkerPort();
    const client = new CookbookExtractionWorker(fake.port);
    const file = new Blob([new Uint8Array([1, 2, 3])]);
    const options = extractOptions("sample.epub");

    const openedInfo: OpenedBookInfo = {
      outline: sampleOutline,
      estimate: sampleEstimate,
      layout: "reflowable",
      sha256: sampleOutline.source.sha256,
      cover: { bytes: new Uint8Array([9, 8]), mime: "image/jpeg" },
    };

    const openPromise = client.openEpub(file, "sample.epub", options);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]?.message).toEqual({
      id: 1,
      op: "open_epub",
      file,
      label: "sample.epub",
      options,
    });
    fake.emitMessage({ id: 1, ok: true, result: openedInfo });
    await expect(openPromise).resolves.toEqual(openedInfo);

    const pdfPromise = client.openPdf(file, "sample.pdf", options);
    expect(fake.sent[1]?.message).toEqual({
      id: 2,
      op: "open_pdf",
      file,
      label: "sample.pdf",
      options,
    });
    fake.emitMessage({ id: 2, ok: true, result: openedInfo });
    await expect(pdfPromise).resolves.toEqual(openedInfo);

    const imagePromise = client.readImage("images/dish.jpg");
    expect(fake.sent[2]?.message).toEqual({
      id: 3,
      op: "read_image",
      path: "images/dish.jpg",
    });
    const img = { bytes: new Uint8Array([4, 5]), mime: "image/jpeg" };
    fake.emitMessage({ id: 3, ok: true, result: img });
    await expect(imagePromise).resolves.toEqual(img);

    const cancelPromise = client.cancel();
    expect(fake.sent[3]?.message).toEqual({ id: 4, op: "cancel" });
    fake.emitMessage({ id: 4, ok: true, result: null });
    await expect(cancelPromise).resolves.toBeUndefined();
  });

  it("bridges structured RPC, decision RPC (with triage image bytes), and progress during extract", async () => {
    const fake = createFakeWorkerPort();
    const client = new CookbookExtractionWorker(fake.port);
    const options = extractOptions("sample.epub");

    const structuredResponse: StructuredCallResponse = {
      input: { items: [] },
      usage: { input_tokens: 100, output_tokens: 50 },
      actual_model: "gpt-6-luna",
    };
    const decideResponse: DecisionResponse = {
      kind: "image",
      class: "finished_dish",
    };

    const callStructured = vi.fn(async () => structuredResponse);
    const decide = vi.fn(async () => decideResponse);
    const onProgress = vi.fn();

    const extractPromise = client.extract(options, {
      callStructured,
      decide,
      onProgress,
    });

    expect(fake.sent[0]?.message).toEqual({
      id: 1,
      op: "extract",
      options,
    });

    const structuredReq: StructuredCallRequest = {
      model: "gpt-6-luna",
      system: "Extract recipes",
      user: "Chunk text",
      tool_name: "emit_chunk",
      tool_schema: { type: "object" },
      max_tokens: 4000,
      reasoning: "low",
    };
    fake.emitMessage({
      kind: "rpc_structured",
      rpcId: 10,
      request: structuredReq,
    });

    const decideReq: DecisionRequest = {
      kind: "triage_image",
      path: "images/hero.jpg",
      mime: "image/jpeg",
      alt: "Roast chicken",
      caption: undefined,
      item_title: "Roast Chicken",
    };
    const imageBytes = new Uint8Array([0xff, 0xd8, 0xff]);
    fake.emitMessage({
      kind: "rpc_decide",
      rpcId: 11,
      request: decideReq,
      imageBytes,
      imageMime: "image/jpeg",
    });

    fake.emitMessage({ kind: "progress", progress: sampleProgress });

    await vi.waitFor(() => {
      expect(fake.sent).toHaveLength(3);
    });

    expect(callStructured).toHaveBeenCalledWith(structuredReq);
    expect(decide).toHaveBeenCalledWith(decideReq, {
      bytes: imageBytes,
      mime: "image/jpeg",
    });
    expect(onProgress).toHaveBeenCalledWith(sampleProgress);

    expect(fake.sent[1]?.message).toEqual({
      kind: "rpc_structured_reply",
      rpcId: 10,
      response: structuredResponse,
    });
    expect(fake.sent[2]?.message).toEqual({
      kind: "rpc_decide_reply",
      rpcId: 11,
      response: decideResponse,
    });

    const extraction = {
      cookbook: {
        contract: "v2",
        source: sampleOutline.source,
        cover: undefined,
        chapters: [],
        edges: [],
      },
      report: {
        run_id: "run-1",
        started_at: "2026-01-01T00:00:00Z",
        finished_at: "2026-01-01T00:00:05Z",
        book: sampleOutline.source,
        options,
        estimate: sampleEstimate,
        stages: [],
        calls: [],
        chunks: [],
        crosscheck: {
          nav_titles: 0,
          matched: 0,
          missing: [],
          phantom: [],
          recall: undefined,
        },
        escalation: undefined,
        unresolved_refs: [],
        usage_by_model: [],
        total_cost_usd: 0,
        cost_complete: true,
        eta_trace: [],
        wall_ms: 5000,
        incomplete: false,
        cancelled: false,
      },
    } satisfies Extraction;

    fake.emitMessage({ id: 1, ok: true, result: extraction });
    await expect(extractPromise).resolves.toEqual(extraction);
  });

  it("relays RPC callback errors back to the worker", async () => {
    const fake = createFakeWorkerPort();
    const client = new CookbookExtractionWorker(fake.port);

    const extractPromise = client.extract(extractOptions("sample.epub"), {
      callStructured: async () => {
        throw new Error("gateway unavailable");
      },
      decide: async () => {
        throw new Error("triage failed");
      },
      onProgress: () => undefined,
    });

    fake.emitMessage({
      kind: "rpc_structured",
      rpcId: 21,
      request: {
        model: "gpt-6-luna",
        system: "s",
        user: "u",
        tool_name: "t",
        tool_schema: {},
        max_tokens: 1000,
        reasoning: "off",
      },
    });
    fake.emitMessage({
      kind: "rpc_decide",
      rpcId: 22,
      request: {
        kind: "qa_chunk",
        chunk_id: "c0",
        chunk_index: 0,
        lines: 20,
        chars: 500,
        recipes: 1,
        items: 1,
        ingredient_lines: 5,
        step_lines: 4,
        ignored_quantity_lines: 0,
        flags: [],
        titles: ["Soup"],
      },
    });

    await vi.waitFor(() => {
      expect(fake.sent).toHaveLength(3);
    });

    expect(fake.sent[1]?.message).toEqual({
      kind: "rpc_structured_reply",
      rpcId: 21,
      error: "gateway unavailable",
    });
    expect(fake.sent[2]?.message).toEqual({
      kind: "rpc_decide_reply",
      rpcId: 22,
      error: "triage failed",
    });

    fake.emitMessage({ id: 1, ok: false, error: "cancelled" });
    await expect(extractPromise).rejects.toThrow("cancelled");
  });

  it("rejects pending commands and terminates on close or worker error", async () => {
    const fake = createFakeWorkerPort();
    const client = new CookbookExtractionWorker(fake.port);

    const pending = client.readImage("cover.jpg");
    client.close(new Error("user cancelled"));

    expect(fake.isTerminated()).toBe(true);
    await expect(pending).rejects.toThrow("user cancelled");
    await expect(client.cancel()).rejects.toThrow("Cookbook worker is closed");

    const fake2 = createFakeWorkerPort();
    const client2 = new CookbookExtractionWorker(fake2.port);
    const pending2 = client2.readImage("cover.jpg");
    fake2.emitError("worker OOM");
    expect(fake2.isTerminated()).toBe(true);
    await expect(pending2).rejects.toThrow("worker OOM");
  });

  it("strips explicit undefined keys from structured RPC replies before posting to WASM", async () => {
    const fake = createFakeWorkerPort();
    const client = new CookbookExtractionWorker(fake.port);

    const extractPromise = client.extract(extractOptions("sample.epub"), {
      callStructured: async () => ({
        input: { items: [] },
        usage: undefined,
        truncated: undefined,
        actual_model: "gpt-6-luna",
      }),
      decide: async () => ({ kind: "qa", verdict: "pass" }),
      onProgress: () => undefined,
    });

    fake.emitMessage({
      kind: "rpc_structured",
      rpcId: 42,
      request: {
        model: "gpt-6-luna",
        system: "s",
        user: "u",
        tool_name: "emit_items",
        tool_schema: {},
        max_tokens: 4000,
        reasoning: "low",
      },
    });

    await vi.waitFor(() => {
      expect(fake.sent).toHaveLength(2);
    });

    const reply = fake.sent[1]?.message as {
      kind: string;
      rpcId: number;
      response: Record<string, unknown>;
    };
    expect(reply.kind).toBe("rpc_structured_reply");
    expect(reply.response).toEqual({
      input: { items: [] },
      actual_model: "gpt-6-luna",
    });
    expect(Object.hasOwn(reply.response, "usage")).toBe(false);
    expect(Object.hasOwn(reply.response, "truncated")).toBe(false);

    fake.emitMessage({ id: 1, ok: false, error: "cancelled" });
    await expect(extractPromise).rejects.toThrow("cancelled");
  });
});

describe("normalizeCookbookExtraction", () => {
  it("re-cases recipe names and leaves ingredient lines to the parser", () => {
    const line = (raw: string) => ({ raw, line: 0, parsed: { raw } });
    const extraction = fromPartial<Extraction>({
      cookbook: {
        chapters: [
          {
            id: "ch01",
            items: [
              {
                kind: "recipe",
                id: "001.0001",
                title: "APPLE-WALNUT TEA CAKE",
                name: "APPLE-WALNUT TEA CAKE",
                sections: [
                  {
                    name: undefined,
                    steps: [],
                    ingredients: [
                      line("FLOUR | BAKER’S % | WEIGHT"),
                      line("WATER (850 g) | BAKER’S %: 85%"),
                      line("212 g/11/2 cups Kamut flour"),
                    ],
                  },
                ],
              },
              { kind: "essay", id: "001.0100", title: "ON FLOUR" },
            ],
          },
        ],
      },
    });

    const normalized = normalizeCookbookExtraction(extraction);
    const [recipe, essay] = normalized.cookbook.chapters[0]!.items;

    expect(recipe).toMatchObject({
      kind: "recipe",
      title: "APPLE-WALNUT TEA CAKE",
      name: "Apple-Walnut Tea Cake",
    });
    if (recipe?.kind !== "recipe") throw new Error("expected a recipe");
    const source = extraction.cookbook.chapters[0]!.items[0]!;
    if (source.kind !== "recipe") throw new Error("expected a recipe");
    expect(recipe.sections).toBe(source.sections);
    expect(essay).toBe(extraction.cookbook.chapters[0]!.items[1]);
    expect(extraction.cookbook.chapters[0]!.items[0]).toMatchObject({
      name: "APPLE-WALNUT TEA CAKE",
    });
  });
});
