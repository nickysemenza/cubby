import { kernelStage, type KernelGap } from "@cubby/schemas/kernel/stage";
import { sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { getDb, withTransaction } from "~/server/db/helpers/core";
import { repositoryTransactionOn } from "~/server/db/repository-access.boundary";
import { readWorkStatus } from "~/server/domains/work/service/work-status";
import { recordMergeRedirects } from "~/server/entity-kernel/repo/entity-identity";
import { tombstoneEntityIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  checkWorkItemConsistency,
  needsYou,
  rebuildWorkItems,
  syncWorkItemsForScopes,
} from "~/server/kernel/api";
import { publishWorkGap } from "~/server/kernel/work-publication";

const memberHoldGap = (
  entityId: string,
  label: string,
  since: string,
): KernelGap => ({
  kind: "decision",
  input: label,
  actor: "you",
  workClass: "member_hold",
  holdKind: "identity_ambiguity",
  cause: "synthetic.member-hold",
  roster: "stable",
  since,
  until: null,
  inputHash: null,
  actions: [
    {
      channel: "assignment",
      kind: "set",
      subject: `vendor:${entityId}`,
      field: "notes",
      value: label,
      label: "Confirm choice",
    },
  ],
});

const agentGap = (label: string, since: string): KernelGap => ({
  kind: "decision",
  input: label,
  actor: "agent",
  workClass: "agent_work",
  holdKind: null,
  cause: "synthetic.agent-work",
  roster: "stable",
  since,
  until: null,
  inputHash: null,
  actions: [],
});

describe("WorkItem projection parity (#4194)", () => {
  const ctx = withTestDb();

  it("stays consistent across multi-scope records, merged identities, tombstones, and rebuilds", async () => {
    const survivor = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Projection Survivor",
    });
    const absorbed = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Projection Absorbed",
    });
    const deleted = await createRepoIdentity(ctx, "vendor", {
      name: "Synthetic Projection Deleted",
    });

    // Multi-scope record: both fields and quality publish open gaps for survivor.
    await publishWorkGap(
      ctx.db,
      { kind: "fields", key: `vendor:${survivor.entityId}` },
      memberHoldGap(
        survivor.entityId,
        "Resolve survivor vendor choice",
        "2026-04-10T10:00:00.000Z",
      ),
    );
    await publishWorkGap(
      ctx.db,
      { kind: "productConversion", key: `vendor:${survivor.entityId}` },
      agentGap("Investigate survivor conversion", "2026-04-10T11:00:00.000Z"),
    );
    // Absorbed & deleted entities each get their own open member hold.
    await publishWorkGap(
      ctx.db,
      { kind: "fields", key: `vendor:${absorbed.entityId}` },
      memberHoldGap(
        absorbed.entityId,
        "Resolve absorbed vendor choice",
        "2026-04-10T12:00:00.000Z",
      ),
    );
    await publishWorkGap(
      ctx.db,
      { kind: "fields", key: `vendor:${deleted.entityId}` },
      memberHoldGap(
        deleted.entityId,
        "Resolve deleted vendor choice",
        "2026-04-10T13:00:00.000Z",
      ),
    );

    // Baseline consistency and needsYouCount parity in workQueue.status.
    const initialReport = await checkWorkItemConsistency(ctx.db);
    expect(initialReport).toMatchObject({
      consistent: true,
      missingCount: 0,
      extraCount: 0,
      mismatchedCount: 0,
    });

    const [initialNeedsYou, initialStatus] = await Promise.all([
      needsYou(ctx.db, { summary: true }),
      readWorkStatus(ctx.db, new Date()),
    ]);
    expect(initialStatus.needsYouCount).toBe(initialNeedsYou.count);
    expect(initialNeedsYou.count).toBeGreaterThanOrEqual(3);

    // Merge absorbed -> survivor: choke-point writer removes absorbed's WorkItem.
    await withTransaction(ctx.db, (tx) =>
      recordMergeRedirects(tx, survivor.entityId, [absorbed.entityId]),
    );
    const afterMerge = await checkWorkItemConsistency(ctx.db);
    expect(afterMerge.consistent).toBe(true);
    const afterMergeNeeds = await needsYou(ctx.db, {
      selected: [
        { entity: "vendor", shortcode: survivor.output.id },
        { entity: "vendor", shortcode: absorbed.output.id },
      ],
    });
    expect(afterMergeNeeds.items.map((item) => item.shortcode)).toEqual([
      survivor.output.id,
    ]);

    // Soft-delete entity: tombstoneEntityIdentities choke-point removes its WorkItem.
    await repositoryTransactionOn(ctx.db, (tx) =>
      tombstoneEntityIdentities(tx, [deleted.entityId], new Date()),
    );
    const afterDelete = await checkWorkItemConsistency(ctx.db);
    expect(afterDelete.consistent).toBe(true);
    const afterDeleteStatus = await readWorkStatus(ctx.db, new Date());
    const afterDeleteSummary = await needsYou(ctx.db, { summary: true });
    expect(afterDeleteStatus.needsYouCount).toBe(afterDeleteSummary.count);

    // Simulate out-of-band drift on WorkItem, verify consistency check catches it,
    // and verify rebuildWorkItems restores full parity.
    await getDb(ctx.db).execute(sql`
      DELETE FROM "WorkItem"
      WHERE "scopeKind" = 'fields' AND "scopeKey" = ${`vendor:${survivor.entityId}`}
    `);
    await getDb(ctx.db).execute(sql`
      UPDATE "WorkItem" SET "firstGap" = 'drifted-text'
      WHERE "scopeKind" = 'productConversion' AND "scopeKey" = ${`vendor:${survivor.entityId}`}
    `);
    const drifted = await checkWorkItemConsistency(ctx.db);
    expect(drifted.consistent).toBe(false);
    expect(drifted.missingCount).toBe(1);
    expect(drifted.mismatchedCount).toBe(1);
    expect(drifted.sampleDriftingScopes).toEqual(
      expect.arrayContaining([
        {
          scopeKind: "fields",
          scopeKey: `vendor:${survivor.entityId}`,
          reason: "missing",
        },
        {
          scopeKind: "productConversion",
          scopeKey: `vendor:${survivor.entityId}`,
          reason: "mismatched",
        },
      ]),
    );

    const rebuilt = await rebuildWorkItems(ctx.db);
    expect(rebuilt.rowCount).toBe(drifted.liveCount);
    const afterRebuild = await checkWorkItemConsistency(ctx.db);
    expect(afterRebuild).toMatchObject({
      consistent: true,
      missingCount: 0,
      extraCount: 0,
      mismatchedCount: 0,
    });

    // Multi-gap scope with raw ScopeState + incremental syncWorkItemsForScopes.
    await getDb(ctx.db).execute(sql`
      UPDATE "ScopeState"
      SET stage = ${kernelStage.enum.needs_you},
          gaps = ${JSON.stringify([
            memberHoldGap(
              survivor.entityId,
              "First synthetic choice",
              "2026-04-10T10:00:00.000Z",
            ),
            agentGap("Second synthetic gap", "2026-04-10T10:05:00.000Z"),
          ])}::jsonb
      WHERE "scopeKind" = 'fields' AND "scopeKey" = ${`vendor:${survivor.entityId}`}
    `);
    await syncWorkItemsForScopes(ctx.db, [
      { kind: "fields", key: `vendor:${survivor.entityId}` },
    ]);
    expect((await checkWorkItemConsistency(ctx.db)).consistent).toBe(true);
  });
});
