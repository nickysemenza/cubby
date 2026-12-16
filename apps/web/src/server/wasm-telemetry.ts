import * as Sentry from "@sentry/tanstackstart-react";

import { roundTo } from "~/lib/round-to";
import { setWasmTrapReporter } from "~/lib/wasm-execution";
import { createLogger } from "~/server/observability/log";
import { setWasmMemorySnapshotProvider } from "~/server/observability/tracing";

const log = createLogger("wasm-memory");

/** Step thresholds (MiB) at which a module logs a new isolate high-water mark. */
const HIGH_WATER_MIB_STEPS = [8, 16, 32, 48, 64] as const;
const MIB = 1024 * 1024;
const KIB = 1024;

export type WasmModuleName = "recipebridge" | "media" | "html" | "capture";

interface ModuleTelemetry {
  getMemoryBytes: () => number;
  /** The loader's own high-water mark, which survives instance reclamation. */
  getPeakBytes: () => number;
  peakBytes: number;
  loggedStepMiB: number;
}

const modules = new Map<WasmModuleName, ModuleTelemetry>();
let trapCount = 0;

function readBytes(
  rawModule: object,
  key: "getWasmMemoryBytes" | "getWasmPeakMemoryBytes",
): () => number {
  const getter: unknown = Reflect.get(rawModule, key);
  if (typeof getter !== "function") return () => 0;
  return () => {
    const value: unknown = Reflect.apply(getter, undefined, []);
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };
}

/** Register a server WASM module for lazy linear-memory & trap telemetry. */
export function registerWasmModuleTelemetry(
  name: WasmModuleName,
  rawModule: object,
): () => number {
  const getMemoryBytes = readBytes(rawModule, "getWasmMemoryBytes");
  modules.set(name, {
    getMemoryBytes,
    getPeakBytes: readBytes(rawModule, "getWasmPeakMemoryBytes"),
    peakBytes: 0,
    loggedStepMiB: 0,
  });
  return getMemoryBytes;
}

/** A module's isolate high-water linear memory, including reclaimed instances. */
export function wasmModulePeakBytes(name: WasmModuleName): number {
  const entry = modules.get(name);
  if (!entry) return 0;
  entry.peakBytes = Math.max(
    entry.peakBytes,
    entry.getMemoryBytes(),
    entry.getPeakBytes(),
  );
  return entry.peakBytes;
}

function highestCrossedStepMiB(bytes: number): number {
  const mib = bytes / MIB;
  let step = 0;
  for (const threshold of HIGH_WATER_MIB_STEPS) {
    if (mib >= threshold) step = threshold;
  }
  return step;
}

function collectMemorySnapshot(): {
  byModuleKb: Record<string, number>;
  totalBytes: number;
} {
  const byModuleKb: Record<string, number> = {};
  let totalBytes = 0;
  for (const [name, entry] of modules) {
    const bytes = entry.getMemoryBytes();
    // A reclaiming module may already have dropped the instance that spiked.
    entry.peakBytes = Math.max(entry.peakBytes, bytes, entry.getPeakBytes());
    totalBytes += bytes;
    if (bytes > 0) {
      byModuleKb[`wasm.memory.${name}_kb`] = Math.round(bytes / KIB);
    }
  }
  return { byModuleKb, totalBytes };
}

/**
 * Sample instantiated WASM modules' linear memory for the current Worker
 * invocation span, emitting a log + Sentry breadcrumb only when a module
 * crosses a new MiB high-water step in this isolate.
 */
function snapshotWasmMemoryAttributes(): Record<string, number> {
  const { byModuleKb, totalBytes } = collectMemorySnapshot();

  for (const [name, entry] of modules) {
    const step = highestCrossedStepMiB(entry.peakBytes);
    if (step > entry.loggedStepMiB) {
      entry.loggedStepMiB = step;
      const memoryMiB = roundTo(entry.peakBytes / MIB, 2);
      const totalMiB = roundTo(totalBytes / MIB, 2);
      log.info("wasm.memory.high_water", {
        module: name,
        thresholdMiB: step,
        memoryMiB,
        totalMiB,
      });
      Sentry.addBreadcrumb({
        category: "wasm.memory",
        level: step >= 32 ? "warning" : "info",
        message: `WASM ${name} linear memory reached ${memoryMiB} MiB (total ${totalMiB} MiB)`,
        data: { module: name, thresholdMiB: step, memoryMiB, totalMiB },
      });
    }
  }
  if (totalBytes === 0) return {};

  return {
    ...byModuleKb,
    "wasm.memory.total_kb": Math.round(totalBytes / KIB),
    ...(trapCount > 0 ? { "wasm.trap.count": trapCount } : {}),
  };
}

setWasmMemorySnapshotProvider(snapshotWasmMemoryAttributes);

setWasmTrapReporter((method, error) => {
  trapCount += 1;
  const { byModuleKb, totalBytes } = collectMemorySnapshot();
  const totalMiB = roundTo(totalBytes / MIB, 2);
  log.error("wasm.trap", {
    method,
    trapCount,
    totalMiB,
    ...byModuleKb,
    error: error instanceof Error ? error.message : String(error),
  });
  Sentry.addBreadcrumb({
    category: "wasm.trap",
    level: "error",
    message: `WASM trap in ${method} (total linear memory ${totalMiB} MiB)`,
    data: { method, trapCount, totalMiB, ...byModuleKb },
  });
});
