import { BROAD_MAIL_DEFERRED_REASON } from "@cubby/schemas/mailbox-research";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import {
  readMailImportSettings,
  setHistoricalMailImport,
  setMailImport,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { setCfEnv } from "~/server/cf-env";
import { MAIL_IMPORT_SETTINGS_ID } from "~/server/db/computed/mail-history";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { appSettings } from "~/server/db/retained-tables";
import { latestSweepMarker } from "~/server/generic/derived/repo/write-capture";
import {
  insertManyWithShortcode,
  insertWithShortcode,
} from "~/server/generic/shortcode/repo/shortcode-utils";
import { captureBackgroundQueue } from "~/server/testing/background-queue";

const TARGET = "email.dataQuality";

// Keep this parser independent of the current schema to simulate a rolled-back worker.
const previousWorkerSettings = z.strictObject({
  enabledMailboxes: z.array(z.string().min(1)),
  historyEnabledAt: z.iso.datetime().nullable().default(null),
  householdReceiptLookupConnections: z.array(z.string()).default([]),
  controlledPauses: z
    .array(
      z.strictObject({
        mailboxId: z.string().min(1),
        enabledBefore: z.boolean(),
      }),
    )
    .optional(),
});

describe("mail source pause and undo", () => {
  const ctx = withTestDb();
  const mailboxId = "synthetic-mailbox";
  const reason = "Waiting for a mailbox review";

  it("lets the previous worker read a new pause and invalidates undo after the previous worker writes", async () => {
    const enabled = await setMailImport(ctx.db, { mailboxId, enabled: true });
    await setMailImport(ctx.db, {
      mailboxId,
      enabled: false,
      sourceControl: {
        intent: "pause",
        reason,
        revision: enabled.mailboxControls![mailboxId]!.revision,
      },
    });
    await setHistoricalMailImport(ctx.db, true);
    const historyEnabled = await readMailImportSettings(ctx.db);
    await setHistoricalMailImport(ctx.db, false, {
      intent: "pause",
      reason,
      revision: historyEnabled.historyControl!.revision,
    });
    const paused = await readMailImportSettings(ctx.db);
    const query = repositoryQueries(ctx.db);
    const [row] = await query
      .select({
        metadata: appSettings.metadata,
        updatedAt: appSettings.updatedAt,
      })
      .from(appSettings)
      .where(eq(appSettings.id, MAIL_IMPORT_SETTINGS_ID));
    const previousSettings = previousWorkerSettings.parse(row?.metadata);
    expect(previousSettings.enabledMailboxes).not.toContain(mailboxId);
    expect(previousSettings.historyEnabledAt).toBeNull();

    // Simulate an old Settings save with the same values and millisecond stamp.
    await query
      .update(appSettings)
      .set({ metadata: previousSettings, updatedAt: row!.updatedAt })
      .where(eq(appSettings.id, MAIL_IMPORT_SETTINGS_ID));
    await expect(
      setMailImport(ctx.db, {
        mailboxId,
        enabled: true,
        sourceControl: {
          intent: "undo",
          revision: paused.mailboxControls![mailboxId]!.revision,
        },
      }),
    ).rejects.toThrow("setting changed");
    await expect(
      setHistoricalMailImport(ctx.db, true, {
        intent: "undo",
        revision: paused.historyControl!.revision,
      }),
    ).rejects.toThrow("setting changed");
    const current = await readMailImportSettings(ctx.db);
    expect(current.enabledMailboxes).not.toContain(mailboxId);
    expect(current.historyEnabledAt).toBeNull();
    expect(current.mailboxControls?.[mailboxId]).toBeUndefined();
    expect(current.historyControl).toBeUndefined();
  });

  it("persists a single winning pause, undoes it once, and refuses a stale pause", async () => {
    const enabled = await setMailImport(ctx.db, { mailboxId, enabled: true });
    const pause = {
      mailboxId,
      enabled: false,
      sourceControl: {
        intent: "pause" as const,
        reason,
        revision: enabled.mailboxControls![mailboxId]!.revision,
      },
    };
    const attempts = await Promise.allSettled([
      setMailImport(ctx.db, pause),
      setMailImport(ctx.db, pause),
    ]);
    expect(attempts.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const saved = await readMailImportSettings(ctx.db);
    expect(saved.enabledMailboxes).not.toContain(mailboxId);
    expect(saved.mailboxControls?.[mailboxId]?.pauseReason).toBe(reason);

    const undo = {
      mailboxId,
      enabled: true,
      sourceControl: {
        intent: "undo" as const,
        revision: saved.mailboxControls![mailboxId]!.revision,
      },
    };
    await setMailImport(ctx.db, undo);
    expect((await readMailImportSettings(ctx.db)).enabledMailboxes).toContain(
      mailboxId,
    );
    await expect(setMailImport(ctx.db, undo)).rejects.toThrow(
      "setting changed",
    );
    await expect(setMailImport(ctx.db, pause)).rejects.toThrow(
      "setting changed",
    );
  });

  it("leaves an ordinary disabled mailbox off, including when Settings supersedes a pause", async () => {
    const enabled = await setMailImport(ctx.db, { mailboxId, enabled: true });
    const paused = await setMailImport(ctx.db, {
      mailboxId,
      enabled: false,
      sourceControl: {
        intent: "pause",
        reason,
        revision: enabled.mailboxControls![mailboxId]!.revision,
      },
    });
    const off = await setMailImport(ctx.db, { mailboxId, enabled: false });
    const undo = (revision: string) =>
      setMailImport(ctx.db, {
        mailboxId,
        enabled: true,
        sourceControl: { intent: "undo", revision },
      });
    await expect(
      undo(paused.mailboxControls![mailboxId]!.revision),
    ).rejects.toThrow("setting changed");
    await expect(
      undo(off.mailboxControls![mailboxId]!.revision),
    ).rejects.toThrow("no matching pause");
    expect(
      (await readMailImportSettings(ctx.db)).enabledMailboxes,
    ).not.toContain(mailboxId);
  });

  it("restores the original history activation and excludes unrelated mailbox writes from the guard", async () => {
    await setHistoricalMailImport(ctx.db, true);
    const enabled = await readMailImportSettings(ctx.db);
    await setHistoricalMailImport(ctx.db, false, {
      intent: "pause",
      reason,
      revision: enabled.historyControl!.revision,
    });
    const paused = await readMailImportSettings(ctx.db);
    expect(paused.historyEnabledAt).toBeNull();
    expect(paused.historyControl?.pauseReason).toBe(reason);
    await setMailImport(ctx.db, { mailboxId, enabled: true });
    await setHistoricalMailImport(ctx.db, true, {
      intent: "undo",
      revision: paused.historyControl!.revision,
    });
    const restored = await readMailImportSettings(ctx.db);
    expect(restored.historyEnabledAt).toBe(enabled.historyEnabledAt);
    expect(restored.historyControl?.pauseReason).toBeNull();
    expect(restored.enabledMailboxes).toContain(mailboxId);
  });
});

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
    expect(await repositoryQueries(ctx.db).select().from(appSettings)).toEqual(
      [],
    );
  });
});
