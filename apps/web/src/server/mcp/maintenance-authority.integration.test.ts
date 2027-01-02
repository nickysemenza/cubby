import { buildActorContext } from "@cubby/schemas/context";
import {
  type RecordMaintenanceOccurrenceInput,
  maintenanceOccurrenceOut,
} from "@cubby/schemas/household-maintenance";
import { runEntityId, userId } from "@cubby/schemas/identifiers";
import { CallToolResultSchema } from "@modelcontextprotocol/core";
import { eq } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withMcpRequestDatabase } from "tooling/test/mcp-request-database";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { startPhotoInventoryRun } from "~/domains/photo-import/server/repo/run/photo-run";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import {
  PURCHASE_AGENT_OAUTH_CLIENT_ID,
  findActivePurchaseAgentGrant,
} from "~/domains/run/server/repo/agent-auth";
import { loadRunScope } from "~/domains/run/server/repo/run-control";
import { readTask } from "~/domains/task/server/repo/crud";
import { MCP_RESOURCE, OAUTH_ISSUER } from "~/lib/auth-constants";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { oauthRefreshToken } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { auditLog, run, task } from "~/server/db/schema";
import {
  createAuthenticator,
  delegatedRunHolds,
  isChallenge,
  MCP_AUTH,
  systemPrincipal,
} from "~/server/http/authenticate";
import {
  createRequestContext,
  requireActor,
} from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  createMcpTokenVerifier,
  createUnauthorizedResponse,
} from "./auth-verifier";
import {
  handleMcpHttpRequest,
  type McpServe,
  serveMcpWithPrincipal,
} from "./http-handler";
import type { ToolArguments } from "./tools/tool-registration";

const unauthorized = createUnauthorizedResponse(MCP_RESOURCE);
const authenticatedContext: Parameters<
  typeof createAuthenticator
>[0]["context"] = async (options) =>
  requireActor(await createRequestContext(options));
const unexpectedCredential = async (): Promise<never> => {
  throw new Error("This fixture only accepts connected OAuth credentials");
};

const record = (input: RecordMaintenanceOccurrenceInput) => ({
  action: "record_maintenance_occurrence",
  input,
});
const rename = (id: string, name: string) => ({
  action: "update",
  input: { entity: "task", id, data: { name } },
});
const clientA = "synthetic-connected-a";
const clientB = "synthetic-connected-b";
const controlName = "Synthetic rename control";
const protocolVersion = "2026-07-28";

describe("connected maintenance authority over MCP", () => {
  const ctx = withTestDb("mcp");

  async function world() {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const { output: project } = await createRepoIdentity(ctx, "project", {
      name: "Synthetic annual filter maintenance",
      kind: "household",
    });
    const { output: control } = await createRepoIdentity(ctx, "task", {
      name: controlName,
      trade: "other",
    });
    return {
      party,
      control,
      facts: {
        projectId: project.id,
        name: "Replace synthetic filter",
        trade: "mechanical",
        completedOn: "2030-03-02",
        evidenceRef: "synthetic:filter-change:2030-03-02",
      } satisfies RecordMaintenanceOccurrenceInput,
    };
  }

  function connected(context = authenticatedContext) {
    const accepted = new Map([
      [clientA, { sub: ctx.actor.userId, azp: clientA, sid: "synthetic-a" }],
      [clientB, { sub: ctx.actor.userId, azp: clientB, sid: "synthetic-b" }],
    ]);
    const authenticate = createAuthenticator({
      getSession: unexpectedCredential,
      verifyApiKey: unexpectedCredential,
      delegationHolds: unexpectedCredential,
      context,
      verifyMcpToken: createMcpTokenVerifier({
        verifyAccessToken: async (token) => {
          const claims = accepted.get(token);
          if (!claims)
            throw new TypeError("Access token refused by fixture verifier");
          return claims;
        },
        verificationOptions: {
          jwksFetch: async () => ({ keys: [] }),
          verifyOptions: { audience: MCP_RESOURCE, issuer: OAUTH_ISSUER },
        },
        reportRejection: () => {},
      }),
    });
    const serve: McpServe = async (request, progress) => {
      const principal = await authenticate(request, MCP_AUTH, {
        onVerified: progress.authenticated,
      });
      return isChallenge(principal)
        ? unauthorized()
        : serveMcpWithPrincipal(progress, principal);
    };
    return {
      accepted,
      call: (token: string, args: ToolArguments, name?: string) =>
        send(token, args, { serve, name }),
    };
  }

  const send = (
    token: string,
    args: ToolArguments,
    { name = "entity", serve }: { name?: string; serve?: McpServe } = {},
  ) =>
    withMcpRequestDatabase(ctx.db, () =>
      handleMcpHttpRequest(
        new Request("https://cubby.example.test/api/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-protocol-version": protocolVersion,
            "mcp-method": "tools/call",
            "mcp-name": name,
            "x-forwarded-user-agent": "member-session:untrusted-client-label",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name,
              arguments: args,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": protocolVersion,
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": {
                  name: "synthetic",
                  version: "1",
                },
              },
            },
          }),
        }),
        serve,
      ),
    );

  async function result(response: Response) {
    const body: unknown = await response.json();
    expect({ status: response.status, body }).toMatchObject({ status: 200 });
    return z.object({ result: CallToolResultSchema }).parse(body).result;
  }

  async function occurrence(response: Promise<Response>) {
    const reply = await result(await response);
    expect(reply.isError ? reply.content : null).toBeNull();
    return maintenanceOccurrenceOut.parse(reply.structuredContent);
  }

  async function taskWrites() {
    return getDb(ctx.db)
      .select({
        entityId: auditLog.entityId,
        action: auditLog.action,
        userId: auditLog.userId,
        channel: auditLog.channel,
        oauthClientId: auditLog.oauthClientId,
        runId: auditLog.runId,
      })
      .from(auditLog)
      .where(eq(auditLog.entityKind, "task"))
      .orderBy(auditLog.id);
  }

  it("records, replays and corrects under separate credentials for the same member", async () => {
    const { control, facts } = await world();
    const context = vi.fn(authenticatedContext);
    const { accepted, call } = connected(context);
    const created = await occurrence(call(clientA, record(facts)));
    expect(context).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: expect.objectContaining({
          userId: ctx.actor.userId,
          oauthClientId: clientA,
          agentId: `member-session:${clientA}`,
        }),
      }),
    );
    if (created.status !== "created") throw new Error(JSON.stringify(created));
    const saved = await readTask(ctx.db, created.taskId);
    expect(saved).toMatchObject({
      name: facts.name,
      projectId: facts.projectId,
      completedOn: facts.completedOn,
      status: "done",
    });
    const [row] = await getDb(ctx.db)
      .select({ id: task.id })
      .from(task)
      .where(eq(task.shortcode, created.taskId));
    const afterCreate = await taskWrites();
    expect(afterCreate.filter(({ entityId }) => entityId === row?.id)).toEqual([
      expect.objectContaining({
        action: "create",
        userId: ctx.actor.userId,
        channel: "mcp",
        oauthClientId: clientA,
        runId: null,
      }),
    ]);

    // The first response can be lost; either connected client can retry.
    for (const credential of [clientA, clientB])
      expect(await occurrence(call(credential, record(facts)))).toEqual({
        ...created,
        status: "existing",
      });
    expect(await taskWrites()).toEqual(afterCreate);

    expect(
      (
        await result(
          await call(clientB, rename(control.id, "Renamed synthetic control")),
        )
      ).isError,
    ).not.toBe(true);
    expect(await readTask(ctx.db, control.id)).toMatchObject({
      name: "Renamed synthetic control",
    });

    const correct = {
      action: "correct_maintenance_occurrence",
      input: created.correction,
    };
    const corrected = {
      status: "corrected",
      taskId: created.taskId,
      projectId: facts.projectId,
    };
    expect(await occurrence(call(clientB, correct))).toEqual(corrected);
    expect(await readTask(ctx.db, created.taskId)).toBeNull();
    const afterCorrection = await taskWrites();
    expect(
      afterCorrection.filter(
        ({ entityId, action }) => entityId === row?.id && action === "delete",
      ),
    ).toEqual([
      expect.objectContaining({
        oauthClientId: clientB,
        userId: ctx.actor.userId,
      }),
    ]);
    expect(await occurrence(call(clientA, correct))).toEqual(corrected);
    expect(await occurrence(call(clientB, record(facts)))).toEqual(corrected);
    expect(await taskWrites()).toEqual(afterCorrection);

    accepted.delete(clientA);
    for (const args of [
      record(facts),
      record({
        ...facts,
        completedOn: "2030-03-03",
        evidenceRef: "synthetic:other-day",
      }),
      correct,
      rename(control.id, "Revoked rename"),
    ]) {
      expect((await call(clientA, args)).status).toBe(401);
    }
    expect(await taskWrites()).toEqual(afterCorrection);
    expect(await readTask(ctx.db, control.id)).toMatchObject({
      name: "Renamed synthetic control",
    });
    expect(await occurrence(call(clientB, record(facts)))).toEqual(corrected);
  });

  it("opens a connected Member session and undoes its maintenance log from the Task record", async () => {
    const { control, facts } = await world();
    const { call } = connected();
    const session = await result(
      await call(
        clientA,
        {
          action: "member_session_start",
          input: { records: [facts.projectId] },
        },
        "run",
      ),
    );
    expect(session.isError).not.toBe(true);
    expect(session.structuredContent).toMatchObject({
      records: [facts.projectId],
      run: expect.any(String),
    });
    const created = await occurrence(call(clientA, record(facts)));
    if (created.status !== "created") throw new Error(JSON.stringify(created));
    const requestContext = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const browser = (agentId?: string) =>
      createOperationDispatch({
        authenticate: async () =>
          systemPrincipal(
            {
              ...requestContext,
              actorContext: buildActorContext(ctx.actor.userId, "web", {
                agentId,
              }),
            },
            { channel: "browser", credential: "cookie" },
          ),
      }).handleOperationRequest;
    const post = (
      http: ReturnType<typeof browser>,
      operation: string,
      taskId = created.taskId,
    ) =>
      http(
        new Request(`https://cubby.example.test/api/operations/${operation}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-cubby-surface": "browser",
            "idempotency-key": crypto.randomUUID(),
          },
          body: JSON.stringify({ operation, input: { taskId } }),
        }),
      );

    const http = browser();
    const availability = "task.maintenanceUndoAvailable";
    const undo = "task.undoMaintenanceOccurrence";
    for (const op of ["start", "read", "send", "decide", "undo", "end"]) {
      expect((await post(http, `memberPi.${op}`)).status).toBe(404);
    }
    expect(
      await (await post(http, availability, control.id)).json(),
    ).toMatchObject({ ok: true, data: false });
    expect(await (await post(http, availability)).json()).toMatchObject({
      ok: true,
      data: true,
    });
    const otherActor = browser("pi:synthetic");
    expect(await (await post(otherActor, availability)).json()).toMatchObject({
      ok: true,
      data: false,
    });
    expect((await post(otherActor, undo)).ok).toBe(false);
    expect(await readTask(ctx.db, created.taskId)).not.toBeNull();

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await (await post(http, undo)).json()).toMatchObject({
        ok: true,
        data: { status: "corrected", taskId: created.taskId },
      });
    }
    expect(await readTask(ctx.db, created.taskId)).toBeNull();
    expect(await (await post(http, availability)).json()).toMatchObject({
      ok: true,
      data: false,
    });
  });

  it("refuses a mismatched client identity and a verified login without household access", async () => {
    const { facts } = await world();
    const mismatched = connected(async (options) => {
      const built = await authenticatedContext(options);
      // Even a verified member's context must bind the actor to its OAuth client.
      return {
        ...built,
        actorContext: {
          ...built.actorContext,
          agentId: `member-session:${clientB}`,
        },
      };
    });
    const before = await taskWrites();
    const refused = await result(await mismatched.call(clientA, record(facts)));
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain(
      "Use the member's own session",
    );
    // Claims can verify for a login which has no household Ledger Party.
    const { accepted, call } = connected();
    accepted.set("synthetic-other-member", {
      sub: userId.parse("synthetic-outsider"),
      azp: clientA,
      sid: "synthetic-outside-session",
    });
    expect((await call("synthetic-other-member", record(facts))).status).toBe(
      401,
    );
    expect(await taskWrites()).toEqual(before);
  });

  it("keeps a live delegated credential outside maintenance authority and rejects it after grant revocation", async () => {
    const { party, control, facts } = await world();
    const db = getDb(ctx.db);
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const grant = await findActivePurchaseAgentGrant(ctx.db, ctx.actor.userId);
    if (!grant) throw new Error("Expected a synthetic grant");
    const { id: runId, publicId } = await startPhotoInventoryRun(ctx.db, {
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
    });
    const generation = crypto.randomUUID();
    await db
      .update(run)
      .set({ dispatchEventId: generation, status: "running" })
      .where(eq(run.id, runId));
    const passToken = crypto.randomUUID();
    const delegatedAuthenticate = createAuthenticator({
      getSession: unexpectedCredential,
      verifyApiKey: unexpectedCredential,
      context: authenticatedContext,
      verifyMcpToken: async (request) =>
        request.headers.get("authorization") === "Bearer synthetic-delegated"
          ? {
              userId: ctx.actor.userId,
              sessionId: null,
              clientId: PURCHASE_AGENT_OAUTH_CLIENT_ID,
              purchaseAgentRunId: runId,
              purchaseAgentGrantId: grant.id,
              purchaseAgentGeneration: generation,
              purchaseAgentPassToken: passToken,
              purchaseAgentModel: "synthetic-model",
            }
          : null,
      delegationHolds: async (context, delegation, resolvedParty) => {
        const actorUserId = context.actorContext.userId;
        const activeGrant = await findActivePurchaseAgentGrant(
          context.db,
          actorUserId,
          delegation.grantId,
        );
        if (!activeGrant) return false;
        const [scope, resolved] = await Promise.all([
          loadRunScope(context.db, runEntityId.parse(delegation.runId)),
          resolvedParty !== undefined ? resolvedParty : context.currentParty(),
        ]);
        return (
          scope.public.status === "running" &&
          scope.deletedAt === null &&
          scope.retiredAt === null &&
          Boolean(delegation.generation) &&
          scope.public.dispatchEventId === delegation.generation &&
          delegatedRunHolds(scope, actorUserId, resolved)
        );
      },
    });
    const delegatedServe: McpServe = async (request, progress) => {
      const principal = await delegatedAuthenticate(request, MCP_AUTH, {
        onVerified: progress.authenticated,
      });
      return isChallenge(principal)
        ? unauthorized()
        : serveMcpWithPrincipal(progress, principal);
    };
    const call = (args: ToolArguments, name = "entity") =>
      send("synthetic-delegated", args, { name, serve: delegatedServe });

    const before = await taskWrites();
    const refused = await result(await call(record(facts)));
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain(
      "requires the member's own session",
    );
    const delegatedRename = await result(
      await call({
        ...rename(control.id, "Delegated rename"),
        _runExecution: { runId, generation, operationId: "synthetic-rename" },
      }),
    );
    expect(delegatedRename.isError).toBe(true);
    expect(JSON.stringify(delegatedRename.content)).toContain("not assigned");
    const approval = await result(
      await call(
        { action: "approve_groups", input: { runId: publicId } },
        "run",
      ),
    );
    expect(approval.isError).toBe(true);
    expect(JSON.stringify(approval.content)).toContain(
      "requires the member's own session",
    );
    expect(await taskWrites()).toEqual(before);
    expect(await readTask(ctx.db, control.id)).toMatchObject({
      name: controlName,
    });

    await db
      .update(oauthRefreshToken)
      .set({ revoked: new Date() })
      .where(eq(oauthRefreshToken.id, grant.id));
    expect((await call(record(facts))).status).toBe(401);
    expect(await taskWrites()).toEqual(before);
  });
});
