import { createLogger } from "~/server/observability/log";

const log = createLogger("capture-timing");

/** Logs how long each step of one Capture request took, with no page content. */
export function phaseLog(request: string) {
  const start = performance.now();
  let last = start;
  const steps: Record<string, number> = {};
  return {
    mark(step: string) {
      const now = performance.now();
      steps[step] = Math.round(now - last);
      last = now;
    },
    /** The same functions, each adding its own time under its name. */
    timed<T extends object>(calls: T): T {
      return new Proxy(calls, {
        get(target, name, receiver) {
          const call: unknown = Reflect.get(target, name, receiver);
          if (typeof call !== "function" || typeof name !== "string")
            return call;
          return async (...args: unknown[]) => {
            const from = performance.now();
            try {
              return await Reflect.apply(call, target, args);
            } finally {
              steps[name] =
                (steps[name] ?? 0) + Math.round(performance.now() - from);
            }
          };
        },
      });
    },
    done(extra: Record<string, string> = {}) {
      log.info(request, {
        ...extra,
        ...steps,
        totalMs: Math.round(performance.now() - start),
      });
    },
  };
}
export type PhaseLog = ReturnType<typeof phaseLog>;
