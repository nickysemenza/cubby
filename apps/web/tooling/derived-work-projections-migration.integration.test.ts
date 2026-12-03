import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("preserves the original mail projections and carries current work without rederiving records", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261203032104_enqueue_held_order_payment_groups",
    });
    await client.query(`
      INSERT INTO "user" (id, name, email)
      VALUES ('synthetic-operator', 'Synthetic operator', 'operator@example.test');
      INSERT INTO "Entity" (id, kind, shortcode)
      VALUES (gen_random_uuid(), 'ledgerParty', 'LPY-WORK'),
        (gen_random_uuid(), 'run', 'RUN-WORK'), (gen_random_uuid(), 'email', 'EML-WORK'),
        (gen_random_uuid(), 'vendor', 'VEN-WORK'), (gen_random_uuid(), 'purchase', 'PUR-WORK');
      INSERT INTO "Vendor" (id, shortcode, name)
      SELECT id, shortcode, 'Synthetic merchant' FROM "Entity" WHERE shortcode='VEN-WORK';
      INSERT INTO "Purchase" (id, shortcode, "vendorId", date)
      SELECT e.id, e.shortcode, v.id, DATE '2026-12-01'
      FROM "Entity" e CROSS JOIN "Vendor" v WHERE e.shortcode='PUR-WORK' AND v.shortcode='VEN-WORK';
      INSERT INTO "SourceOrderObservation" ("purchaseId","vendorId","orderKey",checksum,extraction,"productBindings","contentFingerprint")
      SELECT p.id, p."vendorId", 'synthetic-order', repeat('c',64), '{"status":"ready","synthetic":true}', '[]', repeat('d',64)
      FROM "Purchase" p WHERE p.shortcode='PUR-WORK';
      INSERT INTO "LedgerParty" (id, shortcode, name, kind, "userId")
      SELECT id, shortcode, 'Synthetic member', 'member', 'synthetic-operator'
      FROM "Entity" WHERE shortcode = 'LPY-WORK';
      INSERT INTO "Run" (id, shortcode, purpose, trigger, status, "ledgerPartyId", "actorUserId", "actorName", "actorEmail", "actorLedgerPartyShortcode")
      SELECT e.id, e.shortcode, 'mail_import', 'manual', 'needs_review',
        p.id, 'synthetic-operator', 'Synthetic operator', 'operator@example.test', p.shortcode
      FROM "Entity" e CROSS JOIN "LedgerParty" p WHERE e.shortcode = 'RUN-WORK';
      INSERT INTO "Email" (id, shortcode, "ledgerPartyId", "mailboxId", "messageId", checksum, status)
      SELECT e.id, e.shortcode, p.id, 'synthetic-mailbox', 'synthetic-message', 'synthetic-checksum', 'completed'
      FROM "Entity" e CROSS JOIN "LedgerParty" p WHERE e.shortcode = 'EML-WORK';
      INSERT INTO "EmailClassificationObservation" ("emailId", checksum, classification, application, conflict)
      SELECT id, checksum, 'unrelated', 'observed', '{"kind":"accepted_unrelated"}'
      FROM "Email" WHERE shortcode = 'EML-WORK';
      INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "reconciliationBasis")
      SELECT 'emailState', id::text, 6, 'synthetic-accepted-rules', 'done', '{"facts":[],"answers":[]}'
      FROM "Email" WHERE shortcode = 'EML-WORK';
      INSERT INTO "RunFinding" ("publicationKey", "runId", "ledgerPartyId", "entityKind", "entityId", kind, summary, "evidenceFingerprint", judgment)
      SELECT 'synthetic-conflict', r.id, e."ledgerPartyId", 'email', e.id, 'other', 'Synthetic observation conflict',
        'email-classification:' || o.id || ':' || o.checksum, '{"evidence":"preserve"}'
      FROM "EmailClassificationObservation" o JOIN "Email" e ON e.id = o."emailId" CROSS JOIN "Run" r;
      INSERT INTO "RunFinding" ("publicationKey", "runId", "ledgerPartyId", "entityKind", "entityId", kind, summary, "evidenceFingerprint", judgment)
      SELECT 'synthetic-stopped', id, "ledgerPartyId", 'run', id, 'unresolved_targets', 'Synthetic unfinished roster',
        encode(sha256(convert_to('unresolved_targets:Synthetic unfinished roster', 'UTF8')), 'hex'), '{"evidence":"preserve"}'
      FROM "Run";
      INSERT INTO "RunFinding" ("publicationKey", "ledgerPartyId", "entityKind", "entityId", kind, summary, "evidenceFingerprint", judgment, status, resolutions)
      SELECT sample.key, id, 'ledgerParty', id, 'unknown_reporter', sample.key, sample.key, '{"evidence":"retained report"}',
        sample.status, sample.resolutions::jsonb
      FROM "LedgerParty" CROSS JOIN (VALUES
        ('synthetic-unknown', 'pending', '[]'),
        ('synthetic-dismissed', 'rejected', '[{"id":"10000000-0000-4000-8000-000000000001","authority":"member","actorUserId":"synthetic-operator","createdAt":"2026-12-01T12:00:00Z"},{"id":"10000000-0000-4000-8000-000000000002","authority":"member","actorUserId":"synthetic-operator","createdAt":"2026-12-01T12:00:01Z"}]')
      ) sample(key, status, resolutions);
      INSERT INTO "RunFinding" ("publicationKey", "runId", "ledgerPartyId", "entityKind", "entityId", kind, summary, "evidenceFingerprint", judgment, "proposedFix")
      SELECT 'synthetic-approval', r.id, r."ledgerPartyId", 'purchase', o."purchaseId", 'source_financial_changed',
        'Review synthetic source evidence', repeat('e',64), '{}',
        jsonb_build_object('kind','reconcile_source_order','observationId',o.id,'purchaseId',o."purchaseId",
          'source',jsonb_build_object('checksum',o.checksum),'proposedExtraction',o.extraction,'reviewedFingerprint',repeat('e',64))
      FROM "SourceOrderObservation" o CROSS JOIN "Run" r;
      INSERT INTO "RunFinding" ("publicationKey", "runId", "ledgerPartyId", "entityKind", "entityId", kind, summary, "evidenceFingerprint", judgment, "proposedFix")
      SELECT 'synthetic-arrival', r.id, r."ledgerPartyId", 'purchase', p.id, 'arrived',
        'Synthetic packet arrived', repeat('f',64), '{}',
        jsonb_build_object('kind','receive_purchase','purchaseId',p.id)
      FROM "Purchase" p CROSS JOIN "Run" r WHERE p.shortcode='PUR-WORK' AND r.shortcode='RUN-WORK';
      INSERT INTO "Suggestion" ("publicationKey", family, entity, "recordId", subject, judgment, status)
      SELECT kind, kind, 'email', e.id, jsonb_build_object('kind', kind, 'recordId', e.id),
        '{"observed":"synthetic"}', 'resolved'
      FROM (VALUES ('email_relevance'), ('email_link'), ('mail_import_outcome')) kinds(kind)
      CROSS JOIN "Email" e;
    `);
    const before = await client.query(`
      SELECT source, payload FROM (
        SELECT 'finding' AS source, to_jsonb(f) AS payload FROM "RunFinding" f
        UNION ALL SELECT 'suggestion', to_jsonb(s) FROM "Suggestion" s
      ) evidence ORDER BY source, payload->>'publicationKey'
    `);

    const passes = await client.query(
      'SELECT * FROM "Pass" ORDER BY name, key',
    );

    await migrateDatabase(db, {
      through: "20261203035019_derive_current_work",
    });
    await migrateDatabase(db, {
      through: "20261203035019_derive_current_work",
    });

    expect(
      (await client.query('SELECT * FROM "Pass" ORDER BY name, key')).rows,
    ).toEqual(passes.rows);
    expect(
      (
        await client.query(`
      SELECT "nextActor", gaps->0->>'actor' AS actor, gaps->0->>'workClass' AS work, gaps->0->>'holdKind' AS hold,
        "firstGap" AS input
      FROM "ScopeState" WHERE "scopeKind"='importReview' AND gaps->0->'review'->>'kind'='arrived'
    `)
      ).rows,
    ).toEqual([
      {
        nextActor: "source:receiving",
        actor: "source:receiving",
        work: "evidence_wait",
        hold: null,
        input: "Wait for receipt of remaining product lines",
      },
    ]);
    expect(
      (
        await client.query(`
      SELECT source, payload FROM (
        SELECT 'finding' AS source, to_jsonb(f) AS payload FROM archive."RunFinding" f
        UNION ALL SELECT 'suggestion', to_jsonb(s) FROM archive."MailSuggestion_preimage" s
      ) evidence ORDER BY source, payload->>'publicationKey'
    `)
      ).rows,
    ).toEqual(before.rows);
    expect(
      (
        await client.query(`
      SELECT (SELECT count(*)::int FROM "ScopeState" WHERE "scopeKind"='importReview') AS gaps,
        (SELECT count(*)::int FROM "Suggestion") AS suggestions,
        (SELECT count(*)::int FROM "ScopeDirty") AS dirty,
        (SELECT count(*)::int FROM "ManualEntry" WHERE entity='workObservation') AS duplicates,
        to_regclass('public."WorkObservation"') IS NULL AS "viewRemoved"
    `)
      ).rows,
    ).toEqual([
      { gaps: 3, suggestions: 0, dirty: 0, duplicates: 0, viewRemoved: true },
    ]);
    expect(
      (
        await client.query(`
      SELECT s.gaps->0->'review'->'proposedFix' AS action
      FROM "ScopeState" s WHERE s."scopeKind"='importReview' AND s.gaps->0->'review'->>'kind'='source_financial_changed'
    `)
      ).rows,
    ).toEqual([
      {
        action: expect.objectContaining({
          reviewedFingerprint: "e".repeat(64),
          observationId: expect.any(String),
        }),
      },
    ]);
    expect(
      (
        await client.query(`
      SELECT count(*)::int AS copies FROM "ScopeState" s
      WHERE s."scopeKind"='importReview' AND s.gaps->0->'review'->'proposedFix'?'proposedExtraction'
    `)
      ).rows,
    ).toEqual([{ copies: 0 }]);
    expect(
      (
        await client.query(`
      SELECT subject, "actorKind", kind, value->'answers'->0->>'id' AS receipt
      FROM "Decision" WHERE field='importReview' ORDER BY at,id
    `)
      ).rows,
    ).toEqual([
      {
        subject: expect.stringMatching(/^ledgerParty:/),
        actorKind: "member",
        kind: "set",
        receipt: "10000000-0000-4000-8000-000000000001",
      },
      {
        subject: expect.stringMatching(/^ledgerParty:/),
        actorKind: "member",
        kind: "set",
        receipt: "10000000-0000-4000-8000-000000000002",
      },
    ]);
    expect(
      (
        await client.query(`
      SELECT rules, "reconciliationBasis", gaps FROM "ScopeState" WHERE "scopeKind" = 'emailState'
    `)
      ).rows,
    ).toEqual([
      {
        rules: "synthetic-accepted-rules",
        reconciliationBasis: { facts: [], answers: [] },
        gaps: [expect.objectContaining({ actor: "agent", kind: "decision" })],
      },
    ]);
    expect(
      (
        await client.query(`
      SELECT "dispatchError" FROM "Run" WHERE shortcode = 'RUN-WORK'
    `)
      ).rows,
    ).toEqual([{ dispatchError: "Synthetic unfinished roster" }]);
  });
});
