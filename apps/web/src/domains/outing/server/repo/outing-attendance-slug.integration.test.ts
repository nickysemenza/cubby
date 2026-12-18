import {
  type OutingSetId,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type {
  OutingAttendanceInput,
  OutingSetAttendanceInput,
} from "@cubby/schemas/outing-fields";
import { eq } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  outing,
  outingAttendance,
  outingSet,
  outingSetAttendance,
} from "~/server/db/schema";

import {
  createOuting,
  deleteOutingAttendance,
  updateOuting,
  upsertOutingAttendance,
  upsertOutingSet,
  upsertOutingSetAttendance,
} from "./outing";

describe("outing attendance and public slugs", () => {
  const ctx = withTestDb();
  const violation = { reason: "CONSTRAINT_VIOLATION" };

  async function fixture(kind: "guest" | "member" | "household" = "member") {
    const { db, actor } = ctx;
    const party = await insertWithShortcode(db, "ledgerParty", {
      name: "Synthetic attendee",
      kind,
    });
    const ledgerPartyId = parseShortcodeFor("ledgerParty", party.shortcode);
    const date = "2026-06-15";
    const created = await createOuting(
      db,
      {
        name: "Synthetic concert",
        kind: "concert",
        startDate: date,
        endDate: null,
        placeId: null,
        projectId: null,
        publicSlug: null,
        notes: null,
      },
      actor,
    );
    const outingId = created.output.id;
    const id = parseEntityId("outing", created.entityId);
    const set = {
      date,
      sortOrder: 0,
      setType: "live" as const,
      placeholderLabel: "Synthetic act",
      artists: [],
    };
    const { setId } = await upsertOutingSet(db, { outingId, set }, actor);
    return {
      id,
      outingId,
      setId: setId as OutingSetId,
      ledgerPartyId,
      partyId: party.id,
      attend: (fields: Omit<OutingAttendanceInput, "ledgerPartyId">) =>
        upsertOutingAttendance(
          db,
          { outingId, attendance: { ledgerPartyId, ...fields } },
          actor,
        ),
      see: (
        fields: Omit<OutingSetAttendanceInput, "ledgerPartyId" | "outingSetId">,
      ) =>
        upsertOutingSetAttendance(
          db,
          {
            outingId,
            setAttendance: { outingSetId: setId, ledgerPartyId, ...fields },
          },
          actor,
        ),
      async editOuting(publicSlug?: string | null) {
        const result = await updateOuting(
          db,
          outingId,
          { notes: "Updated", publicSlug },
          actor,
        );
        return result.output.publicSlug;
      },
      async editSet(publicSlug?: string | null) {
        const result = await upsertOutingSet(
          db,
          { outingId, set: { ...set, id: setId, stage: "Main", publicSlug } },
          actor,
        );
        return result.outing.sets[0]?.publicSlug;
      },
    };
  }

  it("preserves omitted fields, clears explicit nulls and starts fresh after deletion", async () => {
    const f = await fixture();
    const initial = {
      tier: "vip" as const,
      rating: 8.5,
      review: "Good",
      publishToSite: true,
      historicalTicketPriceCents: 6500,
    };
    await f.attend(initial);
    expect((await f.attend({ rating: 9 })).outing.attendances).toMatchObject([
      { ...initial, rating: 9 },
    ]);
    const cleared = {
      tier: null,
      rating: null,
      review: null,
      historicalTicketPriceCents: null,
    };
    expect((await f.attend(cleared)).outing.attendances).toMatchObject([
      { ...cleared, publishToSite: true },
    ]);
    await deleteOutingAttendance(
      ctx.db,
      { outingId: f.outingId, ledgerPartyId: f.ledgerPartyId },
      ctx.actor,
    );
    expect((await f.attend({ tier: "ga" })).outing.attendances).toMatchObject([
      { ...cleared, tier: "ga", publishToSite: false },
    ]);
    const rows = await getDb(ctx.db)
      .select()
      .from(outingAttendance)
      .where(eq(outingAttendance.outingId, f.id));
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.deletedAt === null)).toHaveLength(1);
  });

  it("keeps a guest's set notes when rating and audits both writers", async () => {
    const f = await fixture("guest");
    await f.attend({ rating: 8 });
    await f.see({ notes: "Encore" });
    expect(
      (await f.see({ rating: 9 })).outing.sets[0]?.attendances,
    ).toMatchObject([{ notes: "Encore", rating: 9 }]);
    expect(
      (await f.see({ notes: null, rating: null })).outing.sets[0]?.attendances,
    ).toMatchObject([{ notes: null, rating: null }]);
    const logs = await getDb(ctx.db)
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, f.id));
    expect(
      logs.filter((row) => row.changes && "attendanceParty" in row.changes),
    ).toHaveLength(1);
    expect(
      logs.filter((row) => row.changes && "setAttendance" in row.changes),
    ).toHaveLength(3);
  });

  it("rejects the household as an individual attendee", async () => {
    const f = await fixture("household");
    await expect(f.attend({})).rejects.toMatchObject(violation);
    await expect(f.see({})).rejects.toMatchObject(violation);
  });

  for (const target of ["outing", "set"] as const) {
    it("merges concurrent first attendance writes for " + target, async () => {
      const f = await fixture();
      const { loser } = await raceUniqueInsert(ctx, {
        winner: ({ releaseSignal, markWinnerReady }) =>
          getDb(ctx.db).transaction(async (tx) => {
            if (target === "outing")
              await tx.insert(outingAttendance).values({
                outingId: f.id,
                ledgerPartyId: f.partyId,
                review: "First",
              });
            else
              await tx.insert(outingSetAttendance).values({
                outingSetId: f.setId,
                ledgerPartyId: f.partyId,
                notes: "First",
              });
            markWinnerReady();
            await releaseSignal;
          }),
        loser: () =>
          target === "outing" ? f.attend({ rating: 9 }) : f.see({ rating: 9 }),
      });
      const rows =
        target === "outing"
          ? loser.outing.attendances
          : loser.outing.sets[0]?.attendances;
      const field = target === "outing" ? "review" : "notes";
      expect(rows).toMatchObject([{ [field]: "First", rating: 9 }]);
    });

    it("freezes the first non-null public slug for " + target, async () => {
      const f = await fixture();
      const edit = target === "outing" ? f.editOuting : f.editSet;
      expect(await edit(null)).toBeNull();
      expect(await edit(" first ")).toBe("first");
      expect(await edit("first")).toBe("first");
      for (const invalid of [null, "   ", "second"])
        await expect(edit(invalid)).rejects.toMatchObject(violation);
      expect(await edit()).toBe("first");
    });

    it(
      "protects a concurrently assigned public slug for " + target,
      async () => {
        const f = await fixture();
        const edit = target === "outing" ? f.editOuting : f.editSet;
        const { loser } = await raceUniqueInsert(ctx, {
          winner: ({ releaseSignal, markWinnerReady }) =>
            getDb(ctx.db).transaction(async (tx) => {
              if (target === "outing")
                await tx
                  .update(outing)
                  .set({ publicSlug: "first" })
                  .where(eq(outing.id, f.id));
              else
                await tx
                  .update(outingSet)
                  .set({ publicSlug: "first" })
                  .where(eq(outingSet.id, f.setId));
              markWinnerReady();
              await releaseSignal;
            }),
          loser: () => edit("second").catch((error: unknown) => error),
        });
        expect(loser).toMatchObject(violation);
        expect(await edit()).toBe("first");
      },
    );
  }
});
