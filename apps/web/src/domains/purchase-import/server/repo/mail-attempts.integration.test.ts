import { entitySchema } from "@cubby/schemas/entity";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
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
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";

import { recordMailAttempt } from "./mail-attempts";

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

    const [
      deletedPriorRun,
      activePriorRun,
      sourceOnlyRun,
      otherPartyRun,
      currentRun,
    ] = await insertEntityFixtures(ctx.db, run, "run", [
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

    expect(sourceOnlyRun).toBeDefined();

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
});
