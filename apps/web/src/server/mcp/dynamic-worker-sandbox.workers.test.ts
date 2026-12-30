/**
 * Security-boundary and deterministic-replay checks for the Dynamic Worker
 * Code Mode sandbox running against a real `env.LOADER` binding in workerd.
 */
import type {
  WorkerLoader,
  WorkerLoaderWorkerCode,
} from "@cloudflare/workers-types";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";

import { createDynamicWorkerCodemodeSandbox } from "./dynamic-worker-sandbox";

describe("DynamicWorkerCodemodeSandbox", () => {
  it("runs scripts in a fresh network-isolated isolate with narrowed tool and global bridges", async () => {
    const received: unknown[] = [];
    const loadedConfigs: WorkerLoaderWorkerCode[] = [];
    const observedLoader: WorkerLoader = {
      get: (name, getCode) => env.LOADER.get(name, getCode),
      load: (code) => {
        loadedConfigs.push(code);
        return env.LOADER.load(code);
      },
    };
    const sandbox = createDynamicWorkerCodemodeSandbox({
      loader: observedLoader,
      cpuMs: 1_500,
      subRequests: 64,
      tools: [
        {
          name: "mcp__cubby__entity_read",
          description: "Read synthetic catalog records",
          execute: async (args) => {
            received.push(args);
            return { results: [{ name: "Synthetic mug", exact: true }] };
          },
        },
      ],
      globals: [
        {
          name: "describeTool",
          spread: true,
          execute: (args) => `signature:${JSON.stringify(args)}`,
        },
      ],
      timeoutMs: 10_000,
    });

    const result = await sandbox.execute(
      `
      const leaked = [
        ["fetch", typeof fetch],
        ["WebSocket", typeof WebSocket],
        ["caches", typeof caches],
        ["setTimeout", typeof setTimeout],
        ["process", typeof process],
        ["require", typeof require],
        ["WeakRef", typeof WeakRef],
      ].filter(([, kind]) => kind !== "undefined");
      if (leaked.length > 0 || "mcp__cubby__purchase_import" in tools) {
        throw new Error("Unexpected sandbox authority: " + JSON.stringify(leaked));
      }
      const desc = await describeTool("mcp__cubby__entity_read");
      const responses = await Promise.all([
        tools.mcp__cubby__entity_read({ action: "resolve", names: ["Mug"] }),
        tools.mcp__cubby__entity_read({ action: "resolve", names: ["Bowl"] }),
      ]);
      store("lastCount", responses.length);
      text({ desc, count: load("lastCount"), responses });
      return { ok: true };
      `,
    );

    expect(loadedConfigs).toHaveLength(1);
    expect(loadedConfigs[0]).toMatchObject({
      compatibilityFlags: [],
      env: {},
      globalOutbound: null,
      limits: { cpuMs: 1_500, subRequests: 64 },
      mainModule: "runner.js",
    });
    expect(result.ok ? "ok" : result.error).toBe("ok");
    if (!result.ok) return;
    expect(result.value).toEqual({ ok: true });
    expect(result.calls).toHaveLength(2);
    expect(result.calls.every((call) => call.status === "ok")).toBe(true);
    expect(received).toEqual([
      { action: "resolve", names: ["Mug"] },
      { action: "resolve", names: ["Bowl"] },
    ]);
    expect(result.storeWrites).toEqual({ set: { lastCount: 2 }, delete: [] });
    expect(result.output).toHaveLength(1);
    const first = result.output[0];
    expect(first?.type).toBe("text");
    if (first?.type !== "text") return;
    expect(JSON.parse(first.text)).toMatchObject({
      desc: 'signature:["mcp__cubby__entity_read"]',
      count: 2,
    });
  });

  it("isolates state across runs and blocks host calls when the fence rejects", async () => {
    let fenced = false;
    const received: unknown[] = [];
    const sandbox = createDynamicWorkerCodemodeSandbox({
      loader: env.LOADER,
      tools: [
        {
          name: "mcp__cubby__entity_read",
          execute: (args) => {
            received.push(args);
            return { ok: true };
          },
        },
      ],
      fence: () => {
        if (fenced) throw new Error("Coordinator lost Pass claim");
      },
      timeoutMs: 10_000,
    });

    const first = await sandbox.execute(`
      globalThis.__leaked = "secret-from-first-run";
      text(globalThis.__leaked);
      return await tools.mcp__cubby__entity_read({ step: 1 });
    `);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.output).toEqual([
      { type: "text", text: "secret-from-first-run" },
    ]);

    const second = await sandbox.execute(`
      text(typeof globalThis.__leaked);
      return await tools.mcp__cubby__entity_read({ step: 2 });
    `);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.output).toEqual([{ type: "text", text: "undefined" }]);

    fenced = true;
    const blocked = await sandbox.execute(
      `return await tools.mcp__cubby__entity_read({ step: 3 });`,
    );
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.error.kind).toBe("aborted");
    expect(blocked.error.message).toContain("Coordinator lost Pass claim");
    expect(received).toEqual([{ step: 1 }, { step: 2 }]);
  });

  it("supports pi-durable deterministic start/deliver/idle protocol with virtual clock and seed", async () => {
    const sandbox = createDynamicWorkerCodemodeSandbox({
      loader: env.LOADER,
      timeoutMs: 10_000,
    });

    const executeDeterministic = async () => {
      const fingerprints: string[] = [];
      const idles: Array<{ seq: number; issued: number }> = [];
      const calls: Array<{ id: number; name: string; args: unknown }> = [];
      let seq = 0;

      const run = sandbox.start(
        `
        const t0 = Date.now();
        class SampleDate extends Date {
          milliseconds() { return this.getTime(); }
        }
        const implicit = new SampleDate();
        const explicit = new SampleDate(123);
        const dates = [implicit, explicit].map((date) => [
          date instanceof SampleDate, date.milliseconds(),
        ]);
        const r0 = Math.random();
        const first = await tools.mcp__cubby__entity_read({ query: "mug" });
        const t1 = Date.now();
        const r1 = Math.random();
        text({ t0, t1, r0, r1, first, dates });
        return "done";
        `,
        {
          startedAt: 1_767_225_600_000,
          seed: 42,
          tools: [
            {
              name: "mcp__cubby__entity_read",
              jsName: "mcp__cubby__entity_read",
              description: "Synthetic read",
            },
          ],
          globals: [],
          onStarted: (fingerprint) => {
            fingerprints.push(fingerprint);
          },
          onCall: (call) => {
            calls.push({ id: call.id, name: call.name, args: call.args });
            seq += 1;
            run.deliver(seq, 1_767_225_600_500, call.id, {
              ok: true,
              value: { found: true },
            });
          },
          onIdle: (idleSeq, issued) => {
            idles.push({ seq: idleSeq, issued });
          },
        },
      );

      const result = await run.result;
      return { result, fingerprints, idles, calls };
    };

    const runA = await executeDeterministic();
    const runB = await executeDeterministic();

    expect(runA.result.ok).toBe(true);
    expect(runB.result.ok).toBe(true);
    if (!runA.result.ok || !runB.result.ok) return;
    expect(runA.fingerprints).toEqual(runB.fingerprints);
    expect(runA.fingerprints[0]).toContain("cf-dynamic-worker");
    expect(runA.calls).toEqual([
      { id: 1, name: "mcp__cubby__entity_read", args: { query: "mug" } },
    ]);
    expect(runA.idles).toEqual([{ seq: 0, issued: 1 }]);
    expect(runA.result.during).toEqual({ seq: 1, issued: 1 });
    expect(runA.result.output).toEqual(runB.result.output);
    const out = runA.result.output[0];
    expect(out?.type).toBe("text");
    if (out?.type !== "text") return;
    expect(JSON.parse(out.text)).toMatchObject({
      t0: 1_767_225_600_000,
      t1: 1_767_225_600_500,
      first: { found: true },
      dates: [
        [true, 1_767_225_600_000],
        [true, 123],
      ],
    });
  });

  it("reports script errors, syntax errors, stalled promises, and aborts cleanly", async () => {
    const sandbox = createDynamicWorkerCodemodeSandbox({
      loader: env.LOADER,
      tools: [
        {
          name: "mcp__cubby__entity_read",
          execute: async (_args, { signal }) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () =>
                reject(new Error("aborted")),
              );
            }),
        },
      ],
      timeoutMs: 10_000,
    });

    const thrown = await sandbox.execute(
      `throw new Error("Synthetic script failure");`,
    );
    expect(thrown).toMatchObject({
      ok: false,
      error: {
        kind: "script",
        message: expect.stringContaining("Synthetic script failure"),
      },
    });

    const syntax = await sandbox.execute(`const broken = ;`);
    expect(syntax).toMatchObject({
      ok: false,
      error: { kind: "script", name: "SyntaxError" },
    });

    const stalled = await sandbox.execute(`await new Promise(() => {});`);
    expect(stalled).toMatchObject({
      ok: false,
      error: {
        kind: "script",
        message: expect.stringContaining("can never settle"),
      },
    });

    const controller = new AbortController();
    const pending = sandbox.execute(
      `await tools.mcp__cubby__entity_read({ wait: true });`,
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(new Error("Synthetic cancel")), 50);
    const aborted = await pending;
    expect(aborted).toMatchObject({
      ok: false,
      error: {
        kind: "aborted",
        message: expect.stringContaining("Synthetic cancel"),
      },
    });
  });

  it("keeps a resource failure mentioning the script out of syntax diagnostics", async () => {
    const sandbox = createDynamicWorkerCodemodeSandbox({
      loader: {
        get: (name, getCode) => env.LOADER.get(name, getCode),
        load: () =>
          ({
            getEntrypoint: () => ({
              execute: async () => {
                throw new Error("Worker exceeded CPU limit in script.js");
              },
            }),
          }) as unknown as ReturnType<WorkerLoader["load"]>,
      },
      tools: [],
      timeoutMs: 10_000,
    });

    await expect(sandbox.execute("return 1")).resolves.toMatchObject({
      ok: false,
      error: { kind: "timeout" },
    });
  });
});
