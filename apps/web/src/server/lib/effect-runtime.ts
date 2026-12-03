/**
 * The Effect runtime of the paid AI call path and the Ask claim: one place
 * owns how a program meets promise code, tracing, leases and finite waves.
 * It loads with those lazy chunks only. Never import it from the Worker entry
 * or from a module on a route's first-request path.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import {
  type CfTracing,
  enterSynchronousManualSpan,
  loadWorkerTracing,
  NOOP_TRACE_SPAN,
  type SpanAttr,
  type TraceSpan,
} from "@cubby/worker-tracing";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Fiber,
  Schedule,
  Scheduler,
  Tracer,
} from "effect";

import type { UnparsedError } from "~/lib/error-utils";

/**
 * What a program fails with. `thrown` is the value its promise boundary
 * rejects with, so a failure cannot reach a caller as anything else.
 */
export interface Rejection {
  readonly thrown: UnparsedError;
}

/** What promise code threw or rejected with, unchanged. */
export class Thrown implements Rejection {
  readonly _tag = "Thrown";
  constructor(readonly thrown: UnparsedError) {}
}

/** Call promise code; what it throws or rejects with fails the program as {@link Thrown}. */
export const call = <A>(
  run: () => A | PromiseLike<A>,
): Effect.Effect<A, Thrown> =>
  Effect.tryPromise({
    try: async () => run(),
    catch: (error) => new Thrown(error),
  });

const thrownBy = (cause: Cause.Cause<Rejection>): UnparsedError =>
  Cause.squash(Cause.map(cause, (failure) => failure.thrown));

let tracing: CfTracing | null = null;
void loadWorkerTracing().then((loaded) => {
  tracing = loaded;
});

/**
 * An Effect span as a Cloudflare span, open until the Effect span ends.
 * `enter` runs work in the span's async context, so the queries, gateway
 * subrequests and nested programs a fiber starts there nest under it.
 */
class CloudflareSpan extends Tracer.NativeSpan {
  private span: TraceSpan = NOOP_TRACE_SPAN;
  private close = () => {};
  readonly enter = tracing
    ? enterSynchronousManualSpan(tracing, this.name, (span, end) => {
        this.span = span;
        this.close = end;
        return AsyncLocalStorage.snapshot();
      })
    : AsyncLocalStorage.snapshot();

  override attribute(key: string, value: unknown) {
    super.attribute(key, value);
    this.span.setAttribute(
      key,
      typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
        ? value
        : JSON.stringify(value),
    );
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    super.end(endTime, exit);
    if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
      const error = Cause.squash(exit.cause);
      this.span.recordException(error instanceof Thrown ? error.thrown : error);
      this.span.setError();
    }
    this.close();
  }
}

const evaluate = <X>(
  primitive: Tracer.EffectPrimitive<X>,
  fiber: Fiber.Fiber<unknown, unknown>,
) => primitive["~effect/Effect/evaluate"](fiber);

const run = Effect.runPromiseWith(
  Context.make(
    Tracer.Tracer,
    Tracer.make({
      span: (options) => new CloudflareSpan(options),
      context: (primitive, fiber) => {
        const span = fiber.cache.span;
        return span instanceof CloudflareSpan
          ? span.enter(evaluate, primitive, fiber)
          : evaluate(primitive, fiber);
      },
    }),
  ),
);

// Fibers take their turns on microtasks, like the promise code around them,
// so a turn never waits on a timer.
const scheduler = new Scheduler.MixedScheduler("sync");

/** Run a program to a promise that rejects with the failure's `thrown` value. */
export const runEffect = <A>(effect: Effect.Effect<A, Rejection>): Promise<A> =>
  run(
    Effect.mapError(effect, (failure) => failure.thrown),
    { scheduler },
  );

/** Promise code as one span of the trace, failed when it throws or rejects. */
export const traced = <A>(
  name: string,
  attributes: Record<string, SpanAttr>,
  work: () => A | PromiseLike<A>,
): Promise<A> =>
  runEffect(call(work).pipe(Effect.withSpan(name, { attributes })));

/**
 * Hold leases while `use` runs. One fiber renews them every `everyMs`:
 * renewals never overlap, a slow one is followed at once by the next, and a
 * failed renewal neither skips the other leases nor ends the heartbeat. A
 * lease that reports itself lost aborts the signal `use` receives; `use` is
 * never interrupted, because a paid request in flight is still billed.
 * Leaving waits for the renewal in flight, so nothing renews afterwards.
 */
export const leased = <A, E>(
  everyMs: number,
  renewals: readonly Effect.Effect<boolean, Rejection>[],
  use: (lost: AbortSignal) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.suspend(() => {
    const lost = new AbortController();
    const renew = Effect.forEach(renewals, Effect.exit, {
      concurrency: "unbounded",
    }).pipe(
      Effect.map((leases) => {
        if (leases.some((lease) => Exit.isSuccess(lease) && !lease.value))
          lost.abort();
      }),
      Effect.uninterruptible,
    );
    return Effect.schedule(renew, Schedule.fixed(everyMs)).pipe(
      Effect.forkChild,
      Effect.flatMap((heartbeat) =>
        Effect.ensuring(use(lost.signal), Fiber.interrupt(heartbeat)),
      ),
    );
  });

/**
 * A finite wave: `size` known participants each ask a question or pass. It
 * closes when the last one has reported, never on a timer. Questions of one
 * `group` then share a call while the next one `fits`, and `answer` places
 * one call for such a chunk and returns its answers in the chunk's order; a
 * failed call fails only its own chunk. A question asked after the wave
 * closed settles alone. The calls start inside the last reporter's own call,
 * at most `concurrency` at once, and nothing interrupts one in flight.
 */
export class Wave<Q extends object, A> {
  private readonly preparing: Set<number>;
  private asked = new Map<Q, PromiseWithResolvers<A>>();

  constructor(
    private readonly name: string,
    size: number,
    private readonly answer: (
      chunk: readonly Q[],
    ) => Effect.Effect<readonly A[], Rejection>,
    private readonly sharing: {
      group?: (question: Q) => string;
      fits?: (chunk: readonly Q[], next: Q) => boolean;
      concurrency?: number;
    } = {},
  ) {
    this.preparing = new Set(Array.from({ length: size }, (_, index) => index));
  }

  /** Whether this participant has yet to ask or pass. */
  isPreparing(index: number) {
    return this.preparing.has(index);
  }

  pass(index: number) {
    this.preparing.delete(index);
    if (this.preparing.size || !this.asked.size) return;
    const asked = this.asked;
    this.asked = new Map();
    const { group = () => "", fits = () => true } = this.sharing;
    const fail = (questions: Iterable<Q>) => (cause: Cause.Cause<Rejection>) =>
      Effect.sync(() => {
        for (const question of questions)
          asked.get(question)!.reject(thrownBy(cause));
      });
    const settle = (chunk: readonly Q[]) =>
      this.answer(chunk).pipe(
        Effect.map((answers) =>
          chunk.forEach((question, at) =>
            asked.get(question)!.resolve(answers[at]!),
          ),
        ),
        Effect.catchCause(fail(chunk)),
      );
    void runEffect(
      Effect.try({
        try: () => {
          const groups = new Map<string, Q[][]>();
          for (const question of asked.keys()) {
            const chunks = groups.get(group(question)) ?? [];
            const last = chunks.at(-1);
            if (last && fits(last, question)) last.push(question);
            else chunks.push([question]);
            groups.set(group(question), chunks);
          }
          return [...groups.values()].flat();
        },
        catch: (error) => new Thrown(error),
      }).pipe(
        Effect.tap((chunks) =>
          Effect.annotateCurrentSpan({
            questions: asked.size,
            calls: chunks.length,
          }),
        ),
        Effect.flatMap((chunks) =>
          Effect.forEach(chunks, settle, {
            concurrency: this.sharing.concurrency ?? "unbounded",
            discard: true,
          }),
        ),
        // A wave that cannot be chunked fails every question instead of
        // leaving the earlier askers pending.
        Effect.catchCause(fail(asked.keys())),
        Effect.withSpan(this.name),
      ),
    );
  }

  ask(index: number, question: Q): Promise<A> {
    const settled = Promise.withResolvers<A>();
    this.asked.set(question, settled);
    this.pass(index);
    return settled.promise;
  }
}
