import { createLogger, withLogContext } from "./log";
import { wasmMemorySnapshot, withInvocationTrace } from "./tracing";

const log = createLogger("isolate");
let isolateId: string | undefined;
let sequence = 0;
export const currentIsolateId = () => (isolateId ??= crypto.randomUUID());
const active = { http: 0, queue: 0, agent: 0, other: 0 };
let turns = 0;
let requestBytes = 0;
// Counts only instrumented handlers in this isolate. The platform reports V8
// memory separately. Wire sizes and WASM linear memory are not a heap estimate.
export function isolateActivity() {
  return {
    activeHttp: active.http,
    activeQueues: active.queue,
    activeAgents: active.agent,
    activeOther: active.other,
    activeModelTurns: turns,
    activeModelRequestBytes: requestBytes,
  };
}

export function memorySnapshot() {
  return { ...isolateActivity(), ...wasmMemorySnapshot() };
}

export const withWorkerInvocation: typeof withInvocationTrace = (
  name,
  fn,
  attributes,
) =>
  withIsolateActivity(
    name,
    () =>
      withInvocationTrace(name, fn, { ...attributes, ...isolateActivity() }),
    attributes?.["cubby.run.id"],
  );

export async function withIsolateActivity<T>(
  name: string,
  fn: () => Promise<T>,
  runId?: unknown,
) {
  const kind =
    name === "cf.app.entry"
      ? "http"
      : name === "cf.queue"
        ? "queue"
        : name.startsWith("purchase-agent.")
          ? "agent"
          : "other";
  const fields = {
    ...(typeof runId === "string" && { runId }),
    isolateId: currentIsolateId(),
    isolateInvocation: ++sequence,
  };
  active[kind]++;
  try {
    return await withLogContext(fields, () => fn());
  } finally {
    active[kind]--;
  }
}

// Emit before awaiting work. A reset can skip catch, finally and trace export.
export function memoryCheckpoint(
  stage: string,
  counts: Record<string, number> = {},
  runId?: string,
) {
  try {
    log.info("memory checkpoint", {
      stage,
      ...(runId && { runId }),
      ...memorySnapshot(),
      ...counts,
    });
  } catch {
    // SILENT: instrumentation must never prevent a write or retry a paid call.
  }
}

let located = false;
/**
 * Logs once per isolate which data center it runs in, as Cloudflare's own echo
 * page reports it: a Durable Object has no API for its location.
 */
export async function logIsolateLocation() {
  if (located) return;
  located = true;
  try {
    const echo = await fetch("https://cloudflare.com/cdn-cgi/trace", {
      signal: AbortSignal.timeout(2_000),
    });
    const colo = /^colo=(\w+)$/mu.exec(await echo.text())?.[1];
    log.info("isolate location", { isolateId: currentIsolateId(), colo });
  } catch {
    // SILENT: only a measurement; the call it runs beside goes on.
  }
}

export async function withModelActivity<T>(
  bytes: number,
  fn: () => Promise<T>,
) {
  turns++;
  requestBytes += bytes;
  try {
    memoryCheckpoint("model.admission", { requestBytes: bytes });
    return await fn();
  } finally {
    turns--;
    requestBytes -= bytes;
  }
}
