import {
  type OutingSetId,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { and, asc, eq } from "drizzle-orm";
import { raceUniqueInsert, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  auditLog,
  outing,
  outingAttendance,
  outingSet,
  outingSetAttendance,
} from "~/server/db/schema";
import { AppError } from "~/server/errors/app-error";

import {
  createOuting,
  deleteOutingAttendance,
  readOutingById,
  updateOuting,
  upsertOutingAttendance,
  upsertOutingSet,
  upsertOutingSetAttendance,
} from "./outing";

async function expectConstraintViolation(
  promise: Promise<unknown>,
): Promise<AppError> {
  const caught = await promise.then(
    () => null,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(AppError);
  const appError = caught as AppError;
  expect(appError.reason).toBe("CONSTRAINT_VIOLATION");
  return appError;
}

describe("outing attendance writers", () => {
  const ctx = withTestDb();

  const seedParty = async (
    name: string,
    kind: "member" | "guest" | "household" = "member",
  ) => {
    const row = await insertWithShortcode(ctx.db, "ledgerParty", {
      name,
      kind,
    });
    return {
      id: row.id,
      shortcode: parseShortcodeFor("ledgerParty", row.shortcode),
    };
  };

  const seedOuting = async (
    overrides?: Partial<{
      name: string;
      startDate: string;
      publicSlug: string | null;
    }>,
  ) => {
    const result = await createOuting(
      ctx.db,
      {
        name: overrides?.name ?? "Synthetic Showcase",
        kind: "concert",
        startDate: overrides?.startDate ?? "2026-06-15",
        endDate: null,
        placeId: null,
        projectId: null,
        publicSlug: overrides?.publicSlug ?? null,
        notes: null,
      },
      ctx.actor,
    );
    return {
      id: parseEntityId("outing", result.entityId),
      shortcode: result.output.id,
    };
  };

  it("preserves omitted fields, applies explicit nulls, handles re-insert after soft delete, and writes audits for outing attendance", async () => {
    const seededOuting = await seedOuting();
    const member = await seedParty("Synthetic Member One", "member");

    const first = await upsertOutingAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        attendance: {
          ledgerPartyId: member.shortcode,
          tier: "vip",
          rating: 8.5,
          review: "Synthetic initial review",
          publishToSite: true,
          historicalTicketPriceCents: 6500,
        },
      },
      ctx.actor,
    );
    expect(first.outing.attendances).toHaveLength(1);
    expect(first.outing.attendances[0]).toMatchObject({
      ledgerPartyId: member.shortcode,
      tier: "vip",
      rating: 8.5,
      review: "Synthetic initial review",
      publishToSite: true,
      historicalTicketPriceCents: 6500,
    });

    // Omitting optional fields must preserve their existing values.
    const partial = await upsertOutingAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        attendance: {
          ledgerPartyId: member.shortcode,
          rating: 9.0,
        },
      },
      ctx.actor,
    );
    expect(partial.outing.attendances[0]).toMatchObject({
      tier: "vip",
      rating: 9,
      review: "Synthetic initial review",
      publishToSite: true,
      historicalTicketPriceCents: 6500,
    });

    // Explicit nulls must clear those columns while omitted publishToSite stays true.
    const cleared = await upsertOutingAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        attendance: {
          ledgerPartyId: member.shortcode,
          tier: null,
          rating: null,
          review: null,
          historicalTicketPriceCents: null,
        },
      },
      ctx.actor,
    );
    expect(cleared.outing.attendances[0]).toMatchObject({
      tier: null,
      rating: null,
      review: null,
      publishToSite: true,
      historicalTicketPriceCents: null,
    });

    // All optional fields omitted on an existing live row stays a valid no-op update.
    const noop = await upsertOutingAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        attendance: {
          ledgerPartyId: member.shortcode,
        },
      },
      ctx.actor,
    );
    expect(noop.outing.attendances[0]).toMatchObject({
      tier: null,
      rating: null,
      review: null,
      publishToSite: true,
      historicalTicketPriceCents: null,
    });

    // Soft-deleting then re-upserting must insert a fresh live row without conflicting on the deleted row.
    await deleteOutingAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        ledgerPartyId: member.shortcode,
      },
      ctx.actor,
    );
    const recreated = await upsertOutingAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        attendance: {
          ledgerPartyId: member.shortcode,
          tier: "ga",
          rating: 7.5,
        },
      },
      ctx.actor,
    );
    expect(recreated.outing.attendances).toHaveLength(1);
    expect(recreated.outing.attendances[0]).toMatchObject({
      tier: "ga",
      rating: 7.5,
      review: null,
      publishToSite: false,
      historicalTicketPriceCents: null,
    });

    const allRows = await getDb(ctx.db)
      .select()
      .from(outingAttendance)
      .where(
        and(
          eq(outingAttendance.outingId, seededOuting.id),
          eq(outingAttendance.ledgerPartyId, member.id),
        ),
      );
    expect(allRows).toHaveLength(2);
    expect(allRows.filter((row) => row.deletedAt === null)).toHaveLength(1);

    const audits = await getDb(ctx.db)
      .select({ action: auditLog.action, changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "outing"),
          eq(auditLog.entityId, seededOuting.id),
        ),
      )
      .orderBy(asc(auditLog.createdAt));
    const attendanceAudits = audits.filter(
      (entry) =>
        entry.action === "update" &&
        entry.changes &&
        "attendanceParty" in entry.changes,
    );
    expect(attendanceAudits).toHaveLength(5);
    expect(attendanceAudits[0]?.changes).toEqual({
      attendanceParty: { from: null, to: member.shortcode },
    });
  });

  it("preserves omitted fields, applies explicit nulls, and writes audits for set attendance", async () => {
    const seededOuting = await seedOuting();
    const member = await seedParty("Synthetic Member Two", "member");
    const { setId } = await upsertOutingSet(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        set: {
          date: "2026-06-15",
          sortOrder: 0,
          setType: "live",
          placeholderLabel: "Synthetic Opener",
          artists: [],
        },
      },
      ctx.actor,
    );

    const first = await upsertOutingSetAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        setAttendance: {
          outingSetId: setId,
          ledgerPartyId: member.shortcode,
          rating: 8.0,
          notes: "Synthetic set note",
        },
      },
      ctx.actor,
    );
    expect(first.outing.sets[0]?.attendances).toEqual([
      {
        ledgerPartyId: member.shortcode,
        ledgerPartyName: "Synthetic Member Two",
        rating: 8,
        notes: "Synthetic set note",
      },
    ]);

    // Omitting notes retains existing notes.
    const ratingOnly = await upsertOutingSetAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        setAttendance: {
          outingSetId: setId,
          ledgerPartyId: member.shortcode,
          rating: 9.2,
        },
      },
      ctx.actor,
    );
    expect(ratingOnly.outing.sets[0]?.attendances[0]).toMatchObject({
      rating: 9.2,
      notes: "Synthetic set note",
    });

    // Explicit null clears rating while omitted notes stay intact.
    const clearedRating = await upsertOutingSetAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        setAttendance: {
          outingSetId: setId,
          ledgerPartyId: member.shortcode,
          rating: null,
        },
      },
      ctx.actor,
    );
    expect(clearedRating.outing.sets[0]?.attendances[0]).toMatchObject({
      rating: null,
      notes: "Synthetic set note",
    });

    // Explicit null clears notes.
    const clearedNotes = await upsertOutingSetAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        setAttendance: {
          outingSetId: setId,
          ledgerPartyId: member.shortcode,
          notes: null,
        },
      },
      ctx.actor,
    );
    expect(clearedNotes.outing.sets[0]?.attendances[0]).toMatchObject({
      rating: null,
      notes: null,
    });

    // All optional fields omitted stays valid.
    const noop = await upsertOutingSetAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        setAttendance: {
          outingSetId: setId,
          ledgerPartyId: member.shortcode,
        },
      },
      ctx.actor,
    );
    expect(noop.outing.sets[0]?.attendances).toHaveLength(1);

    const audits = await getDb(ctx.db)
      .select({ action: auditLog.action, changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "outing"),
          eq(auditLog.entityId, seededOuting.id),
        ),
      );
    const setAttendanceAudits = audits.filter(
      (entry) =>
        entry.action === "update" &&
        entry.changes &&
        "setAttendance" in entry.changes,
    );
    expect(setAttendanceAudits).toHaveLength(5);
    expect(setAttendanceAudits[0]?.changes).toEqual({
      setAttendance: { from: null, to: `${setId}:${member.shortcode}` },
    });
  });

  it("shares individual-party validation across both attendance writers", async () => {
    const seededOuting = await seedOuting();
    const household = await seedParty("Synthetic Household", "household");
    const guest = await seedParty("Synthetic Guest", "guest");
    const { setId } = await upsertOutingSet(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        set: {
          date: "2026-06-15",
          sortOrder: 0,
          setType: "live",
          placeholderLabel: "Synthetic Headliner",
          artists: [],
        },
      },
      ctx.actor,
    );

    await expectConstraintViolation(
      upsertOutingAttendance(
        ctx.db,
        {
          outingId: seededOuting.shortcode,
          attendance: {
            ledgerPartyId: household.shortcode,
            rating: 8.0,
          },
        },
        ctx.actor,
      ),
    );

    await expectConstraintViolation(
      upsertOutingSetAttendance(
        ctx.db,
        {
          outingId: seededOuting.shortcode,
          setAttendance: {
            outingSetId: setId,
            ledgerPartyId: household.shortcode,
            rating: 8.0,
          },
        },
        ctx.actor,
      ),
    );

    // Individual non-household parties (including guests) are allowed on both writers.
    const guestOuting = await upsertOutingAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        attendance: { ledgerPartyId: guest.shortcode, rating: 8.5 },
      },
      ctx.actor,
    );
    expect(guestOuting.outing.attendances).toHaveLength(1);

    const guestSet = await upsertOutingSetAttendance(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        setAttendance: {
          outingSetId: setId,
          ledgerPartyId: guest.shortcode,
          rating: 8.5,
        },
      },
      ctx.actor,
    );
    expect(guestSet.outing.sets[0]?.attendances).toHaveLength(1);
  });

  it("converges concurrent first writes to upsertOutingAttendance without unique-key errors", async () => {
    const seededOuting = await seedOuting();
    const member = await seedParty("Synthetic Race Member", "member");

    const { loser } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          await tx.insert(outingAttendance).values({
            outingId: seededOuting.id,
            ledgerPartyId: member.id,
            tier: "vip",
            rating: "8.5",
            review: "Winner review",
            publishToSite: true,
            historicalTicketPriceCents: 7200,
          });
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        upsertOutingAttendance(
          ctx.db,
          {
            outingId: seededOuting.shortcode,
            attendance: {
              ledgerPartyId: member.shortcode,
              rating: 9.4,
              review: null,
            },
          },
          ctx.actor,
        ),
    });

    expect(loser.outing.attendances).toHaveLength(1);
    expect(loser.outing.attendances[0]).toMatchObject({
      ledgerPartyId: member.shortcode,
      tier: "vip",
      rating: 9.4,
      review: null,
      publishToSite: true,
      historicalTicketPriceCents: 7200,
    });

    const liveRows = await getDb(ctx.db)
      .select()
      .from(outingAttendance)
      .where(
        and(
          eq(outingAttendance.outingId, seededOuting.id),
          eq(outingAttendance.ledgerPartyId, member.id),
          notDeleted(outingAttendance),
        ),
      );
    expect(liveRows).toHaveLength(1);

    const audits = await getDb(ctx.db)
      .select({ action: auditLog.action, changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "outing"),
          eq(auditLog.entityId, seededOuting.id),
        ),
      );
    const attendanceAudits = audits.filter(
      (entry) =>
        entry.action === "update" &&
        entry.changes &&
        "attendanceParty" in entry.changes,
    );
    expect(attendanceAudits).toHaveLength(1);
    expect(attendanceAudits[0]?.changes).toEqual({
      attendanceParty: { from: null, to: member.shortcode },
    });
  });

  it("converges concurrent first writes to upsertOutingSetAttendance without unique-key errors", async () => {
    const seededOuting = await seedOuting();
    const member = await seedParty("Synthetic Set Race Member", "member");
    const { setId } = await upsertOutingSet(
      ctx.db,
      {
        outingId: seededOuting.shortcode,
        set: {
          date: "2026-06-15",
          sortOrder: 0,
          setType: "dj",
          placeholderLabel: "Synthetic Late Set",
          artists: [],
        },
      },
      ctx.actor,
    );

    const { loser } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          await tx.insert(outingSetAttendance).values({
            outingSetId: setId as OutingSetId,
            ledgerPartyId: member.id,
            rating: "7.5",
            notes: "Winner set note",
          });
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        upsertOutingSetAttendance(
          ctx.db,
          {
            outingId: seededOuting.shortcode,
            setAttendance: {
              outingSetId: setId,
              ledgerPartyId: member.shortcode,
              rating: 9.1,
            },
          },
          ctx.actor,
        ),
    });

    expect(loser.outing.sets[0]?.attendances).toHaveLength(1);
    expect(loser.outing.sets[0]?.attendances[0]).toMatchObject({
      ledgerPartyId: member.shortcode,
      rating: 9.1,
      notes: "Winner set note",
    });

    const liveRows = await getDb(ctx.db)
      .select()
      .from(outingSetAttendance)
      .where(
        and(
          eq(outingSetAttendance.outingSetId, setId as OutingSetId),
          eq(outingSetAttendance.ledgerPartyId, member.id),
          notDeleted(outingSetAttendance),
        ),
      );
    expect(liveRows).toHaveLength(1);

    const audits = await getDb(ctx.db)
      .select({ action: auditLog.action, changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "outing"),
          eq(auditLog.entityId, seededOuting.id),
        ),
      );
    const setAttendanceAudits = audits.filter(
      (entry) =>
        entry.action === "update" &&
        entry.changes &&
        "setAttendance" in entry.changes,
    );
    expect(setAttendanceAudits).toHaveLength(1);
    expect(setAttendanceAudits[0]?.changes).toEqual({
      setAttendance: { from: null, to: `${setId}:${member.shortcode}` },
    });
  });
});

describe("outing and set publicSlug immutability", () => {
  const ctx = withTestDb();

  const seedOuting = async (publicSlug: string | null = null) => {
    const result = await createOuting(
      ctx.db,
      {
        name: "Synthetic Slug Outing",
        kind: "festival",
        startDate: "2026-07-10",
        endDate: "2026-07-12",
        placeId: null,
        projectId: null,
        publicSlug,
        notes: "Initial note",
      },
      ctx.actor,
    );
    return {
      id: parseEntityId("outing", result.entityId),
      shortcode: result.output.id,
    };
  };

  it("permits first outing publicSlug assignment, retains when omitted or unchanged, and rejects clearing or changing", async () => {
    const seeded = await seedOuting(null);

    // Explicit null while still unset remains null.
    const stillNull = await updateOuting(
      ctx.db,
      seeded.shortcode,
      { publicSlug: null },
      ctx.actor,
    );
    expect(stillNull.output.publicSlug).toBeNull();

    // First non-null assignment is permitted.
    const assigned = await updateOuting(
      ctx.db,
      seeded.shortcode,
      { publicSlug: " synthetic-festival-2026 " },
      ctx.actor,
    );
    expect(assigned.output.publicSlug).toBe("synthetic-festival-2026");

    // Omitting publicSlug retains the frozen slug.
    const omitted = await updateOuting(
      ctx.db,
      seeded.shortcode,
      { notes: "Updated note" },
      ctx.actor,
    );
    expect(omitted.output.publicSlug).toBe("synthetic-festival-2026");
    expect(omitted.output.notes).toBe("Updated note");

    // Re-sending the identical slug (even with surrounding whitespace) is permitted.
    const sameSlug = await updateOuting(
      ctx.db,
      seeded.shortcode,
      { publicSlug: " synthetic-festival-2026 " },
      ctx.actor,
    );
    expect(sameSlug.output.publicSlug).toBe("synthetic-festival-2026");

    // Clearing via null or blank string is rejected.
    await expectConstraintViolation(
      updateOuting(ctx.db, seeded.shortcode, { publicSlug: null }, ctx.actor),
    );
    await expectConstraintViolation(
      updateOuting(ctx.db, seeded.shortcode, { publicSlug: "   " }, ctx.actor),
    );

    // Changing to a different slug is rejected without applying sibling field edits.
    await expectConstraintViolation(
      updateOuting(
        ctx.db,
        seeded.shortcode,
        { publicSlug: "different-festival-2026", notes: "Should roll back" },
        ctx.actor,
      ),
    );

    const persisted = await readOutingById(ctx.db, seeded.id);
    expect(persisted.publicSlug).toBe("synthetic-festival-2026");
    expect(persisted.notes).toBe("Updated note");

    const audits = await getDb(ctx.db)
      .select({ action: auditLog.action, changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "outing"),
          eq(auditLog.entityId, seeded.id),
        ),
      );
    const slugAudits = audits.filter(
      (entry) =>
        entry.action === "update" &&
        entry.changes &&
        "publicSlug" in entry.changes,
    );
    expect(slugAudits).toHaveLength(1);
    expect(slugAudits[0]?.changes).toEqual({
      publicSlug: { from: null, to: "synthetic-festival-2026" },
    });
  });

  it("permits first set publicSlug assignment, retains when omitted or unchanged, and rejects clearing or changing", async () => {
    const seeded = await seedOuting(null);
    const createdSet = await upsertOutingSet(
      ctx.db,
      {
        outingId: seeded.shortcode,
        set: {
          date: "2026-07-10",
          sortOrder: 0,
          setType: "live",
          stage: "North Stage",
          placeholderLabel: "Synthetic Act",
          artists: [],
        },
      },
      ctx.actor,
    );
    expect(createdSet.outing.sets[0]?.publicSlug).toBeNull();

    // First non-null assignment is permitted.
    const assigned = await upsertOutingSet(
      ctx.db,
      {
        outingId: seeded.shortcode,
        set: {
          id: createdSet.setId,
          date: "2026-07-10",
          sortOrder: 0,
          setType: "live",
          stage: "North Stage",
          placeholderLabel: "Synthetic Act",
          publicSlug: " synthetic-set-alpha ",
          artists: [],
        },
      },
      ctx.actor,
    );
    expect(assigned.outing.sets[0]?.publicSlug).toBe("synthetic-set-alpha");

    // Omitting publicSlug on update retains the frozen slug instead of wiping it.
    const omitted = await upsertOutingSet(
      ctx.db,
      {
        outingId: seeded.shortcode,
        set: {
          id: createdSet.setId,
          date: "2026-07-10",
          sortOrder: 1,
          setType: "live",
          stage: "Main Stage",
          placeholderLabel: "Synthetic Act",
          artists: [],
        },
      },
      ctx.actor,
    );
    expect(omitted.outing.sets[0]?.publicSlug).toBe("synthetic-set-alpha");
    expect(omitted.outing.sets[0]?.stage).toBe("Main Stage");

    // Re-sending the identical slug is permitted.
    const sameSlug = await upsertOutingSet(
      ctx.db,
      {
        outingId: seeded.shortcode,
        set: {
          id: createdSet.setId,
          date: "2026-07-10",
          sortOrder: 1,
          setType: "live",
          stage: "Main Stage",
          placeholderLabel: "Synthetic Act",
          publicSlug: "synthetic-set-alpha",
          artists: [],
        },
      },
      ctx.actor,
    );
    expect(sameSlug.outing.sets[0]?.publicSlug).toBe("synthetic-set-alpha");

    // Clearing via null or blank string is rejected.
    await expectConstraintViolation(
      upsertOutingSet(
        ctx.db,
        {
          outingId: seeded.shortcode,
          set: {
            id: createdSet.setId,
            date: "2026-07-10",
            sortOrder: 1,
            setType: "live",
            stage: "Main Stage",
            placeholderLabel: "Synthetic Act",
            publicSlug: null,
            artists: [],
          },
        },
        ctx.actor,
      ),
    );
    await expectConstraintViolation(
      upsertOutingSet(
        ctx.db,
        {
          outingId: seeded.shortcode,
          set: {
            id: createdSet.setId,
            date: "2026-07-10",
            sortOrder: 1,
            setType: "live",
            stage: "Main Stage",
            placeholderLabel: "Synthetic Act",
            publicSlug: "   ",
            artists: [],
          },
        },
        ctx.actor,
      ),
    );

    // Changing to a different slug is rejected.
    await expectConstraintViolation(
      upsertOutingSet(
        ctx.db,
        {
          outingId: seeded.shortcode,
          set: {
            id: createdSet.setId,
            date: "2026-07-10",
            sortOrder: 1,
            setType: "live",
            stage: "Should Roll Back",
            placeholderLabel: "Synthetic Act",
            publicSlug: "synthetic-set-beta",
            artists: [],
          },
        },
        ctx.actor,
      ),
    );

    const persisted = await readOutingById(ctx.db, seeded.id);
    expect(persisted.sets[0]?.publicSlug).toBe("synthetic-set-alpha");
    expect(persisted.sets[0]?.stage).toBe("Main Stage");
  });

  it("enforces outing publicSlug freeze across concurrent updates", async () => {
    // 1. Concurrent competing slug assignment is rejected.
    const changeOuting = await seedOuting(null);
    const { loser: changeOutcome } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          await tx
            .update(outing)
            .set({ publicSlug: "concurrent-outing-winner" })
            .where(eq(outing.id, changeOuting.id));
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        updateOuting(
          ctx.db,
          changeOuting.shortcode,
          { publicSlug: "concurrent-outing-loser" },
          ctx.actor,
        ).then(
          () => ({ ok: true as const, error: null }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
    });
    expect(changeOutcome.ok).toBe(false);
    expect(changeOutcome.error).toBeInstanceOf(AppError);
    expect((changeOutcome.error as AppError).reason).toBe(
      "CONSTRAINT_VIOLATION",
    );
    expect((await readOutingById(ctx.db, changeOuting.id)).publicSlug).toBe(
      "concurrent-outing-winner",
    );

    // 2. Concurrent clear attempt is rejected.
    const clearOuting = await seedOuting(null);
    const { loser: clearOutcome } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          await tx
            .update(outing)
            .set({ publicSlug: "concurrent-outing-clear" })
            .where(eq(outing.id, clearOuting.id));
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        updateOuting(
          ctx.db,
          clearOuting.shortcode,
          { publicSlug: null },
          ctx.actor,
        ).then(
          () => ({ ok: true as const, error: null }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
    });
    expect(clearOutcome.ok).toBe(false);
    expect(clearOutcome.error).toBeInstanceOf(AppError);
    expect((clearOutcome.error as AppError).reason).toBe(
      "CONSTRAINT_VIOLATION",
    );
    expect((await readOutingById(ctx.db, clearOuting.id)).publicSlug).toBe(
      "concurrent-outing-clear",
    );

    // 3. Concurrent update omitting publicSlug retains the winner's slug.
    const retainOuting = await seedOuting(null);
    const { loser: retainResult } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          await tx
            .update(outing)
            .set({ publicSlug: "concurrent-outing-retain" })
            .where(eq(outing.id, retainOuting.id));
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        updateOuting(
          ctx.db,
          retainOuting.shortcode,
          { notes: "Concurrent note edit" },
          ctx.actor,
        ),
    });
    expect(retainResult.output.publicSlug).toBe("concurrent-outing-retain");
    expect(retainResult.output.notes).toBe("Concurrent note edit");
  });

  it("enforces set publicSlug freeze across concurrent updates", async () => {
    const seeded = await seedOuting(null);
    const createEmptySet = async (sortOrder: number) =>
      (
        await upsertOutingSet(
          ctx.db,
          {
            outingId: seeded.shortcode,
            set: {
              date: "2026-07-10",
              sortOrder,
              setType: "live",
              placeholderLabel: `Synthetic Set ${sortOrder}`,
              artists: [],
            },
          },
          ctx.actor,
        )
      ).setId;

    // 1. Concurrent competing slug assignment is rejected.
    const changeSetId = await createEmptySet(0);
    const { loser: changeOutcome } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          await tx
            .update(outingSet)
            .set({ publicSlug: "concurrent-set-winner" })
            .where(eq(outingSet.id, changeSetId as OutingSetId));
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        upsertOutingSet(
          ctx.db,
          {
            outingId: seeded.shortcode,
            set: {
              id: changeSetId,
              date: "2026-07-10",
              sortOrder: 0,
              setType: "live",
              placeholderLabel: "Synthetic Set 0",
              publicSlug: "concurrent-set-loser",
              artists: [],
            },
          },
          ctx.actor,
        ).then(
          () => ({ ok: true as const, error: null }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
    });
    expect(changeOutcome.ok).toBe(false);
    expect(changeOutcome.error).toBeInstanceOf(AppError);
    expect((changeOutcome.error as AppError).reason).toBe(
      "CONSTRAINT_VIOLATION",
    );

    // 2. Concurrent clear attempt is rejected.
    const clearSetId = await createEmptySet(1);
    const { loser: clearOutcome } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          await tx
            .update(outingSet)
            .set({ publicSlug: "concurrent-set-clear" })
            .where(eq(outingSet.id, clearSetId as OutingSetId));
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        upsertOutingSet(
          ctx.db,
          {
            outingId: seeded.shortcode,
            set: {
              id: clearSetId,
              date: "2026-07-10",
              sortOrder: 1,
              setType: "live",
              placeholderLabel: "Synthetic Set 1",
              publicSlug: null,
              artists: [],
            },
          },
          ctx.actor,
        ).then(
          () => ({ ok: true as const, error: null }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
    });
    expect(clearOutcome.ok).toBe(false);
    expect(clearOutcome.error).toBeInstanceOf(AppError);
    expect((clearOutcome.error as AppError).reason).toBe(
      "CONSTRAINT_VIOLATION",
    );

    // 3. Concurrent update omitting publicSlug retains the winner's slug.
    const retainSetId = await createEmptySet(2);
    const { loser: retainOutcome } = await raceUniqueInsert(ctx, {
      winner: ({ releaseSignal, markWinnerReady }) =>
        getDb(ctx.db).transaction(async (tx) => {
          await tx
            .update(outingSet)
            .set({ publicSlug: "concurrent-set-retain" })
            .where(eq(outingSet.id, retainSetId as OutingSetId));
          markWinnerReady();
          await releaseSignal;
        }),
      loser: () =>
        upsertOutingSet(
          ctx.db,
          {
            outingId: seeded.shortcode,
            set: {
              id: retainSetId,
              date: "2026-07-10",
              sortOrder: 2,
              setType: "live",
              stage: "Side Stage",
              placeholderLabel: "Synthetic Set 2",
              artists: [],
            },
          },
          ctx.actor,
        ),
    });
    const retainedSet = retainOutcome.outing.sets.find(
      (set) => set.id === retainSetId,
    );
    expect(retainedSet?.publicSlug).toBe("concurrent-set-retain");
    expect(retainedSet?.stage).toBe("Side Stage");

    const finalOuting = await readOutingById(ctx.db, seeded.id);
    expect(
      finalOuting.sets.find((set) => set.id === changeSetId)?.publicSlug,
    ).toBe("concurrent-set-winner");
    expect(
      finalOuting.sets.find((set) => set.id === clearSetId)?.publicSlug,
    ).toBe("concurrent-set-clear");
    expect(
      finalOuting.sets.find((set) => set.id === retainSetId)?.publicSlug,
    ).toBe("concurrent-set-retain");
  });
});
