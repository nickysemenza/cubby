import { BROAD_MAIL_DEFERRED_REASON } from "@cubby/schemas/mailbox-research";
import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  readMailImportSettings,
  setHistoricalMailImport,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { setCfEnv } from "~/server/cf-env";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { latestSweepMarker } from "~/server/generic/derived/repo/write-capture";
import {
  insertManyWithShortcode,
  insertWithShortcode,
} from "~/server/generic/shortcode/repo/shortcode-utils";
import { captureBackgroundQueue } from "~/server/testing/background-queue";

const TARGET = "email.dataQuality";

describe("historical mail import's quality sweep", () => {
  const ctx = withTestDb("mcp");
  let queue: ReturnType<typeof captureBackgroundQueue>;
  /** What another connection sees as each message is sent. */
  let sent: { requested: boolean; enabled: boolean }[];
  const historyEnabled = async () =>
    (await readMailImportSettings(ctx.db)).historyEnabledAt !== null;

  beforeEach(async () => {
    queue = captureBackgroundQueue();
    const owner = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic owner",
    });
    await insertManyWithShortcode(
      ctx.db,
      "email",
      Array.from({ length: 251 }, (_, index) => ({
        ledgerPartyId: owner.id,
        mailboxId: "synthetic-mailbox",
        messageId: `synthetic-deferred-${index}`,
        checksum: "d".repeat(64),
        classification: "uncertain" as const,
        classificationReason: BROAD_MAIL_DEFERRED_REASON,
        status: "pending" as const,
      })),
    );
    sent = [];
    setCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          send: async (body: { kind: string }) => {
            if (body.kind !== "derived_target_sweep") return;
            sent.push({
              requested: (await latestSweepMarker(ctx.db, TARGET)) > 0,
              enabled: await historyEnabled(),
            });
          },
        },
      }),
    );
  });
  afterEach(() => queue.restore());

  it("starts once the caller's transaction commits the setting and the request", async () => {
    await withTransactionDatabase(ctx.db, async (tx) => {
      await setHistoricalMailImport(tx, true);
      expect(sent).toEqual([]);
    });
    expect(sent).toEqual([{ requested: true, enabled: true }]);
  });

  it("leaves no setting, request or message after a rollback", async () => {
    await expect(
      withTransactionDatabase(ctx.db, async (tx) => {
        await setHistoricalMailImport(tx, true);
        throw new Error("Synthetic rollback");
      }),
    ).rejects.toThrow("Synthetic rollback");
    expect(sent).toEqual([]);
    expect(await latestSweepMarker(ctx.db, TARGET)).toBe(0);
    expect(await historyEnabled()).toBe(false);
  });
});
