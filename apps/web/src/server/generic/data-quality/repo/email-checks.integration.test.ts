import { type QualityTerm, qualityStatusOf } from "@cubby/schemas/data-quality";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { storedDerived } from "~/server/db/derived-declarations";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import {
  email,
  emailPurchaseLink,
  shipmentSourceCapture,
  shipmentSourcePackage,
  shipmentObservation,
  shipmentObservationCapture,
  orderMail,
  run as runTable,
} from "~/server/db/schema";
import {
  resolveInputTargets,
  writtenInputs,
  type DerivedWrite,
} from "~/server/generic/derived/repo/write-targets";

import { emailChecks } from "./checks/email";
import { qualityStateCode, statusFromStates } from "./sql";

// Failure modes: original/import evidence crosses Email or member boundaries;
// filtered list counts and Work queue branches re-run live acceptance policy;
// reads publish repairs or source writes fail to enroll the quality family.
describe("Email data quality", () => {
  const ctx = withTestDb();

  it("rejects completed Mail import Runs without an owner", async () => {
    await expect(
      insertWithShortcode(ctx.db, "run", {
        ledgerPartyId: null,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic member",
        actorEmail: "member@example.test",
        purpose: "mail_import",
        trigger: "manual",
        status: "completed",
      }),
    ).rejects.toMatchObject({
      cause: { code: "23514", constraint: "Run_import_party_check" },
    });
  });

  it.each([
    "current",
    "other owner",
    "stale checksum",
    "detached",
    "heuristic",
    "waiting",
    "changed",
  ] as const)(
    "checks the shipment behind a completed email (%s)",
    async (scenario) => {
      const q = getDb(ctx.db);
      const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic buyer",
        kind: "member",
      });
      const other = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic observer",
        kind: "member",
      });
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic store",
      });
      const target = await insertWithShortcode(ctx.db, "purchase", {
        vendorId: vendor.id,
        purchaserOverrideId: scenario === "other owner" ? other.id : owner.id,
      });
      const checksum = "a".repeat(64);
      const holder = await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: owner.id,
        mailboxId: "synthetic-mailbox",
        messageId: "parcel",
        checksum: scenario === "stale checksum" ? "b".repeat(64) : checksum,
        classification: "related",
        status: "completed",
      });
      await q
        .update(email)
        .set({
          latestOutcome: scenario === "waiting" ? "waiting" : "linked",
        })
        .where(eq(email.id, holder.id));
      const [link] = await q
        .insert(emailPurchaseLink)
        .values({
          emailId: holder.id,
          purchaseId: target.id,
          kind: "linked",
          source: scenario === "heuristic" ? "heuristic" : "import",
          changed: scenario === "changed",
          ownerEligible: true,
        })
        .returning();
      const check = async () =>
        (await emailChecks.evaluate(ctx.db, [holder.id]))[0]?.checks
          .email_not_imported;
      expect(await check()).toBe("gap");
      const orderNumber = "SYN-TRACK-423";
      const matched = await insertWithShortcode(ctx.db, "shipment", {
        name: "Synthetic parcel",
        purpose: "incoming",
        purchaseId: scenario === "detached" ? null : target.id,
      });
      const sourceKey = `email:${holder.id}`;
      const [capture] = await q
        .insert(shipmentSourceCapture)
        .values({
          sourceKey,
          checksum,
          emailId: holder.id,
          actorUserId: ctx.actor.userId,
          source: {
            kind: "email",
            emailId: parseShortcodeFor("email", holder.shortcode),
            checksum,
          },
        })
        .returning();
      const [pkg] = await q
        .insert(shipmentSourcePackage)
        .values({
          sourceKey,
          packageKey: "pkg-1",
          shipmentId: matched.id,
        })
        .returning();
      const [obs] = await q
        .insert(shipmentObservation)
        .values({
          shipmentId: matched.id,
          sourceCaptureId: capture!.id,
          sourceKey,
          sourcePackageId: pkg!.id,
          occurrenceKey: "occ-1",
          fingerprint: "fp-syn-parcel-1",
          event: {
            sourceEventKey: null,
            kind: "in_transit",
            time: { kind: "date", value: "2026-06-10" },
            timeBasis: "stated_event",
            rawStatus: "In transit",
            location: null,
            carrierId: null,
            carrierName: null,
            trackingNumber: orderNumber,
          },
          firstSeenAt: new Date("2026-06-10T10:00:00Z"),
          lastSeenAt: new Date("2026-06-10T10:00:00Z"),
        })
        .returning();
      expect(await check()).toBe(scenario === "current" ? "pass" : "gap");
      if (scenario !== "current") return;
      async function expectRefresh(write: DerivedWrite) {
        const rule = storedDerived("email", "dataQuality")!;
        const ids = await Promise.all(
          writtenInputs(rule, write).map((input) =>
            resolveInputTargets(ctx.db, rule, input, write, 20),
          ),
        );
        expect(ids.flat()).toContain(holder.id);
      }
      await expectRefresh({
        table: "Shipment",
        ids: [matched.id],
        columns: ["purchaseId"],
      });
      await expectRefresh({
        table: "ShipmentObservation",
        ids: [obs!.id],
        columns: ["supersededById"],
      });
      await expectRefresh({
        table: "ShipmentSourceCapture",
        ids: [capture!.id],
        columns: ["checksum"],
      });
      await expectRefresh({
        table: "EmailPurchaseLink",
        ids: [link!.id],
        columns: ["changed"],
      });
      await expectRefresh({
        table: "Purchase",
        ids: [target.id],
        columns: ["purchaserOverrideId"],
      });
      for (const status of ["pending", "excluded", "unsettled"] as const) {
        await q.update(email).set({ status }).where(eq(email.id, holder.id));
        expect(await check()).toBe("gap");
      }
      await q
        .update(email)
        .set({ status: "completed" })
        .where(eq(email.id, holder.id));
      // Superseding an observation withdraws both its primary and additional
      // captures until the current observation independently cites the email.
      const replacementChecksum = "c".repeat(64);
      const [next] = await q
        .insert(shipmentSourceCapture)
        .values({
          sourceKey,
          checksum: replacementChecksum,
          emailId: holder.id,
          actorUserId: ctx.actor.userId,
          source: {
            kind: "email",
            emailId: parseShortcodeFor("email", holder.shortcode),
            checksum: replacementChecksum,
          },
        })
        .returning();
      const [replacement] = await q
        .insert(shipmentObservation)
        .values({
          ...obs!,
          id: crypto.randomUUID(),
          sourceCaptureId: next!.id,
          fingerprint: "fp-syn-parcel-2",
        })
        .returning();
      await q
        .update(shipmentObservation)
        .set({ supersededById: replacement!.id })
        .where(eq(shipmentObservation.id, obs!.id));
      expect(await check()).toBe("gap");
      const bridge = async (observationId: string) =>
        q
          .insert(shipmentObservationCapture)
          .values({
            observationId,
            captureId: capture!.id,
            firstSeenAt: new Date(),
            lastSeenAt: new Date(),
          })
          .returning();
      await bridge(obs!.id);
      expect(await check()).toBe("gap");
      const [live] = await bridge(replacement!.id);
      expect(await check()).toBe("pass");
      await expectRefresh({
        table: "ShipmentObservationCapture",
        ids: [live!.id],
        columns: [],
        created: true,
      });
    },
  );

  // The historical JSON containment contract includes explicit JSON null,
  // ignores missing keys/scalars, and fences by live completed Run ownership.
  it("preserves source containment and completed-import fences", async () => {
    for (const scenario of [
      "exact",
      "unsettled",
      "extra-fields",
      "other-member",
      "failed",
      "deleted",
      "other-purpose",
      "scalar-sources",
      "missing-key",
      "explicit-null",
    ] as const) {
      const party = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: `Synthetic ${scenario} member`,
        kind: "member",
      });
      const [original] = await getDb(ctx.db)
        .insert(orderMail)
        .values({ ledgerPartyId: party.id, rawChecksum: "c".repeat(64) })
        .returning();
      if (!original) throw new Error("Synthetic original was not created");
      const message = await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: party.id,
        mailboxId: "synthetic-containment-mailbox",
        messageId: scenario,
        checksum: "c".repeat(64),
        classification: "related",
        status: scenario === "unsettled" ? "unsettled" : "pending",
        orderMailId:
          scenario === "explicit-null" || scenario === "missing-key"
            ? null
            : original.id,
      });
      const importParty =
        scenario === "other-member"
          ? await insertWithShortcode(ctx.db, "ledgerParty", {
              name: "Synthetic other importer",
              kind: "member",
            })
          : party;
      const run = await insertWithShortcode(ctx.db, "run", {
        ledgerPartyId: importParty.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic member",
        actorEmail: "member@example.test",
        actorLedgerPartyShortcode: importParty.shortcode,
        actorLedgerPartyName: importParty.name,
        actorLedgerPartyKind: importParty.kind,
        purpose: scenario === "other-purpose" ? "ai_suggest" : "mail_import",
        trigger: "manual",
        status: scenario === "failed" ? "failed" : "completed",
        deletedAt: scenario === "deleted" ? new Date() : null,
      });
      const source =
        scenario === "explicit-null"
          ? { orderMailId: null }
          : scenario === "missing-key"
            ? {}
            : {
                orderMailId: original.id,
                ...(scenario === "extra-fields"
                  ? { checksum: "synthetic-checksum" }
                  : {}),
              };
      // Malformed historical inputs bypass the current write schema on purpose.
      const input = {
        sources: scenario === "scalar-sources" ? source : [source],
      };
      await getDb(ctx.db).execute(
        sql`UPDATE ${runTable} SET input = ${JSON.stringify(input)}::jsonb WHERE id = ${run.id}`,
      );
      const [result] = await emailChecks.evaluate(ctx.db, [message.id]);
      const expected = ["exact", "extra-fields", "explicit-null"].includes(
        scenario,
      )
        ? "pass"
        : "gap";
      expect({ scenario, state: result?.checks.email_not_imported }).toEqual({
        scenario,
        state: expected,
      });
    }
  });
});

/**
 * Stored status comes from the TS core. The `dataStatus` filter and
 * `entity.records` derive status in SQL from published check states, so it
 * must agree with the TS core on every combination of suggestion, kind and
 * state.
 */
describe("quality status: TS and SQL agree", () => {
  const ctx = withTestDb();
  const states = [
    "not_applicable",
    "satisfied",
    "gap",
    "excepted",
  ] as const satisfies readonly QualityTerm["state"][];

  /** A deterministic spread of term sets: empty, single and mixed records. */
  const cases = (): QualityTerm[][] => {
    let seed = 7;
    const next = (length: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % length;
    };
    const result: QualityTerm[][] = [[]];
    for (let index = 0; index < 160; index++) {
      result.push(
        Array.from({ length: 1 + next(4) }, () => ({
          assessed: next(2) === 0,
          defect: next(3) === 0,
          state: states[next(states.length)]!,
        })),
      );
    }
    return result;
  };

  it("computes the same status for every term set", async () => {
    const all = cases();
    const rows = sql.join(
      all.map((terms, index) => {
        const sqlTerms = terms.map((term) => ({
          ...term,
          state: sql.raw(String(qualityStateCode[term.state])),
        }));
        return sql`SELECT ${index} AS "index", ${statusFromStates(sqlTerms)} AS "status"`;
      }),
      sql` UNION ALL `,
    );
    const result = z
      .array(
        z.object({
          index: z.coerce.number(),
          status: z.string(),
        }),
      )
      .parse(await unwrapDb(ctx.db).execute(rows, "objects"));
    expect(result).toHaveLength(all.length);
    for (const row of result) {
      expect({ index: row.index, status: row.status }).toEqual({
        index: row.index,
        status: qualityStatusOf(all[row.index]!),
      });
    }
  });
});
