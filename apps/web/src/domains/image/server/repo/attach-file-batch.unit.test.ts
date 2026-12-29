import { testShortcode } from "@cubby/schemas/testing";
import { afterAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { AppError, createAppError } from "~/server/errors/app-error";
import type { Principal } from "~/server/http/authenticate";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import {
  type AttachFileBatchContext,
  runAttachFileBatch,
} from "./attach-file-batch";

const attachFilesToEntities = vi.hoisted(() => vi.fn());
const boundTransaction = vi.hoisted(() => vi.fn());
const realBoundTransaction = vi.hoisted(() => ({
  fn: undefined as ((...args: unknown[]) => unknown) | undefined,
}));

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the batch imports storage directly; the spy records each attachment without R2.
vi.mock("~/domains/image/server/repo/image-storage", () => ({
  attachFilesToEntities,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- the stub transaction keeps the batch off a database while preserving other exports for shared-worker unit tests.
vi.mock("~/server/db/helpers/core", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/server/db/helpers/core")>();
  realBoundTransaction.fn = actual.boundTransaction as (
    ...args: unknown[]
  ) => unknown;
  return {
    ...actual,
    boundTransaction: (...args: unknown[]) => boundTransaction(...args),
  };
});

const product = testShortcode("product", "batch-target");
const otherProduct = testShortcode("product", "batch-other");
const purchase = testShortcode("purchase", "batch-money");
const upload = (seed: string) => testShortcode("image", seed);

const response = (imageId: string) => ({ imageId, reused: false });

function harness(headers?: Headers) {
  const principal = {
    context: { headers: new Headers(), db: { scope: "batch" } },
  } as unknown as Principal;
  let runs = 0;
  let refuseBeforeRun: Error | null = null;
  const context: AttachFileBatchContext = {
    principal,
    itemPrincipal: () => principal,
    resultDetail: "full",
    headers,
    runOperation: async <T>(
      run: (context: AuthenticatedOperationContext) => Promise<T>,
    ) => {
      if (refuseBeforeRun) throw refuseBeforeRun;
      runs += 1;
      return run({
        db: { scope: "operation" },
        actorContext: { userId: "synthetic-user" },
      } as unknown as AuthenticatedOperationContext);
    },
  };
  return {
    context,
    runs: () => runs,
    refuse: (error: Error) => {
      refuseBeforeRun = error;
    },
  };
}

describe("runAttachFileBatch", () => {
  beforeEach(() => {
    attachFilesToEntities.mockReset();
    boundTransaction.mockReset();
    boundTransaction.mockReturnValue(undefined);
  });

  afterAll(() => {
    boundTransaction.mockImplementation((...args) =>
      realBoundTransaction.fn?.(...args),
    );
  });

  it("runs every eligible file as one operation and keeps per-index outcomes", async () => {
    const refusal = createAppError(
      "IMAGE_PRECONDITION_FAILED",
      "count changed",
    );
    attachFilesToEntities.mockResolvedValue([
      { ok: true, response: response("IMG-AAAA") },
      { ok: false, error: refusal },
      { ok: false, error: new Error("socket closed") },
      { ok: false, error: new Error("rolled back"), unpublished: true },
    ]);
    const { context, runs } = harness();

    const outcomes = await runAttachFileBatch(
      [
        { entityId: product, uploadId: upload("first") },
        { entityId: product, uploadId: upload("second") },
        { entityId: otherProduct, url: "https://images.example/a.png" },
        { entityId: otherProduct, url: "https://images.example/b.png" },
      ],
      context,
    );

    expect(runs()).toBe(1);
    expect(attachFilesToEntities).toHaveBeenCalledTimes(1);
    expect(
      attachFilesToEntities.mock.calls[0]?.[1].map(
        (input: { entityKind: string }) => input.entityKind,
      ),
    ).toEqual(["product", "product", "product", "product"]);
    expect(outcomes?.[0]).toEqual({
      ok: true,
      produced: response("IMG-AAAA"),
    });
    expect(outcomes?.[1]).toEqual({ ok: false, error: refusal });
    // Storage failures surface as the handler's declared reason.
    expect(outcomes?.[2]).toMatchObject({
      ok: false,
      error: expect.objectContaining({ reason: "IMAGE_UPLOAD_FAILED" }),
    });
    expect(outcomes?.[2]).toEqual({
      ok: false,
      error: expect.any(AppError),
    });
    // Nothing committed for a rolled-back file: it reruns on its own.
    expect(outcomes?.[3]).toBeUndefined();
  });

  it("refuses duplicate singular slots before a batch with session receipts can publish either", async () => {
    const cookbook = testShortcode("cookbook", "batch-cover");
    const { context, runs } = harness(
      new Headers({ "idempotency-key": "session" }),
    );
    const outcomes = await runAttachFileBatch(
      [
        {
          entityId: cookbook,
          idempotencyKey: "first",
          url: "https://images.example/1.png",
        },
        { entityId: product, url: "https://images.example/2.png" },
        {
          entityId: cookbook,
          idempotencyKey: "second",
          url: "https://images.example/3.png",
        },
      ],
      context,
    );
    expect(outcomes?.map((outcome) => outcome?.ok)).toEqual([
      false,
      undefined,
      false,
    ]);
    expect(runs()).toBe(0);
    expect(attachFilesToEntities).not.toHaveBeenCalled();
  });

  it("leaves money targets and late count preconditions on the per-item path", async () => {
    attachFilesToEntities.mockImplementation(async (_db, inputs: unknown[]) =>
      inputs.map((_, position) => ({
        ok: true,
        response: response(`IMG-${position}`),
      })),
    );
    const { context } = harness();

    const outcomes = await runAttachFileBatch(
      [
        { entityId: product, url: "https://images.example/1.png" },
        {
          entityId: purchase,
          url: "https://images.example/2.png",
          documentKind: "receipt",
        },
        { entityId: otherProduct, url: "https://images.example/3.png" },
        {
          entityId: otherProduct,
          url: "https://images.example/4.png",
          expectedImageCount: 1,
        },
        { entityId: product, url: "https://images.example/5.png" },
      ],
      context,
    );

    expect(
      attachFilesToEntities.mock.calls[0]?.[1].map(
        (input: { url: string }) => input.url,
      ),
    ).toEqual(["https://images.example/1.png", "https://images.example/5.png"]);
    expect(outcomes?.map((outcome) => outcome?.ok)).toEqual([
      true,
      undefined,
      undefined,
      undefined,
      true,
    ]);
  });

  it("falls back whole when receipts, a bound transaction or a repeated upload need item order", async () => {
    const items = [
      { entityId: product, uploadId: upload("first") },
      { entityId: product, uploadId: upload("second") },
    ];
    const keyed = harness(new Headers({ "idempotency-key": "synthetic-key" }));
    expect(await runAttachFileBatch(items, keyed.context)).toBeNull();

    boundTransaction.mockReturnValueOnce({ transaction: true });
    expect(await runAttachFileBatch(items, harness().context)).toBeNull();

    expect(
      await runAttachFileBatch(
        [items[0], { entityId: otherProduct, uploadId: upload("first") }],
        harness().context,
      ),
    ).toBeNull();

    // One eligible file gains nothing from a shared write.
    expect(
      await runAttachFileBatch(
        [items[0], { entityId: purchase, uploadId: upload("money") }],
        harness().context,
      ),
    ).toBeNull();
    expect(attachFilesToEntities).not.toHaveBeenCalled();
  });

  it("falls back when the runner refuses before work, and never repeats started work", async () => {
    const items = [
      { entityId: product, url: "https://images.example/1.png" },
      { entityId: product, url: "https://images.example/2.png" },
      { entityId: purchase, url: "https://images.example/3.png" },
    ];
    const refused = harness();
    refused.refuse(new Error("write gate closed"));
    expect(await runAttachFileBatch(items, refused.context)).toBeNull();

    const failure = new Error("deadline exceeded");
    attachFilesToEntities.mockRejectedValue(failure);
    const outcomes = await runAttachFileBatch(items, harness().context);
    expect(outcomes).toEqual([
      { ok: false, error: failure },
      { ok: false, error: failure },
      undefined,
    ]);
  });
});
