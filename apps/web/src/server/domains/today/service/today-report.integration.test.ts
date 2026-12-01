import { entitySchema } from "@cubby/schemas/entity-core";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { HOUSEHOLD_PROJECT_SHORTCODE } from "@cubby/schemas/project-fields";
import { testUserId } from "@cubby/schemas/testing";
import { workDiagnosticFacts } from "@cubby/schemas/work-diagnostic-facts";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { todayNeedsYouInput } from "~/contracts/today.contract";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { project } from "~/server/db/schema";

import { readTodayNeedsYou } from "./today-report";

describe("Today report", () => {
  const ctx = withTestDb();

  it("orders tiers, routes private diagnostics to their owner before counting, and keeps ids and cursors stable", async () => {
    // The reserved household anchor carries the published diagnostics.
    const created = await createRepoEntity(ctx, "project", {
      name: "Synthetic diagnostic anchor",
    });
    const [row] = await getDb(ctx.db)
      .select()
      .from(project)
      .where(eq(project.shortcode, created.output.id));
    if (!row) throw new Error("Synthetic project was not persisted");
    const { id: _id, shortcode: _shortcode, ...values } = row;
    const anchor = await insertFieldsFixture(ctx.db, "project", values, {
      generate: (entity) =>
        parseShortcodeFor(entity, HOUSEHOLD_PROJECT_SHORTCODE),
    });

    const mine = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Today member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherUser = testUserId("synthetic-today-other");
    await getDb(ctx.db).insert(user).values({
      id: otherUser,
      name: "Synthetic Today other",
      email: "today-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Today other",
      kind: "member",
      userId: otherUser,
    });
    const ownAccount = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic own account",
      ledgerPartyId: mine.shortcode,
    });
    const otherAccount = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic other account",
      ledgerPartyId: other.shortcode,
    });
    const finding = (key: string, accountId: string) => ({
      key,
      name: `Synthetic finding ${key}`,
      reason: "Synthetic repeated account identity",
      refs: [{ type: "financialAccount" as const, shortcode: accountId }],
    });
    const facts = workDiagnosticFacts.parse({
      counts: { duplicateFinancialAccountSourceAliases: 2 },
      privateEntries: {
        duplicateFinancialAccountSourceAliases: [
          finding("problem:synthetic-own", ownAccount.output.id),
          finding("problem:synthetic-other", otherAccount.output.id),
        ],
      },
    });
    await getDb(ctx.db).execute(sql`
      INSERT INTO "ProjectReadSnapshot" ("entityId", kind, "workDiagnosticFacts", "workDiagnosticFactsComputedAt", "workDiagnosticFactsDecision")
      VALUES (${anchor.id}::uuid, ${entitySchema.enum.project}, ${JSON.stringify(facts)}::jsonb,
        ${new Date().toISOString()}::timestamp, '{"outcome":{"kind":"value"},"provenance":{"kind":"computed"}}'::jsonb)
      ON CONFLICT ("entityId") DO UPDATE SET "workDiagnosticFacts" = excluded."workDiagnosticFacts", "workDiagnosticFactsComputedAt" = excluded."workDiagnosticFactsComputedAt", "workDiagnosticFactsDecision" = excluded."workDiagnosticFactsDecision"`);

    const later = await createRepoEntity(ctx, "task", {
      name: "Synthetic later overdue Task",
      due: { start: "2026-02-01", end: null },
      trade: "other",
    });
    const earlier = await createRepoEntity(ctx, "task", {
      name: "Synthetic earlier overdue Task",
      due: { start: "2026-01-01", end: null },
      trade: "other",
    });

    const read = (
      memberPartyId: typeof mine.id,
      raw: z.input<typeof todayNeedsYouInput> = {},
    ) =>
      readTodayNeedsYou({
        db: ctx.db,
        memberPartyId,
        input: todayNeedsYouInput.parse(raw),
        now: new Date("2026-03-01T12:00:00Z"),
      });

    const first = await read(mine.id);
    const claims = (page: typeof first) =>
      page.rows.filter((row) => row.kind === "duplicate_claim");
    expect(claims(first).map((row) => row.id)).toEqual([
      "duplicate_claim:problem:synthetic-own",
    ]);
    expect(first.counts.duplicate_claim).toBe(1);
    const theirs = await read(other.id);
    expect(claims(theirs).map((row) => row.id)).toEqual([
      "duplicate_claim:problem:synthetic-other",
    ]);
    expect(theirs.counts.duplicate_claim).toBe(1);

    // Overdue (oldest deadline first) before money; ids are stable across reads.
    const ids = first.rows.map((row) => row.id);
    expect(ids.slice(0, 3)).toEqual([
      `overdue_task:${earlier.output.id}`,
      `overdue_task:${later.output.id}`,
      "duplicate_claim:problem:synthetic-own",
    ]);
    expect((await read(mine.id)).rows.map((row) => row.id)).toEqual(ids);

    // A cursor resumes after its row; the kind filter keeps every count.
    const paged = await read(mine.id, { kind: ["overdue_task"], limit: 1 });
    expect(paged.rows.map((row) => row.id)).toEqual([ids[0]]);
    expect(paged.total).toBe(2);
    expect(paged.counts.duplicate_claim).toBe(1);
    const next = await read(mine.id, {
      kind: ["overdue_task"],
      limit: 1,
      cursor: paged.nextCursor ?? undefined,
    });
    expect(next.rows.map((row) => row.id)).toEqual([ids[1]]);
    expect(next.nextCursor).toBeNull();
  });
});
