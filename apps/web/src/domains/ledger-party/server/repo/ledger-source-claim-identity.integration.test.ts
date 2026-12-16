import {
  ledgerSourceClaimInput,
  type LedgerSourceClaimInput,
} from "@cubby/schemas/ledger-transfer-fields";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  createExpense,
  updateExpense,
} from "~/domains/expense/server/repo/crud";
import {
  createFinancialAccount,
  updateFinancialAccount,
} from "~/domains/financial-account/server/repo/financial-account";
import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import {
  createLedgerTransfer,
  updateLedgerTransfer,
} from "~/domains/ledger-transfer/server/repo/ledger-transfer";
import { unwrapDb } from "~/server/db/helpers/core";
import { ledgerSourceClaim } from "~/server/db/schema";
import { makeExpenseInput } from "~/server/testing/repo.fixtures";

const evidence = {
  amount: 10,
  occurredOn: "2026-08-20",
  description: "Synthetic claim evidence",
  context: null,
  disambiguator: null,
};

/**
 * A client edits a claim by sending back what it read. The read carries `sourceKey` (the hash of
 * the claim's identity) and never the `providerId` it was made from, so the input must accept
 * the key and the server must keep that identity, or reject the edit loudly. Regression: a
 * re-sent claim was rehashed from its evidence, silently minting a second identity.
 */
describe("source claim identity round trip", () => {
  const ctx = withTestDb("mcp");

  const claimOf = (overrides: Partial<LedgerSourceClaimInput> = {}) =>
    ledgerSourceClaimInput.parse({
      source: "synthetic-provider",
      providerId: "synthetic-row-1",
      normalizedEvidence: evidence,
      reconciliation: { decision: "amounts_match" },
      ...overrides,
    });

  const expenseWithProviderClaim = async () => {
    const created = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Identity placeholder",
        cost: 10,
        sourceClaims: [claimOf()],
      }),
      ctx.actor,
    );
    const [read] = created.output.sourceClaims;
    if (!read) throw new Error("expected a claim");
    return { id: created.output.id, read };
  };

  /** What a client sends back: the read claim, clipped to the input's keys. */
  const resend = (
    read: { source: string; sourceKey: string },
    overrides: Partial<LedgerSourceClaimInput> = {},
  ) => ({
    source: read.source,
    sourceKey: read.sourceKey,
    normalizedEvidence: evidence,
    reconciliation: { decision: "amounts_match" as const },
    ...overrides,
  });

  it("keeps the identity of a provider-keyed claim re-sent by its key", async () => {
    const { id, read } = await expenseWithProviderClaim();
    const rows = () =>
      unwrapDb(ctx.db)
        .select({ id: ledgerSourceClaim.id, key: ledgerSourceClaim.sourceKey })
        .from(ledgerSourceClaim)
        .where(eq(ledgerSourceClaim.source, "synthetic-provider"));
    const before = await rows();

    const updated = await updateExpense(
      ctx.db,
      id,
      { sourceClaims: [ledgerSourceClaimInput.parse(resend(read))] },
      ctx.actor,
    );

    expect(updated.output.sourceClaims.map((claim) => claim.sourceKey)).toEqual(
      [read.sourceKey],
    );
    expect(await rows()).toEqual(before);
  });

  it("lets a provider-keyed claim change its reconciliation and its evidence", async () => {
    const { id, read } = await expenseWithProviderClaim();

    const reviewed = await updateExpense(
      ctx.db,
      id,
      {
        cost: 12,
        sourceClaims: [
          ledgerSourceClaimInput.parse(
            resend(read, {
              reconciliation: {
                decision: "accept_target_amount",
                note: "Reviewed against the synthetic receipt",
              },
            }),
          ),
        ],
      },
      ctx.actor,
    );
    expect(reviewed.output.sourceClaims).toMatchObject([
      {
        sourceKey: read.sourceKey,
        reconciliation: { decision: "accept_target_amount" },
      },
    ]);

    // A provider-keyed claim keeps its key through an evidence edit, so the provider id
    // that made it still resolves to this claim and a later import cannot duplicate it.
    const edited = await updateExpense(
      ctx.db,
      id,
      {
        sourceClaims: [
          ledgerSourceClaimInput.parse(
            resend(read, {
              normalizedEvidence: { ...evidence, description: "Edited" },
              reconciliation: {
                decision: "accept_target_amount",
                note: "Reviewed against the synthetic receipt",
              },
            }),
          ),
        ],
      },
      ctx.actor,
    );
    expect(edited.output.sourceClaims).toMatchObject([
      {
        sourceKey: read.sourceKey,
        normalizedEvidence: { description: "Edited" },
      },
    ]);
    const reimported = await updateExpense(
      ctx.db,
      id,
      {
        sourceClaims: [
          claimOf({
            normalizedEvidence: { ...evidence, description: "Edited" },
            reconciliation: {
              decision: "accept_target_amount",
              note: "Reviewed against the synthetic receipt",
            },
          }),
        ],
      },
      ctx.actor,
    );
    expect(reimported.output.sourceClaims).toHaveLength(1);
    expect(reimported.output.sourceClaims[0]?.sourceKey).toBe(read.sourceKey);
  });

  it("re-hashes an evidence-keyed claim in one step when its evidence is edited", async () => {
    const created = await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Evidence-keyed placeholder",
        cost: 10,
        sourceClaims: [claimOf({ providerId: undefined })],
      }),
      ctx.actor,
    );
    const [read] = created.output.sourceClaims;
    if (!read) throw new Error("expected a claim");

    const edited = await updateExpense(
      ctx.db,
      created.output.id,
      {
        sourceClaims: [
          ledgerSourceClaimInput.parse(
            resend(read, {
              normalizedEvidence: { ...evidence, description: "Edited" },
            }),
          ),
        ],
      },
      ctx.actor,
    );

    expect(edited.output.sourceClaims).toHaveLength(1);
    expect(edited.output.sourceClaims[0]?.sourceKey).not.toBe(read.sourceKey);
    // The new key is exactly what a fresh claim with that evidence would get.
    await expect(
      createExpense(
        ctx.db,
        makeExpenseInput({
          name: "Fresh placeholder",
          cost: 10,
          sourceClaims: [
            claimOf({
              providerId: undefined,
              normalizedEvidence: { ...evidence, description: "Edited" },
            }),
          ],
        }),
        ctx.actor,
      ),
      // The edited claim already owns that identity, so a second owner is refused.
    ).rejects.toMatchObject({ reason: "LEDGER_SOURCE_CLAIM_CONFLICT" });
  });

  it("refuses two claims that resolve to one identity", async () => {
    const { id, read } = await expenseWithProviderClaim();
    await expect(
      updateExpense(
        ctx.db,
        id,
        {
          sourceClaims: [ledgerSourceClaimInput.parse(resend(read)), claimOf()],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/repeat an identity/u);
  });

  it("keeps the stored sourceKeyVersion of a claim re-sent by its key", async () => {
    const { id, read } = await expenseWithProviderClaim();
    await unwrapDb(ctx.db)
      .update(ledgerSourceClaim)
      .set({ sourceKeyVersion: 2 })
      .where(eq(ledgerSourceClaim.sourceKey, read.sourceKey));

    const updated = await updateExpense(
      ctx.db,
      id,
      {
        sourceClaims: [
          ledgerSourceClaimInput.parse(
            resend(read, {
              normalizedEvidence: { ...evidence, description: "Edited" },
            }),
          ),
        ],
      },
      ctx.actor,
    );
    expect(updated.output.sourceClaims[0]).toMatchObject({
      sourceKey: read.sourceKey,
      sourceKeyVersion: 2,
    });
  });

  it("rejects a key that no claim on this record holds", async () => {
    const { id, read } = await expenseWithProviderClaim();
    const other = await createExpense(
      ctx.db,
      makeExpenseInput({ name: "Other placeholder", cost: 10 }),
      ctx.actor,
    );

    await expect(
      updateExpense(
        ctx.db,
        other.output.id,
        {
          sourceClaims: [ledgerSourceClaimInput.parse(resend(read))],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/identity/u);
    await expect(
      updateExpense(
        ctx.db,
        id,
        {
          sourceClaims: [
            ledgerSourceClaimInput.parse(
              resend({ source: read.source, sourceKey: "v1:unknown" }),
            ),
          ],
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/identity/u);
  });

  it("round-trips a ledger transfer's claim the same way", async () => {
    const from = await createLedgerParty(
      ctx.db,
      { name: "Synthetic sender", kind: "member", notes: null },
      ctx.actor,
    );
    const to = await createLedgerParty(
      ctx.db,
      { name: "Synthetic receiver", kind: "guest", notes: null },
      ctx.actor,
    );
    const created = await createLedgerTransfer(
      ctx.db,
      {
        fromPartyId: from.output.id,
        toPartyId: to.output.id,
        amount: 10,
        date: "2026-08-20",
        notes: null,
        sourceClaims: [claimOf()],
        evidenceTransactionIds: [],
      },
      ctx.actor,
    );
    const [read] = created.output?.sourceClaims ?? [];
    if (!created.output || !read) throw new Error("expected a claim");

    const updated = await updateLedgerTransfer(
      ctx.db,
      created.output.id,
      { sourceClaims: [ledgerSourceClaimInput.parse(resend(read))] },
      ctx.actor,
    );
    expect(
      updated.output?.sourceClaims.map((claim) => claim.sourceKey),
    ).toEqual([read.sourceKey]);
  });

  it("fixes an account's kind at creation but allows network and provider edits", async () => {
    const created = await createFinancialAccount(
      ctx.db,
      {
        name: "Identity placeholder",
        identity: {
          kind: "credit_card",

          network: "visa",
        },
        primaryCardholderId: null,
        primaryCardholderMode: "inherit",
        authorizedUsers: [],
        fundingPeriods: [],
        cardNumbers: [],

        sourceAliases: [],
        ledgerPartyId: null,
        providerVendorId: null,
        inventoryOwnerDefaultEnabled: false,
        notes: null,
      },
      ctx.actor,
    );
    const id = created.output.id;
    await expect(
      updateFinancialAccount(
        ctx.db,
        id,
        { identity: { kind: "cash" } },
        ctx.actor,
      ),
    ).rejects.toThrow(/fixed at creation/u);
    const provider = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Other Bank",
    });
    const renamed = await updateFinancialAccount(
      ctx.db,
      id,
      {
        identity: {
          kind: "credit_card",

          network: "mastercard",
        },
        providerVendorId: provider.output.id,
      },
      ctx.actor,
    );
    expect(renamed.output).toMatchObject({
      identity: { kind: "credit_card", network: "mastercard" },
      providerVendorId: provider.output.id,
      providerVendorName: "Synthetic Other Bank",
    });
  });
});
