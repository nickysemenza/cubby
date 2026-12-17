import type { ActorContext } from "@cubby/schemas/context";
import { testUserId } from "@cubby/schemas/testing";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { shipmentOperatorReport } from "~/domains/shipment/server/repo/report-shipment-operator";
import {
  readKernelDiagnostics,
  readKernelHealth,
} from "~/domains/work/server/repo/kernel-diagnostics";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { requestDerivedRefresh } from "~/server/generic/derived/repo/write-capture";

describe("Operator diagnostics & shipment identity proof (Wave 3)", () => {
  const ctx = withTestDb();

  it("scopes private failed Runs per member while preserving household totals and read-only derived backlog", async () => {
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

    const privateRun = await insertWithShortcode(ctx.db, "run", {
      status: "failed",
      purpose: "mail_import",
      trigger: "manual",
      ledgerPartyId: memberA.id,
      actorUserId: ctx.actor.userId,
      actorEmail: "synthetic-op3-member-a@example.test",
      actorName: "Synthetic Member A",
      actorLedgerPartyShortcode: memberA.shortcode,
      actorLedgerPartyName: "Synthetic Member A",
      actorLedgerPartyKind: "member",
      failureCode: "provider_timeout",
      dispatchError: "Synthetic private error token for member A only",
    });

    await requestDerivedRefresh(ctx.db, {
      table: "Purchase",
      ids: [memberA.id],
    });

    const actorA: ActorContext = {
      ...ctx.actor,
      userId: ctx.actor.userId,
    };
    const actorB: ActorContext = {
      ...ctx.actor,
      userId: otherUserId,
    };

    const [diagA, diagB, healthDay, healthQuiet] = await Promise.all([
      readKernelDiagnostics(ctx.db, actorA),
      readKernelDiagnostics(ctx.db, actorB),
      // 2026-12-17T20:00:00Z = 12:00 PT (daytime)
      readKernelHealth(ctx.db, new Date("2026-12-17T20:00:00.000Z")),
      // 2026-12-17T10:00:00Z = 02:00 PT (quiet hours)
      readKernelHealth(ctx.db, new Date("2026-12-17T10:00:00.000Z")),
    ]);

    expect(healthDay.quietHoursActive).toBe(false);
    expect(healthDay.quietHoursUntil).toBeNull();
    expect(healthQuiet.quietHoursActive).toBe(true);
    expect(healthQuiet.quietHoursUntil).not.toBeNull();

    // Both members see the household aggregate count and read-only derived backlog.
    expect(diagA.groups.find((g) => g.kind === "mail_import")?.count).toBe(1);
    expect(diagB.groups.find((g) => g.kind === "mail_import")?.count).toBe(1);
    expect(diagA.derivedRecompute?.available).toBe(true);
    expect(diagA.derivedRecompute?.pendingWrites).toBeGreaterThanOrEqual(1);

    // Member A sees their own failed Run; Member B receives zero private Run IDs or errors.
    expect(diagA.failures.map((f) => f.record?.id)).toContain(
      privateRun.shortcode,
    );
    expect(diagB.failures).toEqual([]);
    expect(JSON.stringify(diagB)).not.toContain(privateRun.shortcode);
    expect(JSON.stringify(diagB)).not.toContain("member A only");
  });

  it("includes canonical identity window and key proof in shipment.operator report", async () => {
    const recorded = await recordShipmentEvidence(
      ctx.db,
      {
        purchaseId: null,
        source: {
          kind: "tracking_page",
          url: "https://tracking.example.test/proof-1",
          externalKey: "proof-ext-1",
          capturedAt: "2026-04-05T12:00:00.000Z",
          content: "Synthetic tracking proof snapshot",
        },
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: "pkg-proof-1",
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Co",
            trackingNumber: "SYNTHPROOF9001",
            extraTrackingNumbers: [],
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
                trackingNumber: "SYNTHPROOF9001",
              },
              {
                sourceEventKey: "ev-2",
                kind: "in_transit",
                timeBasis: "stated_event",
                time: { kind: "date", value: "2026-04-04" },
                rawStatus: "In transit",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Co",
                trackingNumber: "SYNTHPROOF9001",
              },
            ],
          },
        ],
      },
      ctx.actor,
    );

    const report = await shipmentOperatorReport(
      ctx.db,
      recorded.shipmentIds[0]!,
      { connectedParcelMembers: async () => new Set() },
    );
    const proof = report.blocks.find(
      (block) => block.kind === "stats" && block.title === "Identity proof",
    );
    expect(proof).toBeDefined();
    if (!proof || proof.kind !== "stats") return;

    const byLabel = new Map(proof.figures.map((fig) => [fig.label, fig.text]));
    expect(byLabel.get("Canonical window")).toBe("2026-04-01 → 2026-04-04");
    expect(byLabel.get("Window span")).toBe("3d / 60d limit");
    expect(byLabel.get("Indexed keys")).toBe("1 indexed · 1 refs");
    expect(byLabel.get("Observations")).toBe("2 active · 0 superseded");
  });
});
