# Investigate a Worker or Durable Object memory reset

Start with a UTC interval, deployment version and affected Run. Keep the investigation private. Agent traces can contain complete prompts, tool arguments and responses. Use the personal Cloudflare profile and check the account before querying.

## Match a Run to Cloudflare

Open **Cloudflare traces** in the Run transcript. **Open timeline** uses the full Agent trace ID. A conversation can have several Agent traces. The conversation ID matches Cloudflare’s `gen_ai.conversation.id`. Pi’s local conversation number is meaningful only inside that coordinator.

Search Workers logs by trace ID. [Cloudflare selects requests for tracing](https://developers.cloudflare.com/workers/observability/traces/custom-spans/) without exposing that decision to the Worker. A logged ID may have no waterfall. A wake can start another trace, and the active request can change while Pi waits on a model. For a fuller list, search Workers logs by the conversation ID in the Run’s time window and group matching records by `$metadata.traceId`. Check the recorded Run ID before attributing any events. Overlapping timestamps alone do not connect a separate summary or extraction to the Run.

The transcript reads retained Pi trace references and Worker IDs recorded during execution. It does not query Cloudflare or extend trace retention. An ID can outlive the corresponding timeline.

## Find the failed invocation

Use Workers Logs to look for `$workers.outcome = exceededMemory`. Check both the caller and the Durable Object. A queue consumer can report an RPC failure even if its own memory stayed low. A terminated isolate can lose its last spans and cleanup logs.

This read-only query prints failure and checkpoint metadata. Set `FROM_MS` and `TO_MS` to Unix milliseconds and select the Cubby account with `CLOUDFLARE_ACCOUNT_ID`. Narrow the window if it reaches 2,000 events.

```sh
pnpm --dir apps/web exec cf o11y telemetry query --body "$(
  jq -nc --argjson start "$FROM_MS" --argjson end "$TO_MS" \
    '{queryId:"agent-diagnostic",view:"events",timeframe:{from:$start,to:$end},
      limit:2000,parameters:{datasets:["cloudflare-workers"]}}'
)" | jq '.events.events | sort_by(.timestamp)[] |
  select(.["$workers"].outcome == "exceededMemory" or .source.scope == "isolate") |
  {timestamp,outcome:.["$workers"].outcome,requestId:.["$workers"].requestId,
   traceId:.["$metadata"].traceId,
   sample:(.source | {runId,isolateId,isolateInvocation,stage,activeAgents,
     activeQueues,activeHttp,activeModelTurns,activeModelRequestBytes,
     sameIsolate,declaredBytes,entryBytes,requestBytes,responseBytes,answerBytes,
     elapsedMs,fenceMs,pages,actions,findings,
     wasmKiB:(.wasm.memory.total_kb // .["wasm.memory.total_kb"])})}'
```

Join the Worker and coordinator by `runId`. Within each isolate, group by `isolateInvocation` and look for overlapping work on the same `isolateId`. These counters track instrumented handlers until they return. Streaming and background work may continue. A new isolate ID alone does not establish a reset.

- `worker.http.large` records declared request lengths from 1 MiB up. Chunked requests may have no declared size.
- `worker.queue.start` records background batch size. Compare `worker.coordinator.start` and `worker.coordinator.return` with the agent's page boundaries.
- `model.ready` precedes provider request construction. `model.admission` measures the serialized request entering durable answer lookup. A stored answer can skip `model.send`, `model.headers` and `model.buffered`. A fresh answer passes those stages before `model.answer`. Check Agent Tracing for provider timing and retries.
- After `model.response`, `model.contextPending` precedes the wait for context accounting. `model.usagePending` follows local persistence and precedes the usage RPC. `model.recorded` means the call returned, including handled failures. A last checkpoint narrows the interval of a reset. Allocation can begin much earlier.
- `service.start` opens a call that a coordinator sent to `PurchaseRunServices`. Its `isolateId` is the executing isolate. `sameIsolate: 1` means the call stayed in the coordinator's isolate and still shares Pi's memory. `run service answer lost` means the executing side died or was cut off. Pi is told the outcome is unknown and to repeat the request. `run service calls stay in the coordinator` means the page sent its 24 calls and runs the rest beside Pi's heap, to stay under Cloudflare's [32 Worker invocations per request](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/#limits). An answer lost without a matching `service.start` never ran. If one page shows several, that limit may count more than expected.
- Entry bytes describe the newest stored transcript row. Model bytes describe UTF-8 payloads. WASM KiB measure linear memory. These values can overlap and cannot be summed to calculate heap usage.

### Trace a repair proposal

Follow the same Run through these stages. A reset can interrupt any step.

| Stage                | What happened                                                     |
| -------------------- | ----------------------------------------------------------------- |
| `proposal.save`      | Pi reserved the proposal ID and is calling the service.           |
| `proposal.writer`    | The executing isolate reached the database writer.                |
| `proposal.checked`   | Evidence checks finished. The transaction is next.                |
| `proposal.saved`     | The service returned a new or existing proposal.                  |
| `proposal.committed` | Pi committed the conversation document and recorded tool details. |

A retry can return an existing proposal before `proposal.checked`. Verify the stored proposal ID and creation time before counting a second write. A Run that an older version parked on an approval applies nothing when it wakes. Pi reports again, which starts at `proposal.save`.

A progress read can share a trace with model work. For successful reads taking over 500 ms, `repair.progress` records total wall time and the portion spent checking whether the Run was retired (`fenceMs`). The trace's CPU time can include other work. Compare invocation IDs and timestamps before attributing a delay to the read.

## Compare with Cloudflare metrics

Check [Workers memory and garbage collection](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/). End-of-invocation samples include concurrent work in the isolate and can miss transient peaks. A zero error aggregate cannot rule out a reset recorded in Workers Logs.

Use these GraphQL Analytics selections under `viewer.accounts`, with UTC ISO timestamps. Filter the object rows locally for the Run's object name. Shorten the interval when either set reaches the row limit.

```graphql
workersInvocationsAdaptive(limit: 500, filter: {scriptName: "cubby", datetime_geq: $from, datetime_lt: $to}) {
  dimensions { datetimeMinute scriptVersion eventType status }
  sum { requests errors fullGcCount gcTimeUs }
  quantiles { memoryUsageBytesP50 memoryUsageBytesP99 }
}
durableObjectsPeriodicGroups(limit: 500, filter: {datetime_geq: $from, datetime_lt: $to}) {
  dimensions { name datetimeMinute }
  sum { exceededMemoryErrors activeTime cpuTime }
  quantiles { memoryUsageBytesP50 memoryUsageBytesP99 }
}
```

## Reproduce locally

Build the same revision and run the disposable workload twice. Compare before-GC and retained heap separately. For allocation sites, use a local DevTools heap profile with synthetic data. Confirm the suspected phase with a controlled change to the input size or concurrency before assigning a cause.

```sh
pnpm --dir apps/web run build:cf
node apps/web/tooling/workerd/memory-bench.ts --cases mail,mail-routing,mail-pair --runs 2
node apps/web/tooling/workerd/memory-bench.ts --cases mail-long,mail-long-traced --runs 2
node apps/web/tooling/workerd/memory-bench.ts --cases repair-write-in-place,repair-write-alone --runs 2
```

The repair cases make Pi's private repair calls beside its heap, then alone.

The long cases run 80 scripted turns with synthetic Email handoffs and fake services. The traced case serializes spans to a local sink and fails if no spans arrive. Compare it with the untraced case from the same build. Neither exercises production provider streams or database calls.

### Cold requests

An isolate compiles a module the first time something imports it, so the first request of each route pays for its whole import graph. `bench:cold` measures that against the last `pnpm -w build`, or another build named with `--bundle`, with real authentication and a throwaway database.

```sh
pnpm --dir apps/web bench:cold --runs 3 --routes discover,home
```

CPU covers the whole `workerd` process in 10 ms steps. Production takes about 1.6 to 2 times as long as a laptop, so compare builds rather than reading the numbers as production values. `check-server-closure.ts` fails the build when a budgeted path grows.

`cf build` output goes through `tooling/workerd/lazy-modules.ts`, which makes each chunk, and each constant in it, evaluate on first use. So a static import costs nothing until something reads the binding, while reading every entry of an all-entity map still loads every entity it references.

The pass changes evaluation order in the built Worker only, not in dev or tests. A module that has to run for its side effects belongs in `REGISTRATIONS`; the build fails when it finds one that is not listed.
