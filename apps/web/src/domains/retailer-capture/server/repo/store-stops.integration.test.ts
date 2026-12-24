import {
  browserCommandObservation,
  browserCommandStatus,
  browserEvidenceRefusal,
} from "@cubby/schemas/browser-repair";
import { entitySchema } from "@cubby/schemas/entity";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run, vendor, vendorAccount } from "~/server/db/schema";

import { mayOpen } from "./repair-admission";
import { memberStartedSince, stoppedAccounts } from "./store-stops";

const ctx = withTestDb();

const { identity } = browserEvidenceRefusal.enum;
const { kind, challenge } = browserCommandObservation.shape;
const asksMember = sql.join(
  challenge.shape.reason.unwrap().options.map((reason) => sql`${reason}`),
  sql`, `,
);

const legacyAtStore = (host: SQL) => sql`EXISTS (
  SELECT 1 FROM unnest(store."browserDomains" ||
    substring(store.website from '^(?:https?://)?(?:www[.])?([^/:?#]+)')) domain
  WHERE lower(${host}) = lower(domain)
    OR right(lower(${host}), length(domain) + 1) = '.' || lower(domain))`;

/** Exact pre-change household-wide `stoppedAccounts` subquery for parity & buffer checks. */
const legacyStoppedAccounts = (forListings = false) => sql`(
  SELECT account.id, account."vendorId", account."ledgerPartyId"
  FROM ${run} asked
  LEFT JOIN ${browserAgentCommand} refused ON refused."runId" = asked.id
    AND refused."errorCode" IN (${asksMember})
    AND (${forListings} OR asked.trigger <> ${runTrigger.enum.scheduled}
      OR asked.input->>'purchaseId' IS NULL
      OR refused.url = asked.input->>'initialUrl')
  JOIN ${vendorAccount} account ON account."ledgerPartyId" = asked."ledgerPartyId"
    AND ${notDeleted("account")}
  JOIN ${vendor} store ON store.id = account."vendorId"
  CROSS JOIN LATERAL (SELECT
    coalesce(refused."completedAt",
      greatest((asked.input->>'challengedAt')::timestamptz,
        (asked.input->>'otherLoginAt')::timestamptz) AT TIME ZONE 'UTC',
      asked."endedAt", asked."updatedAt") AS at,
    coalesce(refused."targetGrantId"::text, asked.input->>'targetGrantId',
      asked.input->>'grantId') AS browser,
    asked.input->>'otherLoginAt' IS NOT NULL
      OR coalesce(asked.input->'result'->>'reason' = ${identity}, false) AS other_login) stop
  WHERE ${notDeleted("asked")}
    AND (account.id = asked."vendorAccountId" OR account.shortcode IN (
        asked.input->'admission'->>'vendorAccount',
        asked.input->'approval'->>'vendorAccount')
      OR ${legacyAtStore(sql`refused."expectedHost"`)} AND (store.id = asked."vendorId"
        OR NOT EXISTS (SELECT 1 FROM ${vendor} store WHERE ${notDeleted("store")}
          AND store.id = asked."vendorId" AND ${legacyAtStore(sql`refused."expectedHost"`)})))
    AND (refused.id IS NOT NULL OR asked.input->>'challengedAt' IS NOT NULL
      OR stop.other_login
      OR asked.input->'result'->>'reason' = ${browserEvidenceRefusal.enum.challenge})
    AND NOT EXISTS (SELECT 1 FROM ${run} found
      WHERE ${notDeleted("found")} AND found."ledgerPartyId" = account."ledgerPartyId"
        AND found.status = ${runStatus.enum.completed} AND found."endedAt" > stop.at
        AND found.input->'approval'->>'vendorAccount' = account.shortcode
        AND (NOT stop.other_login OR found.input->>'grantId' = stop.browser)
        AND found.input->'result'->>'orderFound' = 'true')
    AND NOT EXISTS (SELECT 1 FROM ${browserAgentCommand} page
      JOIN ${run} own ON own.id = page."runId" AND ${notDeleted("own")}
      WHERE NOT stop.other_login
        AND own.trigger = ${runTrigger.enum.manual}
        AND own."vendorId" = account."vendorId"
        AND page."ledgerPartyId" = account."ledgerPartyId"
        AND page."targetGrantId"::text = stop.browser
        AND page.status = ${browserCommandStatus.enum.completed} AND page."completedAt" > stop.at
        AND ${legacyAtStore(sql`substring(page.observation->>'finalUrl' from '^https://([^/:?#]+)')`)}
        AND page.observation->>'kind' IN (${kind.enum.order}, ${kind.enum.order_list})
        AND page.observation->'challenge'->>'detected' = 'false')
    AND NOT (${memberStartedSince(sql`stop.at`, sql`account."ledgerPartyId"`, sql`account."vendorId"`)}
      AND (stop.other_login OR NOT EXISTS (SELECT 1 FROM ${browserCompanionGrant} met
        WHERE met.id::text = stop.browser AND met."revokedAt" IS NULL))))`;

type PlanNode = {
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: PlanNode[];
};

function totalSharedBuffers(node: PlanNode): number {
  return (node["Shared Hit Blocks"] ?? 0) + (node["Shared Read Blocks"] ?? 0);
}

describe("store-stops old-versus-new parity and buffer reduction", () => {
  async function explainBuffers(query: SQL): Promise<number> {
    const q = getDb(ctx.db);
    const { rows } = await q.execute<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
    );
    const plan = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
    if (!plan) throw new Error("Missing EXPLAIN plan");
    return totalSharedBuffers(plan);
  }

  it("matches legacy stoppedAccounts across identity, other-login, listing, revoked-grant, reopen, and shared-domain branches", async () => {
    const q = getDb(ctx.db);
    const baseTime = new Date("2026-08-01T12:00:00Z");
    const t = (minutesOffset: number) =>
      new Date(baseTime.getTime() + minutesOffset * 60_000);

    const memberA = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic member A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const memberB = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic member B",
      kind: "member",
    });

    const createGrant = async (
      ledgerPartyId: typeof memberA.id,
      opts: { revoked?: boolean } = {},
    ) => {
      const [row] = await q
        .insert(browserCompanionGrant)
        .values({
          userId: ctx.actor.userId,
          ledgerPartyId,
          deviceLabel: "Synthetic Chrome",
          revokedAt: opts.revoked ? t(10) : null,
        })
        .returning();
      return row!;
    };

    const grantA1 = await createGrant(memberA.id);
    const grantA2 = await createGrant(memberA.id);
    const grantARevoked = await createGrant(memberA.id, { revoked: true });
    const grantB1 = await createGrant(memberB.id);

    const makeAccount = async (
      name: string,
      ledgerPartyId: typeof memberA.id,
      website: string,
      browserDomains: string[] = [],
    ) => {
      const store = await insert(ctx.db, "vendor", {
        name,
        website,
        browserDomains,
      });
      const account = await insert(ctx.db, "vendorAccount", {
        vendorId: store.id,
        ledgerPartyId,
      });
      return { store, account };
    };

    // 1. Active login_required refused command (stopped for both order & listings)
    const activeCmdStop = await makeAccount(
      "Synthetic Active Stop",
      memberA.id,
      "https://active.example",
    );
    // 2. Listing-only refused command on scheduled repair (stopped only when forListings=true)
    const listingOnlyStop = await makeAccount(
      "Synthetic Listing Stop",
      memberA.id,
      "https://listing.example",
    );
    // 3. Identity / other-login stop on background run (stays stopped even after another browser finds order)
    const otherLoginStopped = await makeAccount(
      "Synthetic Other Login Stopped",
      memberA.id,
      "https://otherlogin-stopped.example",
    );
    // 4. Other-login stop reopened by same-browser completed background Run with orderFound=true
    const otherLoginReopenedRun = await makeAccount(
      "Synthetic Other Login Reopened Run",
      memberA.id,
      "https://otherlogin-reopened.example",
    );
    // 5. Other-login stop reopened by member-started manual purchase_repair Run
    const otherLoginReopenedManual = await makeAccount(
      "Synthetic Other Login Reopened Manual",
      memberA.id,
      "https://otherlogin-manual.example",
    );
    // 6. Challenge stop by revoked grant reopened by member-started manual repair
    const revokedGrantReopened = await makeAccount(
      "Synthetic Revoked Grant Reopened",
      memberA.id,
      "https://revoked-reopened.example",
    );
    // 7. Challenge stop by active grant NOT reopened by member-started repair alone (needs page read or orderFound)
    const activeGrantStaysStopped = await makeAccount(
      "Synthetic Active Grant Stays Stopped",
      memberA.id,
      "https://active-grant.example",
    );
    // 8. Challenge stop reopened by manual completed order page read on same browser & host
    const pageReadReopened = await makeAccount(
      "Synthetic Page Read Reopened",
      memberA.id,
      "https://pageread.example",
    );
    // 9. Shared host: two stores share shared.example; only pine's Run refused, so oak stays open
    const sharedPine = await makeAccount(
      "Synthetic Shared Pine",
      memberA.id,
      "https://shared.example/pine",
    );
    const sharedOak = await makeAccount(
      "Synthetic Shared Oak",
      memberA.id,
      "https://shared.example/oak",
    );
    // 10. Shared host fallback: Run's vendor has no matching domain, so host stop covers matching store
    const unmatchedRunVendor = await insert(ctx.db, "vendor", {
      name: "Synthetic Unmatched Run Vendor",
      website: "https://unrelated.example",
    });
    const hostFallbackStore = await makeAccount(
      "Synthetic Host Fallback",
      memberA.id,
      "https://fallback.example",
    );
    // 11. Other member's stopped account (isolated from memberA)
    const otherMemberStop = await makeAccount(
      "Synthetic Member B Stop",
      memberB.id,
      "https://memberb.example",
    );
    // 12. Clean unstopped account
    const cleanAccount = await makeAccount(
      "Synthetic Clean Store",
      memberA.id,
      "https://clean.example",
    );

    const insertRun = (
      values: Omit<Partial<typeof run.$inferInsert>, "input"> & {
        input?: Record<string, unknown>;
      },
    ) =>
      insert(ctx.db, "run", {
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic member",
        actorEmail: "",
        ledgerPartyId: memberA.id,
        actorLedgerPartyShortcode: memberA.shortcode,
        purpose: "purchase_repair",
        coordinatorModel: "synthetic-model",
        status: "failed",
        trigger: "scheduled",
        ...values,
        input: values.input as (typeof run.$inferInsert)["input"],
      });

    const insertCommand = async (
      values: Omit<
        typeof browserAgentCommand.$inferInsert,
        "userId" | "generation" | "piTaskId" | "kind" | "expiresAt"
      >,
    ) => {
      const [row] = await q
        .insert(browserAgentCommand)
        .values({
          userId: ctx.actor.userId,
          generation: "gen-1",
          piTaskId: `task-${crypto.randomUUID().slice(0, 8)}`,
          kind: "read",
          expiresAt: t(600),
          ...values,
        })
        .returning();
      return row!;
    };

    // Case 1: Active command stop
    const run1 = await insertRun({
      vendorId: activeCmdStop.store.id,
      vendorAccountId: activeCmdStop.account.id,
      input: {
        purchaseId: crypto.randomUUID(),
        initialUrl: "https://active.example/orders/1",
        targetGrantId: grantA1.id,
      },
    });
    await insertCommand({
      runId: run1.id,
      ledgerPartyId: memberA.id,
      targetGrantId: grantA1.id,
      url: "https://active.example/orders/1",
      expectedHost: "active.example",
      status: "failed",
      errorCode: "login_required",
      completedAt: t(0),
    });

    // Case 2: Listing-only command stop (refused.url !== initialUrl on scheduled purchase repair)
    const run2 = await insertRun({
      vendorId: listingOnlyStop.store.id,
      vendorAccountId: listingOnlyStop.account.id,
      input: {
        purchaseId: crypto.randomUUID(),
        initialUrl: "https://listing.example/orders/2",
        targetGrantId: grantA1.id,
      },
    });
    await insertCommand({
      runId: run2.id,
      ledgerPartyId: memberA.id,
      targetGrantId: grantA1.id,
      url: "https://listing.example/products/sku-9",
      expectedHost: "listing.example",
      status: "failed",
      errorCode: "captcha",
      completedAt: t(0),
    });

    // Case 3: Other-login stop on background run + orderFound on DIFFERENT browser (must stay stopped)
    await insertRun({
      purpose: "background",
      status: "paused_offline",
      endedAt: t(0),
      input: {
        kind: "browser_evidence",
        grantId: grantA1.id,
        approval: { vendorAccount: otherLoginStopped.account.shortcode },
        otherLoginAt: t(0).toISOString(),
        result: null,
      },
    });
    await insertRun({
      purpose: "background",
      status: "completed",
      endedAt: t(20),
      input: {
        kind: "browser_evidence",
        grantId: grantA2.id, // different browser!
        approval: { vendorAccount: otherLoginStopped.account.shortcode },
        result: { kind: "missing_order", orderFound: true, pagesRead: 1 },
      },
    });

    // Case 4: Other-login stop reopened by SAME browser orderFound
    await insertRun({
      purpose: "background",
      status: "failed",
      endedAt: t(0),
      input: {
        kind: "browser_evidence",
        grantId: grantA1.id,
        approval: { vendorAccount: otherLoginReopenedRun.account.shortcode },
        result: { kind: "refused", reason: "identity" },
      },
    });
    await insertRun({
      purpose: "background",
      status: "completed",
      endedAt: t(30),
      input: {
        kind: "browser_evidence",
        grantId: grantA1.id,
        approval: { vendorAccount: otherLoginReopenedRun.account.shortcode },
        result: { kind: "missing_order", orderFound: true, pagesRead: 1 },
      },
    });

    // Case 5: Other-login stop reopened by manual repair Run at store
    await insertRun({
      purpose: "background",
      status: "failed",
      endedAt: t(0),
      input: {
        kind: "browser_evidence",
        grantId: grantA1.id,
        approval: { vendorAccount: otherLoginReopenedManual.account.shortcode },
        otherLoginAt: t(0).toISOString(),
        result: { kind: "refused", reason: "identity" },
      },
    });
    const manual5 = await insertRun({
      purpose: "purchase_repair",
      trigger: "manual",
      status: "completed",
      vendorId: otherLoginReopenedManual.store.id,
      input: { purchaseId: crypto.randomUUID() },
    });
    await q
      .update(run)
      .set({ createdAt: t(30) })
      .where(eq(run.id, manual5.id));

    // Case 6: Challenge stop by revoked grant reopened by member-started manual repair
    await insertRun({
      purpose: "background",
      status: "failed",
      endedAt: t(0),
      input: {
        kind: "browser_evidence",
        grantId: grantARevoked.id,
        approval: { vendorAccount: revokedGrantReopened.account.shortcode },
        challengedAt: t(0).toISOString(),
        result: { kind: "refused", reason: "challenge" },
      },
    });
    const manual6 = await insertRun({
      purpose: "purchase_repair",
      trigger: "manual",
      status: "completed",
      vendorId: revokedGrantReopened.store.id,
      input: { purchaseId: crypto.randomUUID() },
    });
    await q
      .update(run)
      .set({ createdAt: t(30) })
      .where(eq(run.id, manual6.id));

    // Case 7: Challenge stop by active grant + member-started repair (still stopped because grant is not revoked)
    await insertRun({
      purpose: "background",
      status: "failed",
      endedAt: t(0),
      input: {
        kind: "browser_evidence",
        grantId: grantA1.id,
        approval: { vendorAccount: activeGrantStaysStopped.account.shortcode },
        challengedAt: t(0).toISOString(),
        result: { kind: "refused", reason: "challenge" },
      },
    });
    const manual7 = await insertRun({
      purpose: "purchase_repair",
      trigger: "manual",
      status: "completed",
      vendorId: activeGrantStaysStopped.store.id,
      input: { purchaseId: crypto.randomUUID() },
    });
    await q
      .update(run)
      .set({ createdAt: t(30) })
      .where(eq(run.id, manual7.id));

    // Case 8: Challenge stop reopened by manual completed order page read on same browser & store host
    await insertRun({
      purpose: "background",
      status: "failed",
      endedAt: t(0),
      input: {
        kind: "browser_evidence",
        grantId: grantA1.id,
        approval: { vendorAccount: pageReadReopened.account.shortcode },
        result: { kind: "refused", reason: "challenge" },
      },
    });
    const manual8 = await insertRun({
      purpose: "purchase_repair",
      trigger: "manual",
      status: "completed",
      vendorId: pageReadReopened.store.id,
      input: { purchaseId: crypto.randomUUID() },
    });
    await insertCommand({
      runId: manual8.id,
      ledgerPartyId: memberA.id,
      targetGrantId: grantA1.id,
      url: "https://pageread.example/orders/8",
      expectedHost: "pageread.example",
      status: "completed",
      completedAt: t(25),
      observation: {
        url: "https://pageread.example/orders/8",
        finalUrl: "https://pageread.example/orders/8",
        origin: "https://pageread.example",
        title: "Order 8",
        kind: "order",
        headings: [],
        text: "Order 8",
        tables: [],
        identifiers: {},
        links: [],
        images: [],
        challenge: { detected: false },
        truncated: false,
        observedAt: t(25).toISOString(),
      },
    });

    // Case 9: Shared host — only pine stopped, oak stays open
    const run9 = await insertRun({
      vendorId: sharedPine.store.id,
      trigger: "manual",
      input: { targetGrantId: grantA1.id },
    });
    await insertCommand({
      runId: run9.id,
      ledgerPartyId: memberA.id,
      targetGrantId: grantA1.id,
      url: "https://shared.example/pine/orders",
      expectedHost: "shared.example",
      status: "failed",
      errorCode: "login_required",
      completedAt: t(0),
    });

    // Case 10: Host fallback when Run's vendor does not cover expectedHost
    const run10 = await insertRun({
      vendorId: unmatchedRunVendor.id,
      trigger: "manual",
      input: { targetGrantId: grantA1.id },
    });
    await insertCommand({
      runId: run10.id,
      ledgerPartyId: memberA.id,
      targetGrantId: grantA1.id,
      url: "https://fallback.example/orders",
      expectedHost: "fallback.example",
      status: "failed",
      errorCode: "login_required",
      completedAt: t(0),
    });

    // Case 11: Member B stop
    const run11 = await insertRun({
      ledgerPartyId: memberB.id,
      actorLedgerPartyShortcode: memberB.shortcode,
      vendorId: otherMemberStop.store.id,
      vendorAccountId: otherMemberStop.account.id,
      input: { targetGrantId: grantB1.id },
    });
    await insertCommand({
      runId: run11.id,
      ledgerPartyId: memberB.id,
      targetGrantId: grantB1.id,
      url: "https://memberb.example/orders",
      expectedHost: "memberb.example",
      status: "failed",
      errorCode: "login_required",
      completedAt: t(0),
    });

    const allCases = [
      {
        label: "activeCmdStop",
        ...activeCmdStop,
        member: memberA,
        grant: grantA1,
      },
      {
        label: "listingOnlyStop",
        ...listingOnlyStop,
        member: memberA,
        grant: grantA1,
      },
      {
        label: "otherLoginStopped",
        ...otherLoginStopped,
        member: memberA,
        grant: grantA1,
      },
      {
        label: "otherLoginReopenedRun",
        ...otherLoginReopenedRun,
        member: memberA,
        grant: grantA1,
      },
      {
        label: "otherLoginReopenedManual",
        ...otherLoginReopenedManual,
        member: memberA,
        grant: grantA1,
      },
      {
        label: "revokedGrantReopened",
        ...revokedGrantReopened,
        member: memberA,
        grant: grantA1,
      },
      {
        label: "activeGrantStaysStopped",
        ...activeGrantStaysStopped,
        member: memberA,
        grant: grantA1,
      },
      {
        label: "pageReadReopened",
        ...pageReadReopened,
        member: memberA,
        grant: grantA1,
      },
      { label: "sharedPine", ...sharedPine, member: memberA, grant: grantA1 },
      { label: "sharedOak", ...sharedOak, member: memberA, grant: grantA1 },
      {
        label: "hostFallbackStore",
        ...hostFallbackStore,
        member: memberA,
        grant: grantA1,
      },
      {
        label: "otherMemberStop",
        ...otherMemberStop,
        member: memberB,
        grant: grantB1,
      },
      {
        label: "cleanAccount",
        ...cleanAccount,
        member: memberA,
        grant: grantA1,
      },
    ];

    // 1) Unscoped household set parity for both forListings=false and forListings=true
    for (const forListings of [false, true]) {
      const [oldRows, newRows] = await Promise.all([
        q.execute<{ id: string }>(
          sql`SELECT DISTINCT id FROM ${legacyStoppedAccounts(forListings)} s ORDER BY id`,
        ),
        q.execute<{ id: string }>(
          sql`SELECT DISTINCT id FROM ${stoppedAccounts(forListings)} s ORDER BY id`,
        ),
      ]);
      expect(newRows.rows.map((r) => r.id)).toEqual(
        oldRows.rows.map((r) => r.id),
      );

      // Verify expected exact set of stopped accounts
      const expectedStopped = [
        activeCmdStop.account.id,
        ...(forListings ? [listingOnlyStop.account.id] : []),
        otherLoginStopped.account.id,
        activeGrantStaysStopped.account.id,
        sharedPine.account.id,
        hostFallbackStore.account.id,
        otherMemberStop.account.id,
      ].sort();
      expect(newRows.rows.map((r) => r.id)).toEqual(expectedStopped);

      // 2) Per-account scoped parity (both accountId-only and full scope + mayOpen)
      for (const item of allCases) {
        const oldCount = await q.$count(
          vendorAccount,
          and(
            eq(vendorAccount.id, item.account.id),
            eq(vendorAccount.ledgerPartyId, item.member.id),
            notDeleted(vendorAccount),
            sql`NOT EXISTS (SELECT 1 FROM ${legacyStoppedAccounts(forListings)} stopped WHERE stopped.id = ${item.account.id})`,
          ),
        );
        const newAccountOnlyCount = await q.$count(
          vendorAccount,
          and(
            eq(vendorAccount.id, item.account.id),
            eq(vendorAccount.ledgerPartyId, item.member.id),
            notDeleted(vendorAccount),
            sql`NOT EXISTS (SELECT 1 FROM ${stoppedAccounts(forListings, { accountId: item.account.id })} stopped)`,
          ),
        );
        const newMayOpen = await mayOpen(
          ctx.db,
          {
            grantId: item.grant.id,
            member: {
              userId: ctx.actor.userId,
              ledgerPartyId: item.member.id,
            },
          },
          {
            vendorAccountId: item.account.id,
            vendorId: item.store.id,
          },
          forListings,
        );
        expect(
          newAccountOnlyCount,
          `${item.label} (forListings=${forListings})`,
        ).toBe(oldCount);
        expect(
          newMayOpen,
          `mayOpen ${item.label} (forListings=${forListings})`,
        ).toBe(oldCount);
      }
    }
  });

  it("cuts shared buffers by >10x for single-account mayOpen polling on a populated Run table", async () => {
    const q = getDb(ctx.db);
    const memberA = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic poll member A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const memberB = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic poll member B",
      kind: "member",
    });
    const storeA = await insert(ctx.db, "vendor", {
      name: "Synthetic poll store A",
      website: "https://poll-a.example",
    });
    const accountA = await insert(ctx.db, "vendorAccount", {
      vendorId: storeA.id,
      ledgerPartyId: memberA.id,
    });
    const [grantA] = await q
      .insert(browserCompanionGrant)
      .values({
        userId: ctx.actor.userId,
        ledgerPartyId: memberA.id,
        deviceLabel: "Synthetic Chrome",
      })
      .returning();

    // Populate realistic household Run noise across non-browser purposes (mail_import,
    // mail_discovery, ai_suggest) with uncompressible JSONB input payloads so each row
    // approximates real Run row density (several hundred bytes–KB after TOAST compression).
    await q.execute(sql`
      WITH series AS (
        SELECT g, gen_random_uuid() AS id,
          'RUN-SYN' || lpad(g::text, 4, '0') AS shortcode
        FROM generate_series(1, 2000) g
      ),
      ins_entity AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT id, ${entitySchema.enum.run}, shortcode FROM series
      )
      INSERT INTO "Run" (
        id, shortcode, "actorUserId", "actorName", "actorEmail",
        "ledgerPartyId", "actorLedgerPartyShortcode",
        purpose, status, trigger, "coordinatorModel", input, "endedAt"
      )
      SELECT
        id,
        shortcode,
        ${ctx.actor.userId},
        'Synthetic member',
        '',
        CASE WHEN g % 2 = 0 THEN ${memberA.id}::uuid ELSE ${memberB.id}::uuid END,
        CASE WHEN g % 2 = 0 THEN ${memberA.shortcode} ELSE ${memberB.shortcode} END,
        CASE g % 3
          WHEN 0 THEN ${runPurpose.enum.mail_import}
          WHEN 1 THEN ${runPurpose.enum.mail_discovery}
          ELSE ${runPurpose.enum.ai_suggest}
        END,
        ${runStatus.enum.completed},
        ${runTrigger.enum.scheduled},
        'synthetic-model',
        jsonb_build_object(
          'batch', g,
          'sources', (
            SELECT jsonb_agg(md5(g::text || ':' || i::text))
            FROM generate_series(1, 40) i
          )
        ),
        now() - (g || ' minutes')::interval
      FROM series
    `);

    // Add a handful of background and purchase_repair runs + browser commands
    const repairRun = await insert(ctx.db, "run", {
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic member",
      actorEmail: "",
      ledgerPartyId: memberA.id,
      actorLedgerPartyShortcode: memberA.shortcode,
      vendorId: storeA.id,
      vendorAccountId: accountA.id,
      purpose: "purchase_repair",
      coordinatorModel: "synthetic-model",
      status: "completed",
      trigger: "manual",
      input: {
        targetGrantId: grantA!.id,
      } as unknown as (typeof run.$inferInsert)["input"],
    });
    await q.insert(browserAgentCommand).values({
      runId: repairRun.id,
      ledgerPartyId: memberA.id,
      userId: ctx.actor.userId,
      generation: "gen-1",
      piTaskId: "task-ok",
      kind: "read",
      url: "https://poll-a.example/orders/1",
      expectedHost: "poll-a.example",
      status: "completed",
      targetGrantId: grantA!.id,
      expiresAt: new Date(Date.now() + 60_000),
      completedAt: new Date(),
    });

    await q.execute(
      sql`ANALYZE "Run", "BrowserAgentCommand", "VendorAccount", "Vendor", "BrowserCompanionGrant"`,
    );

    const legacyQuery = sql`
      SELECT count(*)
      FROM ${vendorAccount}
      WHERE ${vendorAccount.id} = ${accountA.id}
        AND ${vendorAccount.ledgerPartyId} = ${memberA.id}
        AND ${notDeleted(vendorAccount)}
        AND EXISTS (SELECT 1 FROM ${browserCompanionGrant}
          WHERE ${browserCompanionGrant.id} = ${grantA!.id}
            AND ${browserCompanionGrant.revokedAt} IS NULL)
        AND NOT EXISTS (SELECT 1 FROM ${legacyStoppedAccounts(false)} stopped
          WHERE stopped.id = ${accountA.id})
    `;

    const scopedQuery = sql`
      SELECT count(*)
      FROM ${vendorAccount}
      WHERE ${vendorAccount.id} = ${accountA.id}
        AND ${vendorAccount.ledgerPartyId} = ${memberA.id}
        AND ${notDeleted(vendorAccount)}
        AND EXISTS (SELECT 1 FROM ${browserCompanionGrant}
          WHERE ${browserCompanionGrant.id} = ${grantA!.id}
            AND ${browserCompanionGrant.revokedAt} IS NULL)
        AND NOT EXISTS (SELECT 1 FROM ${stoppedAccounts(false, {
          accountId: accountA.id,
          ledgerPartyId: memberA.id,
          vendorId: storeA.id,
        })} stopped)
    `;

    const [legacyBuffers, scopedBuffers] = await Promise.all([
      explainBuffers(legacyQuery),
      explainBuffers(scopedQuery),
    ]);

    expect(legacyBuffers).toBeGreaterThan(0);
    expect(scopedBuffers).toBeGreaterThan(0);
    expect(legacyBuffers / scopedBuffers).toBeGreaterThanOrEqual(10);
  });
});
