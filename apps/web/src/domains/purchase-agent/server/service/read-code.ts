import { mcpSpan } from "@cubby/schemas/agent-conversation";
import type { AgentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { Context } from "@earendil-works/chord/context";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  CodemodeSourceError,
  parseCodemodeSource,
} from "@earendil-works/pi-codemode/source";
import {
  wrapSection,
  type JsonObject,
  type NestedToolCall,
  type NestedToolExecutionResult,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  createCodemodeExtension,
  CodemodeStoreDoc,
} from "@earendil-works/pi-durable/codemode";
import { z } from "zod";

import { BrowserInvestigationDoc } from "./browser-tools";
import {
  scriptActionDisposition,
  codeCatalogTool,
  ScriptAdmission,
} from "./tool-protocol";

const concurrentReads = 3;
// Dependent account cursors can spend most of a script waiting on reads.
// Share the elapsed-time ceiling while keeping per-purpose call budgets.
const scriptWallMs = 20_000;
const callLimits = {
  mail_import: 32,
  photo_inventory: 24,
  // Eight 120 kB receipt pages fit under the shared 1 MiB result limit.
  purchase_repair: 8,
} as const;

const codeInput = z.object({ code: z.string().min(1).max(32_000) });
const nestedCalls = z.object({
  calls: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      durationMs: z.number().optional(),
      error: z.string().optional(),
    }),
  ),
});

/** Pi owns discovery, prompt rendering and replay; wrappers narrow script authority. */
export function readCodeExtension(
  sandbox: CodemodeSandboxBase,
  purpose: AgentImportRunPurpose,
  save: SaveCallDetail,
) {
  const extension = createCodemodeExtension({
    sandbox,
    models: false,
    // Ordinary schemas already describe visible tools; discover deferred reads
    // inside the script rather than copying their declarations into the prompt.
    inlineBudget: 0,
  });
  return {
    ...extension,
    name: "cubby.read-code",
    // Pi's one hook here answers a direct call of an unloaded tool with "call it
    // from a codemode script". It checks every callable tool, so it would send
    // the model to a script for writes that scripts refuse.
    hooks: [],
    tools: extension.tools?.map((tool) =>
      boundedReadCodeTool(tool, purpose, save),
    ),
    wraps: [
      wrapSection("codemode", (section) => ({
        ...section,
        render: (input, context) =>
          !input.agent.tools.some((tool) => tool.name === "codemode")
            ? undefined
            : section.render(
                {
                  ...input,
                  agent: {
                    ...input.agent,
                    callable: input.agent.callable.filter((tool) =>
                      codeCatalogTool(tool.name, purpose),
                    ),
                  },
                },
                context,
              ),
      })),
    ],
  };
}

type SaveCallDetail = (
  ref: string,
  value: unknown,
) => "saved" | "limit" | "unavailable";

function boundedReadCodeTool(
  tool: ToolRegistration,
  purpose: AgentImportRunPurpose,
  save: SaveCallDetail,
): ToolRegistration {
  // A mixed six-email refresh used 8,190 tokens and repeated nine reads
  // when the script lost the middle of the batch. Keep other Runs unchanged.
  const outputTokens = purpose === "purchase_repair" ? 10_000 : 2_000;
  return {
    ...tool,
    // A private repair has one read tool. Searching for it and Code Mode
    // first cost a full model turn in both linked receipt comparisons.
    deferred: purpose === "purchase_repair" ? undefined : true,
    description:
      `Use top-level await and text(value) to read from the scoped Cubby catalog. Call await tools.<name>(args) directly. For unknown signatures return await api({query:"keywords"}) or return await api("tool name"). Use Promise.allSettled for independent reads (up to ${concurrentReads} at once). Await dependent cursors in order. Keep only the evidence you need. A failed script retains completed calls.` +
      (purpose === "purchase_repair"
        ? " For repair_receipt batches, read each Email body once per page. Read linked pdfs separately with pdfChecksum and the same shortcodes. Labels and values often span lines. Check first-page result.images for variants and quantities. Match alt with its rowText and the receipt. Ignore recommendations and never infer matches by position. Search result.text with whitespace collapsed, then return the Email shortcode and overlapping context around each requested label, including adjacent values and conflicting evidence. Merge nearby excerpts. Keep every source within the shared output limit. Do not print whole receipts or settled results." +
          ' For unfiltered account scans, load("accountScan") returns {loaded,total,nextSelection} from prior reads, if any. Pass nextSelection to run_read repair_context as input. Loaded pages may still need review. Restart with {} on drift or lost findings.'
        : "") +
      ` Limits: ${callLimits[purpose]} calls, ${scriptWallMs / 1000} seconds and ${outputTokens} output tokens.`,
    execute: async (raw, api, context) => {
      const failTool = (code: string): ToolExecutionResult => ({
        isError: true,
        diagnostics: [
          {
            severity: "error" as const,
            code,
            message: code.replaceAll("_", " "),
          },
        ],
      });
      const failNested = (code: string): NestedToolExecutionResult => ({
        taskId: api.taskId,
        isError: true,
        diagnostics: [
          {
            severity: "error" as const,
            code,
            message: code.replaceAll("_", " "),
          },
        ],
      });
      const input = codeInput.safeParse(raw);
      if (!input.success) return failTool("script_source_limit");
      let source: ReturnType<typeof parseCodemodeSource>;
      try {
        source = parseCodemodeSource(input.data.code);
      } catch (error) {
        if (error instanceof CodemodeSourceError)
          return failTool("script_invalid_source");
        throw error;
      }
      const options = {
        timeout_ms: Math.min(
          source.options.timeoutMs ?? scriptWallMs,
          scriptWallMs,
        ),
        max_output_tokens: Math.min(
          source.options.maxOutputTokens ?? outputTokens,
          outputTokens,
        ),
      };
      // Pi's store is conversation-scoped. Reset it before every invocation,
      // including recovery, so one Email cannot seed a later script's memory.
      await api.commit(async (tx) => {
        const store = await tx.doc(CodemodeStoreDoc, api.conversationId);
        store.values = {};
        // Only the host can carry a position between scripts. Never retain
        // script writes, pages, or the cursor of a filtered lookup.
        if (purpose === "purchase_repair") {
          const { accountScan: scan } = await tx.doc(
            BrowserInvestigationDoc,
            api.conversationId,
          );
          if (scan) {
            store.values.accountScan = {
              loaded: scan.loaded,
              total: scan.total,
              nextSelection:
                scan.afterPurchase || scan.evidence
                  ? {
                      accountRevision: scan.revision,
                      ...(scan.afterPurchase && {
                        afterPurchase: scan.afterPurchase,
                      }),
                      ...(scan.evidence && { evidenceCursor: scan.evidence }),
                    }
                  : null,
            };
          }
        }
        const admission = await tx.doc(ScriptAdmission, api.taskId);
        if (!admission.deadline) {
          admission.deadline = Date.now() + options.timeout_ms;
        }
      }, context);
      // Admit in script order so replay and the call budget pick the same keys.
      // Only the reads overlap. Pi journals each child and its result by key.
      let admission = Promise.resolve();
      const active = new Set<Promise<void>>();
      let ended = false;
      function executeTool(
        name: string,
        args: JsonObject,
        ctx: Context,
        callOptions?: {
          readonly key?: string;
          readonly progress?: boolean;
          readonly wait?: true;
        },
      ): Promise<NestedToolExecutionResult>;
      function executeTool(
        name: string,
        args: JsonObject,
        ctx: Context,
        callOptions: {
          readonly key?: string;
          readonly progress?: boolean;
          readonly wait: false;
        },
      ): Promise<NestedToolCall>;
      function executeTool(
        name: string,
        args: JsonObject,
        ctx: Context,
        callOptions?: {
          readonly key?: string;
          readonly progress?: boolean;
          readonly wait?: boolean;
        },
      ): Promise<NestedToolExecutionResult | NestedToolCall> {
        const refused = (code: string): NestedToolCall => ({
          taskId: api.taskId,
          result: async () => failNested(code),
        });
        const start = async (): Promise<NestedToolCall> => {
          const key = callOptions?.key;
          if (!key) return refused("script_tool_refused");
          const disposition = scriptActionDisposition(
            name,
            typeof args.action === "string" ? args.action : "",
            purpose,
          );
          if (disposition === "refused") return refused("script_tool_refused");
          const fingerprint = await sha256Hex(JSON.stringify([name, args]));
          if (active.size >= concurrentReads) await Promise.race(active);
          if (ended || ctx.abortSignal?.aborted)
            return refused("script_deadline");
          const refusal = await api.commit(async (tx) => {
            const state = await tx.doc(ScriptAdmission, api.taskId);
            if (state.stopped) return state.stopped;
            if (ended || Date.now() >= state.deadline)
              return (state.stopped = "script_deadline");
            if (state.calls[key])
              return state.calls[key] === fingerprint
                ? ""
                : "script_replay_conflict";
            if (Object.keys(state.calls).length >= callLimits[purpose])
              return (state.stopped = "script_call_limit");
            state.calls[key] = fingerprint;
            return "";
          }, ctx);
          if (refusal) return refused(refusal);
          const child = await api.executeTool(name, args, ctx, {
            key,
            wait: false,
            progress: callOptions?.progress,
          });
          const pending = child
            .result(ctx)
            .then((result) => record(result, key, fingerprint));
          const settled = pending.then(
            () => {
              active.delete(settled);
            },
            () => {
              active.delete(settled);
            },
          );
          active.add(settled);
          return { taskId: child.taskId, result: () => pending };
        };
        const record = async (
          result: NestedToolExecutionResult,
          key: string,
          fingerprint: string,
        ): Promise<NestedToolExecutionResult> => {
          const bytes = new TextEncoder().encode(
            JSON.stringify(result.structuredOutput ?? result.diagnostics ?? []),
          ).byteLength;
          const ref = await sha256Hex(
            JSON.stringify([api.taskId, key, fingerprint]),
          );
          const overflow = await api.commit(async (tx) => {
            const state = await tx.doc(ScriptAdmission, api.taskId);
            if (!Object.hasOwn(state.resultSizes, key)) {
              state.resultSizes[key] = bytes;
              state.returnedBytes += bytes;
            }
            if (
              result.diagnostics?.some(
                (entry) => entry.code === "read_output_limit",
              ) ||
              bytes > 256 * 1024 ||
              state.returnedBytes > 1024 * 1024
            )
              state.stopped = "script_result_limit";
            if (state.stopped) return state.stopped;
            // Pi can replay the journal without running executeTool again.
            // Keep just the locator alongside the size in the existing task commit.
            state.details ??= {};
            if (!state.details[key]) {
              const outcome = save(ref, {
                name,
                args,
                result: result.structuredOutput ?? null,
                diagnostics: result.diagnostics ?? [],
              });
              const span = mcpSpan.safeParse(result.details);
              state.details[key] = {
                ...(outcome === "saved"
                  ? { detailRef: ref }
                  : { detailMissing: outcome }),
                ...(span.success ? span.data : {}),
              };
            }
            return "";
          }, ctx);
          if (overflow) return failNested(overflow);
          return result;
        };
        const child = admission.then(start);
        admission = child.then(
          () => {},
          () => {},
        );
        return callOptions?.wait === false
          ? child
          : child.then((call) => call.result(ctx));
      }
      let result: Awaited<ReturnType<typeof tool.execute>>;
      try {
        result = await tool.execute(
          { code: `// @options: ${JSON.stringify(options)}\n${source.code}` },
          {
            ...api,
            agent: async (ctx) => {
              const agent = await api.agent(ctx);
              return {
                ...agent,
                callable: agent.callable.filter((item) =>
                  codeCatalogTool(item.name, purpose),
                ),
              };
            },
            executeTool,
          },
          context,
        );
      } finally {
        ended = true;
      }
      if ("kind" in result) return result;
      // Pi retains detailed call records outside the model-visible content.
      // The Run projection exposes them; the model only needs counts and errors.
      const state = await api.snapshot(ScriptAdmission, api.taskId, context);
      const trace = z
        .looseObject({ calls: z.array(z.looseObject({ id: z.number() })) })
        .safeParse(result.details);
      if (trace.success)
        result = {
          ...result,
          details: {
            ...trace.data,
            calls: trace.data.calls.map((row) => ({
              ...row,
              ...state?.details?.["c" + row.id],
            })),
          },
        };
      if (state?.stopped) return { ...result, ...failTool(state.stopped) };
      const details = nestedCalls.safeParse(result.details);
      return details.success
        ? {
            ...result,
            output: [
              ...(result.output ?? []),
              {
                type: "text" as const,
                text: JSON.stringify({
                  calls: {
                    ok: details.data.calls.filter(
                      (call) => call.status === "ok",
                    ).length,
                    failed: details.data.calls.filter(
                      (call) => call.status !== "ok",
                    ).length,
                  },
                  failures: details.data.calls
                    .filter((call) => call.status !== "ok")
                    .slice(0, 8),
                }),
              },
            ],
          }
        : result;
    },
  } satisfies typeof tool;
}
