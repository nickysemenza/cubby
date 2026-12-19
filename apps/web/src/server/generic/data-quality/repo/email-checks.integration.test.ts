import { type QualityTerm, qualityStatusOf } from "@cubby/schemas/data-quality";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { orderMail, run as runTable } from "~/server/db/schema";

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
