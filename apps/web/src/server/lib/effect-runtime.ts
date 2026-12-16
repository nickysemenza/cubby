/**
 * The one Effect runtime: how a program meets promise code, AI spans, lease
 * heartbeats and finite waves. It loads with lazy chunks only. Never import
 * it from the Worker entry or from a module on a route's first-request path.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import {
  Cause,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Predicate,
  Schedule,
  Scheduler,
  Tracer,
} from "effect";

import type { UnparsedError } from "~/lib/error-utils";
import { loadWorkerTracing } from "~/server/observability/native-tracing";
import {
  type CfTracing,
  enterSynchronousManualSpan,
  NOOP_TRACE_SPAN,
  type SpanAttr,
  type TraceSpan,
} from "~/server/observability/span";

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

/** What a failed program throws: a {@link Rejection}'s `thrown`, else the defect. */
const thrownBy = (cause: Cause.Cause<unknown>): UnparsedError =>
  Cause.squash(
    Cause.map(cause, (failure) =>
      Predicate.hasProperty(failure, "thrown") ? failure.thrown : failure,
    ),
  );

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
      this.span.recordException(thrownBy(exit.cause));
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

// A tick every `everyMs` from the start, as `setInterval` fires. A renewal
// that a tick lands during, or ends on, is followed at once by the next.
// `Schedule.fixed` waits for a later tick, which can be after the lease expired.
const ticks = (everyMs: number) =>
  Schedule.fromStepWithMetadata(
    Effect.sync(() => {
      let due = everyMs;
      return ({ elapsed }: Schedule.InputMetadata<unknown>) => {
        const at = Math.max(due, elapsed);
        due = (Math.floor(at / everyMs) + 1) * everyMs;
        return Effect.succeed<[number, Duration.Duration]>([
          at,
          Duration.millis(at - elapsed),
        ]);
      };
    }),
  );

/**
 * Hold a lease while `use` runs. One fiber renews it on each tick of
 * `everyMs`: renewals never overlap, a tick during one runs the next as soon
 * as it settles, and a failed renewal does not end the heartbeat. `use` is
 * never interrupted, because a paid request in flight is still billed; a
 * lease's owner signals its own loss, as a Pass claim's `renew` does. Leaving
 * drops a pending tick and waits for the renewal in flight, so nothing renews
 * afterwards.
 */
export const leased = <A, E>(
  everyMs: number,
  renew: Effect.Effect<unknown, unknown>,
  use: Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.exit(renew).pipe(
    Effect.uninterruptible,
    Effect.schedule(ticks(everyMs)),
    Effect.forkChild,
    Effect.flatMap((heartbeat) =>
      Effect.ensuring(use, Fiber.interrupt(heartbeat)),
    ),
  );

/**
 * A finite wave: `size` known participants each ask a question or pass. It
 * closes when the last one has reported, never on a timer. Questions of one
 * `group` then share a call while the next one `fits`, and `answer` places
 * one call for such a chunk and returns its answers in the chunk's order; a
 * call that throws, rejects or fails fails only its own chunk. A question
 * asked after the wave closed settles alone. The calls start inside the last
 * reporter's own call, at most `concurrency` at once, and nothing interrupts
 * one in flight.
 */
export class Wave<Q, A> {
  private readonly preparing: Set<number>;
  private asked: Asked<Q, A>[] = [];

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
    if (this.preparing.size || !this.asked.length) return;
    const asked = this.asked;
    this.asked = [];
    const { group = () => "", fits = () => true } = this.sharing;
    const questions = (chunk: readonly Asked<Q, A>[]) =>
      chunk.map(({ question }) => question);
    const fail =
      (chunk: readonly Asked<Q, A>[]) => (cause: Cause.Cause<Rejection>) =>
        Effect.sync(() => {
          for (const { settled } of chunk) settled.reject(thrownBy(cause));
        });
    // `answer` starts inside the chunk's own boundary: a throw while it
    // builds the call fails that chunk and never interrupts a sibling's call.
    const settle = (chunk: readonly Asked<Q, A>[]) =>
      Effect.suspend(() => this.answer(questions(chunk))).pipe(
        Effect.map((answers) =>
          chunk.forEach(({ settled }, at) => settled.resolve(answers[at]!)),
        ),
        Effect.catchCause(fail(chunk)),
      );
    void runEffect(
      Effect.try({
        try: () => {
          const groups = new Map<string, Asked<Q, A>[][]>();
          for (const entry of asked) {
            const chunks = groups.get(group(entry.question)) ?? [];
            const last = chunks.at(-1);
            if (last && fits(questions(last), entry.question)) last.push(entry);
            else chunks.push([entry]);
            groups.set(group(entry.question), chunks);
          }
          return [...groups.values()].flat();
        },
        catch: (error) => new Thrown(error),
      }).pipe(
        Effect.tap((chunks) =>
          Effect.annotateCurrentSpan({
            questions: asked.length,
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
        Effect.catchCause(fail(asked)),
        Effect.withSpan(this.name),
      ),
    );
  }

  ask(index: number, question: Q): Promise<A> {
    const settled = Promise.withResolvers<A>();
    this.asked.push({ question, settled });
    this.pass(index);
    return settled.promise;
  }
}

/** One call to {@link Wave.ask}; a question asked twice is two of these. */
type Asked<Q, A> = { question: Q; settled: PromiseWithResolvers<A> };
