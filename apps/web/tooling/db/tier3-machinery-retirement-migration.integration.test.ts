import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { MIGRATIONS_FOLDER, migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const PREDECESSOR_MIGRATION = "20261208232007_product_category_commodity";
const RETIREMENT_MIGRATION = "20261209032818_tier3_machinery_retirement";

const RETIRED_TABLES = [
  "WorkItem",
  "Drift",
  "AskScope",
  "Ask",
  "ScopeDirty",
  "ScopeState",
  "EvidenceBinding",
  "RecordKey",
  "StatementHistorySelection",
  "ManualEntry",
] as const;

it("preserves Answers and member Decisions, retires unlinked self-sent Gmail, creates NeedsYouQuestion, and drops retired kernel machinery", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      migrationsFolder: MIGRATIONS_FOLDER,
      through: PREDECESSOR_MIGRATION,
    });

    const memberOneId = "synthetic-user-one";
    const memberTwoId = "synthetic-user-two";
    const memberOneEmail = "member-one@example.invalid";
    const memberTwoEmail = "member-two@example.invalid";

    const partyOneId = randomUUID();
    const partyTwoId = randomUUID();
    const vendorId = randomUUID();
    const purchaseId = randomUUID();
    const purchaseAltId = randomUUID();
    const runId = randomUUID();
    const malformedRunId = randomUUID();
    const locationId = randomUUID();
    const productId = randomUUID();
    const otherProductId = randomUUID();
    const emailSelfUnlinkedId = randomUUID();
    const emailSelfObservedId = randomUUID();
    const emailSelfLinkedId = randomUUID();
    const emailPartnerForwardId = randomUUID();
    const eventLinkId = randomUUID();

    await client.query(
      `INSERT INTO "user" ("id", "name", "email") VALUES
         ($1, 'Synthetic Member One', $2),
         ($3, 'Synthetic Member Two', $4)`,
      [memberOneId, memberOneEmail, memberTwoId, memberTwoEmail],
    );

    await client.query(
      `INSERT INTO "Entity" ("id", "kind", "shortcode") VALUES
         ($1, 'ledgerParty', 'LPY-SYN01'),
         ($2, 'ledgerParty', 'LPY-SYN02'),
         ($3, 'vendor', 'VEN-SYN01'),
         ($4, 'purchase', 'PUR-SYN01'),
         ($5, 'purchase', 'PUR-SYN02'),
         ($6, 'run', 'RUN-SYN01'),
         ($7, 'email', 'EML-SYN01'),
         ($8, 'email', 'EML-SYN02'),
         ($9, 'email', 'EML-SYN03'),
         ($10, 'email', 'EML-SYN04')`,
      [
        partyOneId,
        partyTwoId,
        vendorId,
        purchaseId,
        purchaseAltId,
        runId,
        emailSelfUnlinkedId,
        emailSelfObservedId,
        emailSelfLinkedId,
        emailPartnerForwardId,
      ],
    );

    await client.query(
      `INSERT INTO "LedgerParty" ("id", "shortcode", "name", "kind", "userId") VALUES
         ($1, 'LPY-SYN01', 'Synthetic Member One', 'member', $2),
         ($3, 'LPY-SYN02', 'Synthetic Member Two', 'member', $4)`,
      [partyOneId, memberOneId, partyTwoId, memberTwoId],
    );

    await client.query(
      `INSERT INTO "Vendor" ("id", "shortcode", "name")
       VALUES ($1, 'VEN-SYN01', 'Synthetic Merchant')`,
      [vendorId],
    );

    await client.query(
      `INSERT INTO "Purchase" ("id", "shortcode", "vendorId", "orderId") VALUES
         ($1, 'PUR-SYN01', $2, 'SYN-ORDER-1001'),
         ($3, 'PUR-SYN02', $2, 'SYN-ORDER-1002')`,
      [purchaseId, vendorId, purchaseAltId],
    );

    await client.query(
      `INSERT INTO "Run" (
         "id", "shortcode", "ledgerPartyId", "purpose", "status", "trigger",
         "actorName", "actorEmail", "actorUserId", "commitSeq"
       ) VALUES (
         $1, 'RUN-SYN01', $2, 'sweep', 'completed', 'manual',
         'Synthetic Member One', $3, $4, 7
       )`,
      [runId, partyOneId, memberOneEmail, memberOneId],
    );

    // Seed 3 Answer rows with recordKey = NULL (plus a malformed run-summary edge case)
    const locationHash = "synthetic-answer-location-desc";
    const runSummaryHash = "synthetic-answer-run-summary";
    const malformedRunSummaryHash = "synthetic-answer-run-summary-malformed";
    const fieldSuggestionHash = "synthetic-answer-field-suggestion";
    const runEndedAt = "2026-12-08T12:34:56.000Z";

    const {
      rows: [runSummaryAsk],
    } = await client.query<{ id: string }>(
      `INSERT INTO "Ask" ("inputHash", "feature", "producer", "promptVersion", "input", "state")
       VALUES ($1, 'run-summary', 'model', '1', $2::jsonb, 'answered')
       RETURNING id`,
      [
        runSummaryHash,
        JSON.stringify({
          feature: "run-summary",
          input: {
            request: {
              messages: [{ content: JSON.stringify({ endedAt: runEndedAt }) }],
            },
          },
        }),
      ],
    );

    const {
      rows: [malformedRunSummaryAsk],
    } = await client.query<{ id: string }>(
      `INSERT INTO "Ask" ("inputHash", "feature", "producer", "promptVersion", "input", "state")
       VALUES ($1, 'run-summary', 'model', '1', $2::jsonb, 'answered')
       RETURNING id`,
      [
        malformedRunSummaryHash,
        JSON.stringify({
          feature: "run-summary",
          input: {
            request: {
              messages: [{ content: "not-valid-json {" }],
            },
          },
        }),
      ],
    );

    const {
      rows: [fieldAsk],
    } = await client.query<{ id: string }>(
      `INSERT INTO "Ask" ("inputHash", "feature", "producer", "promptVersion", "input", "state")
       VALUES ($1, 'field-suggestion', 'model', '1', $2::jsonb, 'answered')
       RETURNING id`,
      [
        fieldSuggestionHash,
        JSON.stringify({
          feature: "field-suggestion",
          input: { field: "brand" },
        }),
      ],
    );

    await client.query(
      `INSERT INTO "Answer" (
         "inputHash", "feature", "producer", "promptVersion", "output", "model",
         "askId", "recordKey", "field", "revision"
       ) VALUES
         ($1, 'location-description', 'model', '1', '{"value":{"description":"Synthetic shelf"}}'::jsonb, 'synthetic-model', NULL, NULL, NULL, NULL),
         ($2, 'run-summary', 'model', '1', '{"value":{"text":"Synthetic summary"}}'::jsonb, 'synthetic-model', $3, NULL, NULL, NULL),
         ($4, 'run-summary', 'model', '1', '{"value":{"text":"Malformed input summary"}}'::jsonb, 'synthetic-model', $5, NULL, NULL, NULL),
         ($6, 'field-suggestion', 'model', '1', '{"proposal":{"value":"SyntheticBrand","label":null,"confidence":0.9,"runnerUp":null}}'::jsonb, 'synthetic-model', $7, NULL, NULL, NULL)`,
      [
        locationHash,
        runSummaryHash,
        runSummaryAsk!.id,
        malformedRunSummaryHash,
        malformedRunSummaryAsk!.id,
        fieldSuggestionHash,
        fieldAsk!.id,
      ],
    );

    // ScopeState fills recordKey for location-description & run-summary
    await client.query(
      `INSERT INTO "ScopeState" (
         "scopeKind", "scopeKey", "version", "rules", "stage", "inputs"
       ) VALUES
         ('fields', $1, 1, 'v1', 'done', $2::jsonb),
         ('fields', $3, 1, 'v1', 'done', $4::jsonb),
         ('fields', $5, 1, 'v1', 'done', $6::jsonb)`,
      [
        `location:${locationId}`,
        JSON.stringify([{ kind: "answer", inputHash: locationHash }]),
        `run:${runId}`,
        JSON.stringify([{ kind: "answer", inputHash: runSummaryHash }]),
        `run:${malformedRunId}`,
        JSON.stringify([
          { kind: "answer", inputHash: malformedRunSummaryHash },
        ]),
      ],
    );

    // AskScope fallback fills recordKey for field-suggestion, preferring 'record' over 'fields'
    await client.query(
      `INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey") VALUES
         ($1, 'fields', $2),
         ($1, 'record', $3)`,
      [fieldAsk!.id, `product:${otherProductId}`, `product:${productId}`],
    );

    // Seed drift-approval Decision rows (to be deleted) + real member Decisions (all 4 channels, preserved)
    const driftDecisionId = randomUUID();
    const memberAssignmentId = randomUUID();
    const memberVetoId = randomUUID();
    const memberIdentityId = randomUUID();
    const memberRejectionId = randomUUID();
    const emailLinkDecisionId = randomUUID();

    await client.query(
      `INSERT INTO "Decision" (
         "id", "channel", "subject", "slot", "field", "kind", "value", "other", "actorKind", "actorId"
       ) VALUES
         ($1, 'assignment', 'drift:purchaseEvent:synthetic-key', 'approval', 'approval', 'set', '{"approved":true}'::jsonb, NULL, 'member', $2),
         ($3, 'assignment', $4, 'brand', 'brand', 'set', '"SyntheticBrand"'::jsonb, NULL, 'member', $2),
         ($5, 'veto', $4, 'brand:OtherBrand', 'brand', 'veto', '"OtherBrand"'::jsonb, NULL, 'member', $2),
         ($6, 'identity', $7, $8, NULL, 'distinct', NULL, $8, 'member', $2),
         ($9, 'rejection', $10, '', NULL, 'reject', '{"reason":"duplicate"}'::jsonb, NULL, 'member', $2),
         ($11, 'assignment', $12, $13, $13, 'set', '{"decision":"linked"}'::jsonb, NULL, 'member', $2)`,
      [
        driftDecisionId,
        memberOneId,
        memberAssignmentId,
        `product:${productId}`,
        memberVetoId,
        memberIdentityId,
        `purchase:${purchaseId}`,
        `purchase:${purchaseAltId}`,
        memberRejectionId,
        `purchase:${purchaseAltId}`,
        emailLinkDecisionId,
        `email:${emailSelfLinkedId}`,
        `link:${purchaseId}:${eventLinkId}`,
      ],
    );

    // Seed 4 synthetic Gmail Email rows:
    // (1) unlinked self-sent
    // (2) self-sent with accepted SourceOrderObservation.purchaseId
    // (3) self-sent with Decision link:* decision = 'linked'
    // (4) incoming forward from another household member
    await client.query(
      `INSERT INTO "Email" (
         "id", "shortcode", "ledgerPartyId", "provider", "mailboxId", "messageId",
         "sender", "subject", "checksum", "status"
       ) VALUES
         ($1, 'EML-SYN01', $2, 'gmail', 'mb-syn-1', 'msg-syn-1', $3, 'Self sent unlinked', 'chk-1', 'pending'),
         ($4, 'EML-SYN02', $2, 'gmail', 'mb-syn-1', 'msg-syn-2', $5, 'Self sent observed', 'chk-2', 'completed'),
         ($6, 'EML-SYN03', $2, 'gmail', 'mb-syn-1', 'msg-syn-3', $3, 'Self sent linked', 'chk-3', 'researching'),
         ($7, 'EML-SYN04', $2, 'gmail', 'mb-syn-1', 'msg-syn-4', $8, 'Fwd: Partner order', 'chk-4', 'pending')`,
      [
        emailSelfUnlinkedId,
        partyOneId,
        `Synthetic Member One <${memberOneEmail}>`,
        emailSelfObservedId,
        memberOneEmail.toUpperCase(),
        emailSelfLinkedId,
        emailPartnerForwardId,
        `Synthetic Member Two <${memberTwoEmail}>`,
      ],
    );

    await client.query(
      `INSERT INTO "SourceOrderObservation" (
         "orderKey", "purchaseId", "vendorId", "emailId", "sourceKind", "checksum",
         "extraction", "productBindings", "contentFingerprint"
       ) VALUES (
         'order:synthetic:1', $1, $2, $3, 'email', $4,
         '{}'::jsonb, '[]'::jsonb, 'synthetic-fp-1'
       )`,
      [purchaseId, vendorId, emailSelfObservedId, "a".repeat(64)],
    );

    // Seed legacy rows in retired kernel tables to verify clean drop with non-empty data
    await client.query(
      `INSERT INTO "WorkItem" (
         "scopeKind", "scopeKey", "gapIndex", "entity", "entityId", "shortcode",
         "stage", "severity", "workClass", "gapKind", "cluster", "firstGap", "since", "gap"
       ) VALUES (
         'purchaseEvent', 'order:synthetic:1', 0, 'purchase', $1, 'PUR-SYN01',
         'needs_you', 1, 'member_hold', 'conflict', 'cluster-1', 'conflict', '2026-12-08', '{}'::jsonb
       )`,
      [purchaseId],
    );

    await client.query(
      `INSERT INTO "Drift" (
         "scopeKind", "scopeKey", "version", "rules", "proposalHash", "inputsHash", "difference"
       ) VALUES (
         'purchaseEvent', 'order:synthetic:1', 1, 'v1', 'prop-1', 'in-1', '{}'::jsonb
       )`,
    );

    await client.query(
      `INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", "lane", "reason")
       VALUES ('purchaseEvent', 'order:synthetic:1', 'money', 'synthetic')`,
    );

    await client.query(
      `INSERT INTO "RecordKey" (
         "scopeKind", "scopeKey", "entity", "naturalKey", "entityId"
       ) VALUES (
         'purchaseEvent', 'order:synthetic:1', 'purchase', 'purchase', $1
       )`,
      [purchaseId],
    );

    await client.query(
      `INSERT INTO "EvidenceBinding" (
         "factKind", "factId", "basis", "eventKey", "scopeKind", "scopeKey"
       ) VALUES (
         'orderObservation', 'obs-1', 'proven', 'order:synthetic:1', 'purchaseEvent', 'order:synthetic:1'
       )`,
    );

    await client.query(
      `INSERT INTO "StatementHistorySelection" ("selection", "memberUserId", "cursor")
       VALUES ($1, $2, '{}'::jsonb)`,
      [randomUUID(), memberOneId],
    );

    await client.query(
      `INSERT INTO "ManualEntry" ("entity", "userId", "payload")
       VALUES ('purchase', $1, '{}'::jsonb)`,
      [memberOneId],
    );

    // Apply the tier3_machinery_retirement migration
    await migrateDatabase(db, {
      migrationsFolder: MIGRATIONS_FOLDER,
      through: RETIREMENT_MIGRATION,
    });

    // 1. All Answer rows have backfilled recordKey / field / revision and remain queryable
    const { rows: answers } = await client.query<{
      inputHash: string;
      recordKey: string | null;
      field: string | null;
      revision: Record<string, unknown> | null;
    }>(
      `SELECT "inputHash", "recordKey", "field", "revision"
       FROM "Answer"
       WHERE "inputHash" = ANY($1::text[])
       ORDER BY "inputHash"`,
      [
        [
          fieldSuggestionHash,
          locationHash,
          runSummaryHash,
          malformedRunSummaryHash,
        ],
      ],
    );
    expect(answers).toEqual([
      {
        inputHash: fieldSuggestionHash,
        recordKey: `product:${productId}`,
        field: "brand",
        revision: null,
      },
      {
        inputHash: locationHash,
        recordKey: `location:${locationId}`,
        field: null,
        revision: null,
      },
      {
        inputHash: runSummaryHash,
        recordKey: `run:${runId}`,
        field: null,
        revision: { generation: runEndedAt },
      },
      {
        inputHash: malformedRunSummaryHash,
        recordKey: `run:${malformedRunId}`,
        field: null,
        revision: null,
      },
    ]);

    // 2. Drift-approval Decision is deleted; all real member Decisions are preserved
    const { rows: remainingDecisions } = await client.query<{
      id: string;
      channel: string;
    }>(`SELECT "id", "channel" FROM "Decision" ORDER BY "id"`);
    expect(remainingDecisions.map((row) => row.id)).not.toContain(
      driftDecisionId,
    );
    expect(remainingDecisions).toHaveLength(5);
    expect(remainingDecisions.map((row) => row.id).sort()).toEqual(
      [
        memberAssignmentId,
        memberVetoId,
        memberIdentityId,
        memberRejectionId,
        emailLinkDecisionId,
      ].sort(),
    );

    // 3. Unlinked self-sent Email is excluded; linked self-sent emails and partner forward stay intact
    const { rows: emails } = await client.query<{
      id: string;
      status: string;
    }>(
      `SELECT "id", "status" FROM "Email" WHERE "id" = ANY($1::uuid[]) ORDER BY "shortcode"`,
      [
        [
          emailSelfUnlinkedId,
          emailSelfObservedId,
          emailSelfLinkedId,
          emailPartnerForwardId,
        ],
      ],
    );
    expect(emails).toEqual([
      { id: emailSelfUnlinkedId, status: "excluded" },
      { id: emailSelfObservedId, status: "completed" },
      { id: emailSelfLinkedId, status: "researching" },
      { id: emailPartnerForwardId, status: "pending" },
    ]);

    // 4. NeedsYouQuestion exists and enforces CHECK constraints
    await expect(
      client.query(
        `INSERT INTO "NeedsYouQuestion" (
           "dedupeKey", "kind", "clusterKey", "prompt",
           "primaryEntity", "primaryEntityId", "primaryShortcode",
           "secondaryEntity", "secondaryEntityId", "secondaryShortcode",
           "actions"
         ) VALUES (
           'dup:missing-secondary', 'duplicate_or_conflict', 'cluster:1', 'Duplicate?',
           'purchase', $1, 'PUR-SYN01',
           NULL, NULL, NULL,
           '[]'::jsonb
         )`,
        [purchaseId],
      ),
    ).rejects.toMatchObject({
      constraint: "NeedsYouQuestion_secondary_pair_check",
    });

    await expect(
      client.query(
        `INSERT INTO "NeedsYouQuestion" (
           "dedupeKey", "kind", "clusterKey", "prompt",
           "primaryEntity", "primaryEntityId", "primaryShortcode",
           "actions"
         ) VALUES (
           'bad:kind', 'invalid_kind', 'cluster:1', 'Bad kind',
           'purchase', $1, 'PUR-SYN01',
           '[]'::jsonb
         )`,
        [purchaseId],
      ),
    ).rejects.toMatchObject({
      constraint: "NeedsYouQuestion_kind_check",
    });

    await expect(
      client.query(
        `INSERT INTO "NeedsYouQuestion" (
           "dedupeKey", "kind", "status", "clusterKey", "prompt",
           "primaryEntity", "primaryEntityId", "primaryShortcode",
           "actions"
         ) VALUES (
           'bad:status', 'unmapped_account', 'invalid_status', 'cluster:1', 'Bad status',
           'purchase', $1, 'PUR-SYN01',
           '[]'::jsonb
         )`,
        [purchaseId],
      ),
    ).rejects.toMatchObject({
      constraint: "NeedsYouQuestion_status_check",
    });

    const {
      rows: [pairedQuestion],
    } = await client.query<{
      kind: string;
      status: string;
      secondaryEntity: string | null;
      secondaryEntityId: string | null;
      secondaryShortcode: string | null;
    }>(
      `INSERT INTO "NeedsYouQuestion" (
         "dedupeKey", "kind", "clusterKey", "prompt",
         "primaryEntity", "primaryEntityId", "primaryShortcode",
         "secondaryEntity", "secondaryEntityId", "secondaryShortcode",
         "actions"
       ) VALUES (
         'dup:paired', 'duplicate_or_conflict', 'cluster:1', 'Duplicate purchases?',
         'purchase', $1, 'PUR-SYN01',
         'purchase', $2, 'PUR-SYN02',
         '[{"id":"merge","label":"Merge","kind":"merge_same","payload":{}}]'::jsonb
       )
       RETURNING "kind", "status", "secondaryEntity", "secondaryEntityId", "secondaryShortcode"`,
      [purchaseId, purchaseAltId],
    );
    expect(pairedQuestion).toEqual({
      kind: "duplicate_or_conflict",
      status: "open",
      secondaryEntity: "purchase",
      secondaryEntityId: purchaseAltId,
      secondaryShortcode: "PUR-SYN02",
    });

    // 5. All 10 retired kernel tables and Run.commitSeq are dropped
    for (const table of RETIRED_TABLES) {
      const {
        rows: [reg],
      } = await client.query<{ reg: string | null }>(
        `SELECT to_regclass($1) AS reg`,
        [`public."${table}"`],
      );
      expect(reg?.reg, `expected table ${table} to be dropped`).toBeNull();
    }

    const { rows: commitSeqColumns } = await client.query<{
      column_name: string;
    }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'Run' AND column_name = 'commitSeq'`,
    );
    expect(commitSeqColumns).toEqual([]);

    // 6. Verify Email.labelIds column and new indexes exist
    const { rows: labelIdsColumns } = await client.query<{
      column_name: string;
    }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'Email' AND column_name = 'labelIds'`,
    );
    expect(labelIdsColumns).toEqual([{ column_name: "labelIds" }]);

    const { rows: createdIndexes } = await client.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname = ANY($1::text[])
       ORDER BY indexname`,
      [
        [
          "Answer_recordKey_feature_field_idx",
          "Email_pending_relevance_receivedAt_idx",
          "NeedsYouQuestion_dedupeKey_uidx",
          "NeedsYouQuestion_open_cluster_idx",
          "NeedsYouQuestion_open_created_idx",
          "NeedsYouQuestion_open_primary_idx",
          "QualitySnapshot_gap_checks_gin_idx",
          "QualitySnapshot_kind_rulesVersion_entityId_idx",
        ],
      ],
    );
    expect(createdIndexes).toHaveLength(8);
  });
});
