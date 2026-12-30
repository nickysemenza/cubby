import { afterEach, expect, it, vi } from "vite-plus/test";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import { productListReadProjection } from "~/domains/product/ui/list-read";
import { entityListLoader } from "~/entity/entity-list-ssr";
import { STRONG_READ_HEADER } from "~/lib/read-consistency";

import { claimEarlyRead, EARLY_LIST_READS } from "./early-list-read";
import { overrideOperationDispatch } from "./operation-call";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("sends exactly the reads the Products loader sends", async () => {
  vi.stubEnv("SSR", false);
  const sent: string[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    sent.push(JSON.stringify({ operation, input }));
    return {
      ok: false,
      error: { code: "INTERNAL_SERVER_ERROR", message: "Not under test" },
    };
  });
  try {
    await entityListLoader(
      "product",
      productListReadProjection,
    )({
      context: { queryClient: await metadataQueryClient() },
      deps: {},
      abortController: new AbortController(),
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
  } catch {
    // SILENT: the server path rejects with the stubbed error above.
  } finally {
    restore();
  }
  expect(sent).toEqual(
    EARLY_LIST_READS["/products"].map((read) => JSON.stringify(read)),
  );
});

it("sends exactly the read the Purchases loader sends", async () => {
  const sent: string[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    sent.push(JSON.stringify({ operation, input }));
    return {
      ok: false,
      error: { code: "INTERNAL_SERVER_ERROR", message: "Not under test" },
    };
  });
  try {
    await entityListLoader("purchase")({
      context: { queryClient: await metadataQueryClient() },
      deps: {},
      abortController: new AbortController(),
    });
    await vi.waitFor(() => expect(sent).not.toHaveLength(0));
  } catch {
    // SILENT: the server path rejects with the stubbed error above.
  } finally {
    restore();
  }
  expect(sent).toEqual(
    EARLY_LIST_READS["/purchases"].map((read) => JSON.stringify(read)),
  );
});

it("answers one identical read, and never one that must be fresh", async () => {
  const rows = new Response("rows");
  const resent = new Response("resent");
  const start = (response: Promise<Response>) =>
    vi.stubGlobal("window", {
      __cubbyEarlyReads: [
        {
          url: "/read",
          body: "{}",
          at: performance.now(),
          response,
        },
      ],
    });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => resent),
  );

  start(Promise.resolve(rows));
  expect(claimEarlyRead("/read", { body: '{"other":1}' })).toBeUndefined();
  expect(await claimEarlyRead("/read", { body: "{}" })).toBe(rows);
  expect(claimEarlyRead("/read", { body: "{}" })).toBeUndefined();

  start(Promise.resolve(rows));
  expect(
    claimEarlyRead("/read", {
      body: "{}",
      headers: { [STRONG_READ_HEADER]: "strong" },
    }),
  ).toBeUndefined();

  start(Promise.resolve(new Response("", { status: 503 })));
  expect(await claimEarlyRead("/read", { body: "{}" })).toBe(resent);
});
