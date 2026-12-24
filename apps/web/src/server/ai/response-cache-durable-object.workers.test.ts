import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { sleep } from "~/lib/retry";
import { setCfEnv } from "~/server/cf-env";

import { withAiResponseCache } from "./response-cache";

describe("AI response cache Durable Object", () => {
  it("shares one model result through the Worker cache client", async () => {
    setCfEnv(env);
    try {
      const keyInput = {
        feature: "test",
        model: "test-model",
        promptVersion: "1",
        input: {
          state: crypto.randomUUID(),
          questions: {
            selection: {
              type: "choice" as const,
              instructions: "Choose one.",
              criteria: { c0: "one" },
            },
          },
        },
      };
      let calls = 0;
      const args = {
        enabled: true,
        keyInput,
        validate: z.object({ choice: z.string() }).parse,
        compute: async () => {
          calls += 1;
          await sleep(20);
          return { choice: "one" };
        },
      };
      const answers = await Promise.all([
        withAiResponseCache(args),
        withAiResponseCache(args),
      ]);
      expect(answers).toEqual([{ choice: "one" }, { choice: "one" }]);
      expect(calls).toBe(1);
    } finally {
      setCfEnv(undefined);
    }
  });

  // Batch reads retain the single-key hit/busy/miss and lease behavior.
  it("reads and claims multiple keys with a bounded additive RPC", async () => {
    const stub = env.AI_RESPONSE_CACHE.getByName(crypto.randomUUID());
    const hit = await stub.readOrClaim("hit", false);
    if (hit.kind !== "claimed") throw new Error("claim missing");
    await stub.publish("hit", hit.token, "cached");
    await stub.readOrClaim("busy", false);
    const requests = ["hit", "busy", "missing"].map((key) => ({
      key,
      force: false,
    }));
    const results = await stub.readOrClaimMany(requests);
    expect(results.slice(0, 2)).toEqual(
      await Promise.all(
        ["hit", "busy"].map((key) => stub.readOrClaim(key, false)),
      ),
    );
    expect(results[2]?.kind).toBe("claimed");
    const miss = results[2];
    if (miss?.kind !== "claimed") throw new Error("batch miss claim missing");
    expect(await stub.publish("missing", miss.token, "new")).toBe(true);
    expect(await stub.readOrClaim("missing", false)).toEqual({
      kind: "hit",
      value: "new",
    });
    expect(await stub.readOrClaimMany([])).toEqual([]);
    await runInDurableObject(stub, (instance) => {
      expect(() =>
        instance.readOrClaimMany(
          Array.from({ length: 129 }, (_, index) => ({
            key: `overflow-${index}`,
            force: false,
          })),
        ),
      ).toThrow("at most 128");
    });
    expect((await stub.readOrClaim("overflow-0", false)).kind).toBe("claimed");
  });

  it("coordinates claims across stubs and retains completed values after eviction", async () => {
    const name = crypto.randomUUID();
    const first = env.AI_RESPONSE_CACHE.getByName(name);
    const second = env.AI_RESPONSE_CACHE.getByName(name);
    const claim = await first.readOrClaim("key", false);
    expect(claim.kind).toBe("claimed");
    if (claim.kind !== "claimed") throw new Error("claim missing");
    expect(await second.readOrClaim("key", false)).toEqual({ kind: "busy" });
    expect(
      await first.publish(
        "key",
        claim.token,
        JSON.stringify({ choice: "one" }),
      ),
    ).toBe(true);
    expect(await second.readOrClaim("key", false)).toEqual({
      kind: "hit",
      value: JSON.stringify({ choice: "one" }),
    });
    // Reopen populated storage with the v0 ledger: v1 must name receipts without replaying DDL.
    await runInDurableObject(first, (_instance, state) => {
      state.storage.sql.exec(
        "ALTER TABLE __drizzle_migrations DROP COLUMN name",
      );
      state.storage.sql.exec(
        "ALTER TABLE __drizzle_migrations DROP COLUMN applied_at",
      );
      state.storage.sql.exec(
        "UPDATE __drizzle_migrations SET created_at = created_at + 123",
      );
    });
    await evictDurableObject(first);
    expect(await second.readOrClaim("key", false)).toMatchObject({
      kind: "hit",
    });
    const refresh = await second.readOrClaim("key", true);
    expect(refresh.kind).toBe("claimed");
    if (refresh.kind !== "claimed") throw new Error("refresh claim missing");
    expect(await first.publish("key", claim.token, "stale")).toBe(false);
    // An abandoned regeneration keeps the answer it would have replaced.
    await second.release("key", refresh.token);
    expect(await first.readOrClaim("key", false)).toEqual({
      kind: "hit",
      value: JSON.stringify({ choice: "one" }),
    });
  });

  // Regression: completed answers expired after 30 days and were paid for again.
  it("retains a completed value written with the retired expiry", async () => {
    const stub = env.AI_RESPONSE_CACHE.getByName(crypto.randomUUID());
    const claim = await stub.readOrClaim("key", false);
    if (claim.kind !== "claimed") throw new Error("claim missing");
    await stub.publish("key", claim.token, "retained");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE responses SET expires_at = 1 WHERE key = ?",
        "key",
      );
    });
    await evictDurableObject(stub);
    expect(await stub.readOrClaim("key", false)).toEqual({
      kind: "hit",
      value: "retained",
    });
  });

  // Regression: values above one SQLite row were released uncached.
  it("stores a value larger than one row and replaces it inline", async () => {
    const stub = env.AI_RESPONSE_CACHE.getByName(crypto.randomUUID());
    // A surrogate pair straddles the first chunk boundary.
    const large = `${"a".repeat(499_999)}😀${"b".repeat(700_000)}`;
    const claim = await stub.readOrClaim("key", false);
    if (claim.kind !== "claimed") throw new Error("claim missing");
    expect(await stub.publish("key", claim.token, large)).toBe(true);
    await evictDurableObject(stub);
    expect(await stub.readOrClaim("key", false)).toEqual({
      kind: "hit",
      value: large,
    });
    const refresh = await stub.readOrClaim("key", true);
    if (refresh.kind !== "claimed") throw new Error("refresh claim missing");
    await stub.publish("key", refresh.token, "small");
    expect(await stub.readOrClaim("key", false)).toEqual({
      kind: "hit",
      value: "small",
    });
  });

  it("reclaims an abandoned lease without accepting a late publisher", async () => {
    const stub = env.AI_RESPONSE_CACHE.getByName(crypto.randomUUID());
    const abandoned = await stub.readOrClaim("key", false);
    if (abandoned.kind !== "claimed") throw new Error("claim missing");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE responses SET lease_expires_at = 0 WHERE key = ?",
        "key",
      );
    });
    const replacement = await stub.readOrClaim("key", false);
    expect(replacement.kind).toBe("claimed");
    expect(await stub.publish("key", abandoned.token, "late")).toBe(false);
  });

  // Regression: cold wake must not full-table-scan expired claims, yet readOrClaim
  // must still cleanly take over an expired lease after eviction.
  it("skips cold-wake expired-claim scans while still reclaiming expired leases on readOrClaim", async () => {
    const stub = env.AI_RESPONSE_CACHE.getByName(crypto.randomUUID());
    const completed = await stub.readOrClaim("done", false);
    if (completed.kind !== "claimed") throw new Error("claim missing");
    await stub.publish("done", completed.token, "forever");

    const expiredA = await stub.readOrClaim("expired-a", false);
    const expiredB = await stub.readOrClaim("expired-b", false);
    if (expiredA.kind !== "claimed" || expiredB.kind !== "claimed")
      throw new Error("claims missing");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE responses SET lease_expires_at = 0 WHERE key IN (?, ?)",
        "expired-a",
        "expired-b",
      );
    });

    await evictDurableObject(stub);

    // Cold wake on an unrelated key must not scan/delete other expired claims.
    expect(await stub.readOrClaim("done", false)).toEqual({
      kind: "hit",
      value: "forever",
    });
    await runInDurableObject(stub, (_instance, state) => {
      const remaining = state.storage.sql
        .exec<{ key: string }>(
          "SELECT key FROM responses WHERE value IS NULL ORDER BY key",
        )
        .toArray()
        .map((row: { key: string }) => row.key);
      expect(remaining).toEqual(["expired-a", "expired-b"]);
    });

    // readOrClaim on an expired key cleanly takes over the lease and rejects late publishers.
    const reclaimed = await stub.readOrClaim("expired-a", false);
    expect(reclaimed.kind).toBe("claimed");
    if (reclaimed.kind !== "claimed") throw new Error("reclaim missing");
    expect(reclaimed.token).not.toBe(expiredA.token);
    expect(await stub.publish("expired-a", expiredA.token, "stale")).toBe(
      false,
    );
    expect(await stub.publish("expired-a", reclaimed.token, "fresh")).toBe(
      true,
    );
    expect(await stub.readOrClaim("expired-a", false)).toEqual({
      kind: "hit",
      value: "fresh",
    });
  });
});
