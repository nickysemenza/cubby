import {
  type ImageJobId,
  parseEntityId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { eq, isNotNull, isNull, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  claimImageProcessingJob,
  CLOUD_IMAGE_SLOTS,
  createImageProcessingJob,
} from "~/domains/image-processing/server/repo/image-processing";
import {
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
} from "~/domains/image-processing/server/repo/processor-policy";
import { createUploadedImageRecord } from "~/domains/image/server/repo/image";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { IMAGE_DESCRIPTION_FEATURE } from "~/server/ai/policy/features";
import { db as invocationDb, withInvocationDb } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { image, imageProcessingJob, run } from "~/server/db/schema";
import { WorkDeferredError } from "~/server/errors/work-errors";

import { CLOUD_DRAIN_LANES, dispatchDueCloudImageJobs } from "./dispatch";

type Describe = NonNullable<
  Parameters<typeof dispatchDueCloudImageJobs>[1]["describe"]
>;

// Overlapping drains must share the global slots without repeating a paid call,
// and must stop waking each other once nothing is claimable.
describe("cloud image drain", () => {
  const ctx = withTestDb();
  const hash = "c".repeat(64);

  async function queue(
    count: number,
    options: {
      runId?: RunId;
      kind?: "describe_image" | "identify_image";
      dueMinutesAgo?: number;
    } = {},
  ) {
    const kind = options.kind ?? "describe_image";
    const ids: ImageJobId[] = [];
    for (let index = 0; index < count; index++) {
      const row = await createUploadedImageRecord(ctx.db, {
        key: `tests/${crypto.randomUUID()}.jpg`,
        filename: "synthetic.jpg",
        contentType: "image/jpeg",
        size: 512,
      });
      await getDb(ctx.db)
        .update(image)
        .set({ sha256: hash })
        .where(eq(image.id, row.id));
      const id = await createImageProcessingJob(ctx.db, {
        imageId: parseEntityId("image", row.id),
        kind,
        sourceContentHash: hash,
        processorRevision:
          kind === "describe_image"
            ? IMAGE_DESCRIPTION_PROCESSOR_REVISION
            : IMAGE_IDENTIFICATION_PROCESSOR_REVISION,
        runId: options.runId ?? null,
      });
      if (!id) throw new Error("Expected job");
      await getDb(ctx.db)
        .update(imageProcessingJob)
        .set({
          runAt: new Date(Date.now() - (options.dueMinutesAgo ?? 1) * 60_000),
        })
        .where(eq(imageProcessingJob.id, id));
      ids.push(id);
    }
    return ids;
  }

  function provider(work: (imageId: string) => Promise<void>) {
    const calls: string[] = [];
    let active = 0;
    const seen = { calls, peak: 0 };
    const describeImage: Describe = async (_db, input) => {
      calls.push(input.imageId);
      active += 1;
      seen.peak = Math.max(seen.peak, active);
      try {
        await work(input.imageId);
      } finally {
        active -= 1;
      }
      return {
        result: {
          description: "Synthetic object",
          cutoutEligibility: "ineligible",
          claims: [],
        },
        cached: false,
        fingerprint: crypto.randomUUID(),
        model: IMAGE_DESCRIPTION_FEATURE.model,
      };
    };
    return { seen, describeImage };
  }
  const settle = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** Production's two-socket background pool, one per drain. */
  const drain = (
    describeImage: Describe,
    wake: (delaySeconds: number) => void = () => {},
  ) =>
    withInvocationDb(ctx.databaseUrl, () =>
      dispatchDueCloudImageJobs(invocationDb, {
        describe: describeImage,
        wake: async (delaySeconds) => wake(delaySeconds),
      }),
    );
  /** Deliver immediate wakes as separate invocations until none are left. */
  async function deliver(describeImage: Describe) {
    const active = new Set<Promise<unknown>>();
    let queued = 1;
    let delivered = 0;
    while (queued > 0 || active.size > 0) {
      for (; queued > 0; queued--) {
        delivered += 1;
        const running = drain(describeImage, (delaySeconds) => {
          if (delaySeconds === 0) queued += 1;
        }).finally(() => active.delete(running));
        active.add(running);
      }
      await Promise.race([...active, settle(10)]);
    }
    return delivered;
  }
  const states = async () =>
    (
      await getDb(ctx.db)
        .select({ state: imageProcessingJob.state })
        .from(imageProcessingJob)
    ).map((row) => row.state);

  it("grows from one wake to every slot, runs each job once, then goes quiet", async () => {
    await queue(40);
    const { seen, describeImage } = provider(() => settle(150));
    const immediate = await deliver(describeImage);

    expect(seen.peak).toBe(CLOUD_IMAGE_SLOTS);
    expect(seen.calls).toHaveLength(40);
    expect(new Set(seen.calls).size).toBe(40);
    expect((await states()).every((state) => state === "ready")).toBe(true);
    expect(immediate).toBeLessThanOrEqual(4);
  });

  it("holds the slot cap and wakes nothing for wakes that arrive saturated", async () => {
    await queue(24);
    const { seen, describeImage } = provider(() => settle(300));
    const wakes: number[] = [];
    await Promise.all(Array.from({ length: 6 }, () => drain(describeImage)));
    expect(seen.peak).toBeLessThanOrEqual(CLOUD_IMAGE_SLOTS);
    expect(new Set(seen.calls).size).toBe(seen.calls.length);

    await queue(CLOUD_IMAGE_SLOTS + 1);
    for (let index = 0; index < CLOUD_IMAGE_SLOTS; index++)
      await claimImageProcessingJob(ctx.db, {
        kinds: ["describe_image"],
        leaseMs: 60_000,
        cloudOrder: "oldest",
      });
    const before = seen.calls.length;
    expect(await drain(describeImage, (delay) => wakes.push(delay))).toBe(0);
    expect(seen.calls).toHaveLength(before);
    expect(wakes).toEqual([]);
  });

  it("settles work whose source changed and stays idle", async () => {
    const [stale] = await queue(1);
    await getDb(ctx.db)
      .update(image)
      .set({ sha256: "d".repeat(64) });
    const { seen, describeImage } = provider(async () => {});
    const wakes: number[] = [];
    expect(await drain(describeImage, (delay) => wakes.push(delay))).toBe(0);
    expect(stale).toBeDefined();
    expect(await states()).toEqual(["skipped"]);
    expect(seen.calls).toEqual([]);
    expect(wakes).toEqual([]);
  });

  it("backs off with one delayed wake while the provider stays paused", async () => {
    await queue(12);
    const { seen, describeImage } = provider(async () => {
      throw new WorkDeferredError(
        "Synthetic pause",
        new Date(),
        "provider_capacity",
      );
    });
    const wakes: number[] = [];
    await drain(describeImage, (delay) => wakes.push(delay));
    expect(seen.calls).toHaveLength(CLOUD_DRAIN_LANES * 2);
    // A second recheck is possible only if the drain crosses a minute mark.
    expect([1, 2]).toContain(wakes.length);
    expect(Math.min(...wakes)).toBeGreaterThanOrEqual(95);
  });

  it("takes no lease when the recovery wake cannot be queued", async () => {
    await queue(3);
    const { seen, describeImage } = provider(async () => {});
    await expect(
      drain(describeImage, () => {
        throw new Error("Queue unavailable");
      }),
    ).rejects.toThrow("Queue unavailable");
    expect(seen.calls).toHaveLength(0);
    expect(await drain(describeImage)).toBe(3);
  });

  it("leaves a wake that outlasts its leases when a drain dies before any answer", async () => {
    await queue(6);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dead = provider(() => gate);
    const wakes: number[] = [];
    const dying = drain(dead.describeImage, (delay) => wakes.push(delay));
    await expect
      .poll(() => dead.seen.calls.length, { timeout: 5_000 })
      .toBe(CLOUD_DRAIN_LANES);
    expect(wakes.length).toBeGreaterThan(0);
    expect(Math.min(...wakes)).toBeGreaterThanOrEqual(95);

    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ leaseUntil: sql`clock_timestamp() - interval '1 second'` })
      .where(isNotNull(imageProcessingJob.leaseUntil));
    const { seen, describeImage } = provider(async () => {});
    expect(await drain(describeImage)).toBe(6);
    expect(new Set(seen.calls).size).toBe(6);
    expect((await states()).every((state) => state === "ready")).toBe(true);
    release();
    await dying;
    expect((await states()).every((state) => state === "ready")).toBe(true);
  });

  it("gives an active Run about three claims in four without starving older work", async () => {
    const active = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      trigger: "manual",
    });
    await queue(12, { dueMinutesAgo: 60 });
    await queue(12, { runId: active, dueMinutesAgo: 1 });
    const older = new Set(
      (
        await getDb(ctx.db)
          .select({ imageId: imageProcessingJob.imageId })
          .from(imageProcessingJob)
          .where(isNull(imageProcessingJob.runId))
      ).map((row) => String(row.imageId)),
    );
    const { seen, describeImage } = provider(() => settle(20));
    await drain(describeImage);
    // Three of twelve claims; the lanes may reorder one at the edge.
    const early = seen.calls.slice(0, 12).filter((id) => older.has(id)).length;
    expect(early).toBeGreaterThanOrEqual(2);
    expect(early).toBeLessThanOrEqual(4);
    expect(seen.calls).toHaveLength(24);
  });

  it("isolates a failing job and wakes when its retry is due", async () => {
    await queue(9);
    let failed = false;
    const { seen, describeImage } = provider(async () => {
      if (failed) return;
      failed = true;
      throw new Error("Synthetic provider outage");
    });
    const wakes: number[] = [];
    expect(await drain(describeImage, (delay) => wakes.push(delay))).toBe(9);
    expect((await states()).toSorted()).toEqual([
      "pending",
      ...Array.from({ length: 8 }, () => "ready"),
    ]);
    const retry = wakes.at(-1)!;
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(60);

    await getDb(ctx.db)
      .update(imageProcessingJob)
      .set({ runAt: sql`clock_timestamp()` })
      .where(eq(imageProcessingJob.state, "pending"));
    expect(await drain(describeImage)).toBe(1);
    expect(seen.calls).toHaveLength(10);
    expect((await states()).every((state) => state === "ready")).toBe(true);
  });

  it("leads with an active Run's descriptions and serves the oldest work on its own claims", async () => {
    const newRun = () =>
      ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
        trigger: "manual",
      });
    const active = await newRun();
    const cancelled = await newRun();
    await getDb(ctx.db)
      .update(run)
      .set({ status: "cancelled" })
      .where(eq(run.id, cancelled));
    const abandoned = await queue(3, { runId: cancelled, dueMinutesAgo: 90 });
    const optional = await queue(3, {
      runId: active,
      kind: "identify_image",
      dueMinutesAgo: 60,
    });
    const blocking = await queue(2, { runId: active, dueMinutesAgo: 1 });
    const next = async (cloudOrder: "run_first" | "oldest") =>
      (
        await claimImageProcessingJob(ctx.db, {
          kinds: ["identify_image", "describe_image"],
          leaseMs: 60_000,
          cloudOrder,
        })
      )?.id;
    expect(await next("oldest")).toBe(abandoned[0]);
    expect([
      await next("run_first"),
      await next("run_first"),
      await next("run_first"),
    ]).toEqual([...blocking, optional[0]]);
  });
});
