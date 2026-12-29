import { mailboxDiscoveryProgress } from "@cubby/schemas/mailbox-research";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run } from "~/server/db/schema";
import { parseBackgroundJobMessage } from "~/server/worker/background-jobs";

import { ensureRun } from "./ensure-run";
import {
  countFundingPausedDiscovery,
  releaseFundingPausedDiscovery,
  retryReleasedFundingDiscovery,
} from "./execution-context";

function fundingQueue(send: (message: unknown) => Promise<void>): Env {
  return fromPartial<Env>({
    BACKGROUND_QUEUE: {
      async send(message: unknown) {
        const job = parseBackgroundJobMessage(message);
        if (job?.kind === "run_step" && job.reason === "funding_ready") {
          await send(message);
        }
      },
    },
  });
}

describe("mail discovery funding release", () => {
  const ctx = withTestDb();

  beforeEach(async () => {
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic funding member",
      kind: "member",
      userId: ctx.actor.userId,
    });
  });

  async function pausedDiscovery() {
    const id = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "scheduled",
      execution: false,
      progress: mailboxDiscoveryProgress.parse({ attempt: 1, phase: "paused" }),
      input: {
        emailAuditVersion: 1,
        mailboxId: "synthetic-funding-mailbox",
        scopedQueries: [],
        executionPolicy: "import",
      },
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "paused_auth",
        failureCode: "execution_limit",
        updatedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(run.id, id));
    return id;
  }

  it.each(["queue binding absent", "send rejects"])(
    "retries the committed release when %s",
    async (failure) => {
      const id = await pausedDiscovery();
      const now = new Date();
      const rejectSend = vi.fn(async () => {
        throw new Error("Synthetic queue outage");
      });
      const send = vi.fn(async () => undefined);
      try {
        setCfEnv(
          failure === "queue binding absent"
            ? undefined
            : fundingQueue(rejectSend),
        );
        expect(await countFundingPausedDiscovery(ctx.db, now)).toBe(1);
        expect(await releaseFundingPausedDiscovery(ctx.db, now)).toBe(1);
        expect(rejectSend).toHaveBeenCalledTimes(
          failure === "send rejects" ? 1 : 0,
        );
        expect(await countFundingPausedDiscovery(ctx.db, now)).toBe(0);

        setCfEnv(fundingQueue(send));
        expect(await retryReleasedFundingDiscovery(ctx.db)).toBe(1);
        expect(send).toHaveBeenCalledExactlyOnceWith({
          version: 4,
          kind: "run_step",
          runId: id,
          purpose: "mail_discovery",
          reason: "funding_ready",
        });

        // Queue acceptance alone doesn't consume the intent.
        expect(await retryReleasedFundingDiscovery(ctx.db)).toBe(1);
        expect(send).toHaveBeenCalledTimes(2);

        await getDb(ctx.db)
          .update(run)
          .set({ status: "cancelled", endedAt: now })
          .where(eq(run.id, id));
        expect(await retryReleasedFundingDiscovery(ctx.db)).toBe(0);
        expect(send).toHaveBeenCalledTimes(2);
      } finally {
        setCfEnv(undefined);
      }
    },
  );

  it("does not enqueue a rolled-back release", async () => {
    await pausedDiscovery();
    const now = new Date();
    const send = vi.fn(async () => undefined);
    setCfEnv(fundingQueue(send));
    try {
      await expect(
        withTransactionDatabase(ctx.db, async (tx) => {
          expect(await releaseFundingPausedDiscovery(tx, now)).toBe(1);
          expect(send).not.toHaveBeenCalled();
          throw new Error("Synthetic rollback");
        }),
      ).rejects.toThrow("Synthetic rollback");
      expect(await retryReleasedFundingDiscovery(ctx.db)).toBe(0);
      expect(send).not.toHaveBeenCalled();
      expect(await countFundingPausedDiscovery(ctx.db, now)).toBe(1);
    } finally {
      setCfEnv(undefined);
    }
  });

  it("delivers other releases when a send keeps failing", async () => {
    const failing = await pausedDiscovery();
    const reachable = await pausedDiscovery();
    const now = new Date();
    setCfEnv(undefined);
    expect(await releaseFundingPausedDiscovery(ctx.db, now)).toBe(2);

    const delivered = new Set<string>();
    setCfEnv(
      fundingQueue(async (message) => {
        const job = parseBackgroundJobMessage(message);
        if (job?.kind !== "run_step") throw new Error("Unexpected job");
        if (job.runId === failing)
          throw new Error("Synthetic repeated send failure");
        delivered.add(job.runId);
      }),
    );
    try {
      expect(await retryReleasedFundingDiscovery(ctx.db)).toBe(1);
      expect(delivered).toEqual(new Set([reachable]));
    } finally {
      setCfEnv(undefined);
    }
  });
});
