import type { MemberPiChange } from "@cubby/schemas/member-pi";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { fromAny } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import { MCP_TOOL_DESCRIPTIONS } from "~/contracts/mcp-tools";
import type { Database } from "~/server/db";
import type { Principal } from "~/server/http/authenticate";

import {
  bindingsWithKernelExecutor,
  mcpTestPrincipal,
  observedMcpRuntime,
} from "../testing/mcp-test-utils";
import type { McpEntityExecutor } from "./kernel-actions";
import {
  bindMemberPiApproval,
  bindMemberPiPrincipal,
  gateMemberPiCall,
  type MemberPiBinding,
  memberPiBindingOf,
} from "./member-pi-gate";
import { registerMcpTools } from "./tools/tool-registration";

const nullKernel = {
  entityKernel: {
    // SAFETY: a pool-bound stand-in; the runner's after-commit work runs at once.
    db: fromAny<Database, object>({}),
    actorContext: null,
    usdaClient: null,
    upcLookupClient: null,
    services: null,
  },
};

function server(execute: McpEntityExecutor) {
  const mcp = new McpServer({ name: "test", version: "1.0.0" });
  registerMcpTools(
    mcp,
    bindingsWithKernelExecutor(execute),
    MCP_TOOL_DESCRIPTIONS,
    observedMcpRuntime({}),
  );
  return mcp;
}

/** Call one tool with exactly `principal`, so its member Pi binding holds. */
async function call(
  mcp: McpServer,
  principal: Principal,
  name: string,
  args: Record<string, unknown>,
) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) =>
    send(message, {
      ...options,
      authInfo: {
        token: "",
        clientId: "test",
        scopes: [],
        extra: { principal },
      },
    });
  await Promise.all([
    mcp.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await Promise.allSettled([client.close(), mcp.close()]);
  }
}

const stagedChange = (id: string): MemberPiChange => ({
  id,
  status: "pending",
  call: { tool: "entity", action: "delete", input: {} },
  classification: { risk: "approve", reason: "delete", detail: "synthetic" },
  summary: "synthetic",
  records: [],
  provenance: "member",
  undo: null,
  receipt: null,
  error: null,
  createdAt: new Date(0).toISOString(),
  decidedAt: null,
});

function fakeBinding(overrides: Partial<MemberPiBinding> = {}) {
  const events: string[] = [];
  const binding: MemberPiBinding = {
    leased: new Set(["TSK-2ABC"]),
    stillLeased: async () => true,
    tainted: vi.fn(async () => false),
    stage: vi.fn(async ({ name }) => {
      events.push(`stage:${name}`);
      return stagedChange("00000000-0000-4000-8000-000000000001");
    }),
    snapshot: vi.fn(async () => {
      events.push("snapshot");
      return { name: "Old synthetic chore" };
    }),
    recordAuto: vi.fn(async () => {
      events.push("recordAuto");
      return "00000000-0000-4000-8000-000000000002";
    }),
    failAuto: vi.fn(async () => {
      events.push("failAuto");
    }),
    ...overrides,
  };
  return { binding, events };
}

const piPrincipal = (binding: MemberPiBinding) =>
  bindMemberPiPrincipal(mcpTestPrincipal({}, nullKernel), binding);

const updated = {
  action: "update",
  entity: "task",
  item: { id: "TSK-2ABC", name: "Synthetic chore" },
  appliedFields: ["name"],
  sideEffects: {},
};

describe("member Pi gate in the MCP adapter", () => {
  it("refuses a composite before taking an automatic Undo snapshot", async () => {
    const { binding, events } = fakeBinding();
    await expect(
      gateMemberPiCall(piPrincipal(binding), () => ({
        name: "entity.update",
        kind: "mutation",
        declared: undefined,
        openWorld: false,
        destructive: false,
        composite: true,
        args: {
          entity: "task",
          id: "TSK-2ABC",
          data: { name: "Synthetic chore" },
        },
      })),
    ).rejects.toThrow("A composite cannot run automatically");
    expect(events).toEqual([]);
  });

  it("binds the exact member approval and still honors the registered ceiling", async () => {
    const input = {
      entity: "task",
      id: "TSK-2ABC",
      data: { name: "Synthetic chore" },
    };
    const approved = bindMemberPiApproval(mcpTestPrincipal({}, nullKernel), {
      tool: "entity",
      action: "update",
      input,
    });
    const facts = {
      name: "entity.update",
      kind: "mutation",
      declared: "approve",
      openWorld: false,
      destructive: false,
      args: input,
    } as const;
    await expect(gateMemberPiCall(approved, () => facts)).resolves.toEqual({
      kind: "run",
    });
    await expect(
      gateMemberPiCall(approved, () => ({ ...facts, declared: "never" })),
    ).rejects.toThrow("stays with the member");
    await expect(
      gateMemberPiCall(approved, () => ({
        ...facts,
        args: { ...input, id: "TSK-9ZZZ" },
      })),
    ).rejects.toThrow("differs from the member's approval");
    const readFacts = vi.fn(() => facts);
    await expect(gateMemberPiCall({ ...approved }, readFacts)).resolves.toEqual(
      {
        kind: "run",
      },
    );
    expect(readFacts).not.toHaveBeenCalled();
  });

  it("refuses approval from a member Pi session or a delegated Run", () => {
    const { binding } = fakeBinding();
    const delegated = mcpTestPrincipal(
      {},
      {
        purchaseAgent: { runId: "x", grantId: "y" },
      },
    );
    const { call } = stagedChange("synthetic");
    expect(() => bindMemberPiApproval(piPrincipal(binding), call)).toThrow(
      "Only the member may approve a Pi call",
    );
    expect(() => bindMemberPiApproval(delegated, call)).toThrow(
      "Only the member may approve a Pi call",
    );
  });

  it("stages an approval-class write without running its writer", async () => {
    const execute = vi.fn<McpEntityExecutor>();
    const { binding } = fakeBinding();
    const result = await call(server(execute), piPrincipal(binding), "entity", {
      action: "delete",
      input: { entity: "task", ids: ["TSK-2ABC"] },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      staged: true,
      reason: "delete",
    });
    expect(execute).not.toHaveBeenCalled();
    expect(binding.stage).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "entity.delete",
        args: expect.objectContaining({ ids: ["TSK-2ABC"] }),
      }),
    );
  });

  it("refuses untrusted reads before any handler", async () => {
    const execute = vi.fn<McpEntityExecutor>();
    const { binding } = fakeBinding({ leased: new Set(["EML-4GHJ"]) });
    const read = await call(
      server(execute),
      piPrincipal(binding),
      "entity_read",
      {
        action: "get",
        input: { entity: "email", id: "EML-4GHJ" },
      },
    );
    expect(read.isError).toBe(true);
    expect(JSON.stringify(read.content)).toContain("untrusted text");
    expect(execute).not.toHaveBeenCalled();
    expect(binding.stage).not.toHaveBeenCalled();
  });

  it("records Undo before an automatic edit runs", async () => {
    const execute = vi.fn<McpEntityExecutor>(async (_context, command) => {
      events.push(`write:${command.action}`);
      return updated;
    });
    const { binding, events } = fakeBinding();
    const result = await call(server(execute), piPrincipal(binding), "entity", {
      action: "update",
      input: {
        entity: "task",
        id: "TSK-2ABC",
        data: { name: "Synthetic chore" },
      },
    });
    expect(result.isError).not.toBe(true);
    expect(events).toEqual(["snapshot", "recordAuto", "write:update"]);
    expect(binding.recordAuto).toHaveBeenCalledWith(
      expect.objectContaining({
        undo: {
          entity: "task",
          id: "TSK-2ABC",
          before: { name: "Old synthetic chore" },
          after: { name: "Synthetic chore" },
        },
      }),
    );
  });

  it("marks the Undo row failed when the automatic writer fails", async () => {
    const execute = vi.fn<McpEntityExecutor>(async () => {
      throw new Error("synthetic writer failure");
    });
    const { binding, events } = fakeBinding();
    const result = await call(server(execute), piPrincipal(binding), "entity", {
      action: "update",
      input: {
        entity: "task",
        id: "TSK-2ABC",
        data: { name: "Synthetic chore" },
      },
    });
    expect(result.isError).toBe(true);
    expect(events).toEqual(["snapshot", "recordAuto", "failAuto"]);
  });

  it("stages the same edit once the session is tainted", async () => {
    const execute = vi.fn<McpEntityExecutor>();
    const { binding } = fakeBinding({ tainted: vi.fn(async () => true) });
    const result = await call(server(execute), piPrincipal(binding), "entity", {
      action: "update",
      input: {
        entity: "task",
        id: "TSK-2ABC",
        data: { name: "Synthetic chore" },
      },
    });
    expect(result.structuredContent).toMatchObject({ staged: true });
    expect(binding.stage).toHaveBeenCalledWith(
      expect.objectContaining({
        classification: expect.objectContaining({ reason: "tainted_session" }),
      }),
    );
    expect(execute).not.toHaveBeenCalled();
    expect(binding.snapshot).not.toHaveBeenCalled();
  });

  it("stages an automatic edit whose prior value cannot be read", async () => {
    const execute = vi.fn<McpEntityExecutor>();
    const { binding } = fakeBinding({ snapshot: vi.fn(async () => null) });
    const result = await call(server(execute), piPrincipal(binding), "entity", {
      action: "update",
      input: {
        entity: "task",
        id: "TSK-2ABC",
        data: { name: "Synthetic chore" },
      },
    });
    expect(result.structuredContent).toMatchObject({ staged: true });
    expect(execute).not.toHaveBeenCalled();
  });

  it("binds Pi status to the minted principal only", () => {
    const { binding } = fakeBinding();
    const bound = piPrincipal(binding);
    expect(memberPiBindingOf(bound)).toBe(binding);
    // Attribution alone claims nothing.
    const claimed = mcpTestPrincipal({}, nullKernel);
    expect(
      memberPiBindingOf({
        ...claimed,
        context: {
          ...claimed.context,
          actorContext: {
            ...claimed.context.actorContext,
            agentId: "member-pi:RUN-2ABC",
          },
        },
      }),
    ).toBeUndefined();
    expect(() =>
      bindMemberPiPrincipal(
        mcpTestPrincipal({}, { purchaseAgent: { runId: "x", grantId: "y" } }),
        binding,
      ),
    ).toThrow(/delegation/u);
  });

  it("enforces live leases and denies broad activity reads on activity_read.record_checks", async () => {
    const stillLeased = vi
      .fn<MemberPiBinding["stillLeased"]>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const { binding } = fakeBinding({ stillLeased });
    const principal = piPrincipal(binding);
    const recordChecksCall = (id: string) => ({
      name: "activity_read.record_checks",
      kind: "query" as const,
      declared: undefined,
      openWorld: false,
      destructive: false,
      args: { id },
    });

    await expect(
      gateMemberPiCall(principal, () => recordChecksCall("TSK-2ABC")),
    ).resolves.toEqual({ kind: "run" });
    await expect(
      gateMemberPiCall(principal, () => recordChecksCall("TSK-2ABC")),
    ).rejects.toThrow(/no longer open/u);
    await expect(
      gateMemberPiCall(principal, () => recordChecksCall("TSK-9ZZZ")),
    ).rejects.toThrow(/Select this record/u);
    await expect(
      gateMemberPiCall(principal, () => ({
        name: "activity_read.causes",
        kind: "query",
        declared: undefined,
        openWorld: false,
        destructive: false,
        args: {},
      })),
    ).rejects.toThrow(/untrusted text/u);
    expect(stillLeased).toHaveBeenCalledTimes(2);
    expect(binding.stage).not.toHaveBeenCalled();
  });
});
