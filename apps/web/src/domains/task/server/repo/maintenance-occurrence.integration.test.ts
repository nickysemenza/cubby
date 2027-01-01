import { buildActorContext } from "@cubby/schemas/context";
import {
  type CorrectMaintenanceOccurrenceInput,
  type RecordMaintenanceOccurrenceInput,
  recordMaintenanceOccurrenceInput,
} from "@cubby/schemas/household-maintenance";
import { projectShortcode } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import {
  raceUniqueInsert,
  seedEntity,
  withTestDb,
} from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updateProject } from "~/domains/project/server/repo/crud";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  auditLog,
  entityAttachment,
  entityLink,
  inventoryEntry,
  inventoryTagTask,
  planting,
  product,
  project,
  task,
} from "~/server/db/schema";
import { listAuditLog } from "~/server/generic/audit-log/operations/audit-log.server";
import { attachLinks } from "~/server/generic/entity-links/repo/entity-links";
import {
  createImageFixture,
  insertEntityAttachments,
} from "~/server/testing/repo.fixtures";

import {
  createTask,
  deleteTasks,
  moveTask,
  readTask,
  updateTask,
} from "./crud";
import {
  correctMaintenanceOccurrence,
  recordMaintenanceOccurrence,
} from "./maintenance-occurrence";

describe("maintenance occurrences", () => {
  const ctx = withTestDb();

  const actor = (credential: string) =>
    buildActorContext(ctx.actor.userId, "mcp", {
      agentId: credential,
      oauthClientId: credential,
    });

  async function input(
    overrides: Partial<RecordMaintenanceOccurrenceInput> = {},
  ) {
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "Synthetic annual filter maintenance",
      kind: "household",
    });
    return {
      projectId: project.id,
      name: "Replace filter",
      trade: "mechanical",
      completedOn: "2030-03-02",
      evidenceRef: "evidence:annual-filter:2030-03-02",
      ...overrides,
    } satisfies RecordMaintenanceOccurrenceInput;
  }

  async function created(facts: RecordMaintenanceOccurrenceInput) {
    const result = await recordMaintenanceOccurrence(
      ctx.db,
      facts,
      actor("first-client"),
    );
    if (result.status !== "created") throw new Error(JSON.stringify(result));
    return result;
  }

  async function taskRow({ taskId }: CorrectMaintenanceOccurrenceInput) {
    const [row] = await getDb(ctx.db)
      .select()
      .from(task)
      .where(eq(task.shortcode, taskId));
    if (!row) throw new Error("Expected stored maintenance task");
    return row;
  }

  it("deduplicates an in-flight first write across clients and preserves its actual audit identity", async () => {
    const subject = await seedEntity(ctx.db, "product", {
      name: "Synthetic filter housing",
    });
    const facts = await input({ subjectProductId: subject.id });
    const { winner, loser } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransaction(ctx.db, async (tx) => {
          const result = await recordMaintenanceOccurrence(
            tx,
            facts,
            actor("first-client"),
          );
          markWinnerReady();
          await releaseSignal;
          return result;
        }),
      loser: () =>
        recordMaintenanceOccurrence(ctx.db, facts, actor("second-client")),
    });
    if (winner.status !== "created") throw new Error(JSON.stringify(winner));
    expect(loser).toEqual({ ...winner, status: "existing" });
    expect(
      await recordMaintenanceOccurrence(
        ctx.db,
        { ...facts, name: facts.name.toUpperCase() },
        actor("second-client"),
      ),
    ).toEqual(loser);
    expect(await readTask(ctx.db, winner.taskId)).toMatchObject({
      status: "done",
      name: facts.name,
      projectId: facts.projectId,
      subjectProductId: subject.id,
      trade: facts.trade,
      completedOn: facts.completedOn,
      due: null,
    });
    const row = await taskRow(winner.correction);
    expect(await getDb(ctx.db).select().from(task)).toHaveLength(1);
    const [original] = await getDb(ctx.db)
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, row.id));
    expect(original).toMatchObject({
      userId: ctx.actor.userId,
      channel: "mcp",
      oauthClientId: "first-client",
      action: "create",
      changes: {
        maintenanceOccurrence: {
          to: {
            facts: {
              completedOn: facts.completedOn,
              projectId: facts.projectId,
            },
          },
        },
      },
    });
    const corrected = {
      status: "corrected",
      projectId: facts.projectId,
      taskId: winner.taskId,
    };
    const pendingCorrection = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransaction(ctx.db, async (tx) => {
          const result = await correctMaintenanceOccurrence(
            tx,
            winner.correction,
            actor("second-client"),
          );
          markWinnerReady();
          await releaseSignal;
          return result;
        }),
      loser: () =>
        recordMaintenanceOccurrence(ctx.db, facts, actor("third-client")),
    });
    expect(pendingCorrection).toEqual({ winner: corrected, loser: corrected });
    expect(
      await correctMaintenanceOccurrence(
        ctx.db,
        winner.correction,
        actor("first-client"),
      ),
    ).toEqual(corrected);
    expect(
      await recordMaintenanceOccurrence(ctx.db, facts, actor("third-client")),
    ).toEqual(corrected);
    expect(await readTask(ctx.db, winner.taskId)).toBeNull();
    expect(await taskRow(winner.correction)).toMatchObject({
      id: row.id,
      deletedAt: expect.any(Date),
    });
    const [identity] = await getDb(ctx.db)
      .select()
      .from(entityIdentity)
      .where(eq(entityIdentity.id, row.id));
    expect(identity).toMatchObject({
      shortcode: winner.taskId,
      deletedAt: expect.any(Date),
      mergedIntoId: null,
    });
    const audit = await getDb(ctx.db)
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, row.id));
    expect(audit).toHaveLength(2);
    const history = await listAuditLog(ctx.db, {
      entityKind: "task",
      entityId: winner.taskId,
      limit: 10,
    });
    expect(history.entries.map((entry) => entry.action).sort()).toEqual([
      "create",
      "delete",
    ]);
    expect(JSON.stringify(history.entries)).not.toContain(
      "maintenanceOccurrence",
    );
    expect(audit).toContainEqual(original);
    expect(audit).toContainEqual(
      expect.objectContaining({
        action: "delete",
        oauthClientId: "second-client",
        changes: expect.objectContaining({
          maintenanceOccurrenceCorrection: expect.any(Object),
        }),
      }),
    );
  });

  it("serializes distinct references on the Project, holds ambiguous same-day work, and preserves explicit repeats", async () => {
    const facts = await input();
    const differentEvidence = {
      ...facts,
      evidenceRef: "evidence:another-filter",
    };
    const { winner, loser } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransaction(ctx.db, async (tx) => {
          const result = await recordMaintenanceOccurrence(
            tx,
            facts,
            actor("first-client"),
          );
          markWinnerReady();
          await releaseSignal;
          return result;
        }),
      loser: () =>
        recordMaintenanceOccurrence(
          ctx.db,
          differentEvidence,
          actor("second-client"),
        ),
    });
    if (winner.status !== "created") throw new Error(JSON.stringify(winner));
    if (loser.status !== "held" || !loser.distinctFrom)
      throw new Error(JSON.stringify(loser));
    expect(loser).toEqual({
      status: "held",
      projectId: facts.projectId,
      reason: "ambiguous_same_day",
      taskIds: [winner.taskId],
      distinctFrom: [{ taskId: winner.taskId, revision: expect.any(String) }],
    });
    const nextDay = await created({
      ...facts,
      completedOn: "2030-03-03",
      evidenceRef: "evidence:next-day",
    });
    const staleFacts = {
      ...differentEvidence,
      evidenceRef: "evidence:stale-distinction",
    };
    const stale = await recordMaintenanceOccurrence(
      ctx.db,
      staleFacts,
      ctx.actor,
    );
    if (stale.status !== "held" || !stale.distinctFrom)
      throw new Error(JSON.stringify(stale));
    const repeat = await created({
      ...differentEvidence,
      distinctFrom: loser.distinctFrom,
    });
    expect(repeat.taskId).not.toBe(winner.taskId);
    expect(await readTask(ctx.db, repeat.taskId)).toMatchObject({
      completedOn: facts.completedOn,
    });
    expect(await readTask(ctx.db, nextDay.taskId)).toMatchObject({
      completedOn: "2030-03-03",
    });
    expect(
      await recordMaintenanceOccurrence(
        ctx.db,
        {
          ...staleFacts,
          distinctFrom: stale.distinctFrom,
        },
        ctx.actor,
      ),
    ).toMatchObject({ status: "held", reason: "ambiguous_same_day" });
    expect(await getDb(ctx.db).select().from(task)).toHaveLength(3);
  });

  it.each([
    {
      mismatch: "missing incoming subject",
      omitSubject: "second",
      trade: "mechanical",
    },
    {
      mismatch: "missing existing subject",
      omitSubject: "first",
      trade: "mechanical",
    },
    { mismatch: "different trade", omitSubject: null, trade: "appliances" },
  ] as const)(
    "holds a simultaneous paraphrase with $mismatch",
    async ({ omitSubject, trade }) => {
      const subject = await seedEntity(ctx.db, "product", {
        name: "Synthetic filter housing",
      });
      const facts = await input({
        subjectProductId: omitSubject === "first" ? undefined : subject.id,
      });
      const paraphrase = {
        ...facts,
        name: "Fit a fresh cartridge",
        trade,
        evidenceRef: "evidence:cartridge-paraphrase",
        subjectProductId: omitSubject === "second" ? undefined : subject.id,
      };
      const { winner, loser } = await raceUniqueInsert(ctx, {
        winner: ({ releaseSignal, markWinnerReady }) =>
          withTransaction(ctx.db, async (tx) => {
            const result = await recordMaintenanceOccurrence(
              tx,
              facts,
              actor("first-client"),
            );
            markWinnerReady();
            await releaseSignal;
            return result;
          }),
        loser: () =>
          recordMaintenanceOccurrence(
            ctx.db,
            paraphrase,
            actor("second-client"),
          ),
      });
      if (winner.status !== "created") throw new Error(JSON.stringify(winner));
      expect(loser).toMatchObject({
        status: "held",
        reason: "ambiguous_same_day",
        taskIds: [winner.taskId],
      });
      expect(await getDb(ctx.db).select().from(task)).toHaveLength(1);
    },
  );

  it("records same-day work on separately identified Products", async () => {
    const firstSubject = await seedEntity(ctx.db, "product", {
      name: "Synthetic first filter housing",
    });
    const secondSubject = await seedEntity(ctx.db, "product", {
      name: "Synthetic second filter housing",
    });
    const facts = await input({ subjectProductId: firstSubject.id });
    const first = await created(facts);
    const second = await created({
      ...facts,
      evidenceRef: "evidence:separate-subject",
      subjectProductId: secondSubject.id,
    });
    expect(first.taskId).not.toBe(second.taskId);
    expect(await readTask(ctx.db, second.taskId)).toMatchObject({
      completedOn: facts.completedOn,
      subjectProductId: secondSubject.id,
    });
    expect(await getDb(ctx.db).select().from(task)).toHaveLength(2);
  });

  it("holds a stale separate-work decision across an ordinary Task rename", async () => {
    const subject = await seedEntity(ctx.db, "product", {
      name: "Synthetic filter housing",
    });
    const facts = await input({ subjectProductId: subject.id });
    const logged = await created(facts);
    const distinct = {
      ...facts,
      name: "Fit a fresh cartridge",
      evidenceRef: "evidence:distinct-same-day",
    };
    const reviewed = await recordMaintenanceOccurrence(
      ctx.db,
      distinct,
      ctx.actor,
    );
    if (reviewed.status !== "held" || !reviewed.distinctFrom)
      throw new Error(JSON.stringify(reviewed));
    expect(reviewed).toMatchObject({
      status: "held",
      reason: "ambiguous_same_day",
      taskIds: [logged.taskId],
    });
    const retry = { ...distinct, distinctFrom: reviewed.distinctFrom };
    const changedRequest = await recordMaintenanceOccurrence(
      ctx.db,
      { ...retry, evidenceRef: "evidence:other-distinct-request" },
      ctx.actor,
    );
    expect(changedRequest).toMatchObject({
      status: "held",
      reason: "ambiguous_same_day",
      taskIds: [logged.taskId],
    });
    const { loser: committed } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransaction(ctx.db, async (tx) => {
          await moveTask(tx, logged.taskId, { name: distinct.name }, ctx.actor);
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () => recordMaintenanceOccurrence(ctx.db, retry, ctx.actor),
    });
    expect(committed).toMatchObject({
      status: "held",
      reason: "ambiguous_same_day",
      taskIds: [logged.taskId],
    });
    if (committed.status !== "held" || !committed.distinctFrom)
      throw new Error(JSON.stringify(committed));
    expect(committed.distinctFrom).not.toEqual(reviewed.distinctFrom);
    expect(await readTask(ctx.db, logged.taskId)).toMatchObject({
      name: distinct.name,
    });
    expect(await getDb(ctx.db).select().from(task)).toHaveLength(1);
  });

  it("requires re-review after a completed subtask moves within its Project", async () => {
    const facts = await input();
    const { output: downstairs } = await createTask(
      ctx.db,
      { name: "Downstairs", projectId: facts.projectId, trade: facts.trade },
      ctx.actor,
    );
    const { output: upstairs } = await createTask(
      ctx.db,
      { name: "Upstairs", projectId: facts.projectId, trade: facts.trade },
      ctx.actor,
    );
    const { output: candidate } = await createTask(
      ctx.db,
      { name: facts.name, parentTaskId: downstairs.id, status: "done" },
      ctx.actor,
    );
    const completedOn = candidate.completedOn;
    if (!completedOn) throw new Error("Expected a default completion date");
    const incoming = { ...facts, completedOn };
    const review = (input: RecordMaintenanceOccurrenceInput) =>
      recordMaintenanceOccurrence(ctx.db, input, ctx.actor);
    const reviewed = await review(incoming);
    expect(reviewed).toMatchObject({
      status: "held",
      reason: "ambiguous_same_day",
      taskIds: [candidate.id],
    });
    if (reviewed.status !== "held" || !reviewed.distinctFrom)
      throw new Error(JSON.stringify(reviewed));
    expect(await readTask(ctx.db, candidate.id)).toMatchObject({
      parentTaskId: downstairs.id,
      projectId: facts.projectId,
      completedOn,
    });
    expect(await review(incoming)).toEqual(reviewed);

    const { loser: stale } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransaction(ctx.db, async (tx) => {
          await moveTask(
            tx,
            candidate.id,
            { parentTaskId: upstairs.id },
            ctx.actor,
          );
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () => review({ ...incoming, distinctFrom: reviewed.distinctFrom }),
    });
    expect(await readTask(ctx.db, candidate.id)).toMatchObject({
      parentTaskId: upstairs.id,
      projectId: facts.projectId,
      completedOn,
    });
    expect(stale).toMatchObject({
      status: "held",
      reason: "ambiguous_same_day",
      taskIds: [candidate.id],
    });
    if (stale.status !== "held" || !stale.distinctFrom)
      throw new Error(JSON.stringify(stale));
    expect(stale.distinctFrom).not.toEqual(reviewed.distinctFrom);
    expect(await getDb(ctx.db).select().from(task)).toHaveLength(3);
    expect(await review(incoming)).toEqual(stale);

    const separatelyVerified = await created({
      ...incoming,
      distinctFrom: stale.distinctFrom,
    });
    expect(await readTask(ctx.db, separatelyVerified.taskId)).toMatchObject({
      projectId: facts.projectId,
      completedOn,
    });
    expect(await getDb(ctx.db).select().from(task)).toHaveLength(4);
  });

  it.each(["parent", "project", "candidate Product", "reported Product"])(
    "requires re-review when the %s changes without editing the candidate Task",
    async (changed) => {
      const subject = await seedEntity(ctx.db, "product", {
        name: "Synthetic upstairs filter housing",
      });
      const facts = await input(
        changed === "reported Product" ? { subjectProductId: subject.id } : {},
      );
      const { output: parent } = await createTask(
        ctx.db,
        { name: "Upstairs", projectId: facts.projectId, trade: facts.trade },
        ctx.actor,
      );
      const { entityId, output: candidate } = await createTask(
        ctx.db,
        {
          name: facts.name,
          parentTaskId: parent.id,
          subjectProductId: changed === "candidate Product" ? subject.id : null,
          completedOn: facts.completedOn,
          status: "done",
        },
        ctx.actor,
      );
      const review = (input: RecordMaintenanceOccurrenceInput) =>
        recordMaintenanceOccurrence(ctx.db, input, ctx.actor);
      const reviewed = await review(facts);
      if (reviewed.status !== "held" || !reviewed.distinctFrom)
        throw new Error(JSON.stringify(reviewed));
      const readStoredCandidate = () =>
        getDb(ctx.db).select().from(task).where(eq(task.id, entityId));
      const before = await readStoredCandidate();
      const { loser: stale } = await raceUniqueInsert(ctx, {
        winner: ({ releaseSignal, markWinnerReady }) =>
          withTransaction(ctx.db, async (tx) => {
            if (changed === "parent") {
              await moveTask(tx, parent.id, { name: "Downstairs" }, ctx.actor);
            } else if (changed === "project") {
              await updateProject.withOutput(
                async () => undefined,
                tx,
                projectShortcode.parse(facts.projectId),
                { name: "Synthetic maintenance in another building" },
                ctx.actor,
              );
            } else {
              await tx
                .update(product)
                .set({ name: "Synthetic downstairs filter housing" })
                .where(eq(product.shortcode, subject.id));
            }
            markWinnerReady();
            await releaseSignal;
          }),
        loser: () => review({ ...facts, distinctFrom: reviewed.distinctFrom }),
      });
      expect(await readStoredCandidate()).toEqual(before);

      expect(stale).toMatchObject({
        status: "held",
        reason: "ambiguous_same_day",
        taskIds: [candidate.id],
      });
      if (stale.status !== "held" || !stale.distinctFrom)
        throw new Error(JSON.stringify(stale));
      expect(stale.distinctFrom).not.toEqual(reviewed.distinctFrom);
      expect(await review(facts)).toEqual(stale);
      expect(await getDb(ctx.db).select().from(task)).toHaveLength(2);
    },
  );

  it("holds conflicting facts even when the same evidence arrives for a different Project", async () => {
    const facts = await input();
    const first = await created(facts);
    const other = await input();
    for (const conflict of [{ ...facts, completedOn: "2030-03-04" }, other]) {
      expect(
        await recordMaintenanceOccurrence(
          ctx.db,
          conflict,
          actor("second-client"),
        ),
      ).toEqual({
        status: "held",
        projectId: conflict.projectId,
        reason: "evidence_conflict",
      });
    }
    expect(
      await correctMaintenanceOccurrence(
        ctx.db,
        { ...first.correction, evidenceRef: "evidence:wrong" },
        ctx.actor,
      ),
    ).toMatchObject({ status: "held", reason: "correction_unavailable" });
    expect(await getDb(ctx.db).select().from(task)).toHaveLength(1);
  });

  it("holds an equivalent manual completion without claiming evidence or granting correction", async () => {
    const facts = await input();
    const { output: manual, entityId } = await createTask(
      ctx.db,
      {
        name: facts.name,
        projectId: facts.projectId,
        trade: facts.trade,
        completedOn: facts.completedOn,
        status: "done",
      },
      ctx.actor,
    );
    const expected = {
      status: "held",
      projectId: facts.projectId,
      taskIds: [manual.id],
      reason: "ambiguous_same_day",
      distinctFrom: [{ taskId: manual.id, revision: expect.any(String) }],
    };
    const reviewed = await recordMaintenanceOccurrence(
      ctx.db,
      facts,
      actor("first-client"),
    );
    expect(reviewed).toEqual(expected);
    if (reviewed.status !== "held" || !reviewed.distinctFrom)
      throw new Error(JSON.stringify(reviewed));
    expect(
      await recordMaintenanceOccurrence(ctx.db, facts, actor("second-client")),
    ).toEqual(reviewed);
    expect(
      await correctMaintenanceOccurrence(
        ctx.db,
        {
          projectId: facts.projectId,
          evidenceRef: facts.evidenceRef,
          taskId: manual.id,
        },
        ctx.actor,
      ),
    ).toMatchObject({ status: "held", reason: "correction_unavailable" });
    const ledger = await getDb(ctx.db)
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, entityId));
    expect(ledger).toHaveLength(1);
    expect(ledger).toContainEqual(
      expect.objectContaining({ action: "create", changes: null }),
    );
    expect(await readTask(ctx.db, manual.id)).toMatchObject({ status: "done" });
    const distinct = await created({
      ...facts,
      distinctFrom: reviewed.distinctFrom,
    });
    expect(distinct.taskId).not.toBe(manual.id);
    expect(
      await correctMaintenanceOccurrence(
        ctx.db,
        {
          ...distinct.correction,
          taskId: manual.id,
        },
        ctx.actor,
      ),
    ).toMatchObject({ status: "held", reason: "correction_unavailable" });
    expect(await readTask(ctx.db, manual.id)).toMatchObject({ status: "done" });
  });

  it("requires a calendar completion date and holds undated history and missing targets", async () => {
    const facts = await input();
    const { completedOn, ...undated } = facts;
    expect(
      recordMaintenanceOccurrenceInput.safeParse({
        ...undated,
        due: completedOn,
      }).success,
    ).toBe(false);
    expect(
      recordMaintenanceOccurrenceInput.safeParse({
        ...facts,
        completedOn: "2030-02-30",
      }).success,
    ).toBe(false);
    await createTask(
      ctx.db,
      {
        name: facts.name,
        projectId: facts.projectId,
        trade: facts.trade,
        status: "done",
        completedOn: null,
      },
      ctx.actor,
    );
    expect(
      await recordMaintenanceOccurrence(ctx.db, facts, ctx.actor),
    ).toMatchObject({ status: "held", reason: "undated_candidate" });
    const subject = await seedEntity(ctx.db, "product", {
      name: "Synthetic removed subject",
    });
    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.shortcode, subject.id));
    expect(
      await recordMaintenanceOccurrence(
        ctx.db,
        { ...facts, subjectProductId: subject.id },
        ctx.actor,
      ),
    ).toMatchObject({ status: "held", reason: "subject_missing" });
    await getDb(ctx.db)
      .update(project)
      .set({ deletedAt: new Date() })
      .where(eq(project.shortcode, facts.projectId));
    expect(
      await recordMaintenanceOccurrence(ctx.db, facts, ctx.actor),
    ).toMatchObject({ status: "held", reason: "project_missing" });
  });

  it("refuses correction after a Task edit even if the reported completion is restored", async () => {
    const facts = await input();
    const logged = await created(facts);
    await updateTask(
      ctx.db,
      logged.taskId,
      { name: "Renamed after logging" },
      ctx.actor,
    );
    await updateTask(ctx.db, logged.taskId, { name: facts.name }, ctx.actor);
    expect(
      await correctMaintenanceOccurrence(ctx.db, logged.correction, ctx.actor),
    ).toMatchObject({ status: "held", reason: "task_changed" });
    expect(await readTask(ctx.db, logged.taskId)).toMatchObject({
      name: facts.name,
    });
  });

  it("keeps the evidence reserved if an ordinary Task deletion removes the record", async () => {
    const facts = await input();
    const logged = await created(facts);
    await deleteTasks(ctx.db, [logged.taskId], ctx.actor);
    expect(
      await recordMaintenanceOccurrence(ctx.db, facts, ctx.actor),
    ).toMatchObject({ status: "held", reason: "task_changed" });
    expect(
      await correctMaintenanceOccurrence(ctx.db, logged.correction, ctx.actor),
    ).toMatchObject({ status: "held", reason: "task_changed" });
    expect(await readTask(ctx.db, logged.taskId)).toBeNull();
  });

  it("rechecks links under the removal lock after a concurrent link writer commits", async () => {
    const logged = await created(await input());
    const { entityId: blocker } = await createTask(
      ctx.db,
      { name: "Separate task", trade: "other" },
      ctx.actor,
    );
    const { id } = await taskRow(logged.correction);
    const { loser } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        withTransaction(ctx.db, async (tx) => {
          await attachLinks(tx, "taskDependency", [{ from: blocker, to: id }]);
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        correctMaintenanceOccurrence(
          ctx.db,
          logged.correction,
          actor("second-client"),
        ),
    });
    expect(loser).toMatchObject({
      status: "held",
      reason: "task_has_dependencies",
    });
    expect(
      await getDb(ctx.db)
        .select()
        .from(entityLink)
        .where(eq(entityLink.toEntityId, id)),
    ).toMatchObject([{ deletedAt: null }]);
    expect(await readTask(ctx.db, logged.taskId)).not.toBeNull();
  });

  it.each(["subtask", "planting", "attachment", "inventory"] as const)(
    "refuses correction with a new %s before any cascade or detach",
    async (dependency) => {
      const logged = await created(await input());
      const { id } = await taskRow(logged.correction);
      const q = getDb(ctx.db);
      let verify: () => Promise<unknown>;
      if (dependency === "subtask") {
        const { output } = await createTask(
          ctx.db,
          { name: "Checklist follow-up", parentTaskId: logged.taskId },
          ctx.actor,
        );
        verify = () => readTask(ctx.db, output.id);
      } else if (dependency === "planting") {
        const plant = await seedEntity(ctx.db, "plant", {
          name: "Synthetic herb",
        });
        await seedEntity(ctx.db, "planting", {
          plantId: plant.id,
          taskId: logged.taskId,
        });
        verify = async () =>
          (await q.select().from(planting).where(eq(planting.taskId, id)))[0];
      } else if (dependency === "attachment") {
        const image = await createImageFixture(ctx.db, "synthetic-attachment");
        await insertEntityAttachments(ctx.db, {
          entityId: id,
          imageId: image.id,
        });
        verify = async () =>
          (
            await q
              .select()
              .from(entityAttachment)
              .where(eq(entityAttachment.entityId, id))
          )[0];
      } else {
        const stockProduct = await seedEntity(ctx.db, "product", {
          name: "Synthetic filter stock",
        });
        const shelf = await seedEntity(ctx.db, "location", {
          name: "Synthetic spare filter shelf",
        });
        const stock = await seedEntity(ctx.db, "inventory", {
          productId: stockProduct.id,
          locationId: shelf.id,
        });
        const [entry] = await q
          .select({ id: inventoryEntry.id })
          .from(inventoryEntry)
          .where(eq(inventoryEntry.shortcode, stock.id));
        if (!entry) throw new Error("Missing inventory fixture");
        await q
          .insert(inventoryTagTask)
          .values({ inventoryEntryId: entry.id, tag: "synthetic", taskId: id });
        verify = async () =>
          (
            await q
              .select()
              .from(inventoryTagTask)
              .where(eq(inventoryTagTask.taskId, id))
          )[0];
      }
      const before = await verify();
      expect(before).toBeTruthy();
      expect(
        await correctMaintenanceOccurrence(
          ctx.db,
          logged.correction,
          ctx.actor,
        ),
      ).toMatchObject({ status: "held", reason: "task_has_dependencies" });
      expect(await verify()).toEqual(before);
      expect(await readTask(ctx.db, logged.taskId)).not.toBeNull();
    },
  );
});
