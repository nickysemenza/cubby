import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import { runShortcode, userId, type RunId } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { mailboxDiscoveryInput } from "@cubby/schemas/mailbox-research";
import type { RunCommandId } from "@cubby/schemas/run-commands";
import { runPurpose, type RunPurpose } from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { startPhotoInventoryRun } from "~/domains/photo-import/server/repo/run/photo-run";
import { readMail } from "~/domains/purchase-import/server/operations/mail-tool";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { admitMailImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { proxyPurchaseAgentRequest } from "~/domains/purchase-import/server/service/agent-proxy";
import {
  loadRunCommandStates,
  readRunCommands,
} from "~/domains/run/server/repo/run-commands";
import {
  controlRun,
  loadAgentMcpAuth,
} from "~/domains/run/server/repo/run-control";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  email,
  photoRunImage,
  runControlEvent,
  runStep,
  run as runTable,
} from "~/server/db/schema";
import { delegatedRunHolds, systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";
import { controlWorkflowRun } from "~/server/workflows/runs/control";
import { readRunConversation } from "~/server/workflows/runs/run-purposes";

import { runCommandOperation } from "./run-command";
import { runHandlers } from "./run.server";

const MAILBOX = "synthetic-owner-mailbox";
const BODY = "Synthetic private body";

// Failure modes: a household member is refused the other's Run; a Run one
// member restarts starts reading the other's mail and grant; a member, or an
// agent acting for one, reads the other's private mail or transcript because
// it may control the Run; a delegated agent controls a Run it does not own.
describe("one household member acting on the other's Run", () => {
  const ctx = withTestDb();
  const agentFetch = vi.fn(async (_request: Request) => new Response("{}"));

  beforeEach(() => {
    agentFetch.mockClear();
    setCfEnv(
      fromPartial<Env>({
        PURCHASE_IMPORT_RUN: { getByName: () => ({ fetch: agentFetch }) },
        BACKGROUND_QUEUE: { send: vi.fn(async () => {}) },
      }),
    );
  });
  afterEach(() => setCfEnv(undefined));

  /** `ctx.actor` is the member who acts; `owner` is the one the Run works for. */
  const household = async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic acting member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const ownerId = userId.parse(crypto.randomUUID());
    await getDb(ctx.db).insert(user).values({
      id: ownerId,
      name: "Synthetic owner",
      email: "owner@example.test",
    });
    const ownerParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic owner",
      kind: "member",
      userId: ownerId,
    });
    return { party, owner: { party: ownerParty, userId: ownerId } };
  };
  type Owner = Awaited<ReturnType<typeof household>>["owner"];

  const ownerMail = async (owner: Owner) =>
    retainedMailFixture(ctx.db, {
      ledgerPartyId: owner.party.id,
      mailboxId: MAILBOX,
      messageId: `synthetic-${crypto.randomUUID()}`,
      sender: "orders@example.test",
      subject: "Synthetic order",
      receivedAt: new Date("2026-09-01T18:00:00Z"),
      checksum: await sha256Hex(crypto.randomUUID()),
      content: { snippet: null, bodyText: BODY, bodyHtml: null },
    });

  const runOf = async (owner: Owner, purpose: RunPurpose): Promise<RunId> => {
    if (purpose === "mail_import") {
      const [admission] = await admitMailImport(ctx.db, {
        ledgerPartyId: owner.party.id,
        userId: owner.userId,
        messageIds: [(await ownerMail(owner)).id],
      });
      return admission!.row.id;
    }
    if (purpose === "photo_inventory") {
      const { id } = await startPhotoInventoryRun(ctx.db, {
        ledgerPartyId: owner.party.id,
        actorUserId: owner.userId,
      });
      const image = await insertWithShortcode(ctx.db, "image", {
        key: `test-photos/${crypto.randomUUID()}.jpg`,
        filename: "synthetic.jpg",
        contentType: "image/jpeg",
        size: 100,
        width: 10,
        height: 10,
        status: "UPLOADED",
        sha256: await sha256Hex(crypto.randomUUID()),
      });
      await getDb(ctx.db).insert(photoRunImage).values({
        runId: id,
        imageId: image.id,
        state: "unresolved",
        targetFingerprint: "synthetic-fingerprint",
      });
      return id;
    }
    const reclassified =
      purpose === "mail_reclassify" ? await ownerMail(owner) : null;
    const [message] = reclassified
      ? await getDb(ctx.db)
          .select({ id: email.id, checksum: email.checksum })
          .from(email)
          .where(eq(email.orderMailId, reclassified.id))
      : [];
    const row = await insertWithShortcode(ctx.db, "run", {
      purpose,
      status: "running",
      trigger: "manual",
      ledgerPartyId: owner.party.id,
      actorUserId: owner.userId,
      actorName: owner.party.name,
      actorEmail: "owner@example.test",
      actorLedgerPartyShortcode: owner.party.shortcode,
      actorLedgerPartyName: owner.party.name,
      actorLedgerPartyKind: owner.party.kind,
      ...(purpose === "purchase_repair" && {
        coordinatorModel: coordinatorModelFor(purpose),
        agentSessionId: `synthetic-${crypto.randomUUID()}`,
      }),
      ...(purpose === "mail_discovery" && {
        input: mailboxDiscoveryInput.parse({
          mailboxId: MAILBOX,
          scopedQueries: [],
        }),
      }),
      ...(purpose === "mail_reclassify" && {
        input: {
          kind: "mail_reclassify" as const,
          mode: "relevance" as const,
          mailboxId: MAILBOX,
          emails: [{ emailId: message!.id, checksum: message!.checksum }],
        },
      }),
    });
    return row.id;
  };
  const rowOf = async (id: RunId) =>
    (
      await getDb(ctx.db).select().from(runTable).where(eq(runTable.id, id))
    )[0]!;
  const set = (id: RunId, values: Partial<typeof runTable.$inferInsert>) =>
    getDb(ctx.db).update(runTable).set(values).where(eq(runTable.id, id));
  const contextOf = (actor: ActorContext) => ({
    ...requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: actor.userId } }),
    ),
    actorContext: actor,
  });
  const offered = async (id: RunId, actor: ActorContext = ctx.actor) =>
    (await readRunCommands(ctx.db, [id], actor))
      .get(id)!
      .availableCommands.map((command) => command.id);
  /** The command as a client sends it: only when the read offers it. */
  const command = async (
    id: RunId,
    wanted: RunCommandId,
    actor: ActorContext = ctx.actor,
  ) => {
    const read = (await readRunCommands(ctx.db, [id], actor)).get(id)!;
    const offer = read.availableCommands.find((item) => item.id === wanted);
    if (!offer) throw new Error(`Synthetic Run does not offer ${wanted}`);
    expect(read.commandRefusals).not.toHaveProperty(wanted);
    return runCommandOperation(contextOf(actor), {
      runId: runShortcode.parse((await rowOf(id)).shortcode),
      command: wanted,
      revision: offer.revision,
    });
  };
  const controllers = async (id: RunId) =>
    (
      await getDb(ctx.db)
        .select()
        .from(runControlEvent)
        .where(eq(runControlEvent.runId, id))
    ).map((event) => [event.action, event.controllerUserId]);
  const executesAs = async (id: RunId) => {
    const row = await rowOf(id);
    return {
      actorUserId: row.actorUserId,
      actorName: row.actorName,
      actorEmail: row.actorEmail,
      actorLedgerPartyShortcode: row.actorLedgerPartyShortcode,
      actorLedgerPartyName: row.actorLedgerPartyName,
      actorLedgerPartyKind: row.actorLedgerPartyKind,
      ledgerPartyId: row.ledgerPartyId,
    };
  };

  it("pauses, resumes, stops and retries the owner's Mail import, which still runs as its owner", async () => {
    const { owner } = await household();
    const id = await runOf(owner, "mail_import");
    const original = await executesAs(id);
    expect(original.actorUserId).toBe(owner.userId);

    await command(id, "pause");
    expect((await rowOf(id)).status).toBe("paused");
    await command(id, "resume");
    expect((await rowOf(id)).status).toBe("running");
    await command(id, "cancel");
    expect((await rowOf(id)).status).toBe("cancelled");
    const { successor } = await command(id, "retry");
    expect(successor).toMatchObject({ created: true });

    const [next] = await getDb(ctx.db)
      .select({ id: runTable.id })
      .from(runTable)
      .where(eq(runTable.predecessorRunId, id));
    expect(await executesAs(id)).toEqual(original);
    expect(await executesAs(next!.id)).toEqual(original);
    expect(await controllers(id)).toEqual(
      ["pause", "resume", "cancel", "retry"].map((action) => [
        action,
        ctx.actor.userId,
      ]),
    );
  });

  it.each(["mail_import", "photo_inventory"] as const)(
    "restarts the owner's %s Run under the owner's own agent grant",
    async (purpose) => {
      const { owner } = await household();
      const id = await runOf(owner, purpose);
      await set(id, { status: "failed", endedAt: new Date() });
      const original = await executesAs(id);
      const grantId = await authorizePurchaseAgent(ctx.db, owner.userId).then(
        async () => (await loadAgentMcpAuth(ctx.db, id)).grantId,
      );
      expect(grantId).toBeTruthy();

      await command(id, "restart");
      const [next] = await getDb(ctx.db)
        .select({ id: runTable.id })
        .from(runTable)
        .where(eq(runTable.predecessorRunId, id));
      expect(await executesAs(next!.id)).toEqual(original);
      const auth = await loadAgentMcpAuth(ctx.db, next!.id);
      expect(auth.grantId).toBe(grantId);
      expect(
        delegatedRunHolds(
          {
            actorUserId: auth.actorUserId,
            ledgerPartyId: auth.ledgerPartyId,
            public: { purpose },
          },
          owner.userId,
          owner.party,
        ),
      ).toBe(true);
      // Who asked is recorded in the new Run's history, not as its actor.
      expect(
        await getDb(ctx.db)
          .select({ action: auditLog.action, userId: auditLog.userId })
          .from(auditLog)
          .where(eq(auditLog.entityId, next!.id)),
      ).toEqual([{ action: "create", userId: ctx.actor.userId }]);
    },
  );

  it("stops, retries and wakes the owner's Workflow Runs in place", async () => {
    const { owner } = await household();
    const reclassify = await runOf(owner, "mail_reclassify");
    await command(reclassify, "pause");
    expect((await rowOf(reclassify)).status).toBe("paused");
    await command(reclassify, "resume");
    expect((await rowOf(reclassify)).status).toBe("running");
    await command(reclassify, "cancel");
    expect((await rowOf(reclassify)).status).toBe("cancelled");
    await command(reclassify, "retry");
    expect(await rowOf(reclassify)).toMatchObject({
      status: "running",
      actorUserId: owner.userId,
    });

    const maintenance = await runOf(owner, "maintenance");
    await getDb(ctx.db)
      .insert(runStep)
      .values([
        {
          runId: maintenance,
          key: "exif",
          label: "EXIF backfill",
          position: 0,
          state: "failed",
          failed: 2,
        },
        {
          runId: maintenance,
          key: "embeddings",
          label: "Embeddings",
          position: 1,
          state: "waiting",
          pausedUntil: new Date(Date.now() + 120_000),
          pausedReason: "synthetic timer",
        },
      ]);
    await command(maintenance, "wake_now");
    await command(maintenance, "retry_failed_slice");
    expect(await controllers(maintenance)).toEqual([
      ["wake_now", ctx.actor.userId],
      ["retry_failed_slice", ctx.actor.userId],
    ]);
    expect((await rowOf(maintenance)).actorUserId).toBe(owner.userId);
  });

  it("aborts the owner's agent without reading what it holds", async () => {
    const { party, owner } = await household();
    const id = await runOf(owner, "mail_import");
    const publicId = runShortcode.parse((await rowOf(id)).shortcode);
    const context = contextOf(ctx.actor);

    await expect(readRunConversation(context, publicId, party)).rejects.toThrow(
      "does not belong to this member",
    );
    for (const method of ["GET", "POST"])
      expect(
        (
          await proxyPurchaseAgentRequest({
            request: new Request("https://cubby.example/agent", { method }),
            publicId,
            context,
            party,
          })
        ).status,
      ).toBe(403);
    expect(agentFetch).not.toHaveBeenCalled();

    expect(await command(id, "abort_agent")).toEqual({
      run: expect.objectContaining({ publicId, status: "cancelled" }),
      successor: null,
    });
    expect(
      agentFetch.mock.calls.map(([request]) => new URL(request.url).pathname),
    ).toEqual(["/abort"]);
  });

  it("keeps the owner's Email body with the owner", async () => {
    const { owner } = await household();
    const { messageId } = await ownerMail(owner);
    const input = { mailboxId: MAILBOX, messageId };
    await expect(readMail(ctx.db, input, ctx.actor)).rejects.toMatchObject({
      reason: "EMAIL_NOT_FOUND",
    });
    expect(
      JSON.stringify(
        await readMail(ctx.db, input, buildActorContext(owner.userId)),
      ),
    ).toContain(BODY);
  });

  describe("work_snapshot", () => {
    const snapshot = async (id: RunId, actor: ActorContext) =>
      runHandlers.operations.workSnapshot({
        data: {
          runId: runShortcode.parse((await rowOf(id)).shortcode),
          emailCursor: 0,
          emailLimit: 50,
        },
        request: {
          principal: systemPrincipal(contextOf(actor)),
          headers: new Headers(),
          signal: new AbortController().signal,
        },
      });

    // CUBBY-3DP: the owner check of the private evidence failed the whole read.
    it.each([
      ["mail_discovery", "mailDiscovery"],
      ["mail_reclassify", "mailReclassification"],
    ] as const)(
      "shows the other member a %s Run without its mail evidence",
      async (purpose, evidence) => {
        const { owner } = await household();
        const id = await runOf(owner, purpose);
        const mine = await snapshot(id, buildActorContext(owner.userId));
        expect(mine).toMatchObject({
          ok: true,
          data: { purpose, [evidence]: expect.any(Object) },
        });
        const theirs = await snapshot(id, ctx.actor);
        if (!mine.ok || !theirs.ok) throw new Error("Snapshot was refused");
        expect(theirs.data).toEqual({
          ...mine.data,
          workProgress: expect.any(Object),
          mailDiscovery: null,
          mailReclassification: null,
        });
        expect(theirs.data).toMatchObject({ status: "running", targets: [] });
        const text = JSON.stringify(theirs.data);
        expect(text).not.toContain(BODY);
        expect(text).not.toContain(MAILBOX);

        // An agent acting for a member is not that member.
        expect(
          await snapshot(id, { ...ctx.actor, agentId: "pi:synthetic" }),
        ).toMatchObject({ ok: false });
      },
    );
  });

  // Chrome work and private sessions stay with the member who holds them.
  it.each(["purchase_repair", "product_enrichment", "member_session"] as const)(
    "leaves a %s Run to its own member",
    async (purpose) => {
      const { owner } = await household();
      const id = await runOf(owner, purpose);
      expect(await offered(id)).toEqual([]);
      expect(
        (await loadRunCommandStates(ctx.db, [id], ctx.actor)).get(id)!.facts
          .access,
      ).toMatchObject({ controls: false, stopsAgent: false });
      await expect(
        controlRun(ctx.db, ctx.actor, {
          runPublicId: (await rowOf(id)).shortcode,
          action: "cancel",
        }),
      ).rejects.toMatchObject({ reason: "RUN_CONTROL_REFUSED" });
      expect((await rowOf(id)).status).toBe("running");
      expect(await offered(id, buildActorContext(owner.userId))).toContain(
        "cancel",
      );
    },
  );

  it("gives a delegated Pi, a Cubby agent, the system and an outsider nothing", async () => {
    const { owner } = await household();
    const outsider = userId.parse(crypto.randomUUID());
    await getDb(ctx.db).insert(user).values({
      id: outsider,
      name: "Synthetic outsider",
      email: "outsider@example.test",
    });
    const notTheirs = /member|The Pi can cancel only its own Run/u;
    const actors: [string, ActorContext][] = [
      [
        "delegated Pi",
        {
          ...ctx.actor,
          agentId: "pi:synthetic",
          runId: await runOf(owner, "maintenance"),
        },
      ],
      ["unbound Pi", { ...ctx.actor, agentId: "pi:synthetic" }],
      ["in-app agent", { ...ctx.actor, agentId: "member-pi:synthetic" }],
      ["system work", { ...ctx.actor, channel: "system" }],
      ["login without a member", buildActorContext(outsider)],
    ];
    for (const purpose of [
      "mail_import",
      "photo_inventory",
      "mail_discovery",
      "mail_reclassify",
    ] satisfies RunPurpose[]) {
      const id = await runOf(owner, runPurpose.parse(purpose));
      const { shortcode } = await rowOf(id);
      const ownerMay = await offered(id, buildActorContext(owner.userId));
      expect(ownerMay).toContain("cancel");
      for (const [name, actor] of actors) {
        expect([name, purpose, await offered(id, actor)]).toEqual([
          name,
          purpose,
          [],
        ]);
        const state = (await loadRunCommandStates(ctx.db, [id], actor)).get(
          id,
        )!;
        for (const wanted of ownerMay)
          await expect(
            runCommandOperation(contextOf(actor), {
              runId: runShortcode.parse(shortcode),
              command: wanted,
              revision: await state.revision(wanted),
            }),
          ).rejects.toThrow(notTheirs);
        // The writers refuse on their own, not only behind `run.command`.
        await expect(
          purpose === "mail_discovery" || purpose === "mail_reclassify"
            ? controlWorkflowRun(
                ctx.db,
                actor,
                { runPublicId: shortcode, action: "cancel" },
                purpose,
              )
            : controlRun(ctx.db, actor, {
                runPublicId: shortcode,
                action: "cancel",
              }),
        ).rejects.toThrow(notTheirs);
      }
      expect((await rowOf(id)).status).toBe("running");
      expect(await controllers(id)).toEqual([]);
    }
    expect(agentFetch).not.toHaveBeenCalled();
  });
});
