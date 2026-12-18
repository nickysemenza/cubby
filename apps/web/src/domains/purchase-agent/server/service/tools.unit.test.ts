import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ToolTask,
  type HookApi,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { fromAny, fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import type { RunServices } from "./environment";
import { continueMailImportOnYield, runAgentTools } from "./tools";
import { handoffWork } from "./work-item-context";

function fakeApi(): ToolExecutionApi & HookApi {
  const memos = new Map<string, unknown>();
  return fromPartial<ToolExecutionApi & HookApi>({
    taskId: fromAny(1),
    memo: async (name: string, ...rest: unknown[]) => {
      if (rest.length === 2 && !memos.has(name)) memos.set(name, rest[0]);
      return fromAny(memos.get(name));
    },
  });
}
function rethrowToolError(error: unknown): never {
  throw error instanceof Error
    ? error
    : new Error("Unexpected tool failure", { cause: error });
}

const tools = (services: RunServices) =>
  runAgentTools(
    () => services,
    async () => ({ generation: "synthetic-generation", sequence: 1 }),
    "photo_inventory",
    rethrowToolError,
  );
describe("run agent tool behavior", () => {
  // Claims must refresh liveness without a model progress call; replay must
  // not publish a new progress sequence or repeat its work.
  it("preserves a successful Mail claim through progress failure and replay", async () => {
    const reports: Parameters<RunServices["updateAgentProgress"]>[0][] = [];
    const failures: unknown[] = [];
    const unavailable = new Error("Synthetic progress write unavailable");
    let progressAttempts = 0;
    let claims = 0;
    const services = fromPartial<RunServices>({
      claimNextWork: async () => {
        claims++;
        return { kind: "email", email: { subject: "  Synthetic receipt  " } };
      },
      updateAgentProgress: async (
        report: Parameters<RunServices["updateAgentProgress"]>[0],
      ) => {
        if (progressAttempts++ === 0) throw unavailable;
        reports.push(report);
        return { recorded: true };
      },
    });
    const claim = runAgentTools(
      () => services,
      async () => ({ generation: "original-generation", sequence: 2 }),
      "mail_import",
      (error) => {
        failures.push(error);
      },
    ).find((candidate) => candidate.name === "claim_next_import_work");
    if (!claim) throw new Error("Missing Mail claim tool");
    const api = fakeApi();
    const result = await claim.execute({}, api, BACKGROUND_CONTEXT);
    expect(result.control).toBeUndefined();
    expect(failures).toEqual([unavailable]);
    expect(await claim.execute({}, api, BACKGROUND_CONTEXT)).toEqual(result);
    expect(await claim.execute({}, api, BACKGROUND_CONTEXT)).toEqual(result);
    expect(claims).toBe(1);
    expect(reports).toEqual([
      {
        eventId: expect.any(String),
        generation: "original-generation",
        sequence: 2,
        phase: "investigating",
        currentItem: "Synthetic receipt",
        detail: "Processing admitted Email evidence",
      },
    ]);
  });
  it("continues a premature Mail answer with the next durable claim and preserves replay", async () => {
    let claims = 0;
    const services: Pick<RunServices, "claimNextWork" | "loadScope"> = {
      loadScope: async () => ({
        purpose: "mail_import",
        agentId: "synthetic-agent",
        generation: "synthetic-generation",
      }),
      claimNextWork: async () => {
        claims++;
        return {
          kind: "email",
          email: {
            mailboxId: "synthetic-mailbox",
            messageId: "synthetic-return",
          },
        };
      },
    };
    const api = fakeApi();
    const first = await continueMailImportOnYield({
      services,
      api,
      context: BACKGROUND_CONTEXT,
      generation: "synthetic-generation",
    });
    expect(first?.continue).toContain("synthetic-return");
    expect(first?.continue).toContain("resolve this Email unresolved");
    expect(
      await continueMailImportOnYield({
        services,
        api,
        context: BACKGROUND_CONTEXT,
        generation: "synthetic-generation",
      }),
    ).toEqual(first);
    expect(claims).toBe(1);
  });

  it.each(["none", "stopped"])(
    "allows settlement when the claim returns %s",
    async (kind) => {
      expect(
        await continueMailImportOnYield({
          services: {
            loadScope: async () => ({
              purpose: "mail_import",
              agentId: "synthetic-agent",
              generation: "synthetic-generation",
            }),
            claimNextWork: async () => ({ kind }),
          },
          api: fakeApi(),
          context: BACKGROUND_CONTEXT,
          generation: "synthetic-generation",
        }),
      ).toBeUndefined();
    },
  );

  it("does not claim work from a superseded generation", async () => {
    let claims = 0;
    const result = await continueMailImportOnYield({
      services: {
        loadScope: async () => ({
          purpose: "mail_import",
          agentId: "synthetic-agent",
          generation: "replacement-generation",
        }),
        claimNextWork: async () => {
          claims++;
          return { kind: "email" };
        },
      },
      api: fakeApi(),
      context: BACKGROUND_CONTEXT,
      generation: "old-generation",
    });
    expect(result).toBeUndefined();
    expect(claims).toBe(0);
  });

  it("preserves a live v1 tool call's identity and replay checkpoint", () => {
    const input = { assistant: 1, callId: "synthetic-call" };
    const checkpoint = {
      phase: "execute",
      arguments: { quantity: 2 },
      replay: "safe",
    };
    expect(ToolTask.definition.migrate?.(input, checkpoint, 1)).toEqual({
      input: { kind: "model", ...input },
      checkpoint,
    });
    expect(input).toEqual({ assistant: 1, callId: "synthetic-call" });
  });

  it.each(["mail_import", "photo_inventory"] as const)(
    "respects %s settlement for an empty claim",
    async (purpose) => {
      const claim = runAgentTools(
        () =>
          fromPartial<RunServices>({
            claimNextWork: async () => ({ kind: "none" }),
            updateAgentProgress: async () => ({ recorded: true }),
          }),
        async () => ({ generation: "synthetic-generation", sequence: 1 }),
        purpose,
        rethrowToolError,
      ).find((t) => t.name === "claim_next_import_work");
      if (!claim) throw new Error("Missing claim");
      const result = await claim.execute({}, fakeApi(), BACKGROUND_CONTEXT);
      expect(result.control?.terminate === true).toBe(
        purpose === "mail_import",
      );
    },
  );
  it("ends the submission when a claim finds the run already stopped", async () => {
    const tool = tools(
      fromPartial<RunServices>({
        claimNextWork: async () => ({
          kind: "stopped",
          status: "needs_review",
        }),
      }),
    ).find((candidate) => candidate.name === "claim_next_import_work");
    if (!tool) throw new Error("Missing photo work claim");
    const result = await tool.execute({}, fakeApi(), BACKGROUND_CONTEXT);
    expect(result.control?.terminate).toBe(true);
    expect(result.output).toEqual([
      {
        type: "text",
        text: JSON.stringify({ kind: "stopped", status: "needs_review" }),
      },
    ]);
  });
  it("keeps a Mail batch running unless a provider failure blocks it", async () => {
    let stops = 0;
    const services = fromPartial<RunServices>({
      loadScope: async () => ({
        purpose: "mail_import",
        agentId: "synthetic-agent",
        generation: "synthetic-generation",
      }),
      stopForReview: async () => {
        stops++;
        return { findingId: null };
      },
    });
    const stop = tools(services).find(
      (tool) => tool.name === "stop_import_run_for_review",
    );
    const call = (reason: string) =>
      stop!.execute(
        { operationId: `stop-${reason}`, reason },
        fakeApi(),
        BACKGROUND_CONTEXT,
      );
    const refused = await call("other");
    expect(stops).toBe(0);
    expect(refused).not.toHaveProperty("control");
    expect(JSON.stringify(refused)).toContain("mail_resolve");
    const stopped = await call("provider_failure");
    expect(stops).toBe(1);
    expect(stopped).toHaveProperty("control", { terminate: true });
  });
});

describe("Mail claim handoff", () => {
  const next = {
    kind: "email",
    email: {
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-next",
      subject: "Synthetic next",
    },
    read: { content: { bodyText: "Synthetic claimed body" } },
  };
  const claimTool = (current: { mailboxId: string; messageId: string }) => {
    const services = fromPartial<RunServices>({
      claimNextWork: async () => next,
      updateAgentProgress: async () => ({ recorded: true }),
    });
    const claim = runAgentTools(
      () => services,
      async () => ({ generation: "synthetic-generation", sequence: 1 }),
      "mail_import",
      rethrowToolError,
      undefined,
      undefined,
      () => current,
    ).find((candidate) => candidate.name === "claim_next_import_work");
    if (!claim) throw new Error("Missing Mail claim tool");
    return claim;
  };
  const api = (input: { kind: string }) => {
    const base = fakeApi();
    return fromPartial<ToolExecutionApi & HookApi>({
      ...base,
      memo: base.memo,
      taskId: base.taskId,
      getTask: async () => fromAny({ input }),
    });
  };

  it("starts a new context when a model claim reaches another Email", async () => {
    const result = await claimTool({
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-previous",
    }).execute({}, api({ kind: "model" }), BACKGROUND_CONTEXT);
    const handoff = result.control?.handoff;
    expect(handoff && handoffWork(handoff)).toMatchObject({
      ...next,
      importTool: "purchase_import.prepare",
    });
    expect(JSON.stringify(result.output)).not.toContain(
      "Synthetic claimed body",
    );
  });

  it("keeps the context for a re-claim and for nested continuation claims", async () => {
    const same = await claimTool({
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-next",
    }).execute({}, api({ kind: "model" }), BACKGROUND_CONTEXT);
    expect(same.control).toBeUndefined();
    expect(JSON.stringify(same.output)).toContain("Synthetic claimed body");
    const nested = await claimTool({
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-previous",
    }).execute({}, api({ kind: "nested" }), BACKGROUND_CONTEXT);
    expect(nested.control).toBeUndefined();
    expect(JSON.stringify(nested.output)).toContain("Synthetic claimed body");
  });
});
