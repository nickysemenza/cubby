import { FLAGS } from "~/lib/flags";
import { recordWasmExec } from "~/lib/perf/perf-store";

import { getActiveWasmMetrics, recordWasmMeasurementTo } from "./wasm-metrics";

/** A synchronous WASM call over one 60fps frame can visibly block the UI. */
const SLOW_WASM_THRESHOLD_MS = 16;

type WasmTrapReporter = (method: string, error: unknown) => void;
let trapReporter: WasmTrapReporter | undefined;

/** Register a server-side observer for WebAssembly.RuntimeError traps. */
export function setWasmTrapReporter(reporter: WasmTrapReporter): void {
  trapReporter = reporter;
}

const isStringArgument = <TArgument>(
  arg: TArgument,
): arg is Extract<TArgument, string> => typeof arg === "string";

const isObjectArgument = <TArgument>(
  arg: TArgument,
): arg is Extract<TArgument, object> => arg !== null && typeof arg === "object";

const summarizeArg = <TArgument>(arg: TArgument): string => {
  if (arg instanceof Uint8Array || arg instanceof ArrayBuffer) {
    return `Uint8Array(${arg.byteLength})`;
  }
  if (isStringArgument(arg)) {
    return arg.length > 64 ? `"${arg.slice(0, 61)}…"` : JSON.stringify(arg);
  }
  if (Array.isArray(arg)) return `Array(${arg.length})`;
  if (isObjectArgument(arg)) return "{…}";
  return String(arg);
};

export function executeWasm<TArgs extends unknown[], TResult>(
  name: string,
  method: (...args: TArgs) => Promise<TResult>,
  args: TArgs,
): Promise<TResult>;
export function executeWasm<TArgs extends unknown[], TResult>(
  name: string,
  method: (...args: TArgs) => TResult,
  args: TArgs,
): TResult;
/** Invoke a WASM export while measuring its actual completion for the overlay. */
export function executeWasm<TArgs extends unknown[], TResult>(
  name: string,
  method: (...args: TArgs) => TResult | Promise<TResult>,
  args: TArgs,
): TResult | Promise<TResult> {
  const metrics = getActiveWasmMetrics();
  if (!metrics && !FLAGS.perfOverlay && !FLAGS.wasmSlowWarn && !trapReporter) {
    return method(...args);
  }

  const start = performance.now();
  let completed = false;
  const complete = (threw: boolean, executionMode: "sync" | "async"): void => {
    if (completed) return;
    completed = true;
    const durationMs = performance.now() - start;
    if (metrics) {
      recordWasmMeasurementTo(metrics, name, durationMs, threw);
    }
    if (FLAGS.perfOverlay) {
      recordWasmExec(name, durationMs, threw, executionMode);
    }
    if (
      executionMode === "sync" &&
      FLAGS.wasmSlowWarn &&
      durationMs > SLOW_WASM_THRESHOLD_MS
    ) {
      console.warn(
        // oxlint-disable-next-line cubby/no-raw-to-fixed -- diagnostic console timing log
        `[wasm] ${name} took ${durationMs.toFixed(1)}ms`,
        args.map(summarizeArg).join(", "),
      );
    }
  };

  try {
    const result = method(...args);
    if (result instanceof Promise) {
      const reject = (error: unknown): never => {
        complete(true, "async");
        throw error;
      };
      return result.then((value) => {
        complete(false, "async");
        return value;
      }, reject);
    }
    complete(false, "sync");
    return result;
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError) {
      trapReporter?.(name, error);
    }
    complete(true, "sync");
    throw error;
  }
}
