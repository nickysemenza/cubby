import { entitySchema } from "@cubby/schemas/entity";
import {
  extractedOrderInput,
  extractionProposalIdentity,
} from "@cubby/schemas/extracted-order";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { mailAttemptInput } from "@cubby/schemas/purchase-agent-services";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import {
  generateShortcode,
  SHORTCODE_PREFIX,
} from "@cubby/schemas/values/shortcode";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { email, orderMail, run, runOperation } from "~/server/db/schema";
import { jsonWire } from "~/server/lib/json-wire";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

import {
  readMailAttemptBudget,
  readMailAttemptRecovery,
  recordMailAttempt,
  releaseNonPendingMailAttempts,
} from "./mail-attempts";

const planNodeSchema = z.object({
  "Node Type": z.string(),
  "Relation Name": z.string().optional(),
  "Index Name": z.string().optional(),
  Plans: z.array(z.unknown()).optional(),
});

function collectPlanNodes(raw: unknown) {
  const nodes: Array<z.infer<typeof planNodeSchema>> = [];
  const visit = (value: unknown) => {
    const node = planNodeSchema.parse(value);
    nodes.push(node);
    node.Plans?.forEach(visit);
  };
  const top = z
    .array(z.object({ "QUERY PLAN": z.array(z.object({ Plan: z.unknown() })) }))
    .parse(raw);
  visit(top[0]!["QUERY PLAN"][0]!.Plan);
  return nodes;
}

describe("recordMailAttempt indexed RunOperation lookup", () => {
  const ctx = withTestDb();

  it("enforces cross-Run budget, fencing, and soft-deleted owner receipts without scanning Run", async () => {
    const db = getDb(ctx.db);
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic mail attempt member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    });

    // Seed 3,000 mail_import Runs + RunOperations so Run heap >> index.
    const runPrefix = SHORTCODE_PREFIX.run;
    await db.execute(sql`
      WITH seeded AS (
        SELECT
          gen_random_uuid() AS id,
          ${runPrefix} || lpad(g::text, 7, '0') AS shortcode,
          g
        FROM generate_series(1, 3000) AS g
      ),
      identities AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${entitySchema.enum.run}, shortcode FROM seeded
      ),
      inserted_runs AS (
        INSERT INTO "Run" (
          id, shortcode, status, purpose, trigger, "ledgerPartyId",
          "actorName", "actorUserId", "actorEmail", "actorLedgerPartyShortcode",
          "coordinatorModel", input
        )
        SELECT
          id,
          shortcode,
          ${runStatus.enum.completed},
          ${runPurpose.enum.mail_import},
          ${runTrigger.enum.scheduled},
          ${party.id}::uuid,
          'Synthetic',
          ${ctx.actor.userId},
          'synthetic@example.test',
          ${party.shortcode},
          ${coordinatorModelFor("mail_import")},
          jsonb_build_object(
            'kind', 'mail_research',
            'sources', jsonb_build_array(jsonb_build_object('orderMailId', gen_random_uuid(), 'checksum', md5(g::text) || md5((g + 1)::text))),
            'pad', repeat('p', 400)
          )
        FROM seeded
        RETURNING id
      )
      INSERT INTO "RunOperation" ("runId", "operationId", kind, "inputFingerprint", state, result)
      SELECT
        id,
        'mail-attempt:bulk-' || id::text,
        'mail_extraction_attempt',
        'fp-' || id::text,
        ${runStatus.enum.completed},
        jsonb_build_object(
          'generation', 'gen-bulk',
          'source', jsonb_build_object(
            'mailboxId', 'syn-mailbox',
            'messageId', 'syn-bulk-msg-' || id::text,
            'checksum', repeat('c', 64),
            'evidenceVersion', 'v1'
          ),
          'identity', 'bulk-id',
          'invocation', 'bulk-inv',
          'publicationPossible', false,
          'stage', ${"primary"}::text,
          'action', ${"admit"}::text,
          'charged', true,
          'pending', false,
          'rejected', false
        )
      FROM inserted_runs
    `);

    const checksum = "a".repeat(64);
    const [om] = await db
      .insert(orderMail)
      .values({ ledgerPartyId: party.id, rawChecksum: checksum })
      .returning({ id: orderMail.id });

    const [deletedPriorRun, activePriorRun, , otherPartyRun, currentRun] =
      await insertEntityFixtures(ctx.db, run, "run", [
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_import",
          coordinatorModel: coordinatorModelFor("mail_import"),
          status: "failed",
          trigger: "scheduled",
          deletedAt: new Date("2026-11-01T00:00:00.000Z"),
          // Intentionally omit `sources` to prove history lookup without input->'sources' still counts.
          input: null,
        },
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_import",
          coordinatorModel: coordinatorModelFor("mail_import"),
          status: "running",
          trigger: "scheduled",
          input: null,
        },
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_import",
          coordinatorModel: coordinatorModelFor("mail_import"),
          status: "completed",
          trigger: "scheduled",
          input: {
            kind: "mail_research",
            sources: [{ orderMailId: om!.id, checksum }],
          },
        },
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: otherParty.id,
          actorLedgerPartyShortcode: otherParty.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_import",
          coordinatorModel: coordinatorModelFor("mail_import"),
          status: "running",
          trigger: "scheduled",
          input: null,
        },
        {
          shortcode: generateShortcode("run"),
          ledgerPartyId: party.id,
          actorLedgerPartyShortcode: party.shortcode,
          actorName: "Synthetic",
          actorUserId: ctx.actor.userId,
          actorEmail: "synthetic@example.test",
          purpose: "mail_import",
          coordinatorModel: coordinatorModelFor("mail_import"),
          status: "running",
          trigger: "scheduled",
          dispatchEventId: "gen-current",
          input: {
            kind: "mail_research",
            sources: [{ orderMailId: om!.id, checksum }],
          },
        },
      ]);

    const source = {
      mailboxId: "syn-mailbox",
      messageId: "syn-target-msg",
      checksum,
      evidenceVersion: "ev-1",
    };
    await insertEntityFixtures(ctx.db, email, "email", [
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: source.mailboxId,
        messageId: source.messageId,
        orderMailId: om!.id,
        checksum,
        status: "researching",
        runId: currentRun!.id,
      },
    ]);

    await insertOperation(db, {
      runId: currentRun!.id,
      operationId: "claim-syn-target",
      kind: "claim_next_work",
      inputFingerprint: "claim-fp",
      state: "completed",
      result: {
        evidenceVersion: source.evidenceVersion,
        email: {
          mailboxId: source.mailboxId,
          messageId: source.messageId,
        },
      },
    });
    // Seed a charged receipt on the soft-deleted prior Run (consumes 1 of 2 primary slots)
    // and an unrelated party's pending receipt (must be ignored).
    await insertOperation(db, {
      runId: deletedPriorRun!.id,
      operationId: "mail-attempt:deleted-owner",
      kind: "mail_extraction_attempt",
      inputFingerprint: "del-fp",
      state: "completed",
      result: {
        generation: "gen-del",
        source,
        identity: "cand-1",
        invocation: "inv-del",
        publicationPossible: false,
        stage: "primary",
        action: "admit",
        charged: true,
        pending: false,
        rejected: false,
      },
    });
    await insertOperation(db, {
      runId: otherPartyRun!.id,
      operationId: "mail-attempt:other-party",
      kind: "mail_extraction_attempt",
      inputFingerprint: "other-fp",
      state: "completed",
      result: {
        generation: "gen-other",
        source,
        identity: "cand-other",
        invocation: "inv-other",
        publicationPossible: true,
        stage: "primary",
        action: "admit",
        charged: true,
        pending: true,
        rejected: false,
      },
    });
    // Active unfenced Run holds a pending attempt for cand-2: blocks replay until fenced.
    await insertOperation(db, {
      runId: activePriorRun!.id,
      operationId: "mail-attempt:active-pending",
      kind: "mail_extraction_attempt",
      inputFingerprint: "act-fp",
      state: "completed",
      result: {
        generation: "gen-act",
        source,
        identity: "cand-2",
        invocation: "inv-act",
        publicationPossible: true,
        stage: "primary",
        action: "admit",
        charged: true,
        pending: true,
        rejected: false,
      },
    });

    await db.execute(sql`VACUUM ANALYZE "Run"`);
    await db.execute(sql`VACUUM ANALYZE "RunOperation"`);

    // 1. Active unfenced owner's pending commit blocks admission (`pending`).
    expect(
      await recordMailAttempt(ctx.db, currentRun!.id, {
        generation: "gen-current",
        source,
        identity: "cand-2",
        invocation: "inv-cur-1",
        publicationPossible: true,
        stage: "primary",
        action: "admit",
      }),
    ).toEqual({ kind: "pending" });

    // 2. Once the prior owner is fenced (completed), identical identity replays (`admitted`).
    await db
      .update(run)
      .set({ status: "completed" })
      .where(eq(run.id, activePriorRun!.id));

    expect(
      await recordMailAttempt(ctx.db, currentRun!.id, {
        generation: "gen-current",
        source,
        identity: "cand-2",
        invocation: "inv-cur-2",
        publicationPossible: true,
        stage: "primary",
        action: "admit",
      }),
    ).toEqual({ kind: "admitted" });

    // Complete cand-2 so no pending commit blocks a third distinct candidate.
    expect(
      await recordMailAttempt(ctx.db, currentRun!.id, {
        generation: "gen-current",
        source,
        identity: "cand-2",
        invocation: "inv-cur-2",
        publicationPossible: true,
        stage: "primary",
        action: "complete",
      }),
    ).toEqual({ kind: "admitted" });

    // 3. Two primary slots are now spent (cand-1 on soft-deleted Run + cand-2), so cand-3 is exhausted.
    expect(
      await recordMailAttempt(ctx.db, currentRun!.id, {
        generation: "gen-current",
        source,
        identity: "cand-3",
        invocation: "inv-cur-3",
        publicationPossible: false,
        stage: "primary",
        action: "admit",
      }),
    ).toEqual({ kind: "exhausted" });

    // 4. Verify EXPLAIN under generic plan uses RunOperation_mail_attempt_message_idx + Run_pkey.
    const sourceJsonLiteral = JSON.stringify(source).replaceAll("'", "''");
    const planNodes = await withTransaction(ctx.db, async (tx) => {
      await tx.execute(sql`SET LOCAL plan_cache_mode = force_generic_plan`);
      await tx.execute(sql`
        PREPARE mail_attempts_probe (uuid, text, jsonb) AS
        SELECT ro.result, ro."runId", ro."operationId", r."retiredAt", r.status
        FROM "RunOperation" ro
        INNER JOIN "Run" r ON r.id = ro."runId"
        WHERE r."ledgerPartyId" = $1
          AND r.purpose = 'mail_import'
          AND ro.kind = 'mail_extraction_attempt'
          AND md5(ro.result #>> '{source,messageId}') = md5($2)
          AND ro.result->'source' = $3
      `);
      const explained = await tx.execute<{ "QUERY PLAN": unknown }>(
        sql.raw(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE mail_attempts_probe('${party.id}'::uuid, '${source.messageId}', '${sourceJsonLiteral}'::jsonb)`,
        ),
      );
      await tx.execute(sql`DEALLOCATE mail_attempts_probe`);
      return collectPlanNodes(explained.rows);
    });

    expect(
      planNodes.some(
        (n) =>
          n["Node Type"] === "Seq Scan" &&
          (n["Relation Name"] === "Run" ||
            n["Relation Name"] === "RunOperation"),
      ),
    ).toBe(false);
    expect(
      planNodes.some(
        (n) => n["Index Name"] === "RunOperation_mail_attempt_message_idx",
      ),
    ).toBe(true);
    expect(planNodes.some((n) => n["Index Name"] === "Run_pkey")).toBe(true);
    expect(
      await db
        .select({ id: runOperation.id })
        .from(runOperation)
        .where(eq(runOperation.runId, currentRun!.id)),
    ).toHaveLength(2);
  });

  /** An ended Run and its successor, which claimed the same Email. */
  async function successor(messageId: string) {
    const db = getDb(ctx.db);
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic replay member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const checksum = "b".repeat(64);
    const [retained] = await db
      .insert(orderMail)
      .values({ ledgerPartyId: party.id, rawChecksum: checksum })
      .returning({ id: orderMail.id });
    const mailRun = {
      ledgerPartyId: party.id,
      actorLedgerPartyShortcode: party.shortcode,
      actorName: "Synthetic",
      actorUserId: ctx.actor.userId,
      actorEmail: "synthetic@example.test",
      purpose: "mail_import" as const,
      coordinatorModel: coordinatorModelFor("mail_import"),
      trigger: "scheduled" as const,
      input: {
        kind: "mail_research" as const,
        sources: [{ orderMailId: retained!.id, checksum }],
      },
    };
    const [priorRun, currentRun] = await insertEntityFixtures(
      ctx.db,
      run,
      "run",
      [
        {
          ...mailRun,
          shortcode: generateShortcode("run"),
          status: "completed",
        },
        {
          ...mailRun,
          shortcode: generateShortcode("run"),
          status: "running",
          dispatchEventId: "gen-current",
        },
      ],
    );
    const source = {
      mailboxId: "syn-mailbox",
      messageId,
      checksum,
      evidenceVersion: "ev-1",
    };
    await insertEntityFixtures(ctx.db, email, "email", [
      {
        shortcode: generateShortcode("email"),
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: source.mailboxId,
        messageId: source.messageId,
        orderMailId: retained!.id,
        checksum,
        status: "researching",
        runId: currentRun!.id,
      },
    ]);
    await insertOperation(db, {
      runId: currentRun!.id,
      operationId: "claim-syn-replay",
      kind: "claim_next_work",
      inputFingerprint: "claim-replay-fp",
      state: "completed",
      result: {
        evidenceVersion: source.evidenceVersion,
        email: { mailboxId: source.mailboxId, messageId: source.messageId },
      },
    });
    const order = {
      vendor: { name: "Synthetic Shop" },
      extraction: {
        status: "ready",
        candidate: {
          orderId: "SYN-200",
          orderedAt: null,
          merchant: "Synthetic Shop",
          currency: "USD",
          printedGrandTotal: 12,
          sourceReferences: {
            orderId: "Order SYN-200",
            orderedAt: null,
            printedGrandTotal: "Total $12.00",
            lines: ["Synthetic mug $12.00"],
            payments: [],
          },
          lines: [
            { title: "Synthetic mug", amount: 12, lineKind: "principal" },
          ],
          payments: [],
        },
      },
    };
    const { evidenceVersion: _version, ...mail } = source;
    const proposal = (products: object, orderId = "SYN-200") =>
      extractedOrderInput.parse({
        source: { kind: "mail", ...mail },
        ...order,
        extraction: {
          ...order.extraction,
          candidate: { ...order.extraction.candidate, orderId },
        },
        ...products,
      });
    const attempt = async (
      made: ReturnType<typeof proposal>,
      invocation: string,
    ) => ({
      generation: "gen-current",
      source,
      identity: await extractionProposalIdentity(made),
      invocation,
      publicationPossible: true,
      proposal: z.record(z.string(), z.json()).parse(jsonWire(made)),
      stage: "primary" as const,
    });
    const recovery = () =>
      readMailAttemptRecovery(ctx.db, {
        ledgerPartyId: party.id,
        runId: currentRun!.id,
        source,
      });
    const budget = () =>
      readMailAttemptBudget(ctx.db, { ledgerPartyId: party.id, ...mail });
    const release = () =>
      releaseNonPendingMailAttempts(ctx.db, [
        { ledgerPartyId: party.id, ...source },
      ]);
    return {
      db,
      release,
      priorRun: priorRun!,
      currentRun: currentRun!,
      source,
      order,
      proposal,
      attempt,
      recovery,
      budget,
    };
  }

  it("replays an older proposal without the Product decisions it retained", async () => {
    const {
      db,
      priorRun,
      currentRun,
      order,
      proposal,
      attempt,
      recovery,
      budget,
    } = await successor("syn-replay-msg");
    const decisions = { products: [{ kind: "new" }], defaultTrade: "crafts" };
    const older = await attempt(proposal(decisions), "inv-prior");
    await insertOperation(db, {
      runId: priorRun.id,
      operationId: "mail-attempt:prior-pending",
      kind: "mail_extraction_attempt",
      inputFingerprint: "prior-fp",
      state: "completed",
      result: {
        ...older,
        generation: "gen-prior",
        action: "admit",
        charged: true,
        pending: true,
        rejected: false,
      },
    });

    expect(await recovery()).toEqual({
      tool: "purchase_import.prepare",
      arguments: { action: "prepare", input: { orders: [order] } },
      decisions,
    });
    expect(await budget()).toMatchObject({ hasPendingCommit: false });

    const changed = await attempt(
      proposal({ products: [null] }, "SYN-201"),
      "inv-changed",
    );
    expect(
      await recordMailAttempt(ctx.db, currentRun.id, {
        ...changed,
        action: "admit",
      }),
    ).toEqual({ kind: "pending" });

    const replay = await attempt(proposal({ products: [null] }), "inv-replay");
    expect(replay.identity).not.toBe(older.identity);
    for (const action of ["admit", "complete"] as const)
      expect(
        await recordMailAttempt(ctx.db, currentRun.id, { ...replay, action }),
      ).toEqual({ kind: "admitted" });
    // The replay settled its predecessor, so nothing waits and it cost one slot.
    expect(await recovery()).toBeNull();
    expect(await budget()).toMatchObject({
      primaryCharged: 1,
      hasPendingCommit: false,
    });
  });

  /** An earlier Run's commit whose response was lost. */
  async function lostCommit(messageId: string, resolutions: object[]) {
    const { attempt, proposal, ...rest } = await successor(messageId);
    const { db, priorRun, currentRun, source } = rest;
    const facts = await attempt(proposal({ products: [null] }), "inv-prior");
    const commit = (operationId: string, chosen: object[]) =>
      mailAttemptInput.shape.commit.unwrap().parse({
        operationId,
        decisions: {
          defaults: { defaultTrade: "crafts" },
          resolutions: chosen,
        },
      });
    const original = commit("commit-prior", resolutions);
    const lose = (operationId: string, lost: typeof original) =>
      insertOperation(db, {
        runId: priorRun.id,
        operationId,
        kind: "mail_extraction_attempt",
        inputFingerprint: operationId,
        state: "completed",
        result: {
          ...facts,
          // Applying a commit changes what the next claim knows.
          source: { ...source, evidenceVersion: "ev-0" },
          generation: "gen-prior",
          action: "admit",
          charged: true,
          pending: true,
          rejected: false,
          commit: lost,
        },
      });
    await lose("mail-attempt:prior-commit", original);
    /** The commit's own ledger row. */
    const written = (
      runId: typeof priorRun.id,
      operationId: string,
      state: "started" | "completed" | "failed" = "completed",
    ) =>
      insertOperation(db, {
        runId,
        operationId,
        kind: "commit_purchase_import",
        inputFingerprint: operationId,
        state,
        result: {},
      });
    const record = (
      action: Parameters<typeof recordMailAttempt>[2]["action"],
      extra: Partial<Parameters<typeof recordMailAttempt>[2]> = {},
    ) =>
      recordMailAttempt(ctx.db, currentRun.id, { ...facts, ...extra, action });
    const waitsFor = async ({ decisions }: typeof original) => {
      expect(await rest.recovery()).toMatchObject({ decisions });
      expect(await rest.budget()).toMatchObject({ hasPendingCommit: true });
    };
    const isSettled = async () => {
      expect(await rest.recovery()).toBeNull();
      expect(await rest.budget()).toMatchObject({ hasPendingCommit: false });
    };
    const changedFacts = await attempt(
      proposal({ products: [null] }, "SYN-201"),
      "inv-changed",
    );
    return {
      ...rest,
      changedFacts,
      commit,
      isSettled,
      lose,
      original,
      record,
      waitsFor,
      written,
    };
  }
  const existing = (productId: string) => ({
    order: 1,
    line: 1,
    resolution: { kind: "existing", productId },
  });

  it("keeps an earlier Run's unknown commit until a successor repeats its decisions", async () => {
    const mail = await lostCommit("syn-unknown-commit-msg", [
      existing("PRD-2222"),
    ]);
    const { commit, original, record } = mail;
    const other = { commit: commit("commit-other", [existing("PRD-3333")]) };
    const same = { commit: { ...original, operationId: "commit-successor" } };

    await mail.waitsFor(original);
    // Without a reservation in this Run, even a well-formed commit must wait.
    expect(await record("pending", other)).toEqual({ kind: "pending" });
    expect(await record("admit", mail.changedFacts)).toEqual({
      kind: "pending",
    });
    expect(await record("admit")).toEqual({ kind: "admitted" });
    // An interrupted preparation does not hide the commit.
    await mail.waitsFor(original);
    // A successful preparation is no verdict on the commit.
    await record("complete");
    await mail.waitsFor(original);
    expect(await record("pending", other)).toEqual({
      kind: "pending",
      decisions: original.decisions,
    });
    expect(await record("pending", same)).toEqual({ kind: "admitted" });
    await mail.waitsFor(original);
    await record("complete", same);
    await mail.isSettled();
    // Preparing again without an outcome keeps the settled commit.
    await record("exempt");
    await mail.isSettled();
    expect(await record("pending", other)).toEqual({ kind: "admitted" });
    await mail.waitsFor(other.commit);
  });

  // The applied order makes a line without a product code need a choice that
  // the original commit left out, so nobody could repeat that commit.
  it("reads a lost commit's success from its ledger row and accepts new decisions", async () => {
    const mail = await lostCommit("syn-applied-commit-msg", []);
    const { commit, currentRun, original, priorRun, record, written } = mail;
    const chosen = { commit: commit("commit-next", [existing("PRD-2222")]) };

    // Neither another Run's row nor another commit's is this one's success.
    await written(currentRun.id, original.operationId);
    await mail.waitsFor(original);
    await written(priorRun.id, "commit-unrelated");
    await mail.waitsFor(original);

    await written(priorRun.id, original.operationId);
    await mail.isSettled();
    expect(await record("admit")).toEqual({ kind: "admitted" });
    await record("complete");
    expect(await record("pending", chosen)).toEqual({ kind: "admitted" });
    // This Run's own lost commit is fenced like any other.
    await mail.waitsFor(chosen.commit);
    expect(
      await record("pending", {
        commit: commit("commit-changed", [existing("PRD-3333")]),
      }),
    ).toEqual({ kind: "pending", decisions: chosen.commit.decisions });
    await written(currentRun.id, "commit-next");
    await mail.isSettled();
    await mail.release();
    expect(await mail.budget()).toMatchObject({
      primaryCharged: 0,
      hasPendingCommit: false,
    });
  });

  it.each(["started", "failed"] as const)(
    "does not read a %s commit row as success",
    async (state) => {
      const mail = await lostCommit("syn-unfinished-commit-msg", []);
      await mail.written(mail.priorRun.id, mail.original.operationId, state);
      await mail.waitsFor(mail.original);
      expect(await mail.record("admit", mail.changedFacts)).toMatchObject({
        kind: "pending",
      });
    },
  );

  it("keeps a settled commit settled when its budget is released", async () => {
    const mail = await lostCommit("syn-released-commit-msg", [
      existing("PRD-2222"),
    ]);
    const { original, record } = mail;
    const same = { commit: { ...original, operationId: "commit-successor" } };
    await record("admit");
    await record("complete");
    expect(await record("pending", same)).toEqual({ kind: "admitted" });
    expect(await record("complete", same)).toEqual({ kind: "admitted" });
    await mail.isSettled();
    await mail.release();
    await mail.isSettled();

    // Releasing an older attempt again is no verdict on a later lost commit.
    const later = mail.commit("commit-later", [existing("PRD-3333")]);
    await mail.lose("mail-attempt:later-commit", later);
    await mail.waitsFor(later);
    await mail.release();
    await mail.waitsFor(later);
  });

  it("returns every order of an interrupted batch and accepts only that batch", async () => {
    const { db, priorRun, currentRun, source, order, ...read } =
      await successor("syn-batch-msg");
    const { evidenceVersion: _version, ...mail } = source;
    const review = (orderId: string, detail: string) => ({
      ...order,
      extraction: {
        status: "needs_review",
        reason: "open_total",
        detail,
        candidate: { ...order.extraction.candidate, orderId },
      },
    });
    const batch = (orders: object[], identity: string) => ({
      generation: "gen-current",
      source,
      identity,
      invocation: identity,
      publicationPossible: true,
      proposal: z
        .record(z.string(), z.json())
        .parse(jsonWire({ source: { kind: "mail", ...mail }, orders })),
      stage: "primary" as const,
      action: "admit" as const,
    });
    const orders = [review("SYN-200", "First"), review("SYN-201", "Second")];
    await insertOperation(db, {
      runId: priorRun.id,
      operationId: "mail-attempt:prior-batch",
      kind: "mail_extraction_attempt",
      inputFingerprint: "prior-fp",
      state: "completed",
      result: {
        ...batch(orders, "batch-prior"),
        charged: true,
        pending: true,
        rejected: false,
      },
    });
    expect(await read.recovery()).toMatchObject({
      arguments: { action: "prepare", input: { orders } },
    });
    const admit = (submitted: object[], identity: string) =>
      recordMailAttempt(ctx.db, currentRun.id, batch(submitted, identity));
    expect(await admit(orders.toReversed(), "batch-reversed")).toEqual({
      kind: "pending",
    });
    expect(await admit(orders.slice(0, 1), "batch-partial")).toEqual({
      kind: "pending",
    });
    // Rewording an explanation keeps the facts.
    const reworded = [review("SYN-200", "Reworded"), orders[1]!];
    expect(await admit(reworded, "batch-reworded")).toEqual({
      kind: "admitted",
    });
  });
});
