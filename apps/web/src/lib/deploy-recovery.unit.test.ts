import { spawnSync } from "node:child_process";

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import {
  createStaleAssetRecovery,
  isReportableAssetFailure,
  isStaleAssetError,
  STALE_ASSET_RECOVERY_DELAY_MS,
  STALE_ASSET_RELOAD_COOLDOWN_MS,
  type StaleAssetRecoveryRuntime,
} from "./deploy-recovery";

const STALE_CHUNK = new TypeError(
  "Failed to fetch dynamically imported module: https://cubby.test/assets/route-abc123.js",
);

function namedError(name: string, message: string) {
  const error = new Error(message);
  error.name = name;
  return error;
}

function createStorage(initial?: string) {
  let value = initial ?? null;
  return {
    getItem: vi.fn(() => value),
    setItem: vi.fn((_key: string, next: string) => {
      value = next;
    }),
    removeItem: vi.fn(() => {
      value = null;
    }),
    value: () => value,
  };
}

function createAttempt({
  online = true,
  now = 100_000,
  release = "cubby@aaa111",
  storage = createStorage(),
}: {
  online?: boolean;
  now?: number;
  release?: string;
  storage?: ReturnType<typeof createStorage>;
} = {}) {
  const reload = vi.fn();
  const runtime: StaleAssetRecoveryRuntime = {
    release,
    isOnline: () => online,
    storage,
    reload,
    now: () => now,
    schedule: (callback, delay) => Number(setTimeout(callback, delay)),
    cancel: (handle) => clearTimeout(handle),
  };
  return {
    recovery: createStaleAssetRecovery(runtime),
    reload,
    storage,
  };
}

describe("stale asset classification", () => {
  it.each([
    ["Chromium chunk", STALE_CHUNK],
    [
      "Firefox chunk",
      new TypeError("error loading dynamically imported module"),
    ],
    ["Safari chunk", new TypeError("Importing a module script failed.")],
    [
      "HTML fallback chunk",
      new TypeError(
        'Failed to load module script: Expected a JavaScript-or-Wasm module script but the server responded with a MIME type of "text/html".',
      ),
    ],
    [
      "Safari HTML fallback chunk",
      new TypeError("'text/html' is not a valid JavaScript MIME type."),
    ],
    [
      "CSS preload",
      new Error("Unable to preload CSS for /assets/route-abc123.css"),
    ],
    ["webpack-style chunk", namedError("ChunkLoadError", "Loading chunk 7")],
    [
      "V8 WASM HTML fallback",
      namedError(
        "CompileError",
        "WebAssembly.instantiate(): expected magic word 00 61 73 6d, found 3c 21 44 4f @+0",
      ),
    ],
    [
      "SpiderMonkey WASM HTML fallback",
      namedError(
        "CompileError",
        "wasm validation error: at offset 4: failed to match magic number",
      ),
    ],
    [
      "JavaScriptCore WASM HTML fallback",
      namedError(
        "CompileError",
        "WebAssembly.Module doesn't parse at byte 0: module doesn't start with '\\0asm'",
      ),
    ],
  ])("recognizes a %s failure", (_label, error) => {
    expect(isStaleAssetError(error)).toBe(true);
  });

  it.each([
    ["a module evaluation bug", new TypeError("x is not a function")],
    [
      "an invalid WASM body",
      namedError(
        "CompileError",
        "WebAssembly.instantiate(): Compiling function #3 failed",
      ),
    ],
    ["a non-error value", "Failed to fetch dynamically imported module"],
    ["nothing", undefined],
  ])("leaves %s reportable", (_label, error) => {
    expect(isStaleAssetError(error)).toBe(false);
    const attempt = createAttempt();
    const decision = attempt.recovery.recover(error);
    expect(decision).toBe("not_stale_asset");
    expect(isReportableAssetFailure(decision)).toBe(true);
    expect(attempt.storage.setItem).not.toHaveBeenCalled();
  });
});

describe("stale asset deployment recovery", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("defers the first online failure and reloads exactly once", () => {
    const attempt = createAttempt();

    const decision = attempt.recovery.recover(STALE_CHUNK);
    expect(decision).toBe("scheduled");
    expect(isReportableAssetFailure(decision)).toBe(false);

    vi.advanceTimersByTime(STALE_ASSET_RECOVERY_DELAY_MS - 1);
    expect(attempt.reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(attempt.reload).toHaveBeenCalledOnce();
    vi.runOnlyPendingTimers();
    expect(attempt.reload).toHaveBeenCalledOnce();
  });

  it("coalesces repeated failures while recovery is pending", () => {
    const attempt = createAttempt();

    expect(attempt.recovery.recover(STALE_CHUNK)).toBe("scheduled");
    expect(attempt.recovery.recover(STALE_CHUNK)).toBe("pending");

    expect(attempt.storage.setItem).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(STALE_ASSET_RECOVERY_DELAY_MS);
    expect(attempt.reload).toHaveBeenCalledOnce();
  });

  it("does not reload while offline and does not report the failure", () => {
    const attempt = createAttempt({ online: false });

    const decision = attempt.recovery.recover(STALE_CHUNK);
    expect(decision).toBe("offline");
    expect(isReportableAssetFailure(decision)).toBe(false);
    vi.runOnlyPendingTimers();
    expect(attempt.reload).not.toHaveBeenCalled();
  });

  it.each(["beforeunload", "pagehide"])(
    "cancels pending recovery when %s starts the document leaving",
    () => {
      const attempt = createAttempt();
      attempt.recovery.recover(STALE_CHUNK);

      attempt.recovery.handleDocumentLeaving();
      expect(attempt.recovery.recover(STALE_CHUNK)).toBe("leaving");
      vi.advanceTimersByTime(STALE_ASSET_RECOVERY_DELAY_MS);

      expect(attempt.reload).not.toHaveBeenCalled();
      expect(attempt.storage.removeItem).toHaveBeenCalledWith(
        "cubby:stale-asset-reload",
      );
      expect(attempt.storage.value()).toBeNull();
    },
  );

  it("reloads at most once per release, however much time passes", () => {
    const storage = createStorage();
    const first = createAttempt({ storage, now: 100_000 });
    first.recovery.recover(STALE_CHUNK);
    vi.advanceTimersByTime(STALE_ASSET_RECOVERY_DELAY_MS);
    expect(first.reload).toHaveBeenCalledOnce();

    // The reload landed on the same release: the asset is genuinely missing.
    const sameRelease = createAttempt({
      storage,
      now: 100_000 + 10 * STALE_ASSET_RELOAD_COOLDOWN_MS,
    });
    const decision = sameRelease.recovery.recover(STALE_CHUNK);
    expect(decision).toBe("already_reloaded");
    expect(isReportableAssetFailure(decision)).toBe(true);
    vi.runOnlyPendingTimers();
    expect(sameRelease.reload).not.toHaveBeenCalled();
  });

  it("recovers again after a later deploy", () => {
    const storage = createStorage();
    const first = createAttempt({ storage, release: "cubby@aaa111" });
    first.recovery.recover(STALE_CHUNK);
    vi.advanceTimersByTime(STALE_ASSET_RECOVERY_DELAY_MS);

    const nextDeploy = createAttempt({
      storage,
      release: "cubby@bbb222",
      now: 100_001,
    });
    expect(nextDeploy.recovery.recover(STALE_CHUNK)).toBe("scheduled");
    vi.advanceTimersByTime(STALE_ASSET_RECOVERY_DELAY_MS);
    expect(nextDeploy.reload).toHaveBeenCalledOnce();
  });

  it("falls back to a cooldown when the release is unknown", () => {
    const storage = createStorage();
    const first = createAttempt({ storage, release: "cubby@unknown" });
    first.recovery.recover(STALE_CHUNK);
    vi.advanceTimersByTime(STALE_ASSET_RECOVERY_DELAY_MS);

    const withinCooldown = createAttempt({
      storage,
      release: "cubby@unknown",
      now: 100_000 + STALE_ASSET_RELOAD_COOLDOWN_MS - 1,
    });
    expect(withinCooldown.recovery.recover(STALE_CHUNK)).toBe(
      "already_reloaded",
    );

    const afterCooldown = createAttempt({
      storage,
      release: "cubby@unknown",
      now: 100_000 + STALE_ASSET_RELOAD_COOLDOWN_MS,
    });
    expect(afterCooldown.recovery.recover(STALE_CHUNK)).toBe("scheduled");
  });

  it("ignores an unreadable marker instead of looping or failing", () => {
    const attempt = createAttempt({ storage: createStorage("100000:1") });
    expect(attempt.recovery.recover(STALE_CHUNK)).toBe("scheduled");
  });

  it.each(["get", "set"])(
    "does not reload when storage %s fails",
    (operation) => {
      const storage = createStorage();
      storage[operation === "get" ? "getItem" : "setItem"].mockImplementation(
        () => {
          throw new Error("storage unavailable");
        },
      );
      const attempt = createAttempt({ storage });

      expect(attempt.recovery.recover(STALE_CHUNK)).toBe("storage_unavailable");
      vi.runOnlyPendingTimers();
      expect(attempt.reload).not.toHaveBeenCalled();
    },
  );
});

describe("stale asset recovery installer", () => {
  function runInstaller(script: string) {
    // The installer owns process-wide listeners; isolate its globals and
    // one-time installation state from Vitest's shared module registry.
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import assert from "node:assert/strict";
         import { installStaleAssetRecovery, recoverFromStaleAsset } from ${JSON.stringify(new URL("./deploy-recovery.ts", import.meta.url).href)};
         ${script}`,
      ],
      { encoding: "utf8", env: { ...process.env, FORCE_COLOR: undefined } },
    );
    return { status: result.status, stderr: result.stderr };
  }

  it("installs recovery when the browser denies session-storage access", () => {
    expect(
      runInstaller(`
        const target = new EventTarget();
        let scheduled = 0;
        Object.defineProperties(target, {
          sessionStorage: { get() { throw new DOMException("Synthetic storage denied", "SecurityError"); } },
          setTimeout: { value() { scheduled++; return 1; } },
          clearTimeout: { value() {} },
          location: { value: { reload() { throw new Error("Unexpected reload"); } } },
        });
        globalThis.window = target;
        Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: true } });
        const decisions = [];
        installStaleAssetRecovery({ release: "cubby@aaa111", recordDecision: (decision) => decisions.push(decision) });
        const event = new Event("vite:preloadError", { cancelable: true });
        event.payload = new TypeError("Failed to fetch dynamically imported module: /assets/a.js");
        target.dispatchEvent(event);
        assert.deepEqual(decisions, ["storage_unavailable"]);
        assert.equal(event.defaultPrevented, false);
        assert.equal(scheduled, 0);`),
    ).toEqual({ status: 0, stderr: "" });
  });

  it("recovers once from WASM, preload and boundary failures alike", () => {
    expect(
      runInstaller(`
        const target = new EventTarget();
        const stored = new Map();
        const timers = [];
        let reloads = 0;
        Object.defineProperties(target, {
          sessionStorage: { value: {
            getItem: (key) => stored.get(key) ?? null,
            setItem: (key, value) => stored.set(key, value),
            removeItem: (key) => stored.delete(key),
          } },
          setTimeout: { value(callback) { timers.push(callback); return timers.length; } },
          clearTimeout: { value() {} },
          location: { value: { reload() { reloads++; } } },
        });
        globalThis.window = target;
        Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: true } });
        const decisions = [];
        assert.equal(recoverFromStaleAsset(new TypeError("Importing a module script failed.")), "not_installed");
        installStaleAssetRecovery({ release: "cubby@aaa111", recordDecision: (decision) => decisions.push(decision) });

        const wasm = new Error("WebAssembly.instantiate(): expected magic word 00 61 73 6d, found 3c 21 44 4f @+0");
        wasm.name = "CompileError";
        const preload = new Event("vite:preloadError", { cancelable: true });
        preload.payload = wasm;
        target.dispatchEvent(preload);
        const rejection = new Event("unhandledrejection");
        rejection.reason = new Error("Unable to preload CSS for /assets/a.css");
        target.dispatchEvent(rejection);
        assert.equal(recoverFromStaleAsset(wasm), "pending");
        assert.equal(recoverFromStaleAsset(new TypeError("boom")), "not_stale_asset");

        assert.deepEqual(decisions, ["scheduled", "pending", "pending"]);
        assert.equal(preload.defaultPrevented, false);
        assert.equal(timers.length, 1);
        timers[0]();
        assert.equal(reloads, 1);`),
    ).toEqual({ status: 0, stderr: "" });
  });
});
