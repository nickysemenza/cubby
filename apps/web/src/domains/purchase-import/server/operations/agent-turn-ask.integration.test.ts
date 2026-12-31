import type {
  R2Bucket,
  R2Object,
  R2ObjectBody,
  R2PutOptions,
} from "@cloudflare/workers-types";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { PURCHASE_AGENT_TURN_FEATURE } from "~/domains/run/server/repo/run-work-retirement";
import { createDatabase } from "~/server/db/database-runtime";
import { getDb } from "~/server/db/helpers/core";
import { answer } from "~/server/db/schema";

import {
  agentTurnCacheKey,
  agentTurnInputHash,
  runAgentTurn,
} from "./agent-turn-ask";

function createMemoryR2Bucket() {
  const objects = new Map<
    string,
    { bytes: Uint8Array; options?: R2PutOptions }
  >();
  const bucket = fromPartial<R2Bucket>({
    async put(
      key: string,
      value:
        | ReadableStream
        | ArrayBuffer
        | ArrayBufferView
        | string
        | Blob
        | null,
      options?: R2PutOptions,
    ) {
      let bytes: Uint8Array;
      if (value === null) {
        bytes = new Uint8Array(0);
      } else if (typeof value === "string") {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value.slice(0));
      } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(
          value.buffer.slice(
            value.byteOffset,
            value.byteOffset + value.byteLength,
          ),
        );
      } else if (value instanceof Blob) {
        bytes = new Uint8Array(await value.arrayBuffer());
      } else {
        bytes = new Uint8Array(await new Response(value).arrayBuffer());
      }
      objects.set(key, { bytes, options });
      return fromPartial<R2Object>({ key, size: bytes.byteLength });
    },
    async get(key: string) {
      const entry = objects.get(key);
      if (!entry) return null;
      return fromPartial<R2ObjectBody>({
        key,
        size: entry.bytes.byteLength,
        arrayBuffer: async () => entry.bytes.slice().buffer,
      });
    },
  });
  return { bucket, objects };
}

describe("runAgentTurn R2 replay cache (integration)", () => {
  const ctx = withTestDb();

  it("reads legacy Neon Answer rows on R2 miss and writes new turns only to R2", async () => {
    const runId = crypto.randomUUID();
    const generation = "gen-rollout";
    const legacyRequest = { body: "legacy turn payload" };
    const freshRequest = { body: "fresh r2 turn payload" };

    // 1. Seed a legacy Neon Answer row via the pre-R2 fallback (`bucket: null`).
    const legacySend = vi.fn(
      async () =>
        new Response("legacy neon response", {
          status: 200,
          headers: { "x-origin": "neon" },
        }),
    );
    const seeded = await runAgentTurn(
      ctx.db,
      { runId, generation, request: legacyRequest },
      legacySend,
      async () => {},
      { bucket: null },
    );
    expect(await seeded.text()).toBe("legacy neon response");
    expect(legacySend).toHaveBeenCalledTimes(1);

    const rowsAfterSeed = await getDb(ctx.db)
      .select({ inputHash: answer.inputHash })
      .from(answer)
      .where(eq(answer.feature, PURCHASE_AGENT_TURN_FEATURE));
    expect(rowsAfterSeed).toHaveLength(1);
    const expectedLegacyHash = await agentTurnInputHash({
      runId,
      generation,
      request: legacyRequest,
    });
    expect(rowsAfterSeed[0]?.inputHash).toBe(expectedLegacyHash);

    // 2. With an empty R2 bucket, the legacy request replays from Neon with zero send() calls.
    const { bucket, objects } = createMemoryR2Bucket();
    const replayLegacy = await runAgentTurn(
      ctx.db,
      { runId, generation, request: legacyRequest },
      legacySend,
      async () => {
        throw new Error("Legacy replay must not run fence");
      },
      { bucket },
    );
    expect(replayLegacy.status).toBe(200);
    expect(replayLegacy.headers.get("x-origin")).toBe("neon");
    expect(await replayLegacy.text()).toBe("legacy neon response");
    expect(legacySend).toHaveBeenCalledTimes(1);
    expect(objects.size).toBe(0);

    // 3. A brand-new turn writes gzipped JSON to R2 and inserts ZERO new rows into Neon Answer.
    const freshSend = vi.fn(
      async () =>
        new Response("fresh r2 response", {
          status: 200,
          headers: { "x-origin": "r2" },
        }),
    );
    const freshFirst = await runAgentTurn(
      ctx.db,
      { runId, generation, request: freshRequest },
      freshSend,
      async () => {},
      { bucket },
    );
    expect(await freshFirst.text()).toBe("fresh r2 response");
    expect(freshSend).toHaveBeenCalledTimes(1);

    const expectedFreshHash = await agentTurnInputHash({
      runId,
      generation,
      request: freshRequest,
    });
    const expectedFreshKey = agentTurnCacheKey(runId, expectedFreshHash);
    expect(objects.has(expectedFreshKey)).toBe(true);

    const rowsAfterR2Write = await getDb(ctx.db)
      .select({ inputHash: answer.inputHash })
      .from(answer)
      .where(eq(answer.feature, PURCHASE_AGENT_TURN_FEATURE));
    // Still only the single pre-existing legacy row; zero new Neon writes.
    expect(rowsAfterR2Write).toHaveLength(1);

    // 4. Replaying the fresh turn hits R2 with zero Postgres queries and zero send() calls.
    const throwingDb = createDatabase(() => {
      throw new Error("R2 cache hit must not query Postgres");
    });
    const freshSecond = await runAgentTurn(
      throwingDb,
      { runId, generation, request: freshRequest },
      freshSend,
      async () => {
        throw new Error("R2 hit must not run fence");
      },
      { bucket },
    );
    expect(freshSecond.status).toBe(200);
    expect(freshSecond.headers.get("x-origin")).toBe("r2");
    expect(await freshSecond.text()).toBe("fresh r2 response");
    expect(freshSend).toHaveBeenCalledTimes(1);
  });
});
