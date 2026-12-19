import { plotEventsOutputSchema } from "@cubby/schemas/plot";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  outingAttendance,
  outingSet,
  outingSetAttendance,
} from "~/server/db/schema";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { executePlotEvents } from "./events";

describe("attended chart events", () => {
  const ctx = withTestDb();
  it("keeps one overlapping festival band and only the member’s confirmed set days", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Example attendee",
    });
    const guest = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Other attendee",
    });
    const festival = await insertFieldsFixture(ctx.db, "outing", {
      name: "Example festival",
      kind: "festival",
      startDate: "2026-05-29",
      endDate: "2026-06-01",
    });
    const db = getDb(ctx.db);
    await db
      .insert(outingAttendance)
      .values({ outingId: festival.id, ledgerPartyId: member.id });
    for (const [sortOrder, date] of [
      "2026-05-30",
      "2026-05-30",
      "2026-05-31",
    ].entries()) {
      const [set] = await db
        .insert(outingSet)
        .values({ outingId: festival.id, date, sortOrder, setType: "live" })
        .returning({ id: outingSet.id });
      await db.insert(outingSetAttendance).values({
        outingSetId: set!.id,
        ledgerPartyId: sortOrder === 2 ? guest.id : member.id,
      });
    }
    const context = { db: ctx.db } as AuthenticatedOperationContext;
    const input = {
      dateFrom: "2026-05-30",
      dateTo: "2026-06-03",
      member: member.shortcode,
    };
    const output = plotEventsOutputSchema.parse(
      await executePlotEvents(context, input),
    );
    expect(output.events).toEqual([
      {
        outingId: festival.shortcode,
        name: festival.name,
        kind: "festival",
        start: "2026-05-29",
        end: "2026-06-01",
        attendedSetDates: ["2026-05-30"],
      },
    ]);
    expect(
      (await executePlotEvents(context, { ...input, member: guest.shortcode }))
        .events[0]?.attendedSetDates,
    ).toEqual(["2026-05-31"]);
    expect(
      (await executePlotEvents(context, { ...input, dateFrom: "2026-06-02" }))
        .events,
    ).toEqual([]);
  });
});
