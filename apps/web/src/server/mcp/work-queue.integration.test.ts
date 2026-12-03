import { createHash } from "node:crypto";

import { buildActorContext, systemActor } from "@cubby/schemas/context";
import { dataExceptionReasonLabel } from "@cubby/schemas/data-quality";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { backgroundWork } from "@cubby/schemas/kernel/background-work";
import { FIELDS_SCOPE, recordScopeKey } from "@cubby/schemas/kernel/capability";
import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import { needsYouPage, recordGapsPage } from "@cubby/schemas/kernel/work";
import {
  mailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import {
  importExtractionOutcome,
  importOperationStatusOut,
} from "@cubby/schemas/purchase-import";
import { testUserId } from "@cubby/schemas/testing";
import { workCauseQueueOutput } from "@cubby/schemas/work-queue";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { workQueueContract } from "~/contracts/work-queue.contract";
import { fieldAsk } from "~/server/ai/fields/ask";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { fieldsKernelModule } from "~/server/ai/fields/module";
import { fieldsReconciler } from "~/server/ai/fields/reconciler";
import {
  readResearchBasis,
  recordFieldResearch,
} from "~/server/ai/fields/research-record";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  ask,
  askScope,
  evidenceBinding,
  recordKey,
  scopeDirty,
} from "~/server/db/kernel-schema";
import { kernelPass } from "~/server/db/kernel-schema";
import { scopeState } from "~/server/db/kernel-schema";
import { withPiPublicationCheck } from "~/server/db/pi-write-context";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import {
  entityAttachment,
  run,
  sourceOrderObservation,
} from "~/server/db/schema";
import { withWorkCauseBudget } from "~/server/db/work-read-budget";
import { createExpense } from "~/server/domains/expense/repo/crud";
import { attachExistingImageToEntity } from "~/server/domains/image/repo/image";
import {
  deleteProducts,
  updateProduct,
} from "~/server/domains/product/repo/crud";
import { mergeProducts } from "~/server/domains/product/repo/merge";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { insertOperation } from "~/server/domains/run/repo/run-operation";
import { sessionReceiptRun } from "~/server/domains/run/repo/session-operation";
import { readBackgroundWork } from "~/server/domains/work/repo/background-work-read";
import { readRecordGaps } from "~/server/domains/work/service/record-gaps";
import { researchDuplicateReason } from "~/server/generic/data-quality/repo/exception-reasons";
import {
  reportResearchDuplicate,
  setDataException,
} from "~/server/generic/data-quality/repo/exceptions";
import {
  prepareQualityPublications,
  publishQualitySnapshots,
} from "~/server/generic/data-quality/repo/stored";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import {
  createKernel,
  decide,
  listWorkCauseKeys,
  needsYou,
  reconcileNow,
} from "~/server/kernel/api";
import { publishUnknownAsks } from "~/server/kernel/ask-retry-publication";
import { PASS_MEMBER_KEY } from "~/server/kernel/pass-timing";
import { createMcpServer } from "~/server/mcp/server";
import { loadOperationHandler } from "~/server/operation-runtime/operation-handlers.server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import {
  createImageFixture,
  createProductIdentityFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

// The boundary exposes the kernel's member gaps, not a second queue projection.
describe("machinery.needsYou MCP read", () => {
  const ctx = withTestDb("mcp");

  const keepProductsSeparate = async (id: string, action: KernelGapAction) => {
    const { label: _label, ...decision } = action;
    const operation = await loadOperationHandler("machinery.decide");
    const response = await operation({
      data: { entity: "product", id, decisions: [decision] },
      request: {
        headers: new Headers(),
        signal: new AbortController().signal,
        principal: {
          ...systemPrincipal(
            requireActor(
              createTestRequestContext(ctx.db, {
                auth: { userId: ctx.actor.userId },
              }),
            ),
          ),
          channel: "browser",
          credential: "cookie",
        },
      },
    });
    expect(response.ok).toBe(true);
  };

  it("retries a retained brand assignment as a duplicate question", async () => {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic research member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic maker",
    });
    const name = "Synthetic paired bearing";
    const first = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name }),
      ctx.actor,
    );
    await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name, brandId: brand.shortcode }),
      ctx.actor,
    );
    await expect(
      updateProduct(
        ctx.db,
        first.entityId,
        { brandId: brand.shortcode },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "PRODUCT_ALREADY_EXISTS" });

    // Reproduce the decision and attempt limit left by an earlier deployment.
    await decide(ctx.db, ctx.actor, [
      {
        channel: "assignment",
        kind: "set",
        subject: `product:${first.entityId}`,
        field: "brandId",
        value: brand.id,
      },
    ]);
    const scope = {
      kind: FIELDS_SCOPE,
      key: recordScopeKey("product", first.entityId),
    };
    const [dirty] = await getDb(ctx.db)
      .update(scopeDirty)
      .set({
        attempts: 5,
        lastError: "Synthetic Product_name_brandId_key collision",
      })
      .where(eq(scopeDirty.scopeKey, scope.key))
      .returning({ attempts: scopeDirty.attempts });
    expect(dirty?.attempts).toBe(5);
    await getDb(ctx.db)
      .update(scopeState)
      .set({ errorClass: "isolated" })
      .where(eq(scopeState.scopeKey, scope.key));
    const state = () =>
      readResearchBasis(ctx.db, {
        entity: "product",
        id: first.id,
        field: "brandId",
      });
    const duplicates = async () =>
      (
        await needsYou(ctx.db, {
          memberPartyId: party.id,
          entities: ["product"],
        })
      ).items.filter((item) => item.holdKind === "duplicate");
    expect(await duplicates()).toHaveLength(0);

    // The ordinary reconciliation Sweep redirties and retries isolated work.
    const [retried] = await reconcileNow(ctx.db, [scope], { sweep: true });
    expect(retried?.error).toBeUndefined();
    expect((await state()).value).toBeNull();
    const questions = await duplicates();
    expect(questions).toHaveLength(1);
    const distinct = questions[0]?.actions.find(
      ({ kind }) => kind === "distinct",
    );
    if (!distinct) throw new Error("Missing duplicate answer");
    await keepProductsSeparate(first.id, distinct);
    await reconcileNow(ctx.db, [scope]);
    expect(await duplicates()).toHaveLength(0);
    expect((await state()).value).toBeNull();
    expect(
      await getDb(ctx.db)
        .select()
        .from(scopeDirty)
        .where(eq(scopeDirty.scopeKey, scope.key)),
    ).toHaveLength(0);
  });

  it("puts a researched pair in Needs you until the offered distinction is saved", async () => {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic research member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const checkedAt = async () => {
      const [clock] = await getDb(ctx.db).execute<{ time: string }>(
        sql`SELECT clock_timestamp()::text AS time`,
        "objects",
      );
      return new Date(clock!.time).toISOString();
    };
    const category = await insertFieldsFixture(ctx.db, "productCategory", {
      name: "Synthetic parts",
    });
    const first = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic replacement part",
        model: "Synthetic-model",
        categoryId: category.shortcode,
      }),
      ctx.actor,
    );
    const brand = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic parts maker",
    });
    const other = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic replacement part",
        brandId: brand.shortcode,
      }),
      ctx.actor,
    );
    const target = {
      entity: "product",
      id: first.id,
      field: "brandId",
    } as const;
    const { basis } = await readResearchBasis(ctx.db, target);
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "agent_work",
      trigger: "scheduled",
      status: "running",
      execution: false,
    });
    const [session] = await getDb(ctx.db)
      .select({ code: run.shortcode })
      .from(run)
      .where(eq(run.id, runId));
    await insertOperation(getDb(ctx.db), {
      runId,
      operationId: `member-session:${first.id}`,
      kind: "member_session_assignment",
      inputFingerprint: "synthetic",
      result: {
        record: first.id,
        entityId: first.entityId,
        entityKind: "product",
      },
    });
    const fileAnswer = () =>
      withPiPublicationCheck(
        async () => {},
        () =>
          recordFieldResearch(
            ctx.db,
            { ...ctx.actor, runId, agentId: "pi:synthetic" },
            {
              ...target,
              run: parseShortcodeFor("run", session!.code),
              basis,
              value: brand.shortcode,
              confidence: 0.99,
              model: "synthetic-research",
              sources: [{ note: "Synthetic packaging names the maker." }],
            },
            async () => {},
          ),
      );
    expect(await fileAnswer()).toMatchObject({ status: "recorded" });
    const scopes = [
      { kind: FIELDS_SCOPE, key: recordScopeKey("product", first.entityId) },
    ];
    const reconcile = () => reconcileNow(ctx.db, scopes);
    const fields = fieldsReconciler();
    const held = createKernel([
      {
        ...fieldsKernelModule,
        reconcilers: [
          {
            ...fields,
            reconcile(input: Parameters<typeof fields.reconcile>[0], pure) {
              pure.disagree("Synthetic accepted history is held", {
                asked: true,
              });
              return fields.reconcile(input, pure);
            },
          },
        ],
      },
    ]);
    const [reconciled] = await held.reconcileNow(ctx.db, scopes);
    expect(reconciled?.disagreements).toContain(
      "Synthetic accepted history is held",
    );
    expect(reconciled?.error).toBeUndefined();
    expect(
      reconciled?.gaps.some(
        (gap) => gap.cohort === "brand_collision" || gap.kind === "unsupported",
      ),
    ).toBe(false);
    expect((await readResearchBasis(ctx.db, target)).value).toBeNull();
    const page = () =>
      needsYou(ctx.db, { memberPartyId: party.id, entities: ["product"] });
    const duplicates = (await page()).items.filter(
      (item) => item.holdKind === "duplicate",
    );
    expect(duplicates).toHaveLength(1);
    const [row] = duplicates;
    expect(row?.actions).toMatchObject([
      {
        channel: "identity",
        kind: "same",
        value: { researchMerge: { records: [first.id, other.id] } },
      },
      { channel: "identity", kind: "distinct" },
    ]);
    const action = row?.actions.find(({ kind }) => kind === "distinct");
    if (!action) throw new Error("Missing duplicate answer");
    await keepProductsSeparate(first.id, action);
    expect((await reconcile())[0]?.error).toBeUndefined();
    expect((await reconcile())[0]?.error).toBeUndefined();
    expect(await fileAnswer()).toMatchObject({ status: "already_answered" });
    expect(
      (await page()).items.some((item) => item.holdKind === "duplicate"),
    ).toBe(false);
    const { readRecordWorkQueue } =
      await import("~/server/domains/work/service/work-queue-read");
    const inResearch = async () =>
      (
        await readRecordWorkQueue(ctx.db, {
          id: first.id,
          memberPartyId: party.id,
          memberOnly: true,
        })
      ).items.some((item) => item.family === "research");
    expect(await inResearch()).toBe(false);
    const cover = await createImageFixture(ctx.db, "synthetic-distinct-cover");
    await attachExistingImageToEntity(
      ctx.db,
      { targetId: first.id, imageId: cover.shortcode },
      { ...ctx.actor, runId, agentId: "pi:synthetic" },
    );
    expect(await inResearch()).toBe(false);
    await updateProduct(
      ctx.db,
      other.entityId,
      { name: "Synthetic differently named part" },
      ctx.actor,
    );
    expect(await inResearch()).toBe(true);
    await updateProduct(
      ctx.db,
      other.entityId,
      { name: "Synthetic replacement part" },
      ctx.actor,
    );
    expect((await reconcile())[0]?.error).toBeUndefined();
    expect(await inResearch()).toBe(false);
    expect(
      (await page()).items.some((item) => item.holdKind === "duplicate"),
    ).toBe(false);
    expect(
      await getDb(ctx.db)
        .select({ key: scopeDirty.scopeKey })
        .from(scopeDirty)
        .where(eq(scopeDirty.scopeKey, scopes[0]!.key)),
    ).toEqual([]);
    const report = async (record: string, candidate: string) =>
      reportResearchDuplicate(ctx.db, ctx.actor, {
        record,
        candidate,
        note: "Possible duplicate based on synthetic packaging.",
        checkedAt: await checkedAt(),
      });
    expect(await report(first.id, other.id)).toEqual({ offered: false });
    expect(await report(other.id, first.id)).toEqual({ offered: false });
    const survivor = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic survivor assembly" }),
      ctx.actor,
    );
    await mergeProducts(
      ctx.db,
      { keepId: survivor.id, mergeIds: [other.id] },
      ctx.actor,
    );
    expect(await report(first.id, survivor.id)).toEqual({ offered: false });

    for (const action of ["merge", "delete"] as const) {
      for (const retireReporter of [false, true]) {
        const retired = await createProductIdentityFixture(
          ctx.db,
          makeProductInput({
            name: `Synthetic retired ${action} ${retireReporter}`,
          }),
          ctx.actor,
        );
        const record = retireReporter ? retired : first;
        const candidate = retireReporter ? first : retired;
        expect(await report(record.id, candidate.id)).toEqual({
          offered: true,
        });
        if (action === "merge") {
          await mergeProducts(
            ctx.db,
            { keepId: survivor.id, mergeIds: [retired.id] },
            ctx.actor,
          );
        } else {
          await deleteProducts(ctx.db, [retired.entityId], ctx.actor);
        }
        expect(
          (await page()).items.some((item) => item.holdKind === "duplicate"),
        ).toBe(false);
        const { rows } = await repositoryQueries(ctx.db).execute<{
          found: number;
        }>(sql`
          SELECT 1 AS found FROM "DataException"
          WHERE "entityId" = ${record.entityId} AND reason = ${researchDuplicateReason}`);
        expect(rows).toHaveLength(0);
      }
    }
  });

  it("uses the authenticated Pi Run for research receipts when the tool omits it", async () => {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic research member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const record = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic uncatalogued assembly" }),
      ctx.actor,
    );
    const candidate = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic labelled assembly" }),
      ctx.actor,
    );
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "agent_work",
      trigger: "scheduled",
      status: "running",
      execution: false,
    });
    await insertOperation(getDb(ctx.db), {
      runId,
      operationId: `member-session:${record.id}`,
      kind: "member_session_assignment",
      inputFingerprint: "synthetic",
      result: {
        record: record.id,
        entityId: record.entityId,
        entityKind: "product",
      },
    });
    const actor = { ...ctx.actor, runId, agentId: "pi:synthetic" };
    await withPiPublicationCheck(
      async (ids) => {
        expect(ids.every((id) => id === record.entityId)).toBe(true);
      },
      async () => {
        await setDataException(
          ctx.db,
          {
            entityId: record.id,
            check: "product_brand",
            reason: "research_no_public_source",
            note: "The retained label gives no brand.",
          },
          actor,
        );
        expect(await listWorkCauseKeys(ctx.db, null)).toContainEqual({
          reconciler: "quality",
          gapKind: "evidence",
        });
        const wait = "Reopens on new evidence for this record.";
        const researchGaps = {
          entity: ["product"],
          order: "oldest",
          limit: 10,
        } as const;
        const waits = () =>
          readRecordGaps(ctx.db, null, {
            ...researchGaps,
            workClass: "evidence_wait",
            cause: "kernel-gap/quality/evidence/evidence_wait",
          });
        await updateProduct(
          ctx.db,
          record.entityId,
          {
            notes: "The same research Run adds its notes after parking.",
          },
          actor,
        );
        const work = await waits();
        expect(work.items).toMatchObject([
          { shortcode: record.id, reason: expect.stringContaining(wait) },
        ]);
        expect(work.items[0]?.reason).toContain(
          dataExceptionReasonLabel.research_no_public_source,
        );
        expect(
          (
            await readRecordGaps(ctx.db, null, {
              ...researchGaps,
              cause: "kernel-gap/quality/evidence/agent_work",
            })
          ).items,
        ).toEqual([]);
        const backlog = await readBackgroundWork(ctx.db, ctx.actor, {
          summary: true,
        });
        expect(backlog.groups).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              label: "Research evidence",
              state: "waiting",
              reason: expect.stringContaining(wait),
              count: 1,
              nextEligibleAt: null,
              canRunNowCount: 0,
              actor: null,
            }),
          ]),
        );
        await updateProduct(
          ctx.db,
          record.entityId,
          {
            notes: "A member adds independent source evidence.",
          },
          ctx.actor,
        );
        expect((await waits()).items).toEqual([]);
        expect(
          (
            await readBackgroundWork(ctx.db, ctx.actor, { summary: true })
          ).groups.some((group) => group.label === "Research evidence"),
        ).toBe(false);
        const [clock] = await getDb(ctx.db).execute<{ time: string }>(
          sql`SELECT clock_timestamp()::text AS time`,
          "objects",
        );
        expect(
          await reportResearchDuplicate(ctx.db, actor, {
            record: record.id,
            candidate: candidate.id,
            note: "The retained label matches the candidate packaging.",
            checkedAt: new Date(clock!.time).toISOString(),
          }),
        ).toEqual({ offered: true });
      },
    );
    const { rows } = await repositoryQueries(ctx.db).execute<{
      count: number;
    }>(sql`
      SELECT count(*)::int AS count FROM "RunOperation"
      WHERE "runId" = ${runId} AND kind = 'member_session_evidence' AND state = ${importOperationStatusOut.shape.state.enum.completed}`);
    expect(rows[0]?.count).toBe(2);
    const assignmentRun = await ensureRun(ctx.db, ctx.actor, {
      purpose: "member_session",
      trigger: "manual",
      status: "running",
      execution: false,
    });
    const [session] = await getDb(ctx.db)
      .select({ code: run.shortcode })
      .from(run)
      .where(eq(run.id, assignmentRun));
    await insertOperation(getDb(ctx.db), {
      runId: assignmentRun,
      operationId: `member-session:${candidate.id}`,
      kind: "member_session_assignment",
      inputFingerprint: "synthetic",
      result: {
        record: candidate.id,
        entityId: candidate.entityId,
        entityKind: "product",
      },
    });
    const memberAgent = { ...ctx.actor, agentId: "member:synthetic" };
    const memberActor = {
      ...memberAgent,
      receiptRunId: await sessionReceiptRun(ctx.db, memberAgent),
    };
    expect(memberActor.receiptRunId).not.toBe(assignmentRun);
    const park = async () => {
      const [clock] = await getDb(ctx.db).execute<{ time: string }>(
        sql`SELECT clock_timestamp()::text AS time`,
        "objects",
      );
      return setDataException(
        ctx.db,
        {
          entityId: candidate.id,
          check: "product_brand",
          reason: "research_no_public_source",
          note: "The synthetic evidence gives no brand.",
          run: parseShortcodeFor("run", session!.code),
          checkedAt: new Date(clock!.time).toISOString(),
        },
        memberActor,
      );
    };
    // Simulate a legacy snapshot published by the previous catalog writer.
    await getDb(ctx.db)
      .insert(scopeState)
      .values({
        scopeKind: "quality",
        scopeKey: `product:${candidate.entityId}`,
        version: 1,
        rules: "derived-work",
        stage: "waiting",
        gaps: [
          {
            kind: "evidence",
            actor: "source:member research session",
            workClass: "evidence_wait",
            input: "Legacy Product research wait",
            since: null,
            until: null,
            inputHash: null,
            actions: [],
          },
        ],
      })
      .onConflictDoUpdate({
        target: [scopeState.scopeKind, scopeState.scopeKey],
        set: {
          gaps: [
            {
              kind: "evidence",
              actor: "source:member research session",
              workClass: "evidence_wait",
              input: "Legacy Product research wait",
              since: null,
              until: null,
              inputHash: null,
              actions: [],
            },
          ],
        },
      });
    const memberWaits = async () =>
      (
        await readRecordGaps(ctx.db, null, {
          entity: ["product"],
          order: "oldest",
          limit: 10,
          workClass: "evidence_wait",
          cause: "kernel-gap/quality/evidence/evidence_wait",
        })
      ).items.filter((item) => item.shortcode === candidate.id);
    expect(await memberWaits()).toEqual([]);
    await park();
    await updateProduct(
      ctx.db,
      candidate.entityId,
      { notes: "Notes from its leased Member session." },
      memberActor,
    );
    expect(await memberWaits()).toMatchObject([
      { reason: expect.stringContaining("Research found no public source") },
    ]);
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic retained purchase line",
        productId: candidate.id,
        cost: 4,
        productQuantity: 1,
      }),
      memberActor,
    );
    expect(await memberWaits()).toEqual([]);
    await park();
    await getDb(ctx.db).execute(sql`UPDATE "RunOperation"
      SET "updatedAt" = now() - interval '31 minutes'
      WHERE "runId" = ${assignmentRun} AND kind = 'member_session_assignment'`);
    await updateProduct(
      ctx.db,
      candidate.entityId,
      { notes: "Later notes from the same credential." },
      memberActor,
    );
    expect(await memberWaits()).toEqual([]);
  });

  it("pages public records with member gaps and their offered actions", async () => {
    const products = await Promise.all(
      ["first", "second", "automatic"].map((name) =>
        createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name: `Synthetic ${name} gap product` }),
          ctx.actor,
        ),
      ),
    );
    for (const [index, product] of products.entries()) {
      const gap = {
        kind: "decision" as const,
        input: `Synthetic choice ${index}`,
        actor: index < 2 ? "you" : "cubby",
        ...(index < 2
          ? {
              workClass: "member_hold" as const,
              holdKind: "identity_ambiguity" as const,
            }
          : {}),
        since: `2026-01-0${index + 1}T00:00:00.000Z`,
        until: null,
        inputHash: null,
        actions: [
          {
            channel: "veto" as const,
            kind: "veto" as const,
            subject: `product:${product.entityId}`,
            field: "description",
            value: "Synthetic suggestion",
            label: "Dismiss suggestion",
          },
        ],
      };
      await getDb(ctx.db)
        .insert(scopeState)
        .values({
          scopeKind: "fields",
          scopeKey: `product:${product.entityId}`,
          version: 1,
          rules: "synthetic-member-gap",
          stage: index < 2 ? "needs_you" : "waiting",
          gaps: [gap],
        })
        .onConflictDoUpdate({
          target: [scopeState.scopeKind, scopeState.scopeKey],
          set: { gaps: [gap], stage: index < 2 ? "needs_you" : "waiting" },
        });
    }
    const read = async (cursor?: string) => {
      const response = await callMcpTool(
        createMcpServer(),
        "machinery_read",
        {
          action: "needs_you",
          pageSize: 1,
          ...(cursor ? { cursor } : {}),
          resultDetail: "full",
        },
        requireActor(
          createTestRequestContext(ctx.db, {
            auth: { userId: ctx.actor.userId },
          }),
        ),
        {},
      );
      expect(response.isError).not.toBe(true);
      return needsYouPage
        .extend({ nextCursor: z.string().nullable() })
        .parse(response.structuredContent);
    };
    const first = await read();
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await read(first.nextCursor ?? "");
    expect(first.count).toBe(2);
    expect(second.count).toBe(2);
    expect(first.items).toEqual([
      expect.objectContaining({
        entity: "product",
        shortcode: products[0]?.id,
        stage: "needs_you",
        firstGap: "Synthetic choice 0",
        actions: [expect.objectContaining({ label: "Dismiss suggestion" })],
      }),
    ]);
    expect(second.items.map((item) => item.shortcode)).toEqual([
      products[1]?.id,
    ]);
    expect((await read(second.nextCursor ?? "")).items).toEqual([]);
    const shown = first.items[0];
    const action = shown?.actions[0];
    if (!shown || !action)
      throw new Error("Expected a displayed Product question");
    const request = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const { label: _label, ...decision } = action;
    const result = await callMcpTool(
      createMcpServer(),
      "machinery",
      {
        action: "decide",
        entity: shown.entity,
        id: shown.shortcode,
        decisions: [decision],
        basis: {
          input: shown.firstGap,
          since: shown.since,
          actions: shown.actions,
        },
      },
      {
        ...request,
        actorContext: {
          ...ctx.actor,
          agentId: "member-session:synthetic-answer",
        },
      },
    );
    expect(result.isError ? result.content : null).toBeNull();
  });
});

describe("Agent work authority", () => {
  const ctx = withTestDb("mcp");

  it("counts and seeks only visible kernel work through MCP and web", async () => {
    const otherUserId = testUserId("synthetic-agent-other-member");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic second member",
      email: "agent-work-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const first = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic first member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic private mailbox owner",
      kind: "member",
      userId: otherUserId,
    });
    const privateMail = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: other.id,
      mailboxId: "synthetic-agent-private-mail",
      messageId: "synthetic-agent-private-message",
      checksum: "synthetic-agent-private-checksum",
      status: "excluded",
      classification: "unrelated",
      classificationVersion: "synthetic",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic work vendor",
    });
    const firstRun = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
    });
    await getDb(ctx.db)
      .update(run)
      .set({ ledgerPartyId: first.id })
      .where(eq(run.id, firstRun));
    async function acceptedPurchase(
      key: string,
      owner: typeof first.id,
      runId?: typeof firstRun,
    ) {
      const purchase = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: vendor.id,
        runId,
      });
      await getDb(ctx.db).insert(recordKey).values({
        scopeKind: "purchaseEvent",
        scopeKey: key,
        entity: "purchase",
        naturalKey: "purchase",
        entityId: purchase.id,
      });
      const [observation] = await getDb(ctx.db)
        .insert(sourceOrderObservation)
        .values({
          ledgerPartyId: owner,
          vendorId: vendor.id,
          purchaseId: purchase.id,
          emailId: owner === other.id ? privateMail.id : undefined,
          orderKey: key,
          sourceExternalKey: key,
          checksum: createHash("sha256").update(key).digest("hex"),
          contentFingerprint: key,
          extraction: importExtractionOutcome.parse({
            status: "ready",
            candidate: {
              orderId: key,
              orderedAt: "2026-01-01",
              merchant: "Synthetic merchant",
              currency: "USD",
              printedGrandTotal: 0,
              lines: [],
              payments: [],
            },
          }),
          productBindings: [],
        })
        .returning({ id: sourceOrderObservation.id });
      if (!observation) throw new Error("Synthetic accepted order missing");
      await getDb(ctx.db).insert(evidenceBinding).values({
        factKind: "orderObservation",
        factId: observation.id,
        basis: "baseline",
        scopeKind: "purchaseEvent",
        scopeKey: key,
        eventKey: key,
      });
      return purchase;
    }
    const imagePurchase = await acceptedPurchase(
      "synthetic-image-purchase",
      other.id,
      firstRun,
    );
    const otherPurchase = await acceptedPurchase(
      "synthetic-private-purchase",
      other.id,
    );
    const firstPurchase = await acceptedPurchase(
      "synthetic-first-purchase",
      first.id,
    );
    const document = await insertFieldsFixture(ctx.db, "image", {
      key: "synthetic-work-authority.jpg",
      filename: "synthetic.jpg",
      contentType: "image/jpeg",
      size: 10,
    });
    await getDb(ctx.db).insert(entityAttachment).values({
      entityId: imagePurchase.id,
      entityKind: "purchase",
      imageId: document.id,
    });
    const ownerless = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
    });
    const otherExpense = await insertFieldsFixture(ctx.db, "expense", {
      purchaseId: otherPurchase.id,
      name: "Synthetic private expense",
      date: "2026-01-02",
      costType: "services",
    });
    const firstExpenses = [];
    for (const date of ["2026-01-01", "2026-01-03", "2026-01-05"]) {
      firstExpenses.push(
        await insertFieldsFixture(ctx.db, "expense", {
          purchaseId: firstPurchase.id,
          name: "Synthetic member expense",
          date,
          costType: "services",
          lineKind: "principal",
          trade: "other",
        }),
      );
    }
    const expenseIds = [
      otherExpense.id,
      ...firstExpenses.map((line) => line.id),
    ];
    await publishQualitySnapshots(ctx.db, {
      kind: "expense",
      ids: expenseIds,
      rows: await prepareQualityPublications(ctx.db, "expense", expenseIds),
    });
    const shared = [];
    for (const name of ["First", "Second", "Third", "Fourth"]) {
      shared.push(
        await createProductIdentityFixture(
          ctx.db,
          makeProductInput({ name: `Synthetic ${name} shared work` }),
          ctx.actor,
        ),
      );
    }
    const scopes = [
      ...shared.map(({ entityId }, index) => ({
        key: `product:${entityId}`,
        since: `2026-01-0${index * 2 + 1}T12:00:00.000Z`,
      })),
      { key: `email:${privateMail.id}`, since: "2026-01-06T12:00:00.000Z" },
      { key: `expense:${otherExpense.id}`, since: "2026-01-02T12:00:00.000Z" },
      { key: `image:${document.id}`, since: "2026-01-10T12:00:00.000Z" },
      {
        key: `purchase:${otherPurchase.id}`,
        since: "2026-01-12T12:00:00.000Z",
      },
      { key: `purchase:${ownerless.id}`, since: "2026-01-14T12:00:00.000Z" },
      {
        key: `purchase:${firstPurchase.id}`,
        since: "2026-01-17T12:00:00.000Z",
      },
    ];
    await getDb(ctx.db)
      .insert(scopeState)
      .values(
        scopes.map(({ key, since }) => ({
          scopeKind: "fields",
          scopeKey: key,
          version: 1,
          rules: "synthetic-agent-gap",
          stage: "waiting" as const,
          gaps: [
            {
              kind: "decision" as const,
              input: "Synthetic Agent work",
              actor: "agent" as const,
              workClass: "agent_work" as const,
              since,
              until: null,
              inputHash: null,
              actions:
                key === `purchase:${firstPurchase.id}`
                  ? []
                  : [
                      {
                        channel: "assignment" as const,
                        kind: "set" as const,
                        subject: key,
                        field: "notes",
                        value: "Synthetic note from the retained source",
                        label: "Apply the retained note",
                      },
                    ],
            },
          ],
        })),
      );

    const web = await loadOperationHandler("workQueue.queue");
    const causes = "kernel-gap/fields/decision/agent_work";
    const entity = [
      "email",
      "expense",
      "image",
      "product",
      "purchase",
    ] as const;
    type Viewer = typeof otherUserId;
    async function read(
      viewer: Viewer,
      via: "mcp" | "web",
      cause?: string,
      cursor?: string,
    ) {
      const request = requireActor(
        createTestRequestContext(ctx.db, { auth: { userId: viewer } }),
      );
      if (via === "mcp") {
        const response = await callMcpTool(
          createMcpServer(),
          "machinery_read",
          {
            action: "gaps",
            entity,
            order: "oldest",
            pageSize: 1,
            cause,
            cursor,
            resultDetail: "full",
          },
          request,
          {},
        );
        if (response.isError) throw new Error("Synthetic MCP Work read failed");
        const page = recordGapsPage.parse(response.structuredContent);
        return { ...page, ids: page.items.map((row) => row.shortcode) };
      }
      const result = await web({
        data: {
          view: "agent",
          entity,
          order: "oldest",
          limit: 1,
          cause,
          cursor,
        },
        request: {
          principal: {
            ...systemPrincipal(request),
            channel: "browser",
            credential: "cookie",
          },
          headers: new Headers(),
          signal: new AbortController().signal,
        },
      });
      if (!result.ok) throw new Error("Synthetic web Work read failed");
      const page = workCauseQueueOutput.parse(result.data);
      return { ...page, ids: page.items.map((row) => row.id) };
    }

    async function expectVisible(
      viewer: Viewer,
      via: "mcp" | "web",
      cause: string,
      expected: readonly string[],
    ) {
      let summaryCursor: string | undefined;
      let count: number | null | undefined;
      do {
        const summary = await read(viewer, via, undefined, summaryCursor);
        count ??= summary.causes.find((group) => group.key === cause)?.count;
        summaryCursor = summary.nextCursor ?? undefined;
      } while (summaryCursor);
      expect(count ?? 0).toBe(expected.length);

      let cursor: string | undefined;
      for (const id of expected) {
        const page = await read(viewer, via, cause, cursor);
        expect(page.partialReason).toBeUndefined();
        expect(page.ids).toEqual([id]);
        cursor = page.nextCursor ?? undefined;
      }
      expect(cursor).toBeUndefined();
    }

    for (const via of ["mcp", "web"] as const) {
      const common = via === "web" ? [document.shortcode] : [];
      await expectVisible(ctx.actor.userId, via, causes, [
        ...shared.map((row) => row.id),
        ...common,
        ownerless.shortcode,
      ]);
      await expectVisible(otherUserId, via, causes, [
        shared[0]!.id,
        otherExpense.shortcode,
        shared[1]!.id,
        shared[2]!.id,
        privateMail.shortcode,
        shared[3]!.id,
        ...(via === "web" ? [document.shortcode] : []),
        otherPurchase.shortcode,
        ownerless.shortcode,
      ]);
      // An unclassified Expense without an offered action is not Agent work.
      await expectVisible(
        ctx.actor.userId,
        via,
        "research:expense///agent_work",
        [],
      );
      await expectVisible(
        otherUserId,
        via,
        "research:expense///agent_work",
        [],
      );
    }
  });
});

describe("machinery.backgroundWork MCP read", () => {
  const ctx = withTestDb("mcp");

  it("pages work metadata without touching the queue and filters Run ownership before counting", async () => {
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
      trigger: "manual",
      execution: false,
    });
    const [owner] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, runId));
    if (!owner) throw new Error("Synthetic Run missing");
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic field refresh target" }),
      ctx.actor,
    );
    await getDb(ctx.db)
      .insert(kernelPass)
      .values([
        {
          name: "run.execute",
          key: "synthetic-owned",
          runId,
          cursor: { secret: "synthetic-private-cursor" },
          // The active row precedes actionable samples in either window state.
          claimToken: crypto.randomUUID(),
          claimDeadline: new Date("2099-01-01T00:00:00Z"),
        },
        {
          name: "purchase.discovery",
          key: "synthetic-routine",
          transientFailures: 1,
          availableAt: new Date("2099-01-01T00:00:00.000Z"),
        },
        ...[
          "synthetic-field-a",
          "synthetic-field-b",
          "synthetic-field-unknown",
        ].map((key) => ({
          name: "fields.reconcile",
          key,
          cursor: key.endsWith("-unknown")
            ? { key: "invalid-target-key", runId: null }
            : { key: `product:${product.entityId}`, runId: null },
          attempts: 5,
        })),
        {
          name: "fields.reconcile",
          key: "synthetic-run-summary",
          cursor: { key: `run:${runId}`, runId: null },
          attempts: 5,
        },
        {
          name: "fields.reconcile",
          key: "synthetic-field-backoff",
          cursor: { key: `product:${product.entityId}`, runId: null },
          attempts: 1,
          availableAt: new Date("2099-03-01T00:00:00Z"),
        },
        {
          name: "fields.reconcile",
          key: "synthetic-field-dependency",
          cursor: { key: `product:${product.entityId}`, runId: null },
          availableAt: sql`'infinity'::timestamp`,
        },
      ]);
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic work controller",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await getDb(ctx.db)
      .insert(scopeDirty)
      .values({
        scopeKind: "fields",
        scopeKey: `product:${product.entityId}`,
        lane: "catalog",
        reason: "synthetic-routine-reconcile",
        admittedAt: null,
      })
      .onConflictDoUpdate({
        target: [scopeDirty.scopeKind, scopeDirty.scopeKey],
        set: { admittedAt: null },
      });
    const before = await getDb(ctx.db).select().from(kernelPass);
    const response = await callMcpTool(
      createMcpServer(),
      "machinery_read",
      {
        action: "background_work",
        pageSize: 1,
        resultDetail: "full",
      },
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
      {},
    );
    expect(response.isError).not.toBe(true);
    const pageSchema = backgroundWork.extend({
      nextCursor: z.string().nullable(),
    });
    const first = pageSchema.parse(response.structuredContent);
    expect(first.items).toEqual([]);
    expect(first.groups.reduce((count, group) => count + group.count, 0)).toBe(
      first.count,
    );
    const exhaustedGroup = first.groups.find(
      (group) =>
        group.label === "Field refresh" &&
        group.reason === "Attempt limit reached",
    );
    if (!exhaustedGroup) throw new Error("Exhausted field group missing");
    expect(exhaustedGroup).toMatchObject({
      count: 3,
      unknownTargetCount: 1,
      nextEligibleAt: null,
      samples: [{ record: { entity: "product", id: product.id }, run: null }],
    });
    const detail = await readBackgroundWork(ctx.db, ctx.actor, {
      groupKey: exhaustedGroup.id,
      limit: 1,
    });
    expect(detail.count).toBe(3);
    expect(detail.groups.map((group) => group.id)).toEqual([exhaustedGroup.id]);
    expect(detail.items).toMatchObject([
      { label: "Field refresh", reason: "Attempt limit reached" },
    ]);
    expect(first.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "Field refresh",
          reason: "Retry backoff",
        }),
        expect.objectContaining({
          label: "purchase discovery",
          reason: "Retry backoff",
        }),
        expect.objectContaining({
          label: "Field refresh",
          reason: "Waiting for a dependency",
        }),
        expect.objectContaining({
          label: "Run summary",
          reason: "Attempt limit reached",
          samples: [
            expect.objectContaining({
              record: { entity: "run", id: owner.shortcode },
              run: null,
              canRunNow: false,
            }),
          ],
        }),
      ]),
    );
    expect(first.count).toBeGreaterThanOrEqual(2);
    const sample = first.groups
      .flatMap((group) => group.samples)
      .find((entry) => entry.record?.id === product.id && entry.canRunNow);
    if (!sample) throw new Error("Actionable work sample missing");
    expect(
      await readBackgroundWork(ctx.db, ctx.actor, {
        itemId: sample.itemId,
        limit: 2,
      }),
    ).toMatchObject({
      items: [
        {
          id: sample.itemId,
          record: { entity: "product", id: product.id },
          canRunNow: true,
        },
      ],
    });
    const mcp = (cursor?: string) =>
      callMcpTool(
        createMcpServer(),
        "machinery_read",
        {
          action: "background_work",
          groupKey: exhaustedGroup.id,
          pageSize: 1,
          cursor,
          resultDetail: "full",
        },
        requireActor(
          createTestRequestContext(ctx.db, {
            auth: { userId: ctx.actor.userId },
          }),
        ),
        {},
      );
    const firstInGroup = pageSchema.parse((await mcp()).structuredContent);
    expect(firstInGroup.items).toHaveLength(1);
    expect(firstInGroup.nextCursor).toEqual(expect.any(String));
    const second = pageSchema.parse(
      (await mcp(firstInGroup.nextCursor ?? undefined)).structuredContent,
    );
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).not.toBe(firstInGroup.items[0]?.id);
    expect(second.count).toBe(exhaustedGroup.count);
    expect(second.groups.map((group) => group.id)).toEqual([exhaustedGroup.id]);
    await expect(
      readBackgroundWork(ctx.db, ctx.actor, {
        groupKey: "0".repeat(32),
        cursor: detail.nextCursor ?? "invalid",
      }),
    ).rejects.toBeInstanceOf(z.ZodError);
    const locked = Promise.withResolvers<void>();
    const unlock = Promise.withResolvers<void>();
    const locker = repositoryTransactionDatabase(ctx.db, async (tx) => {
      await repositoryQueries(tx).execute(
        sql`LOCK TABLE "ScopeState" IN ACCESS EXCLUSIVE MODE`,
      );
      locked.resolve();
      await unlock.promise;
    });
    try {
      await Promise.race([locked.promise, locker]);
      const response = await withWorkCauseBudget(100, () => mcp());
      expect(response.isError).not.toBe(true);
      const partial = pageSchema.parse(response.structuredContent);
      expect(partial).toMatchObject({
        groupKey: exhaustedGroup.id,
        partialReason: "time_budget",
        items: [],
        nextCursor: null,
      });
      expect(partial).not.toHaveProperty("count");
    } finally {
      unlock.resolve();
      await locker;
    }
    expect(JSON.stringify(first)).not.toContain("synthetic-private-cursor");
    expect(JSON.stringify(first)).not.toContain("synthetic-owned");
    const other = await readBackgroundWork(
      ctx.db,
      buildActorContext(testUserId("synthetic-other-member"), "mcp"),
      {},
    );
    expect(other.count).toBe((first.count ?? 0) - 2);
    expect(other.groups.some((group) => group.canRunNowCount > 0)).toBe(false);
    expect(other.groups.some((group) => group.label === "Run summary")).toBe(
      false,
    );
    expect(other.items.some((item) => item.run?.id === owner.shortcode)).toBe(
      false,
    );
    expect(await getDb(ctx.db).select().from(kernelPass)).toEqual(before);
  });

  it("hides private scopes and orphan asks, selects a visible mixed requester, and reports closed-window waits", async () => {
    const observedAt = new Date("2026-11-29T10:00:00Z");
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic unresolved private owner",
      kind: "member",
    });
    const email = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-private-mailbox",
      messageId: "synthetic-private-message",
      checksum: "synthetic-private-checksum",
      status: "excluded",
      classification: "unrelated",
      classificationVersion: "synthetic",
    });
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic shared target" }),
      ctx.actor,
    );
    const privateKey = email.id;
    const publicKey = `product:${product.entityId}`;
    await getDb(ctx.db)
      .insert(scopeDirty)
      .values({
        scopeKind: "emailState",
        scopeKey: privateKey,
        lane: "money",
        reason: "synthetic",
      })
      .onConflictDoNothing();
    const inserted = await getDb(ctx.db)
      .insert(ask)
      .values([
        {
          feature: fieldAsk.feature,
          producer: "model",
          promptVersion: fieldAsk.promptVersion,
          inputHash: "synthetic-hidden-ask",
          input: { secret: "synthetic-private-payload" },
          state: "unknown",
        },
        {
          feature: fieldAsk.feature,
          producer: "model",
          promptVersion: fieldAsk.promptVersion,
          inputHash: "synthetic-mixed-ask",
          input: {},
          state: "unknown",
        },
        {
          feature: fieldAsk.feature,
          producer: "model",
          promptVersion: fieldAsk.promptVersion,
          inputHash: "synthetic-orphan-ask",
          input: {},
          state: "unknown",
        },
      ])
      .returning({ id: ask.id });
    const hidden = inserted[0];
    const mixed = inserted[1];
    if (!hidden || !mixed) throw new Error("Synthetic Asks missing");
    await getDb(ctx.db)
      .insert(askScope)
      .values([
        { askId: hidden.id, scopeKind: "emailState", scopeKey: privateKey },
        { askId: mixed.id, scopeKind: "emailState", scopeKey: privateKey },
        { askId: mixed.id, scopeKind: "fields", scopeKey: publicKey },
      ]);
    await getDb(ctx.db)
      .insert(kernelPass)
      .values([
        {
          name: "purchase.discovery",
          key: "synthetic-active",
          availableAt: observedAt,
          claimToken: crypto.randomUUID(),
          claimDeadline: new Date("2026-11-29T10:05:00Z"),
        },
        {
          name: "purchase.discovery",
          key: "synthetic-window-wait",
          availableAt: observedAt,
        },
        {
          name: "purchase.discovery",
          key: "synthetic-dependency-wait",
          availableAt: observedAt,
          waitCause: "in_flight",
        },
      ]);
    await getDb(ctx.db).execute(
      sql`UPDATE "Pass" SET "availableAt"='infinity'::timestamp WHERE key='synthetic-dependency-wait'`,
    );
    await publishUnknownAsks(ctx.db, sql`true`);
    const snapshot = await readBackgroundWork(
      ctx.db,
      ctx.actor,
      {},
      observedAt,
    );
    expect(snapshot.items.some((item) => item.state === "active")).toBe(true);
    expect(
      snapshot.items.some(
        (item) =>
          item.reason === "Waiting for quiet hours to end" &&
          item.eligibleAt === "2026-11-29T15:00:00.000Z",
      ),
    ).toBe(true);
    expect(
      snapshot.items.some(
        (item) =>
          item.reason === "Waiting for its answers" && item.eligibleAt === null,
      ),
    ).toBe(true);
    const timezoneRead = await repositoryTransactionDatabase(
      ctx.db,
      async (tx) => {
        await repositoryQueries(tx).execute(
          sql`SET LOCAL TIME ZONE 'Pacific/Honolulu'`,
        );
        return readBackgroundWork(tx, ctx.actor, {}, observedAt);
      },
    );
    expect(timezoneRead).toEqual(snapshot);
    const visibleAsks = snapshot.items.filter((item) => item.kind === "ask");
    expect(visibleAsks).toHaveLength(1);
    expect(visibleAsks[0]?.record).toEqual({
      entity: "product",
      id: product.id,
    });
    expect(visibleAsks[0]?.reason).toBe("Retry state is being published");
    expect(
      snapshot.items.some((item) => item.record?.id === email.shortcode),
    ).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain("synthetic-private");
    expect(
      snapshot.items.some((item) => item.record === null && item.run === null),
    ).toBe(true);
    const absentSourceKey = `product:${crypto.randomUUID()}`;
    await getDb(ctx.db)
      .insert(scopeState)
      .values({
        scopeKind: "fields",
        scopeKey: absentSourceKey,
        version: 1,
        rules: "synthetic-private-source",
        stage: "waiting",
        inputs: [
          {
            kind: "evidence",
            fact: { kind: "email", id: crypto.randomUUID() },
          },
        ],
      });
    await getDb(ctx.db).insert(scopeDirty).values({
      scopeKind: "fields",
      scopeKey: absentSourceKey,
      lane: "catalog",
      reason: "synthetic-private-source",
    });
    const missingSource = await readBackgroundWork(
      ctx.db,
      ctx.actor,
      {},
      new Date("2026-11-29T10:00:00Z"),
    );
    expect(missingSource.count).toBe(snapshot.count);
  });

  it("uses current Run source authority for system actors, mixed requesters and account changes", async () => {
    const otherUserId = testUserId("synthetic-background-other-member");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic other member",
      email: "background-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const mine = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic mailbox owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic other mailbox owner",
      kind: "member",
      userId: otherUserId,
    });
    const unresolved = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic unresolved owner",
      kind: "guest",
    });
    const deleted = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic deleted member",
      kind: "member",
      userId: ctx.actor.userId,
      deletedAt: new Date(),
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic mailbox provider",
    });
    const myAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: mine.id,
    });
    const otherAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: other.id,
    });
    const deletedAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: mine.id,
      deletedAt: new Date(),
    });
    const base = {
      purpose: "mail_discovery" as const,
      trigger: "scheduled" as const,
      status: "paused" as const,
      ledgerPartyId: mine.id,
      actorUserId: systemActor().userId,
      actorName: "Synthetic background actor",
      actorEmail: "background@example.test",
      actorLedgerPartyShortcode: mine.shortcode,
      actorLedgerPartyName: mine.name,
      actorLedgerPartyKind: mine.kind,
    };
    const cases = [
      { key: "synthetic-system-mine", values: {}, visibleTo: "mine" },
      {
        key: "synthetic-system-other",
        values: { ledgerPartyId: other.id },
        visibleTo: "other",
      },
      {
        key: "synthetic-own-account",
        values: { vendorAccountId: myAccount.id },
        visibleTo: "mine",
      },
      {
        key: "synthetic-reassigned-account",
        values: { vendorAccountId: otherAccount.id },
        visibleTo: "other",
      },
      {
        key: "synthetic-deleted-account",
        values: { vendorAccountId: deletedAccount.id },
        visibleTo: "none",
      },
      {
        key: "synthetic-foreign-actor-own-source",
        values: { actorUserId: otherUserId },
        visibleTo: "mine",
      },
      {
        key: "synthetic-unresolved-party",
        values: { ledgerPartyId: unresolved.id },
        visibleTo: "none",
      },
      {
        key: "synthetic-deleted-party",
        values: { ledgerPartyId: deleted.id },
        visibleTo: "none",
      },
      {
        key: "synthetic-member-source-free",
        values: {
          purpose: "background" as const,
          ledgerPartyId: null,
          actorUserId: ctx.actor.userId,
        },
        visibleTo: "mine",
      },
      {
        key: "synthetic-system-source-free",
        values: { purpose: "background" as const, ledgerPartyId: null },
        visibleTo: "none",
      },
    ];
    const runs = await Promise.all(
      cases.map(async (entry) => {
        const row = await insertFieldsFixture(ctx.db, "run", {
          ...base,
          ...entry.values,
        });
        await getDb(ctx.db)
          .insert(kernelPass)
          .values({ name: "run.execute", key: entry.key, runId: row.id });
        return { ...entry, row };
      }),
    );
    const myRun = runs.find((entry) => entry.key === "synthetic-system-mine");
    const privateRun = runs.find(
      (entry) => entry.key === "synthetic-system-other",
    );
    if (!myRun || !privateRun) throw new Error("Synthetic source Runs missing");
    const questions = await getDb(ctx.db)
      .insert(ask)
      .values([
        {
          feature: fieldAsk.feature,
          producer: "model",
          promptVersion: fieldAsk.promptVersion,
          inputHash: "synthetic-owner-mixed",
          input: {},
          state: "unknown",
        },
        {
          feature: fieldAsk.feature,
          producer: "model",
          promptVersion: fieldAsk.promptVersion,
          inputHash: "synthetic-owner-private",
          input: {},
          state: "unknown",
        },
      ])
      .returning({ id: ask.id });
    const mixed = questions[0];
    const privateQuestion = questions[1];
    if (!mixed || !privateQuestion)
      throw new Error("Synthetic source Asks missing");
    await getDb(ctx.db)
      .insert(askScope)
      .values([
        {
          askId: mixed.id,
          scopeKind: "run",
          scopeKey: privateRun.row.id,
          runId: privateRun.row.id,
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          askId: mixed.id,
          scopeKind: "run",
          scopeKey: myRun.row.id,
          runId: myRun.row.id,
          createdAt: new Date("2026-01-02T00:00:00Z"),
        },
        {
          askId: privateQuestion.id,
          scopeKind: "run",
          scopeKey: privateRun.row.id,
          runId: privateRun.row.id,
        },
      ]);
    await publishUnknownAsks(ctx.db, sql`true`);
    const mineRead = await readBackgroundWork(ctx.db, ctx.actor, {
      limit: 100,
    });
    const otherRead = await readBackgroundWork(
      ctx.db,
      buildActorContext(otherUserId, "mcp"),
      { limit: 100 },
    );
    for (const [who, snapshot] of [
      ["mine", mineRead],
      ["other", otherRead],
    ] as const) {
      const expected = runs
        .filter((entry) => entry.visibleTo === who)
        .map((entry) => entry.row.shortcode)
        .sort();
      expect(
        [
          ...new Set(
            snapshot.items
              .filter((item) => item.kind === "pass")
              .flatMap((item) => (item.run ? [item.run.id] : [])),
          ),
        ].sort(),
      ).toEqual(expected);
      for (const entry of runs.filter((entry) => entry.visibleTo !== who))
        expect(JSON.stringify(snapshot)).not.toContain(entry.row.shortcode);
    }
    expect(
      mineRead.items
        .filter((item) => item.kind === "ask")
        .map((item) => item.run?.id),
    ).toEqual([myRun.row.shortcode]);
    expect(otherRead.items.filter((item) => item.kind === "ask")).toHaveLength(
      2,
    );
    expect(mineRead.count).toBe(mineRead.items.length);
    expect(otherRead.count).toBe(otherRead.items.length);
  });

  it("reports the runner's Ask classes and routine scope eligibility outside a window", async () => {
    const now = new Date("2026-11-29T10:00:00Z");
    const due = new Date("2026-11-29T09:59:00Z");
    const searchWake = new Date("2099-01-01T19:07:00Z");
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic mailbox owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const makeRun = (manual = false, finished = false, search = false) =>
      insertFieldsFixture(ctx.db, "run", {
        purpose: search ? "mail_discovery" : "background",
        trigger: manual ? "manual" : "scheduled",
        cause: manual ? "member_request" : "scheduled",
        status: finished ? "completed" : "paused",
        ...(search && {
          ledgerPartyId: member.id,
          actorLedgerPartyShortcode: member.shortcode,
          failureCode: MAIL_DISCOVERY_ADMISSION_WAIT,
          input: {
            mailboxId: "synthetic-ask-mailbox",
            scopedQueries: [],
            executionPolicy: "classification_only" as const,
          },
          progress: mailboxDiscoveryProgress.parse({
            attempt: 1,
            phase: "paused",
            admissionRecovery: { reason: "capacity", checks: 1 },
          }),
        }),
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic snapshot actor",
        actorEmail: "snapshot@example.test",
      });
    const cases = [
      {
        key: "late-recovery",
        state: "queued" as const,
        terminal: true,
        expectedState: "waiting",
        expectedClass: "routine",
      },
      {
        key: "mail-search",
        state: "queued" as const,
        search: true,
        expectedState: "waiting",
        expectedClass: "routine",
      },
      {
        key: "routine",
        state: "queued" as const,
        expectedState: "waiting",
        expectedClass: "routine",
      },
      {
        key: "routine-retry",
        state: "queued" as const,
        future: true,
        expectedState: "waiting",
        expectedClass: "routine",
      },
      {
        key: "manual",
        state: "queued" as const,
        manual: true,
        expectedState: "eligible",
        expectedClass: "immediate",
      },
      {
        key: "mixed",
        state: "queued" as const,
        mixed: true,
        expectedState: "eligible",
        expectedClass: "immediate",
      },
      {
        key: "promoted",
        state: "queued" as const,
        promoted: true,
        expectedState: "eligible",
        expectedClass: "immediate",
      },
      {
        key: "sent",
        state: "sent" as const,
        expectedState: "active",
        expectedClass: "immediate",
      },
      {
        key: "unknown",
        state: "unknown" as const,
        expectedState: "waiting",
        expectedClass: "immediate",
      },
      {
        key: "expired-sent",
        state: "sent" as const,
        expired: true,
        expectedState: "waiting",
        expectedClass: "immediate",
      },
      {
        key: "hosted",
        state: "queued" as const,
        hosted: true,
        expectedState: "waiting",
        expectedClass: "immediate",
      },
      {
        key: "external",
        state: "queued" as const,
        external: true,
        expectedState: "waiting",
        expectedClass: "immediate",
      },
    ];
    const seeded = [];
    for (const entry of cases) {
      const owner = await makeRun(entry.manual, entry.terminal, entry.search);
      const [question] = await getDb(ctx.db)
        .insert(ask)
        .values({
          feature:
            entry.terminal || entry.search
              ? "uncertain-mail"
              : fieldAsk.feature,
          producer: "model",
          promptVersion: fieldAsk.promptVersion,
          inputHash: `synthetic-class-${entry.key}`,
          input: {},
          state: entry.state,
          availableAt: entry.future ? new Date("2026-11-29T10:05:00Z") : due,
          hosted: entry.hosted ?? false,
          executor: entry.external ? "synthetic-producer" : null,
          claimToken: entry.state === "sent" ? crypto.randomUUID() : null,
          claimDeadline:
            entry.state === "sent"
              ? new Date(
                  entry.expired
                    ? "2026-11-29T09:59:30Z"
                    : "2026-11-29T10:05:00Z",
                )
              : null,
        })
        .returning({ id: ask.id });
      if (!question) throw new Error("Synthetic Ask missing");
      await getDb(ctx.db).insert(askScope).values({
        askId: question.id,
        scopeKind: "run",
        scopeKey: owner.id,
        runId: owner.id,
        createdAt: due,
      });
      if (entry.promoted || entry.search)
        await getDb(ctx.db)
          .insert(kernelPass)
          .values({
            name: "run.execute",
            key: owner.id,
            runId: owner.id,
            cursor: entry.promoted
              ? { [PASS_MEMBER_KEY]: due.toISOString() }
              : { runId: owner.id, generation: 1, purpose: "mail_discovery" },
            availableAt: entry.search ? searchWake : due,
          });
      if (entry.mixed) {
        const member = await makeRun(true);
        await getDb(ctx.db).insert(askScope).values({
          askId: question.id,
          scopeKind: "run",
          scopeKey: member.id,
          runId: member.id,
          createdAt: now,
        });
      }
      seeded.push({ ...entry, owner });
    }
    const routineTarget = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic routine scope target" }),
      ctx.actor,
    );
    const immediateTarget = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic immediate scope target" }),
      ctx.actor,
    );
    // Fixture creation dirties scopes on the wall clock. Make those scopes due
    // at the same synthetic observation time as the work seeded below.
    await getDb(ctx.db).update(scopeDirty).set({ availableAt: due });
    await getDb(ctx.db)
      .insert(scopeDirty)
      .values([
        {
          scopeKind: "fields",
          scopeKey: `product:${routineTarget.entityId}`,
          lane: "catalog",
          reason: "synthetic-window",
          admittedAt: null,
          availableAt: due,
        },
        {
          scopeKind: "fields",
          scopeKey: `product:${immediateTarget.entityId}`,
          lane: "catalog",
          reason: "synthetic-member",
          admittedAt: new Date(),
          availableAt: due,
        },
      ])
      .onConflictDoUpdate({
        target: [scopeDirty.scopeKind, scopeDirty.scopeKey],
        set: { availableAt: due, admittedAt: sql`excluded."admittedAt"` },
      });
    await publishUnknownAsks(ctx.db, sql`true`);
    const snapshot = await readBackgroundWork(
      ctx.db,
      ctx.actor,
      { limit: 100 },
      now,
    );
    for (const entry of seeded) {
      const item = snapshot.items.find(
        (item) => item.kind === "ask" && item.run?.id === entry.owner.shortcode,
      );
      const expectedEligibleAt =
        entry.expectedClass === "routine"
          ? "2026-11-29T15:00:00.000Z"
          : entry.expectedState === "eligible"
            ? due.toISOString()
            : null;
      expect({ key: entry.key, item }).toMatchObject({
        key: entry.key,
        item: {
          state: entry.expectedState,
          workClass: entry.expectedClass,
          eligibleAt: expectedEligibleAt,
        },
      });
    }
    const mailboxRun = seeded.find((entry) => entry.search)!.owner.shortcode;
    const slotWake = new Date("2026-11-29T15:05:00Z");
    await getDb(ctx.db)
      .update(ask)
      .set({
        claimPartition: "uncertain-mail",
        waitCause: "provider_capacity",
        availableAt: slotWake,
      })
      .where(eq(ask.inputHash, "synthetic-class-mail-search"));
    const mailWait = async () =>
      (
        await readBackgroundWork(ctx.db, ctx.actor, { limit: 100 }, now)
      ).items.find(
        (item) => item.kind === "ask" && item.run?.id === mailboxRun,
      );
    expect(await mailWait()).toMatchObject({
      reason: "Waiting for the next Cubby slot check",
      eligibleAt: slotWake.toISOString(),
    });
    await getDb(ctx.db)
      .insert(ask)
      .values(
        Array.from({ length: 4 }, (_, index) => ({
          feature: "uncertain-mail",
          producer: "model" as const,
          promptVersion: fieldAsk.promptVersion,
          inputHash: `synthetic-slotted-ask-${index}`,
          input: {},
          state: "queued" as const,
          claimPartition: "uncertain-mail",
          claimToken: crypto.randomUUID(),
          claimDeadline: slotWake,
        })),
      );
    expect(await mailWait()).toMatchObject({
      reason: "Queued behind 4 running (limit 4)",
    });

    expect(
      snapshot.items.find(
        (item) => item.kind === "scope" && item.record?.id === routineTarget.id,
      ),
    ).toMatchObject({
      state: "waiting",
      workClass: "routine",
      eligibleAt: "2026-11-29T15:00:00.000Z",
    });
    expect(
      snapshot.items.find(
        (item) =>
          item.kind === "scope" && item.record?.id === immediateTarget.id,
      ),
    ).toMatchObject({
      state: "eligible",
      workClass: "immediate",
      eligibleAt: due.toISOString(),
    });
    expect(snapshot.nextRelevantAt).toBe(now.toISOString());
    await getDb(ctx.db)
      .update(ask)
      .set({ state: "unknown", claimToken: null, claimDeadline: null })
      .where(eq(ask.state, "sent"));
    const recovered = await readBackgroundWork(
      ctx.db,
      ctx.actor,
      { limit: 100 },
      now,
    );
    expect(recovered.nextRelevantAt).toBe("2026-11-29T15:00:00.000Z");
  });
});

describe("Standing rule authority", () => {
  const ctx = withTestDb("mcp");

  it("refuses a delegated Run before removing the member's standing answer", async () => {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic standing-rule member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const target = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic standing-rule Vendor",
      aliases: ["Synthetic statement alias"],
    });
    const request = {
      headers: new Headers(),
      signal: new AbortController().signal,
      principal: {
        ...systemPrincipal(
          requireActor(
            createTestRequestContext(ctx.db, {
              auth: { userId: ctx.actor.userId },
            }),
          ),
        ),
        channel: "browser" as const,
        credential: "cookie" as const,
      },
    };
    const list = await loadOperationHandler("workQueue.standingRules");
    const visible = await list({ data: {}, request });
    if (!visible.ok) throw new Error("Standing rules unavailable to member");
    const { rules } = workQueueContract.ops.standingRules.output.parse(
      visible.data,
    );
    const rule = rules.find((row) => row.target === target.shortcode);
    if (!rule) throw new Error("Standing Vendor alias missing");
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "manual",
    });
    const remove = await loadOperationHandler("workQueue.removeStandingRule");
    const ref = { entity: rule.entity, target: rule.target, key: rule.key };
    const blocked = await remove({
      data: ref,
      request: {
        ...request,
        principal: {
          ...request.principal,
          context: {
            ...request.principal.context,
            actorContext: buildActorContext(ctx.actor.userId, "mcp", { runId }),
          },
        },
      },
    });
    expect(blocked).toMatchObject({
      ok: false,
      error: { reason: "HOUSEHOLD_MEMBER_REQUIRED" },
    });
    const removed = await remove({ data: ref, request });
    expect(removed).toMatchObject({ ok: true, data: { removed: true } });
    const repeated = await remove({ data: ref, request });
    expect(repeated).toMatchObject({ ok: true, data: { removed: false } });
  });
});
