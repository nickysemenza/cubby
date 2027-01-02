import { entityActionStates } from "@cubby/schemas/action-availability";
import type { ActorContext } from "@cubby/schemas/context";
import { runShortcode, userId, type RunId } from "@cubby/schemas/identifiers";
import {
  agentImportRunPurpose,
  coordinatorModelFor,
} from "@cubby/schemas/import-run-agent";
import { mailboxDiscoveryInput } from "@cubby/schemas/mailbox-research";
import {
  runCommandId,
  type RunCommandId,
  type runCommand,
} from "@cubby/schemas/run-commands";
import {
  mailResearchRunInput,
  runPurpose,
  runStatus,
} from "@cubby/schemas/run-fields";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import { z } from "zod";

import { startPhotoInventoryRun } from "~/domains/photo-import/server/repo/run/photo-run";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { admitMailImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import { mailRunLifecycle } from "~/domains/purchase-import/server/repo/mail-run-lifecycle";
import { readMailRunRoster } from "~/domains/purchase-import/server/repo/mail-run-membership";
import {
  loadRunCommandStates,
  readRunCommands,
  readRunStepRetryRefusal,
} from "~/domains/run/server/repo/run-commands";
import {
  recordRunStepPage,
  reopenFailedRunSteps,
} from "~/domains/run/server/repo/run-step";
import {
  advanceStepRun,
  type StepPlan,
} from "~/domains/run/server/service/step-run";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  photoRunImage,
  runControlEvent,
  runStep,
  run as runTable,
} from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { withTestRunExecution } from "~/server/testing/background-queue";
import { createTestRequestContext } from "~/server/testing/request-context";

import { retryRunStepOperation, runCommandOperation } from "./run-command";

type Offered = z.infer<typeof runCommand>;
class Rollback extends Error {}

// Failure modes: a command is offered that the write refuses, or refused by the
// read and accepted by the write; an outdated command acts on a Run that moved;
// a double submit starts two Runs; aborting an agent reaches a foreign Run.
describe("run.command", () => {
  const ctx = withTestDb();
  const agentFetch = vi.fn(async (_request: Request) => new Response("{}"));
  const queueSend = vi.fn(async (_message: unknown) => {});

  beforeEach(() => {
    agentFetch.mockClear();
    queueSend.mockClear();
    setCfEnv(
      fromPartial<Env>({
        PURCHASE_IMPORT_RUN: { getByName: () => ({ fetch: agentFetch }) },
        BACKGROUND_QUEUE: { send: queueSend },
      }),
    );
  });
  afterEach(() => setCfEnv(undefined));

  const contextOn = (db: Database, actor: Partial<ActorContext> = {}) => {
    const context = requireActor(
      createTestRequestContext(db, { auth: { userId: ctx.actor.userId } }),
    );
    return { ...context, actorContext: { ...context.actorContext, ...actor } };
  };
  const command = (
    db: Database,
    runId: string,
    id: RunCommandId,
    revision: string,
    actor?: Partial<ActorContext>,
  ) =>
    runCommandOperation(contextOn(db, actor), {
      runId: runShortcode.parse(runId),
      command: id,
      revision,
    });
  const offered = async (id: RunId, actor: ActorContext = ctx.actor) =>
    (await readRunCommands(ctx.db, [id], actor)).get(id)!.availableCommands;
  const offer = async (id: RunId, wanted: RunCommandId): Promise<Offered> => {
    const found = (await offered(id)).find((item) => item.id === wanted);
    if (!found) throw new Error(`Synthetic Run does not offer ${wanted}`);
    return found;
  };
  const rowOf = async (id: RunId) =>
    (
      await getDb(ctx.db).select().from(runTable).where(eq(runTable.id, id))
    )[0]!;
  const successorsOf = (id: RunId) =>
    getDb(ctx.db)
      .select({ id: runTable.id, shortcode: runTable.shortcode })
      .from(runTable)
      .where(eq(runTable.predecessorRunId, id));
  const set = (id: RunId, values: Partial<typeof runTable.$inferInsert>) =>
    getDb(ctx.db).update(runTable).set(values).where(eq(runTable.id, id));

  const members = async () => {
    const self = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherUserId = userId.parse(crypto.randomUUID());
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic other member",
      email: "other@example.test",
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
      userId: otherUserId,
    });
    return { self, other, otherUserId };
  };
  type Members = Awaited<ReturnType<typeof members>>;

  const mailRun = async ({ self }: Members) => {
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: self.id,
      mailboxId: "synthetic-mailbox",
      messageId: `synthetic-${crypto.randomUUID()}`,
      sender: "orders@example.test",
      subject: "Synthetic order",
      receivedAt: new Date("2026-09-01T18:00:00Z"),
      checksum: await sha256Hex(crypto.randomUUID()),
      content: { snippet: null, bodyText: "Synthetic order", bodyHtml: null },
    });
    const [admission] = await admitMailImport(ctx.db, {
      ledgerPartyId: self.id,
      userId: ctx.actor.userId,
      messageIds: [mail.id],
    });
    if (!admission) throw new Error("Synthetic Mail import was not admitted");
    return admission.row.id;
  };
  const photoRun = async ({ self }: Members) => {
    const { id } = await startPhotoInventoryRun(ctx.db, {
      ledgerPartyId: self.id,
      actorUserId: ctx.actor.userId,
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
  };
  const plainRun = async (
    { self }: Members,
    purpose: z.infer<typeof runPurpose>,
  ) => {
    const row = await insertWithShortcode(ctx.db, "run", {
      purpose,
      status: "completed",
      trigger: "manual",
      ledgerPartyId: self.id,
      actorUserId: ctx.actor.userId,
      actorName: self.name,
      actorEmail: "member@example.test",
      actorLedgerPartyShortcode: self.shortcode,
      actorLedgerPartyName: self.name,
      actorLedgerPartyKind: self.kind,
      ...(purpose === "purchase_repair" && {
        coordinatorModel: coordinatorModelFor(purpose),
        agentSessionId: `synthetic-${crypto.randomUUID()}`,
      }),
      ...(purpose === "mail_discovery" && {
        input: mailboxDiscoveryInput.parse({
          mailboxId: `synthetic-${crypto.randomUUID()}`,
          scopedQueries: [],
        }),
        progress: { attempt: 1, phase: "failed" },
      }),
    });
    return row.id;
  };

  const runOf = (people: Members, purpose: z.infer<typeof runPurpose>) =>
    purpose === "mail_import"
      ? mailRun(people)
      : purpose === "photo_inventory"
        ? photoRun(people)
        : plainRun(people, purpose);

  const kinds = [
    ...runPurpose.options.map((purpose) => ({ name: purpose, purpose })),
    { name: "receipt mail_import", purpose: "mail_import" as const },
  ];
  it.each(kinds)(
    "offers for $name exactly what the write accepts",
    async ({ name, purpose }) => {
      const people = await members();
      const mismatches: string[] = [];
      const check = async (
        owner: string,
        ownership: Partial<typeof runTable.$inferInsert>,
      ) => {
        const id = await runOf(people, purpose);
        if (name === "receipt mail_import")
          await set(id, {
            input: {
              ...mailResearchRunInput.parse((await rowOf(id)).input),
              receiptRepair: {
                generation: crypto.randomUUID(),
                grantId: "synthetic-grant",
                candidate: `mail_${"a".repeat(32)}`,
              },
            },
          });
        for (const status of runStatus.options)
          for (const coordinatorStartedAt of agentImportRunPurpose.safeParse(
            purpose,
          ).success
            ? [null, new Date()]
            : [null]) {
            await set(id, { ...ownership, status, coordinatorStartedAt });
            const state = (
              await loadRunCommandStates(ctx.db, [id], ctx.actor)
            ).get(id)!;
            const shown = new Set((await offered(id)).map((item) => item.id));
            const { shortcode } = await rowOf(id);
            for (const wanted of runCommandId.options) {
              const revision = await state.revision(wanted);
              const refusal = await withTransactionDatabase(
                ctx.db,
                async (tx) => {
                  await command(tx, shortcode, wanted, revision);
                  throw new Rollback();
                },
              ).catch((error: Error) =>
                error instanceof Rollback ? null : error.message,
              );
              if (shown.has(wanted) !== (refusal === null))
                mismatches.push(
                  `${owner} ${status}${coordinatorStartedAt ? " started" : ""} ${wanted}: ${shown.has(wanted) ? `offered, refused with ${refusal}` : "hidden, accepted"}`,
                );
            }
          }
      };
      const owners = [
        () => check("own", {}),
        () =>
          check("other", {
            ledgerPartyId: people.other.id,
            actorUserId: people.otherUserId,
          }),
        () =>
          check("own for the other member", { ledgerPartyId: people.other.id }),
      ];
      // One maintenance Run may be active at a time.
      if (purpose === "maintenance") for (const owner of owners) await owner();
      else await Promise.all(owners.map((owner) => owner()));
      expect(mismatches).toEqual([]);
    },
    60_000,
  );

  it("does not offer to regroup photos nothing can process", async () => {
    const id = await photoRun(await members());
    await set(id, { status: "failed" });
    expect((await offered(id)).map((item) => item.id)).toEqual([
      "retry",
      "restart",
    ]);
    const image = await insertWithShortcode(ctx.db, "image", {
      key: `test-photos/${crypto.randomUUID()}.jpg`,
      filename: "unfinished.jpg",
      contentType: "image/jpeg",
      size: 100,
      width: 10,
      height: 10,
      status: "PENDING",
    });
    await getDb(ctx.db).insert(photoRunImage).values({
      runId: id,
      imageId: image.id,
      state: "unresolved",
      targetFingerprint: "synthetic-unfinished",
    });
    expect(await offered(id)).toEqual([]);
  });

  it("answers a retry with its existing successor and starts a fresh Run on each restart", async () => {
    const people = await members();
    const id = await mailRun(people);
    const { shortcode } = await rowOf(id);
    await set(id, { status: "failed" });
    const first = await offer(id, "retry");
    const started = await command(ctx.db, shortcode, "retry", first.revision);
    expect(started.successor).toMatchObject({ created: true });

    // A replay of the submitted command starts nothing.
    await expect(
      command(ctx.db, shortcode, "retry", first.revision),
    ).rejects.toMatchObject({ reason: "RUN_CONTROL_REFUSED" });
    const again = await offer(id, "retry");
    expect(again.label).toBe("Open the retry");
    expect(
      (await command(ctx.db, shortcode, "retry", again.revision)).successor,
    ).toMatchObject({
      publicId: started.successor!.publicId,
      created: false,
    });
    expect(await successorsOf(id)).toHaveLength(1);

    // Its targets moved, so the predecessor has nothing left to restart.
    expect((await offered(id)).map((item) => item.id)).toEqual(["retry"]);

    const photos = await photoRun(people);
    await set(photos, { status: "completed" });
    const { shortcode: photosCode } = await rowOf(photos);
    const restart = await offer(photos, "restart");
    const fresh = await command(
      ctx.db,
      photosCode,
      "restart",
      restart.revision,
    );
    await expect(
      command(ctx.db, photosCode, "restart", restart.revision),
    ).rejects.toThrow("changed since you opened this command");
    const another = await command(
      ctx.db,
      photosCode,
      "restart",
      (await offer(photos, "restart")).revision,
    );
    expect(another.successor!.publicId).not.toBe(fresh.successor!.publicId);
    expect(await successorsOf(photos)).toHaveLength(2);
  });

  // A workflow retry runs the same Run again, so it has no successor.
  it.each([
    ["retry", "mail_import", 1, "failed"],
    ["restart", "photo_inventory", 1, "failed"],
    ["retry", "mail_reclassify", 0, "running"],
  ] as const)(
    "starts one Run when %s on a %s Run is submitted twice at once",
    async (id, purpose, successors, status) => {
      const runId = await runOf(await members(), purpose);
      const { shortcode } = await rowOf(runId);
      await set(runId, { status: "failed" });
      const { revision } = await offer(runId, id);
      const results = await Promise.allSettled([
        command(ctx.db, shortcode, id, revision),
        command(ctx.db, shortcode, id, revision),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(await successorsOf(runId)).toHaveLength(successors);
      expect((await rowOf(runId)).status).toBe(status);
    },
  );

  it("refuses a command read before the Run changed and leaves the Run alone", async () => {
    const id = await mailRun(await members());
    const { shortcode } = await rowOf(id);
    const stale = await offer(id, "pause");
    const changes: Partial<typeof runTable.$inferInsert>[] = [
      { status: "paused" },
      { status: "running", attempt: 7 },
      { status: "running", dispatchEventId: crypto.randomUUID() },
      { status: "running", coordinatorStartedAt: new Date() },
    ];
    const original = await rowOf(id);
    for (const change of changes) {
      await set(id, { ...original, ...change });
      const before = await rowOf(id);
      await expect(
        command(ctx.db, shortcode, "pause", stale.revision),
      ).rejects.toMatchObject({
        reason: "RUN_CONTROL_REFUSED",
        message: `This Run changed since you opened this command (now ${change.status}). Check it and try again.`,
      });
      expect(await rowOf(id)).toEqual(before);
    }
  });

  it("resumes a Run stopped for funding until its work moved to a successor", async () => {
    const id = await mailRun(await members());
    await set(id, { status: "needs_review", failureCode: "execution_limit" });
    const resume = await offer(id, "resume");
    expect(resume.description).toContain("AI funding");
    const { shortcode } = await rowOf(id);
    await command(ctx.db, shortcode, "resume", resume.revision);
    expect((await rowOf(id)).status).toBe("running");
    await set(id, { status: "needs_review", failureCode: "execution_limit" });
    await command(
      ctx.db,
      shortcode,
      "retry",
      (await offer(id, "retry")).revision,
    );
    expect((await offered(id)).map((item) => item.id)).not.toContain("resume");
  });

  it("lets a Pi cancel its own Run and nothing else", async () => {
    const people = await members();
    const own = await photoRun(people);
    const other = await photoRun(people);
    const pi: ActorContext = {
      ...ctx.actor,
      agentId: "pi:synthetic",
      runId: own,
    };
    expect((await offered(own, pi)).map((item) => item.id)).toEqual(["cancel"]);
    expect(await offered(other, pi)).toEqual([]);
    const run = await rowOf(own);
    await expect(
      command(
        ctx.db,
        run.shortcode,
        "pause",
        (await offer(own, "pause")).revision,
        pi,
      ),
    ).rejects.toThrow("requires the member's own session");
    await expect(
      command(
        ctx.db,
        (await rowOf(other)).shortcode,
        "cancel",
        (await offer(other, "cancel")).revision,
        pi,
      ),
    ).rejects.toThrow("The Pi can cancel only its own Run.");
    expect((await rowOf(other)).status).toBe("running");
    const [cancel] = await offered(own, pi);
    await command(ctx.db, run.shortcode, "cancel", cancel!.revision, pi);
    expect((await rowOf(own)).status).toBe("cancelled");
  });

  it("stops a Run whose dispatch failed before any coordinator picked it up", async () => {
    const id = await mailRun(await members());
    await set(id, { status: "dispatch_failed", coordinatorStartedAt: null });
    const offers = (await offered(id)).map((item) => item.id);
    expect(offers).toEqual(
      expect.arrayContaining(["retry_dispatch", "cancel"]),
    );
    expect(offers).not.toContain("abort_agent");

    const { shortcode } = await rowOf(id);
    const { revision } = await offer(id, "cancel");
    await command(ctx.db, shortcode, "cancel", revision);
    expect(await rowOf(id)).toMatchObject({
      status: "cancelled",
      failureCode: "dispatch_aborted",
    });
  });

  it("ends the Run before telling its agent, and never reaches one in the other member's Chrome", async () => {
    const people = await members();
    const repair = await plainRun(people, "purchase_repair");
    await set(repair, { status: "running" });
    const { revision: repairRevision } = await offer(repair, "abort_agent");
    await set(repair, { actorUserId: people.otherUserId });
    await expect(
      command(
        ctx.db,
        (await rowOf(repair)).shortcode,
        "abort_agent",
        repairRevision,
      ),
    ).rejects.toThrow("does not belong to this member");
    expect(agentFetch).not.toHaveBeenCalled();
    expect((await rowOf(repair)).status).toBe("running");

    const id = await mailRun(people);
    const { shortcode } = await rowOf(id);
    const { revision } = await offer(id, "abort_agent");
    let seen: string | undefined;
    agentFetch.mockImplementationOnce(async (request) => {
      expect([request.method, new URL(request.url).pathname]).toEqual([
        "POST",
        "/abort",
      ]);
      seen = (await rowOf(id)).status;
      return new Response("{}");
    });
    const result = await command(ctx.db, shortcode, "abort_agent", revision);
    expect(result).toMatchObject({
      run: { status: "cancelled" },
      successor: null,
    });
    expect(seen).toBe("cancelled");
    const events = await getDb(ctx.db)
      .select({ action: runControlEvent.action })
      .from(runControlEvent)
      .where(eq(runControlEvent.runId, id));
    expect(events.map(({ action }) => action)).toEqual(["cancel"]);

    // An agent that does not answer leaves the Run stopped, and says so.
    const silent = await mailRun(people);
    agentFetch.mockResolvedValueOnce(
      new Response("synthetic outage", { status: 503 }),
    );
    await expect(
      command(
        ctx.db,
        (await rowOf(silent)).shortcode,
        "abort_agent",
        (await offer(silent, "abort_agent")).revision,
      ),
    ).rejects.toThrow("The Run was stopped, but its agent did not answer");
    expect((await rowOf(silent)).status).toBe("cancelled");
  });

  // Bulk selection takes these verdicts: one refused row disables the verb for
  // the whole selection with that row's reason, so each reason must be its own.
  it("gives every row of a narrow list its own verdict on each verb", async () => {
    const people = await members();
    const running = await mailRun(people);
    const finished = await plainRun(people, "mail_reclassify");
    const foreign = await plainRun(people, "purchase_repair");
    await set(foreign, {
      status: "running",
      ledgerPartyId: people.other.id,
      actorUserId: people.otherUserId,
    });
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(contextOn(ctx.db), {
          channel: "cli",
          credential: "api-key",
        }),
    });
    const response = await handleOperationRequest(
      new Request("https://cubby.example/api/operations/entity.list", {
        method: "POST",
        body: JSON.stringify({
          operation: "entity.list",
          input: {
            entity: "run",
            fields: ["status"],
            filters: {},
            sort: [{ orderBy: "startedAt", direction: "desc" }],
            pagination: { pageIndex: 0, pageSize: 10 },
            includeTotals: false,
          },
        }),
        headers: {
          "content-type": "application/json",
          origin: "https://cubby.example",
        },
      }),
    );
    const body: unknown = await response.json();
    expect(body).toMatchObject({ data: { items: expect.any(Array) } });
    const { items } = z
      .object({
        data: z.object({
          items: z.array(
            z.object({ id: z.string(), actions: entityActionStates }),
          ),
        }),
      })
      .parse(body).data;
    const verdict = async (id: RunId, verb: string) => {
      const { shortcode } = await rowOf(id);
      return items
        .find((item) => item.id === shortcode)
        ?.actions.find((action) => action.id === verb);
    };
    expect(await verdict(running, "pause")).toEqual({
      id: "pause",
      enabled: true,
      reason: null,
    });
    expect(await verdict(finished, "pause")).toEqual({
      id: "pause",
      enabled: false,
      reason: "Only running member-requested AI work can be paused",
    });
    expect(await verdict(foreign, "pause")).toEqual({
      id: "pause",
      enabled: false,
      reason: "Only the member this Run belongs to can control it",
    });
    for (const id of [running, finished, foreign])
      for (const verb of ["resume", "retry", "restart"])
        expect(await verdict(id, verb)).toMatchObject({ enabled: false });
  });

  const runStepJobs = () =>
    queueSend.mock.calls
      .map(
        ([message]) =>
          message as {
            kind?: string;
            runId?: string;
            purpose?: string;
            reason?: string;
          },
      )
      .filter((message) => message?.kind === "run_step");

  describe("run.retryStep", () => {
    const stopped = async (people: Members) => {
      const id = await plainRun(people, "maintenance");
      await getDb(ctx.db).insert(runStep).values({
        runId: id,
        key: "exif",
        label: "EXIF backfill",
        position: 0,
        state: "failed",
        failed: 2,
      });
      return id;
    };
    const retry = async (
      id: RunId,
      db: Database = ctx.db,
      actor?: Partial<ActorContext>,
    ) =>
      retryRunStepOperation(contextOn(db, actor), {
        runId: runShortcode.parse((await rowOf(id)).shortcode),
        stepKey: "exif",
      });
    const step = async (id: RunId) =>
      (
        await getDb(ctx.db).select().from(runStep).where(eq(runStep.runId, id))
      )[0]!;

    it("refuses an agent on another member's Run, a retired and a deleted Run, leaving the failures", async () => {
      const agent = { agentId: "member-pi:synthetic" };
      const people = await members();
      const foreign = await stopped(people);
      await set(foreign, {
        ledgerPartyId: people.other.id,
        actorUserId: people.otherUserId,
      });
      const retired = await stopped(people);
      await set(retired, { retiredAt: new Date() });
      const deleted = await stopped(people);
      await set(deleted, { deletedAt: new Date() });
      await expect(retry(foreign, ctx.db, agent)).rejects.toMatchObject({
        reason: "RUN_CONTROL_REFUSED",
      });
      await expect(retry(retired)).rejects.toMatchObject({
        reason: "RUN_CONTROL_REFUSED",
      });
      await expect(retry(deleted)).rejects.toMatchObject({
        reason: "RUN_NOT_FOUND",
      });
      for (const id of [foreign, retired, deleted]) {
        expect(await step(id)).toMatchObject({ state: "failed", failed: 2 });
        expect((await rowOf(id)).status).toBe("completed");
      }
      expect(
        await readRunStepRetryRefusal(ctx.db, foreign, {
          ...ctx.actor,
          ...agent,
        }),
      ).toBeTruthy();
      // The other member themselves may retry it.
      await retry(foreign);
      expect(await rowOf(foreign)).toMatchObject({
        status: "running",
        actorUserId: people.otherUserId,
      });
    });

    it("reopens and relaunches the member's own Run once under a double submit", async () => {
      const id = await stopped(await members());
      expect(await readRunStepRetryRefusal(ctx.db, id, ctx.actor)).toBeNull();
      const results = await Promise.allSettled([retry(id), retry(id)]);
      expect(results.map(({ status }) => status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(await step(id)).toMatchObject({ state: "queued", failed: 0 });
      expect((await step(id)).meta?.retriedFailures).toBe(2);
      expect((await rowOf(id)).status).toBe("running");
    });

    it("keeps the failures when the relaunch does not commit", async () => {
      const id = await stopped(await members());
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          await retry(id, tx);
          throw new Rollback();
        }),
      ).rejects.toBeInstanceOf(Rollback);
      expect(await step(id)).toMatchObject({ state: "failed", failed: 2 });
      expect((await rowOf(id)).status).toBe("completed");
    });
  });

  it("reopens failed steps on retry_failed_slice, guards its revision, and refuses replay", async () => {
    const people = await members();
    const id = await plainRun(people, "maintenance");
    const { shortcode } = await rowOf(id);
    await set(id, { status: "running" });

    // A non-executable retained step or running step with failures is not offered.
    await getDb(ctx.db)
      .insert(runStep)
      .values([
        {
          runId: id,
          key: "retired_legacy_step",
          label: "Legacy step",
          position: 0,
          state: "failed",
          failed: 2,
          errors: [{ at: new Date().toISOString(), message: "legacy error" }],
        },
        {
          runId: id,
          key: "exif",
          label: "EXIF backfill",
          position: 1,
          state: "running",
          failed: 1,
          errors: [{ at: new Date().toISOString(), message: "in-flight" }],
        },
      ]);
    expect((await offered(id)).map((item) => item.id)).not.toContain(
      "retry_failed_slice",
    );

    // Once a planned step finishes with failures, retry_failed_slice is offered.
    await getDb(ctx.db)
      .update(runStep)
      .set({
        state: "failed",
        failed: 2,
        meta: { failedRefs: ["img-1", "img-2"] },
      })
      .where(eq(runStep.key, "exif"));
    const firstOffer = await offer(id, "retry_failed_slice");

    // Changing failed count invalidates the armed revision.
    await getDb(ctx.db)
      .update(runStep)
      .set({ failed: 3 })
      .where(eq(runStep.key, "exif"));
    queueSend.mockClear();
    await expect(
      command(ctx.db, shortcode, "retry_failed_slice", firstOffer.revision),
    ).rejects.toMatchObject({ reason: "RUN_CONTROL_REFUSED" });
    expect(runStepJobs()).toEqual([]);

    // Fresh offer reopens the planned failed step, preserves the retained step,
    // queues one retry_failed_slice wake, and refuses replay.
    const freshOffer = await offer(id, "retry_failed_slice");
    expect(freshOffer.revision).not.toBe(firstOffer.revision);
    await command(ctx.db, shortcode, "retry_failed_slice", freshOffer.revision);

    const stepsAfter = await getDb(ctx.db)
      .select()
      .from(runStep)
      .where(eq(runStep.runId, id));
    const exifAfter = stepsAfter.find((step) => step.key === "exif")!;
    const legacyAfter = stepsAfter.find(
      (step) => step.key === "retired_legacy_step",
    )!;
    expect(exifAfter.state).toBe("queued");
    expect(exifAfter.failed).toBe(0);
    expect(exifAfter.errors).toEqual([]);
    expect(exifAfter.meta?.retriedFailures).toBe(3);
    expect(exifAfter.meta?.retryRefs).toEqual(["img-1", "img-2"]);
    expect(legacyAfter.state).toBe("failed");
    expect(legacyAfter.failed).toBe(2);

    expect(runStepJobs()).toEqual([
      expect.objectContaining({
        kind: "run_step",
        runId: id,
        purpose: "maintenance",
        reason: "retry_failed_slice",
      }),
    ]);

    // Replaying the submitted confirmation queues nothing and is refused.
    await expect(
      command(ctx.db, shortcode, "retry_failed_slice", freshOffer.revision),
    ).rejects.toMatchObject({ reason: "RUN_CONTROL_REFUSED" });
    expect(runStepJobs()).toHaveLength(1);
    expect((await offered(id)).map((item) => item.id)).not.toContain(
      "retry_failed_slice",
    );
  });

  describe("retry_failed_slice against the worker finishing the Run", () => {
    // Failure modes: the worker reads every step as terminal, a member reopens
    // one, and the Run still ends over the queued step; two members confirm the
    // same retry; a step that fails after the confirmation was checked is
    // reopened without anyone having seen it.
    const step = (
      runId: RunId,
      key: string,
      position: number,
      values: Partial<typeof runStep.$inferInsert>,
    ) => ({ runId, key, label: `Synthetic ${key}`, position, ...values });
    const stepsOf = async (runId: RunId) =>
      new Map(
        (
          await getDb(ctx.db)
            .select()
            .from(runStep)
            .where(eq(runStep.runId, runId))
        ).map((row) => [row.key, row]),
      );
    const phasesOf = async (id: RunId) =>
      ((await rowOf(id)).progressHistory ?? []).map((event) => event.phase);

    /** A running Run whose steps have all ended: one failed, one retained. */
    const endedLedger = async () => {
      const id = await plainRun(await members(), "maintenance");
      await set(id, { status: "running", progress: { attempt: 1 } });
      await getDb(ctx.db)
        .insert(runStep)
        .values([
          step(id, "retired_legacy_step", 0, { state: "failed", failed: 2 }),
          step(id, "exif", 1, {
            state: "failed",
            failed: 2,
            pages: 1,
            meta: { failedRefs: ["image:synthetic-1"] },
          }),
        ]);
      const { shortcode } = await rowOf(id);
      const { revision } = await offer(id, "retry_failed_slice");
      queueSend.mockClear();
      return { id, shortcode, revision };
    };
    const retried = vi.fn();
    const plan: StepPlan = [
      {
        declaration: {
          key: "exif",
          label: "Synthetic exif",
          purpose: "A synthetic step.",
          action: "Running exif",
          unit: "items",
          input: { mode: "tally", reason: "once" },
        },
        driver: {
          page: async ({ step: { meta } }) => {
            retried(meta?.retryRefs);
            return { kind: "progress", delta: { done: 1 }, done: true };
          },
        },
      },
    ];
    /** One page of the worker, as its queue job runs it. */
    const worker = (id: RunId) =>
      withTestRunExecution(
        ctx.db,
        id,
        () => advanceStepRun(ctx.db, { runId: id, attempt: 1 }, plan),
        { generation: 1 },
      );

    /** Runs `body` while another session holds the Run row. */
    const whileRunLocked = async (
      id: RunId,
      body: (tx: Database) => Promise<void>,
    ) =>
      withTransactionDatabase(ctx.db, async (tx) => {
        await getDb(tx)
          .select({ id: runTable.id })
          .from(runTable)
          .where(eq(runTable.id, id))
          .for("no key update");
        await body(tx);
      });
    const waitForBlocked = (count: number) =>
      expect
        .poll(
          async () =>
            (
              await getDb(ctx.db).execute<{ count: number }>(sql`
                SELECT count(*)::int AS count FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`)
            ).rows[0]?.count,
          { timeout: 10_000 },
        )
        .toBe(count);

    it("keeps the Run going when a member reopens a step the worker saw as ended", async () => {
      const { id, shortcode, revision } = await endedLedger();
      let finishing: ReturnType<typeof worker> | undefined;
      await whileRunLocked(id, async (tx) => {
        // The worker has read the ledger, all ended, and waits to finish.
        finishing = worker(id);
        finishing.catch(() => undefined);
        await waitForBlocked(1);
        await command(tx, shortcode, "retry_failed_slice", revision);
      });

      // `continue` makes the queue job schedule the next page.
      expect(await finishing).toEqual({ kind: "continue" });
      expect(await rowOf(id)).toMatchObject({
        status: "running",
        endedAt: null,
        failureCode: null,
      });
      expect(await phasesOf(id)).not.toContain("finished");
      expect((await stepsOf(id)).get("exif")).toMatchObject({
        state: "queued",
        failed: 0,
      });

      // The reopened failures run, then the Run ends once.
      expect(await worker(id)).toEqual({ kind: "continue" });
      expect(retried).toHaveBeenLastCalledWith(["image:synthetic-1"]);
      expect(await worker(id)).toEqual({ kind: "finished" });
      expect(
        (await phasesOf(id)).filter((phase) => phase === "finished"),
      ).toHaveLength(1);
      expect((await stepsOf(id)).get("retired_legacy_step")).toMatchObject({
        state: "failed",
        failed: 2,
      });
      // The retained failure is still open, so the Run asks for review.
      expect((await rowOf(id)).status).toBe("needs_review");
    });

    it("refuses the retry when the worker finishes first", async () => {
      const { id, shortcode, revision } = await endedLedger();
      let finishing: ReturnType<typeof worker> | undefined;
      let retry: Promise<unknown> | undefined;
      await whileRunLocked(id, async () => {
        finishing = worker(id);
        finishing.catch(() => undefined);
        await waitForBlocked(1);
        retry = command(ctx.db, shortcode, "retry_failed_slice", revision);
        retry.catch(() => undefined);
        await waitForBlocked(2);
      });
      expect(await finishing).toEqual({ kind: "finished" });
      await expect(retry).rejects.toMatchObject({
        reason: "RUN_CONTROL_REFUSED",
      });
      expect((await rowOf(id)).status).toBe("needs_review");
      expect((await stepsOf(id)).get("exif")).toMatchObject({
        state: "failed",
        failed: 2,
      });
      expect(runStepJobs()).toEqual([]);
    });

    it("accepts one of two simultaneous confirmations", async () => {
      const { id, shortcode, revision } = await endedLedger();
      let submitted: Promise<PromiseSettledResult<unknown>[]> | undefined;
      await whileRunLocked(id, async () => {
        submitted = Promise.allSettled([
          command(ctx.db, shortcode, "retry_failed_slice", revision),
          command(ctx.db, shortcode, "retry_failed_slice", revision),
        ]);
        await waitForBlocked(2);
      });
      const outcomes = await submitted!;
      expect(outcomes.map(({ status }) => status).toSorted()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(
        outcomes.find((outcome) => outcome.status === "rejected"),
      ).toMatchObject({ reason: { reason: "RUN_CONTROL_REFUSED" } });
      const steps = await stepsOf(id);
      expect(steps.get("exif")).toMatchObject({
        state: "queued",
        failed: 0,
        meta: { retriedFailures: 2, retryRefs: ["image:synthetic-1"] },
      });
      expect(steps.get("retired_legacy_step")).toMatchObject({
        state: "failed",
        failed: 2,
      });
      expect(runStepJobs()).toHaveLength(1);
      const events = await getDb(ctx.db)
        .select({ action: runControlEvent.action })
        .from(runControlEvent)
        .where(eq(runControlEvent.runId, id));
      expect(events).toEqual([{ action: "retry_failed_slice" }]);
    });

    it("reopens the failures the member confirmed and no later one", async () => {
      const { id, shortcode, revision } = await endedLedger();
      await getDb(ctx.db)
        .insert(runStep)
        .values(step(id, "embeddings", 2, { state: "running", pages: 1 }));
      let failing: Promise<boolean> | undefined;
      await whileRunLocked(id, async (tx) => {
        // A page that ends in failure while the retry holds the Run.
        failing = recordRunStepPage(ctx.db, id, "embeddings", {
          state: "failed",
          delta: { failed: 1 },
          requireRunning: true,
        });
        await waitForBlocked(1);
        // It has written nothing yet, so the retry cannot pick it up.
        expect((await stepsOf(id)).get("embeddings")?.state).toBe("running");
        await command(tx, shortcode, "retry_failed_slice", revision);
      });
      expect(await failing).toBe(true);
      const steps = await stepsOf(id);
      expect(steps.get("exif")?.state).toBe("queued");
      expect(steps.get("embeddings")).toMatchObject({
        state: "failed",
        failed: 1,
      });
    });

    it("refuses to reopen anything when the ledger no longer matches the confirmed steps", async () => {
      const { id } = await endedLedger();
      const confirmed = (
        await loadRunCommandStates(ctx.db, [id], ctx.actor)
      ).get(id)!.failedSteps;
      expect(confirmed.map(({ key }) => key)).toEqual(["exif"]);
      await getDb(ctx.db)
        .insert(runStep)
        .values(step(id, "embeddings", 2, { state: "failed", failed: 1 }));
      await expect(
        reopenFailedRunSteps(ctx.db, id, [
          ...confirmed,
          { key: "embeddings", state: "failed", failed: 9, retriedFailures: 0 },
        ]),
      ).rejects.toMatchObject({ reason: "RUN_CONTROL_REFUSED" });
      const steps = await stepsOf(id);
      expect(steps.get("exif")?.state).toBe("failed");
      expect(steps.get("embeddings")?.state).toBe("failed");
      expect(
        (await reopenFailedRunSteps(ctx.db, id, confirmed)).map(
          ({ key }) => key,
        ),
      ).toEqual(["exif"]);
      expect((await stepsOf(id)).get("embeddings")?.state).toBe("failed");
    });
  });

  it("invalidates wake_now confirmation when waiting state changes or after a wake fires", async () => {
    const people = await members();
    const id = await plainRun(people, "maintenance");
    const { shortcode } = await rowOf(id);
    await set(id, { status: "running" });
    await getDb(ctx.db)
      .insert(runStep)
      .values({
        runId: id,
        key: "exif",
        label: "EXIF backfill",
        position: 0,
        state: "waiting",
        pausedUntil: new Date(Date.now() + 120_000),
        pausedReason: "synthetic timer",
      });
    const wake = await offer(id, "wake_now");

    // Changing the wait timer invalidates the armed wake confirmation.
    await getDb(ctx.db)
      .update(runStep)
      .set({ pausedUntil: new Date(Date.now() + 240_000) })
      .where(eq(runStep.runId, id));
    queueSend.mockClear();
    await expect(
      command(ctx.db, shortcode, "wake_now", wake.revision),
    ).rejects.toMatchObject({ reason: "RUN_CONTROL_REFUSED" });
    expect(runStepJobs()).toEqual([]);

    // Firing wake_now once queues one wake and invalidates replay.
    const freshWake = await offer(id, "wake_now");
    await command(ctx.db, shortcode, "wake_now", freshWake.revision);
    expect(runStepJobs()).toHaveLength(1);
    await expect(
      command(ctx.db, shortcode, "wake_now", freshWake.revision),
    ).rejects.toMatchObject({ reason: "RUN_CONTROL_REFUSED" });
    expect(runStepJobs()).toHaveLength(1);
  });

  it("treats a deleted successor as transferred work without offering it as a page to open", async () => {
    const people = await members();
    const id = await mailRun(people);
    const { shortcode } = await rowOf(id);
    await set(id, { status: "needs_review", failureCode: "execution_limit" });

    const created = await command(
      ctx.db,
      shortcode,
      "retry",
      (await offer(id, "retry")).revision,
    );
    expect(created.successor?.created).toBe(true);
    const [successorRow] = await successorsOf(id);
    expect(successorRow).toBeDefined();

    // Soft-delete the successor: work still moved (resume stays unavailable),
    // but retry must NOT offer "Open the retry" for a deleted page.
    await set(successorRow!.id, { deletedAt: new Date() });
    const afterDelete = await offered(id);
    expect(afterDelete.map((item) => item.id)).not.toContain("retry");
    expect(afterDelete.map((item) => item.id)).not.toContain("resume");

    const state = (await loadRunCommandStates(ctx.db, [id], ctx.actor)).get(
      id,
    )!;
    await expect(
      command(ctx.db, shortcode, "retry", await state.revision("retry")),
    ).rejects.toThrow("retry was deleted");
  });

  it("handles legacy mail_import rows with null input without throwing a ZodError", async () => {
    const people = await members();
    const id = await mailRun(people);
    await set(id, { status: "completed", input: null, retirementReason: null });

    expect(await readMailRunRoster(getDb(ctx.db), id)).toEqual([]);
    expect(await mailRunLifecycle.targets(getDb(ctx.db), id)).toEqual([]);
    expect(await offered(id)).toEqual([]);
  });

  it("refuses run.command without mutating when the Run is soft-deleted before acquiring the lock", async () => {
    const people = await members();
    const id = await mailRun(people);
    const { shortcode } = await rowOf(id);
    await set(id, { status: "needs_review", failureCode: "execution_limit" });
    const { revision } = await offer(id, "retry");

    let submitted: Promise<unknown> | undefined;
    await withTransactionDatabase(ctx.db, async (tx) => {
      await getDb(tx)
        .select({ id: runTable.id })
        .from(runTable)
        .where(eq(runTable.id, id))
        .for("update");
      submitted = command(ctx.db, shortcode, "retry", revision);
      submitted.catch(() => undefined);
      await expect
        .poll(
          async () =>
            (
              await getDb(ctx.db).execute<{ count: number }>(sql`
                SELECT count(*)::int AS count FROM pg_stat_activity
                WHERE datname = current_database() AND wait_event_type = 'Lock'`)
            ).rows[0]?.count,
          { timeout: 10_000 },
        )
        .toBe(1);
      await getDb(tx)
        .update(runTable)
        .set({ deletedAt: new Date() })
        .where(eq(runTable.id, id));
    });

    await expect(submitted).rejects.toMatchObject({
      reason: "RUN_NOT_FOUND",
    });
    expect(await successorsOf(id)).toEqual([]);
    expect((await rowOf(id)).status).toBe("needs_review");
  });
});
