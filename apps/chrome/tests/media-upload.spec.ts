import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import { stageEachImage, stageImages } from "../src/media-upload.ts";

const connection = {
  origin: "http://localhost:3000",
  installationId: "00000000-0000-4000-8000-000000000001",
  deviceLabel: "Test Chrome",
  refusedAt: null,
  refusal: null,
};
const grantId = "synthetic-grant";
const candidate = (rank: number) => `https://images.example/${rank}.png`;
const image = (label: string) =>
  new Response(label, { headers: { "content-type": "image/png" } });

test.beforeEach(() => {
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      storage: {
        local: {
          get: async () => ({
            connection,
            config: {
              config: {
                version: 2,
                grant: { id: grantId },
                knownIndex: { hashes: [] },
              },
            },
          }),
        },
      },
    },
  });
});

test.afterEach(() => {
  mock.restoreAll();
  Reflect.deleteProperty(globalThis, "chrome");
});

test("hero candidates fetch concurrently and stage in candidate order", async () => {
  let releaseFirst!: (response: Response) => void;
  const first = new Promise<Response>((resolve) => {
    releaseFirst = resolve;
  });
  const second = image("second");
  const readSecond = mock.method(second, "blob");
  const requested: string[] = [];
  const uploaded = new Map<string, string>();
  let uploadGrant: string | null = null;
  const fetchMedia: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://images.example/")) {
      requested.push(url);
      return url === candidate(1) ? first : second;
    }
    if (url === `${connection.origin}/api/capture/media-upload`) {
      uploadGrant = new Headers(init?.headers).get("x-cubby-browser-grant");
      return Response.json({
        uploads: ["first-slot", "second-slot"].map((key) => ({
          uploadUrl: `https://uploads.example/${key}`,
          stagedMediaKey: key,
        })),
      });
    }
    if (init?.method === "PUT" && init.body instanceof Blob) {
      uploaded.set(new URL(url).pathname, await init.body.text());
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected synthetic fetch ${url}`);
  };
  mock.method(globalThis, "fetch", fetchMedia);

  const staged = stageImages(
    connection,
    [candidate(1), candidate(2), candidate(3)],
    2,
    grantId,
  );
  try {
    await expect.poll(() => readSecond.mock.callCount()).toBe(1);
    expect(requested).toEqual([candidate(1), candidate(2)]);
  } finally {
    releaseFirst(image("first"));
    await staged;
  }
  expect(await staged).toEqual(["first-slot", "second-slot"]);
  expect(uploadGrant).toBe(grantId);
  expect(uploaded.get("/first-slot")).toBe("first");
  expect(uploaded.get("/second-slot")).toBe("second");
  expect(requested).toEqual([candidate(1), candidate(2)]);
});

test("single hero tries only the first candidate and up to two fallbacks", async () => {
  const requested: string[] = [];
  const candidates = [candidate(1), candidate(2), candidate(3), candidate(4)];
  const fetchMissing: typeof fetch = async (input) => {
    requested.push(String(input));
    return new Response(null, { status: 404 });
  };
  mock.method(globalThis, "fetch", fetchMissing);

  expect(await stageImages(connection, candidates, 1, grantId)).toEqual([]);
  expect(requested).toEqual(candidates.slice(0, 3));
});

function installGlobal(
  key: "createImageBitmap" | "OffscreenCanvas",
  value: unknown,
): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value,
  });
  return () => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else Reflect.deleteProperty(globalThis, key);
  };
}

test("stageEachImage shares encoding for byte-identical images within a batch only", async () => {
  const uploaded = new Map<string, string>();
  let slots = 0;
  let encodes = 0;
  const bitmap = mock.fn(async (blob: Blob) => ({
    width: 64,
    height: 64,
    label: await blob.text(),
    close() {},
  }));
  class Canvas {
    drawn = "";
    getContext() {
      return {
        drawImage: ({ label }: { label: string }) => {
          this.drawn = label;
        },
      };
    }
    async convertToBlob() {
      encodes++;
      return new Blob([this.drawn], { type: "image/webp" });
    }
  }
  const fetchMedia: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith("https://images.example/"))
      return image(url === candidate(3) ? "diff" : "same");
    if (url === `${connection.origin}/api/capture/media-upload`) {
      const { files } = JSON.parse(String(init?.body)) as { files: unknown[] };
      return Response.json({
        uploads: files.map(() => {
          const key = String(++slots);
          return {
            uploadUrl: `https://uploads.example/${key}`,
            stagedMediaKey: key,
          };
        }),
      });
    }
    if (init?.method === "PUT" && init.body instanceof Blob) {
      uploaded.set(new URL(url).pathname, await init.body.text());
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected synthetic fetch ${url}`);
  };
  mock.method(globalThis, "fetch", fetchMedia);
  const stage = () =>
    stageEachImage(
      connection,
      [1, 2, 3].map(candidate),
      "https://shop.example/orders/1",
      3,
      undefined,
      grantId,
    );
  const restoreCanvas = installGlobal("OffscreenCanvas", Canvas);
  let restoreBitmap: (() => void) | undefined;
  try {
    restoreBitmap = installGlobal("createImageBitmap", bitmap);
    expect(await stage()).toEqual(["1", "2", "3"]);
    expect(await stage()).toEqual(["4", "5", "6"]);
    expect(bitmap.mock.callCount()).toBe(4);
    expect(encodes).toBe(4);
    expect([1, 2, 3, 4, 5, 6].map((i) => uploaded.get(`/${i}`))).toEqual([
      "same",
      "same",
      "diff",
      "same",
      "same",
      "diff",
    ]);
  } finally {
    restoreBitmap?.();
    restoreCanvas();
  }
});

test("a failed image read records only the attempted phase", async () => {
  const phases = {};
  mock.method(globalThis, "fetch", async () => {
    throw new Error("Offline");
  });
  const keys = await stageEachImage(
    connection,
    [candidate(1)],
    "https://shop.example/orders/1",
    1,
    undefined,
    grantId,
    phases,
  );
  expect(keys).toEqual([null]);
  expect(phases).toEqual({ fetch: expect.any(Number) });
});

test("expectedGrantId: null fails closed even when config is missing", async () => {
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      storage: {
        local: {
          get: async () => ({ connection, config: null }),
        },
      },
    },
  });
  const fetchSpy = mock.fn(async () => image("should-not-fetch"));
  mock.method(globalThis, "fetch", fetchSpy as unknown as typeof fetch);

  expect(await stageImages(connection, [candidate(1)], 1, null)).toEqual([]);
  expect(
    await stageEachImage(
      connection,
      [candidate(1)],
      "https://shop.example/orders/1",
      1,
      undefined,
      null,
    ),
  ).toEqual([null]);
  expect(fetchSpy.mock.callCount()).toBe(0);
});

test("encodeImage closes ImageBitmap when getContext returns null or drawImage throws", async () => {
  let closeCount = 0;
  let mode: "no-context" | "throw-draw" = "no-context";
  const bitmap = mock.fn(async () => ({
    width: 64,
    height: 64,
    close() {
      closeCount++;
    },
  }));
  class FailingCanvas {
    getContext() {
      if (mode === "no-context") return null;
      return {
        drawImage() {
          throw new Error("draw failed");
        },
      };
    }
    async convertToBlob() {
      throw new Error("should not reach convertToBlob");
    }
  }
  const fetchMedia: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith("https://images.example/")) return image("raw");
    if (url === `${connection.origin}/api/capture/media-upload`) {
      return Response.json({
        uploads: [
          { uploadUrl: "https://uploads.example/slot", stagedMediaKey: "slot" },
        ],
      });
    }
    return new Response(null, { status: 204 });
  };
  mock.method(globalThis, "fetch", fetchMedia);
  const restoreCanvas = installGlobal("OffscreenCanvas", FailingCanvas);
  let restoreBitmap: (() => void) | undefined;
  try {
    restoreBitmap = installGlobal("createImageBitmap", bitmap);
    mode = "no-context";
    await stageImages(connection, [candidate(1)], 1, grantId);
    expect(closeCount).toBe(1);

    mode = "throw-draw";
    await stageImages(connection, [candidate(2)], 1, grantId);
    expect(closeCount).toBe(2);
  } finally {
    restoreBitmap?.();
    restoreCanvas();
  }
});
