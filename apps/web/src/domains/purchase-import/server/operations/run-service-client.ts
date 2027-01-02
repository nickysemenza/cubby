/**
 * The coordinator's side of the calls that execute Cubby itself: MCP tools,
 * repair commands and proposals, claims and review. Each loads the executor's
 * module graph, which beside Pi's own heap crosses the 128 MB isolate limit
 * (docs/guide/pi-acceptance.md#coordinator-service-calls). They run in
 * the placed Worker or the `PurchaseRunServices` loopback entrypoint.
 */
import { Buffer } from "node:buffer";

import type { RunServices } from "~/domains/purchase-agent/server/service/environment";
import { sleep } from "~/lib/retry";
import { WorkRetryableError } from "~/server/errors/work-errors";
import { currentIsolateId } from "~/server/observability/isolate-activity";
import { createLogger } from "~/server/observability/log";
import { withStoreSecrets } from "~/server/store-secrets";
import { fetchPlacedRunService } from "~/server/worker/placed";

import {
  REMOTE_RUN_SERVICES,
  type RemoteRunService,
  type RunServiceAnswer,
  type RunServiceCaller,
  type RunServiceFailure,
  type RunServiceRpc,
  type RunServiceTurn,
} from "./run-service-rpc";

const log = createLogger("run-service");

/** Past Pi's own 180-second tool limit, which also bounds the second reading. */
const ANSWER_LIMIT_MS = 200_000;

function revive({ name, message, code, reason, retryable }: RunServiceFailure) {
  if (retryable) return new WorkRetryableError(message);
  return Object.assign(new Error(message), {
    name,
    ...(code !== undefined && { code }),
    ...(reason !== undefined && { cause: { reason } }),
  });
}

/**
 * A rejected call lost its answer after it may have committed. Pi repeats the
 * same request itself: a resend from here could pay for a second model reading.
 */
async function answered(
  runId: string,
  method: string,
  sent: Promise<RunServiceAnswer>,
  lost?: () => void,
): Promise<unknown> {
  const settled = new AbortController();
  const answer = await Promise.race([
    sent,
    sleep(ANSWER_LIMIT_MS, settled.signal).then(() => {
      throw new Error("The call ran out of time.");
    }),
  ])
    .catch((error: unknown) => {
      lost?.();
      log.warn("run service answer lost", { runId, method, error });
      // The platform's own message would read as a reset of this coordinator.
      throw new WorkRetryableError(
        `Cubby's answer to ${method} was lost, so its outcome is unknown: it may have been saved. Repeat the identical request, with the same request key, to get the recorded result.`,
      );
    })
    // A pending timer would keep the coordinator awake.
    .finally(() => settled.abort());
  if (answer.ok) return answer.value;
  throw revive(answer.error);
}

/** The loopback binding. The app's Workers types leave `ctx.exports` empty. */
export function runServiceStub(ctx: {
  readonly exports: object;
}): RunServiceRpc {
  // SAFETY: cloudflare.config.ts declares this export, and WorkerRpc its type.
  return (ctx.exports as { PurchaseRunServices: RunServiceRpc })
    .PurchaseRunServices;
}

type RunServiceArgs = Parameters<RunServiceRpc["call"]>;
type RunServiceTransport = (
  args: RunServiceArgs,
  signal: AbortSignal,
) => Promise<RunServiceAnswer>;

export async function callPlacedRunService(
  env: Env,
  agentId: string,
  turn: RunServiceTurn,
  method: RemoteRunService,
  args: unknown[],
  signal: AbortSignal,
): Promise<RunServiceAnswer | null> {
  if (!env.BACKGROUND_WORKER) return null;
  const resolvedEnv = await withStoreSecrets(env);
  signal.throwIfAborted();
  let wireArgs = args;
  if (method === "mcpFetch") {
    // The client builds this argument from a Request below.
    const input = args[0] as { body?: ArrayBuffer };
    wireArgs = [
      {
        ...input,
        body:
          input.body === undefined
            ? undefined
            : Buffer.from(input.body).toString("base64"),
      },
      args[1],
    ];
  }
  const response = await fetchPlacedRunService(
    resolvedEnv,
    { turn: { ...turn, agentId }, method, args: wireArgs },
    signal,
  );
  if (!response) return null;
  const answer = (await response.json()) as RunServiceAnswer;
  if (typeof answer?.ok !== "boolean" || (!answer.ok && !answer.error))
    throw new Error("Invalid placed Run service answer");
  if (method !== "mcpFetch" || !answer.ok) return answer;
  const { body, ...init } = answer.value as ResponseInit & {
    body: string | null;
  };
  return {
    ok: true,
    value: new Response(
      body === null ? null : Buffer.from(body, "base64"),
      init,
    ),
  };
}

/** `local`, with its executor calls sent to the stateless entrypoint. */
export function withRemoteRunServices(
  local: RunServices,
  transport: Pick<RunServiceRpc, "call"> | RunServiceTransport,
  runId: string,
  /** The claim held right now, if any. */
  claim: () => { token: string; generation: string } | undefined,
  /** Counts a call about to start. A refused one runs here and is never sent. */
  sendsOut: () => boolean,
  /** Capture the route to clear if this call loses its answer. */
  onLost?: (sent: {
    token: string;
    generation: string;
  }) => (() => void) | undefined,
): RunServices {
  const call = async (
    method: RemoteRunService,
    args: unknown[],
    signal?: AbortSignal,
  ) => {
    signal?.throwIfAborted();
    const sent = claim();
    if (!sent) throw new Error("Coordinator has no Pass claim");
    const lifetime = new AbortController();
    let open = true;
    const ended =
      Promise.withResolvers<
        Awaited<ReturnType<RunServiceCaller["canceled"]>>
      >();
    const abort = () => {
      const { name, message } =
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The call was canceled.", "AbortError");
      ended.resolve({ name, message });
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const lost = onLost?.(sent);
      const payload: RunServiceArgs = [
        { runId, ...sent, callerIsolateId: currentIsolateId() },
        method,
        args,
        {
          holds: async () => {
            const now = claim();
            return (
              open &&
              now?.token === sent.token &&
              now.generation === sent.generation
            );
          },
          // The callback carries cancellation across RPC without serializing an AbortSignal.
          canceled: () => ended.promise,
        },
      ];
      return await answered(
        runId,
        method,
        typeof transport === "function"
          ? transport(
              payload,
              signal
                ? AbortSignal.any([signal, lifetime.signal])
                : lifetime.signal,
            )
          : transport.call(...payload),
        lost,
      );
    } finally {
      open = false;
      lifetime.abort();
      signal?.removeEventListener("abort", abort);
      ended.resolve(null);
    }
  };
  // SAFETY: each method keeps its own signature; the entrypoint applies the
  // same arguments to the same method of the same build's services.
  const directMethods = REMOTE_RUN_SERVICES.filter(
    (method) =>
      method !== "productResearchReserve" && method !== "productResearchVerify",
  );
  const remote = Object.fromEntries(
    directMethods.map((method) => [
      method,
      (input: unknown) =>
        sendsOut()
          ? call(method, [input])
          : (local[method] as (input: unknown) => Promise<unknown>)(input),
    ]),
  ) as unknown as Pick<RunServices, (typeof directMethods)[number]>;
  const { productResearch } = local;
  return {
    ...local,
    ...remote,
    ...(productResearch && {
      productResearch: {
        reserve: (input) =>
          sendsOut()
            ? (call("productResearchReserve", [input]) as ReturnType<
                typeof productResearch.reserve
              >)
            : productResearch.reserve(input),
        verify: (input) =>
          sendsOut()
            ? (call("productResearchVerify", [input]) as ReturnType<
                typeof productResearch.verify
              >)
            : productResearch.verify(input),
      },
    }),
    readRepair: (args, model, signal) =>
      sendsOut()
        ? call("readRepair", [args, model], signal)
        : local.readRepair(args, model, signal),
    writeRepair: (args, model, signal) =>
      sendsOut()
        ? call("writeRepair", [args, model], signal)
        : local.writeRepair(args, model, signal),
    receiptWork: (input, model, signal) =>
      sendsOut()
        ? call("receiptWork", [input, model], signal)
        : local.receiptWork(input, model, signal),
    mcpFetch: async (request, model) => {
      if (!sendsOut()) return local.mcpFetch(request, model);
      // A Request's own signal cannot cross, and the services never read it.
      const body =
        request.method === "GET" || request.method === "HEAD"
          ? undefined
          : await request.arrayBuffer();
      const { url, method, headers } = request;
      // SAFETY: the entrypoint returns the Response `mcpFetch` resolved to.
      return (await call("mcpFetch", [
        { url, method, headers: [...headers], body },
        model,
      ])) as Response;
    },
  };
}
