import { requestTimings } from "~/server/db/db-observability";
import { createLogger } from "~/server/observability/log";

const log = createLogger("capture-timing");

type AsyncPortMethods = {
  [key: string]: ((...args: never[]) => Promise<unknown>) | undefined;
};

/** Logs how long each step of one Capture request took, with no page content. */
export function phaseLog(request: string) {
  const before = requestTimings();
  const start = performance.now();
  let last = start;
  const steps: Record<string, number> = {};
  return {
    mark(step: string) {
      const now = performance.now();
      steps[step] = (steps[step] ?? 0) + Math.round(now - last);
      last = now;
    },
    count(name: string) {
      steps[name] = (steps[name] ?? 0) + 1;
    },
    /** The same async port functions, each adding its own time under its name. */
    timed<T extends AsyncPortMethods>(calls: T): T {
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
        // `request` is the whole request, `before` its part ahead of the steps.
        before,
        request: requestTimings(),
      });
    },
  };
}
export type PhaseLog = ReturnType<typeof phaseLog>;
