import type { ActorContext } from "@cubby/schemas/context";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { mailboxDiscoveryInput } from "@cubby/schemas/mailbox-research";
import { testUserId } from "@cubby/schemas/testing";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { shipmentOperatorReport } from "~/domains/shipment/server/repo/report-shipment-operator";
import {
  readKernelDiagnostics,
  readKernelHealth,
  readProjectionFreshness,
  summarizeDerivedRecompute,
} from "~/domains/work/server/repo/kernel-diagnostics";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import { requestDerivedRefresh } from "~/server/generic/derived/repo/write-capture";

describe("Operator diagnostics & shipment identity proof (Wave 3)", () => {
  const ctx = withTestDb();

  it("scopes private Runs without per-purpose disclosure, preserves raw failure text for the owner, maps paused_auth honestly, and gates quiet-hours projection freshness", async () => {
    const db = getDb(ctx.db);
    const otherUserId = testUserId("synthetic-op3-member-b");
    await db.insert(user).values({
      id: otherUserId,
      name: "Synthetic Member B",
      email: "synthetic-op3-member-b@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const memberA = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Member B",
      kind: "member",
      userId: otherUserId,
    });

    const rawSqlError =
      'Import step failed: Failed query: select * from "SyntheticRow" where id = $1 params: synth-123\nCaused by: error: statement timeout (57014)';
    const sqlDumpRun = await insertWithShortcode(ctx.db, "run", {
      status: "failed",
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      trigger: "manual",
      ledgerPartyId: memberA.id,
      actorUserId: ctx.actor.userId,
      actorEmail: "synthetic-op3-member-a@example.test",
      actorName: "Synthetic Member A",
      actorLedgerPartyShortcode: memberA.shortcode,
      actorLedgerPartyName: "Synthetic Member A",
      actorLedgerPartyKind: "member",
      failureCode: "agent_transient",
      dispatchError: rawSqlError,
    });

    const rawAuthError = "Upstream session expired: HTTP 401 reauth required";
    const authPausedRun = await insertWithShortcode(ctx.db, "run", {
      status: "paused_auth",
      purpose: "account_sync",
      trigger: "manual",
      ledgerPartyId: memberA.id,
      actorUserId: ctx.actor.userId,
      actorEmail: "synthetic-op3-member-a@example.test",
      actorName: "Synthetic Member A",
      actorLedgerPartyShortcode: memberA.shortcode,
      actorLedgerPartyName: "Synthetic Member A",
      actorLedgerPartyKind: "member",
      dispatchError: rawAuthError,
    });

    await requestDerivedRefresh(ctx.db, {
      table: "Purchase",
      ids: [memberA.id],
    });

    const actorB: ActorContext = {
      ...ctx.actor,
      userId: otherUserId,
    };

    const dayTime = new Date("2026-12-17T20:00:00.000Z"); // 12:00 PT
    const quietTime = new Date("2026-12-17T10:00:00.000Z"); // 02:00 PT

    const [diagA, diagB, healthDay, healthQuiet, freshnessDay, freshnessQuiet] =
      await Promise.all([
        readKernelDiagnostics(ctx.db, ctx.actor),
        readKernelDiagnostics(ctx.db, actorB),
        readKernelHealth(ctx.db, dayTime),
        readKernelHealth(ctx.db, quietTime),
        readProjectionFreshness(ctx.db, dayTime),
        readProjectionFreshness(ctx.db, quietTime),
      ]);

    expect(healthDay.quietHoursActive).toBe(false);
    expect(healthDay.quietHoursUntil).toBeNull();
    expect(healthDay.activeCount).toBe(0);
    expect(healthQuiet.quietHoursActive).toBe(true);
    expect(healthQuiet.quietHoursUntil).not.toBeNull();

    // Quiet-hours server gate skips Neon completely.
    expect(freshnessQuiet.skippedQuietHours).toBe(true);
    expect(freshnessQuiet.recompute).toBeNull();
    expect(freshnessQuiet.quietHoursUntil).not.toBeNull();

    // Daytime projection freshness reads derived backlog without fabricating sweep delays when CronGate is absent,
    // and surfaces unavailable drain failure telemetry instead of claiming Caught up.
    expect(freshnessDay.skippedQuietHours).toBe(false);
    expect(freshnessDay.recompute?.available).toBe(true);
    expect(freshnessDay.recompute?.pendingWrites).toBeGreaterThanOrEqual(1);
    expect(freshnessDay.recompute?.sweepsKnown).toBe(false);
    expect(freshnessDay.recompute?.waitingSweeps).toBe(0);
    expect(freshnessDay.recompute?.health).toBe("warning");
    expect(freshnessDay.recompute?.summary).toContain(
      "Drain failure telemetry unavailable",
    );

    // Member A sees their own failed & auth-paused Runs with truthful reasons and verbatim raw errors.
    expect(diagA.otherMemberStuckWork).toBe(false);
    expect(diagA.groups.find((g) => g.kind === "mail_import")?.reason).toBe(
      "run_failed",
    );
    expect(diagA.groups.find((g) => g.kind === "account_sync")?.reason).toBe(
      "auth_required",
    );

    const sqlFailure = diagA.failures.find(
      (f) => f.record?.id === sqlDumpRun.shortcode,
    );
    expect(sqlFailure?.failureClass).toBe("agent_transient");
    expect(sqlFailure?.error).toBe(rawSqlError);

    const authFailure = diagA.failures.find(
      (f) => f.record?.id === authPausedRun.shortcode,
    );
    expect(authFailure?.reason).toBe("auth_required");
    expect(authFailure?.failureClass).toBe("auth_required");
    expect(authFailure?.error).toBe(rawAuthError);

    // Household status does NOT disclose private auth_required / unknown_outcome reasons.
    expect(
      healthDay.stuckGroups.every((g) => g.reason !== "auth_required"),
    ).toBe(true);

    // Member B sees ZERO per-purpose groups or failure details for Member A's private Runs,
    // only the coarse privacy-preserving boolean.
    expect(diagB.groups).toEqual([]);
    expect(diagB.failures).toEqual([]);
    expect(diagB.otherMemberStuckWork).toBe(true);
    expect(JSON.stringify(diagB)).not.toContain(sqlDumpRun.shortcode);
    expect(JSON.stringify(diagB)).not.toContain(authPausedRun.shortcode);
    expect(JSON.stringify(diagB)).not.toContain("mail_import");
    expect(JSON.stringify(diagB)).not.toContain("account_sync");
  });

  it("proves shipment Identity proof across canonical window, 60d boundary, normalized duplicates, superseded observations, empty dates, and index drift", async () => {
    const db = getDb(ctx.db);

    // 1. Happy path with normalized duplicate ref, exact 60-day boundary, and a superseded observation.
    const boundary = await recordShipmentEvidence(
      ctx.db,
      {
        purchaseId: null,
        source: {
          kind: "tracking_page",
          url: "https://tracking.example.test/proof-boundary",
          externalKey: "proof-ext-boundary",
          capturedAt: "2026-06-05T12:00:00.000Z",
          content: "Synthetic 60d boundary tracking snapshot",
        },
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "pkg-proof-60d",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Co",
            trackingNumber: "SYNTH PROOF 9001",
            extraTrackingNumbers: [
              {
                trackingNumber: "synth  proof 9001",
                carrierId: null,
                carrierName: null,
              },
            ],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "ev-1",
                kind: "carrier_possession",
                timeBasis: "stated_event",
                time: { kind: "date", value: "2026-04-01" },
                rawStatus: "Accepted",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Co",
                trackingNumber: "SYNTH PROOF 9001",
              },
              {
                sourceEventKey: "ev-mid",
                kind: "in_transit",
                timeBasis: "stated_event",
                time: { kind: "date", value: "2026-04-15" },
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Co",
                trackingNumber: "SYNTH PROOF 9001",
              },
              {
                sourceEventKey: "ev-2",
                kind: "delivered",
                timeBasis: "stated_event",
                time: { kind: "date", value: "2026-05-31" }, // exactly 60 days after 2026-04-01
                rawStatus: "Delivered",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Co",
                trackingNumber: "SYNTH PROOF 9001",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const shipmentCode = boundary.shipmentIds[0]!;

    // Mark the middle observation superseded by the delivered observation so
    // the 60-day boundary endpoints stay active while verifying active/superseded counts.
    await db.execute(sql`
      WITH target AS (
        SELECT id FROM "Shipment" WHERE shortcode = ${shipmentCode}
      )
      UPDATE "ShipmentObservation" o
      SET "supersededById" = (
        SELECT d.id FROM "ShipmentObservation" d
        JOIN target t ON t.id = d."shipmentId"
        WHERE d."sourceEventKey" = 'ev-2'
        LIMIT 1
      )
      WHERE o."shipmentId" = (SELECT id FROM target)
        AND o."sourceEventKey" = 'ev-mid'
    `);

    const statsFigures = async (code: string) => {
      const report = await shipmentOperatorReport(ctx.db, code, {
        connectedParcelMembers: async () => new Set(),
      });
      const block = report.blocks.find(
        (item) => item.kind === "stats" && item.title === "Identity proof",
      );
      if (!block || block.kind !== "stats") {
        throw new Error("Expected Identity proof stats block");
      }
      return new Map(block.figures.map((fig) => [fig.label, fig]));
    };

    const boundaryFigures = await statsFigures(shipmentCode);
    expect(boundaryFigures.get("Canonical window")?.text).toBe(
      "2026-04-01 → 2026-05-31",
    );
    expect(boundaryFigures.get("Window span")?.text).toBe("60d / 60d limit");
    expect(boundaryFigures.get("Window span")?.tone).toBeUndefined();
    expect(boundaryFigures.get("Indexed keys")?.text).toBe(
      "1 indexed · 1 normalized (1 raw)",
    );
    expect(boundaryFigures.get("Indexed keys")?.tone).toBeUndefined();
    expect(boundaryFigures.get("Observations")?.text).toBe(
      "2 active · 1 superseded",
    );

    // 1b. Legacy duplicate raw tracking number in extraTrackingNumbers still collapses to 1 normalized key with zero drift.
    await db.execute(sql`
      UPDATE "Shipment"
      SET "extraTrackingNumbers" = '[{"trackingNumber":"synth  proof 9001"}]'::jsonb
      WHERE shortcode = ${shipmentCode}
    `);
    const dedupFigures = await statsFigures(shipmentCode);
    expect(dedupFigures.get("Indexed keys")?.text).toBe(
      "1 indexed · 1 normalized (2 raw)",
    );
    expect(dedupFigures.get("Indexed keys")?.tone).toBeUndefined();

    // 2. Simulate partial/stale index drift (missing expected key) and verify warning surfaces.
    await db.execute(sql`
      DELETE FROM "ShipmentTrackingKey"
      WHERE "shipmentId" = (SELECT id FROM "Shipment" WHERE shortcode = ${shipmentCode})
    `);
    const driftFigures = await statsFigures(shipmentCode);
    expect(driftFigures.get("Indexed keys")?.tone).toBe("warning");
    expect(driftFigures.get("Indexed keys")?.text).toContain("1 missing");

    // 3. Undated shipment with no tracking number reports "No dated evidence" without false warnings.
    const undated = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic undated parcel",
      trackingNumber: null,
      purpose: "incoming",
    });
    const undatedFigures = await statsFigures(undated.shortcode);
    expect(undatedFigures.get("Canonical window")?.text).toBe(
      "No dated evidence",
    );
    expect(undatedFigures.get("Canonical window")?.tone).toBeUndefined();
    expect(undatedFigures.get("Indexed keys")?.text).toBe(
      "0 indexed · 0 normalized (0 raw)",
    );
    expect(undatedFigures.get("Indexed keys")?.tone).toBeUndefined();
  });

  it("surfaces unavailable drain telemetry instead of Caught up and measures live money lock holds in writeGate", async () => {
    const emptyQueue = { pending: [], sweeps: [], draining: false };
    const unavailable = summarizeDerivedRecompute(emptyQueue, null, null);
    expect(unavailable.health).toBe("warning");
    expect(unavailable.summary).toBe("Drain failure telemetry unavailable");

    const healthy = summarizeDerivedRecompute(emptyQueue, null, 0);
    expect(healthy.health).toBe("ok");
    expect(healthy.summary).toBe("Caught up");

    const unlocked = await readKernelDiagnostics(ctx.db, ctx.actor);
    expect(unlocked.writeGate.waiting).toBe(0);
    expect(unlocked.writeGate.holderTransactionAgeMs).toBeNull();

    const locked = await withMoneyLock(ctx.db, (tx) =>
      readKernelDiagnostics(tx, ctx.actor),
    );
    expect(locked.writeGate.waiting).toBe(0);
    expect(locked.writeGate.holderTransactionAgeMs).not.toBeNull();
    expect(locked.writeGate.holderTransactionAgeMs).toBeGreaterThanOrEqual(0);
  });

  it("includes genuinely stale running Runs in Stuck diagnostics while excluding Runs with future scheduled waits", async () => {
    const db = getDb(ctx.db);
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Stalled Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const dayTime = new Date("2026-12-17T20:00:00.000Z"); // 12:00 PT (past morning grace)
    const staleAt = new Date(dayTime.getTime() - 90 * 60_000);
    const futureWait = new Date(
      dayTime.getTime() + 2 * 60 * 60_000,
    ).toISOString();

    const makeRunning = async (
      purpose: "mail_import" | "shop_sync" | "mail_discovery" | "sweep",
      progress: Record<string, unknown> = {},
      mailboxId?: string,
    ) => {
      const created = await insertWithShortcode(ctx.db, "run", {
        status: "running",
        purpose,
        ...(purpose === "mail_import"
          ? { coordinatorModel: coordinatorModelFor("mail_import") }
          : {}),
        ...(mailboxId
          ? {
              input: mailboxDiscoveryInput.parse({
                mailboxId,
                scopedQueries: [],
              }),
            }
          : {}),
        trigger: "manual",
        routine: false,
        ledgerPartyId: member.id,
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic-stalled@example.test",
        actorName: "Synthetic Stalled Member",
        actorLedgerPartyShortcode: member.shortcode,
        actorLedgerPartyName: member.name,
        actorLedgerPartyKind: "member",
      });
      await db.execute(sql`
        UPDATE "Run"
        SET "updatedAt" = ${staleAt.toISOString()}::timestamp,
            "heartbeatAt" = ${staleAt.toISOString()}::timestamp,
            progress = ${JSON.stringify(progress)}::jsonb
        WHERE id = ${created.id}::uuid
      `);
      return created;
    };

    const stalledRun = await makeRunning("mail_import");
    const waitingUntilRun = await makeRunning("shop_sync", {
      attempt: 1,
      waitingUntil: futureWait,
    });
    const dbRetryRun = await makeRunning(
      "mail_discovery",
      {
        attempt: 1,
        databaseRetry: { failures: 1, until: futureWait },
      },
      "synth-retry@example.test",
    );
    const fundingWaitRun = await makeRunning(
      "mail_discovery",
      {
        attempt: 1,
        fundingWaitUntil: futureWait,
      },
      "synth-funding@example.test",
    );

    const diag = await readKernelDiagnostics(ctx.db, ctx.actor, dayTime);
    const health = await readKernelHealth(ctx.db, dayTime);

    const stalledFailure = diag.failures.find(
      (failure) => failure.record?.id === stalledRun.shortcode,
    );
    expect(stalledFailure).toMatchObject({
      kind: "mail_import",
      reason: "unknown_outcome",
      failureClass: "stalled_running",
      unknown: true,
    });
    expect(
      diag.groups.find(
        (group) =>
          group.kind === "mail_import" && group.reason === "unknown_outcome",
      ),
    ).toMatchObject({ count: 1 });
    expect(
      health.stuckGroups.find((group) => group.kind === "mail_import"),
    ).toMatchObject({ count: 1 });

    // Runs with future scheduled waits MUST NOT appear as Stuck.
    for (const waiting of [waitingUntilRun, dbRetryRun, fundingWaitRun]) {
      expect(
        diag.failures.find(
          (failure) => failure.record?.id === waiting.shortcode,
        ),
      ).toBeUndefined();
    }
    expect(
      diag.groups.find((group) => group.kind === "shop_sync"),
    ).toBeUndefined();
    expect(
      diag.groups.find((group) => group.kind === "mail_discovery"),
    ).toBeUndefined();
  });
});
