import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { emailLinkDecisionsSql } from "~/server/domains/email/repo/email-decision-sql";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("carries event link decisions and unfinished connection work through the owner migration", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261202172541_consolidate_coordinator_run_pass",
    });
    await client.query(`
      INSERT INTO "Entity" (id,kind,shortcode)
      VALUES (gen_random_uuid(),'ledgerParty','LPY-ELNK'), (gen_random_uuid(),'vendor','VEN-ELNK');
      INSERT INTO "LedgerParty" (id,shortcode,name,kind)
      SELECT id,shortcode,'Synthetic member','member' FROM "Entity" WHERE shortcode='LPY-ELNK';
      INSERT INTO "Vendor" (id,shortcode,name)
      SELECT id,shortcode,'Synthetic vendor' FROM "Entity" WHERE shortcode='VEN-ELNK';
      INSERT INTO "Entity" (id,kind,shortcode)
      SELECT gen_random_uuid(),kind,prefix||'-'||fixture.tag
      FROM (VALUES ('ACPT'),('DIST'),('RELS'),('DSMS'),('HOLD'),('WAIT'),('LATE')) fixture(tag)
      CROSS JOIN (VALUES ('email','EML'),('purchase','PUR')) kinds(kind,prefix);
      INSERT INTO "Purchase" (id,shortcode,"vendorId","orderId")
      SELECT e.id,e.shortcode,v.id,e.shortcode FROM "Entity" e CROSS JOIN "Vendor" v
      WHERE e.kind='purchase' AND v.shortcode='VEN-ELNK';
      INSERT INTO "OrderMail" ("ledgerPartyId","vendorId","rawChecksum")
      SELECT party.id,p."vendorId",p.shortcode FROM "Purchase" p CROSS JOIN "LedgerParty" party
      WHERE party.shortcode='LPY-ELNK';
      INSERT INTO "OrderMailEvent" ("orderMailId",event,"orderId","sourceKey")
      SELECT original.id,'confirmation',original."rawChecksum",original."rawChecksum" FROM "OrderMail" original;
      INSERT INTO "Email" (id,shortcode,"ledgerPartyId","mailboxId","messageId",checksum,status,"orderMailId")
      SELECT e.id,e.shortcode,original."ledgerPartyId",'synthetic',e.shortcode,original."rawChecksum",'unsettled',original.id
      FROM "Entity" e JOIN "OrderMail" original ON substr(original."rawChecksum",5)=substr(e.shortcode,5) WHERE e.kind='email';

      INSERT INTO "user" (id,name,email) VALUES ('synthetic-operator','Synthetic operator','operator@example.test');
      INSERT INTO "Entity" (id,kind,shortcode) VALUES (gen_random_uuid(),'run','RUN-ELNK');
      INSERT INTO "Run" (id,shortcode,"actorName",trigger,"actorUserId","actorEmail",purpose,status,"ledgerPartyId","actorLedgerPartyShortcode")
      SELECT e.id,e.shortcode,'Synthetic operator','manual','synthetic-operator','operator@example.test','mail_import','running',party.id,party.shortcode
      FROM "Entity" e CROSS JOIN "LedgerParty" party WHERE e.shortcode='RUN-ELNK' AND party.shortcode='LPY-ELNK';
      INSERT INTO "RunOperation" ("runId","operationId",kind,"inputFingerprint",state,result,"completedAt")
      SELECT run.id,e.shortcode||'/'||receipt.question,'target_outcome','synthetic','completed',
        jsonb_build_object('target',jsonb_build_object('entityId',e.id),
          'mailOutcome',jsonb_build_object('checksum',e.checksum,'judgment',jsonb_build_object('question',receipt.question))),
        receipt.at::timestamp
      FROM "Run" run CROSS JOIN "Email" e
      JOIN (VALUES ('EML-WAIT','purchase_link','2026-09-01'), ('EML-LATE','purchase_link','2026-09-01'),
        ('EML-LATE','purchaser','2026-09-02')) receipt(code,question,at) ON receipt.code=e.shortcode
      WHERE run.shortcode='RUN-ELNK';

      INSERT INTO "Decision" (channel,subject,slot,field,kind,value,"actorKind","actorId")
      SELECT 'assignment','email:'||e.id,'link:'||p.id,'link:'||p.id,'set',
        jsonb_build_object('decision',CASE WHEN e.shortcode='EML-ACPT' THEN 'linked' ELSE 'distinct' END,
          'eventId',event.id,'originalId',e."orderMailId",'evidenceChecksum',e.checksum), 'member','synthetic'
      FROM "Email" e JOIN "OrderMailEvent" event ON event."orderMailId"=e."orderMailId"
      JOIN "Purchase" p ON p.shortcode=e.checksum WHERE e.shortcode IN ('EML-ACPT','EML-DIST');
      INSERT INTO "Decision" (channel,subject,slot,field,kind,value,"actorKind","actorId")
      SELECT 'assignment','email:'||e.id,'purchaseId','purchaseId','set',to_jsonb(p.id),'member','synthetic'
      FROM "Email" e JOIN "Purchase" p ON p.shortcode=e.checksum WHERE e.shortcode='EML-ACPT';
      INSERT INTO "ConnectionCandidateEvidence" ("scopeKey",fingerprint,"sourceEntity","sourceId","targetEntity","targetId",candidate,basis,"createdAt")
      SELECT 'email-purchase:'||e.id||':'||p.id,e.shortcode,'email',e.id,'purchase',p.id,
        '{"relation":"email-purchase"}',jsonb_build_object('dependencies',jsonb_build_object(
          'eventId',event.id,'originalId',e."orderMailId",'expectedChecksum',e.checksum)),'2026-09-01'
      FROM "Email" e JOIN "OrderMailEvent" event ON event."orderMailId"=e."orderMailId"
      JOIN "Purchase" p ON p.shortcode=e.checksum WHERE e.shortcode IN ('EML-RELS','EML-DSMS','EML-HOLD');

      INSERT INTO "Decision" (channel,subject,slot,field,kind,value,"actorKind","actorId",at)
      SELECT 'assignment','connection/'||"scopeKey",'link','link','set','false','member','synthetic','2026-09-02'
      FROM "ConnectionCandidateEvidence" WHERE fingerprint IN ('EML-RELS','EML-DSMS');
      INSERT INTO "Decision" (channel,subject,slot,field,kind,"actorKind","actorId",at)
      SELECT 'assignment','connection/'||"scopeKey",'link','link','release','member','synthetic','2026-09-03'
      FROM "ConnectionCandidateEvidence" WHERE fingerprint='EML-RELS';
      INSERT INTO "ScopeState" ("scopeKind","scopeKey",version,rules,stage,gaps)
      SELECT 'connections',"scopeKey",0,'','needs_you','[{"holdKind":"identity_ambiguity"}]'
      FROM "ConnectionCandidateEvidence" WHERE fingerprint='EML-HOLD';
      INSERT INTO "ScopeState" ("scopeKind","scopeKey",version,rules,stage,gaps)
      VALUES ('connections','synthetic-orphan',0,'','needs_you','[{"holdKind":"identity_ambiguity"}]');
    `);

    await expect(migrateDatabase(db)).rejects.toMatchObject({
      cause: {
        message: "An Email connection hold has no live Email successor",
      },
    });
    expect(
      (
        await client.query(
          `SELECT to_regclass('public."ConnectionCandidateEvidence"') IS NOT NULL AS retained`,
        )
      ).rows,
    ).toEqual([{ retained: true }]);
    await client.query(
      `DELETE FROM "ScopeState" WHERE "scopeKey"='synthetic-orphan'`,
    );
    await migrateDatabase(db);
    await migrateDatabase(db);

    expect(
      await db.execute(
        sql`
        SELECT e.shortcode, effect.decision, effect.active, effect."eventId"=event.id AS same_event
        FROM ${emailLinkDecisionsSql} effect JOIN "Email" e ON e.id=effect."emailId"
        JOIN "OrderMailEvent" event ON event."orderMailId"=e."orderMailId" ORDER BY e.shortcode
      `,
        "objects",
      ),
    ).toEqual([
      {
        shortcode: "EML-ACPT",
        decision: "linked",
        active: true,
        same_event: true,
      },
      {
        shortcode: "EML-DIST",
        decision: "distinct",
        active: true,
        same_event: true,
      },
      {
        shortcode: "EML-DSMS",
        decision: "dismissed",
        active: true,
        same_event: true,
      },
    ]);
    expect(
      (
        await client.query(`
        SELECT d.kind, d.value->>'active' AS active FROM "Decision" d
        JOIN "Email" e ON d.subject='email:'||e.id WHERE e.shortcode='EML-RELS'
        AND d.field LIKE 'link-receipt:%' ORDER BY d.at
      `)
      ).rows,
    ).toEqual([
      { kind: "set", active: "false" },
      { kind: "none", active: "false" },
    ]);
    expect(
      (
        await client.query(`
        SELECT e.shortcode,s.gaps, d."availableAt">now() AS fenced FROM "ScopeState" s
        JOIN "Email" e ON e.id::text=s."scopeKey" JOIN "ScopeDirty" d USING ("scopeKind","scopeKey")
        WHERE s."scopeKind"='emailState' ORDER BY e.shortcode
      `)
      ).rows,
    ).toMatchObject([
      {
        shortcode: "EML-HOLD",
        fenced: true,
        gaps: [{ workClass: "agent_work" }],
      },
      {
        shortcode: "EML-WAIT",
        fenced: true,
        gaps: [{ workClass: "agent_work" }],
      },
    ]);
  });
});
