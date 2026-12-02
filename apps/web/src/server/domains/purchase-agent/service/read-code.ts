import type { AgentImportRunPurpose } from "@cubby/schemas/import-run-agent";
import { sha256Hex } from "@cubby/shared/sha256";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import { wrapSection, type ToolRegistration } from "@earendil-works/pi-durable";
import {
  createCodemodeExtension,
  CodemodeStoreDoc,
} from "@earendil-works/pi-durable/codemode";
import { z } from "zod";

import {
  catalogWrites,
  codeCatalogTool,
  CUBBY_MCP_TOOL_PREFIX,
  ScriptAdmission,
} from "./tool-protocol";

const limits = {
  mail_import: { calls: 32, writes: 2, targets: 8, wallMs: 20_000 },
  photo_inventory: { calls: 24, writes: 2, targets: 8, wallMs: 20_000 },
  agent_work: { calls: 32, writes: 4, targets: 20, wallMs: 30_000 },
} as const;

/** A script reserves every target before calling the writer. Indirect or unbounded footprint needs a preview. */
function scriptTargets(action: string, raw: unknown): string[] | undefined {
  const args = z.record(z.string(), z.unknown()).parse(raw);
  const fields = (names: string[]) =>
    names.flatMap((key) =>
      typeof args[key] === "string" ? [String(args[key])] : [],
    );
  switch (action) {
    case "image.attach_existing":
      return fields(["targetId", "imageId"]);
    case "entity.update":
    case "suggestions.research":
      return fields(["id"]);
    case "run.member_session_complete":
      return fields(["record", "run"]);
    case "image.confirm_description":
      return fields(["imageId"]);
    case "run.sweep": {
      const parsed = z
        .tuple([
          z.object({
            family: z.literal("reconciliation"),
            records: z.array(z.object({ id: z.string() })),
          }),
        ])
        .safeParse(args.families);
      return parsed.data?.[0].records.map((r) => r.id);
    }
    default:
      return undefined;
  }
}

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
  currentClaim: () => Promise<string | null>,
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
    tools: extension.tools?.map((tool) =>
      boundedReadCodeTool(tool, purpose, currentClaim),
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
                      codeCatalogTool(tool.name),
                    ),
                  },
                },
                context,
              ),
      })),
    ],
  };
}

function boundedReadCodeTool(
  tool: ToolRegistration,
  purpose: AgentImportRunPurpose,
  currentClaim: () => Promise<string | null>,
) {
  return {
    ...tool,
    deferred: true,
    description: `Use top-level await and text(value) to call the Cubby catalog. Inspect inputs with describeTool. The current claim, writer proof and funding apply to each call. Keep only the evidence you need. A failed script retains completed calls. Limits: ${limits[purpose].calls} calls, ${limits[purpose].writes} writes, ${limits[purpose].targets} affected records, ${limits[purpose].wallMs / 1000} seconds, 16 MiB VM memory and 2,000 output tokens.`,
    execute: async (raw, api, context) => {
      const input = codeInput.parse(raw);
      const source = parseCodemodeSource(input.code);
      const budget = limits[purpose];
      const claim = await currentClaim();
      const options = {
        timeout_ms: Math.min(
          source.options.timeoutMs ?? budget.wallMs,
          budget.wallMs,
        ),
        max_output_tokens: Math.min(
          source.options.maxOutputTokens ?? 2000,
          2000,
        ),
      };
      // Pi's store is conversation-scoped. Reset it before every invocation,
      // including recovery, so one Email cannot seed a later script's memory.
      await api.commit(async (tx) => {
        const store = await tx.doc(CodemodeStoreDoc, api.conversationId);
        store.values = {};
        const admission = await tx.doc(ScriptAdmission, api.taskId);
        if (!admission.deadline) {
          admission.claim = claim ?? "";
          admission.deadline = Date.now() + options.timeout_ms;
        }
      }, context);
      let serial = Promise.resolve();
      let ended = false;
      const fail = (code: string) => ({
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
      const result = await tool.execute(
        { code: `// @options: ${JSON.stringify(options)}\n${source.code}` },
        {
          ...api,
          agent: async (ctx) => {
            const agent = await api.agent(ctx);
            return {
              ...agent,
              callable: agent.callable.filter((item) =>
                codeCatalogTool(item.name),
              ),
            };
          },
          executeTool: (name, args, ctx, callOptions) => {
            const execute = async () => {
              const key = callOptions?.key;
              if (!key || !codeCatalogTool(name))
                return fail("script_tool_refused");
              const action = `${name.slice(CUBBY_MCP_TOOL_PREFIX.length)}.${args.action}`;
              const write = catalogWrites.has(action);
              const targets = write
                ? scriptTargets(action, args.input ?? args)
                : [];
              const fingerprint = await sha256Hex(JSON.stringify([name, args]));
              const refusal = await api.commit(async (tx) => {
                const state = await tx.doc(ScriptAdmission, api.taskId);
                if (state.stopped) return state.stopped;
                if (ended || Date.now() >= state.deadline)
                  return (state.stopped = "script_deadline");
                if (state.calls[key])
                  return state.calls[key] === fingerprint
                    ? ""
                    : "script_replay_conflict";
                if (Object.keys(state.calls).length >= budget.calls)
                  return (state.stopped = "script_call_limit");
                if (
                  write &&
                  (!state.claim ||
                    !targets?.length ||
                    new Set([...state.targets, ...targets]).size >
                      budget.targets)
                )
                  return (state.stopped = "script_target_limit");
                if (write && state.writes >= budget.writes)
                  return (state.stopped = "script_write_limit");
                state.calls[key] = fingerprint;
                if (write) {
                  state.writes++;
                  state.targets = [
                    ...new Set([...state.targets, ...(targets ?? [])]),
                  ];
                }
                return "";
              }, ctx);
              if (refusal) return fail(refusal);
              const result = await api.executeTool(
                name,
                args,
                ctx,
                callOptions,
              );
              const bytes = new TextEncoder().encode(
                JSON.stringify(
                  result.structuredOutput ?? result.diagnostics ?? [],
                ),
              ).byteLength;
              const overflow = await api.commit(async (tx) => {
                const state = await tx.doc(ScriptAdmission, api.taskId);
                if (!Object.hasOwn(state.resultSizes, key)) {
                  state.resultSizes[key] = bytes;
                  state.returnedBytes += bytes;
                }
                if (bytes > 256 * 1024 || state.returnedBytes > 1024 * 1024)
                  state.stopped = "script_result_limit";
                return state.stopped;
              }, ctx);
              return overflow ? fail(overflow) : result;
            };
            const call = serial.then(execute);
            serial = call.then(
              () => {},
              () => {},
            );
            return call;
          },
        },
        context,
      );
      // Pi retains detailed call records outside the model-visible content.
      // The Run projection exposes them; the model only needs counts and errors.
      ended = true;
      const state = await api.snapshot(ScriptAdmission, api.taskId, context);
      if (state?.stopped) return { ...result, ...fail(state.stopped) };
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
