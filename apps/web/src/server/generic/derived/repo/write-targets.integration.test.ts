import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import {
  storedDerived,
  type EntityStoredDerivedDeclaration,
  type StoredInput,
} from "~/server/db/derived-declarations";

import {
  BroadDerivedWrite,
  resolveDependentTargets,
  resolveInputTargets,
} from "./write-targets";

describe("row-limited path steps", () => {
  const ctx = withTestDb();
  const declaration = storedDerived("email", "dataQuality")!;

  async function partyWithSubjects(subjects: readonly (string | null)[]) {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member",
      kind: "member",
    });
    const ids: string[] = [];
    for (const [index, subject] of subjects.entries()) {
      const row = await insertFieldsFixture(ctx.db, "email", {
        ledgerPartyId: party.id,
        mailboxId: "synthetic-mailbox",
        messageId: `${party.id}-${index}`,
        sender: "sender@example.test",
        subject,
        receivedAt: new Date("2026-07-10T10:00:00Z"),
        checksum: `${party.id}-${index}`,
        status: "completed",
      });
      ids.push(row.id);
    }
    return { party, ids };
  }

  const resolve = (partyId: string, column: "id" | "subject", limit: number) =>
    resolveInputTargets(
      ctx.db,
      declaration,
      {
        table: "LedgerParty",
        match: { id: column },
        path: [{ table: "Email", from: "ledgerPartyId", to: column }],
      } satisfies StoredInput,
      { table: "LedgerParty", ids: [partyId], columns: ["name"] },
      limit,
    );

  it("returns every target at the limit and reports one past it as broad", async () => {
    const { party, ids } = await partyWithSubjects(["a", "b", "c"]);
    expect((await resolve(party.id, "id", 3)).toSorted()).toEqual(
      ids.toSorted(),
    );
    await expect(resolve(party.id, "id", 2)).rejects.toThrow(BroadDerivedWrite);

    const dependent = (limit: number) =>
      resolveDependentTargets(
        ctx.db,
        declaration,
        { ...declaration, target: "ledgerParty.synthetic" },
        {
          path: [{ table: "Email", from: "ledgerPartyId", to: "id" }],
        } as EntityStoredDerivedDeclaration["dependsOn"][number],
        [party.id],
        limit,
      );
    expect((await dependent(3)).toSorted()).toEqual(ids.toSorted());
    await expect(dependent(2)).rejects.toThrow(BroadDerivedWrite);
  });

  it("counts neither NULL nor blank values toward the limit", async () => {
    // Blanks sort first, so an unfiltered LIMIT would return them and hide a
    // real value. The last two are blank to JavaScript but not to a bare btrim.
    const blanks = [null, "", "  ", "\t\n", "\u00a0\ufeff"];
    const { party, ids } = await partyWithSubjects([...blanks, "a", "b", "c"]);
    expect((await resolve(party.id, "subject", 3)).toSorted()).toEqual(
      ids.slice(blanks.length).toSorted(),
    );
    await expect(resolve(party.id, "subject", 2)).rejects.toThrow(
      BroadDerivedWrite,
    );
  });
});
