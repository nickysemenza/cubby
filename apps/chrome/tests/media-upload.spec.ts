import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import { stageImages } from "../src/media-upload.ts";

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
                settings: { deniedDomains: [] },
                effectiveDeniedDomains: [],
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
