import { BROAD_MAIL_DEFERRED_REASON } from "@cubby/schemas/mailbox-research";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import {
  readMailImportSettings,
  setMailImport,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { account } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import { changeMailImport, mailSourcePauseReview } from "./mail-import-control";

const ctx = withTestDb();
const mailboxId = "synthetic-pause-mailbox";

it("rechecks the visible effect set and can be resumed with the previous Settings switch", async () => {
  const [owner, another] = await Promise.all([
    insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic mailbox member",
      userId: ctx.actor.userId,
    }),
    insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic other member",
    }),
  ]);
  await getDb(ctx.db).insert(account).values({
    id: crypto.randomUUID(),
    accountId: mailboxId,
    providerId: "google",
    userId: ctx.actor.userId,
    updatedAt: new Date(),
  });
  const enabled = await setMailImport(ctx.db, { mailboxId, enabled: true });
  const context = requireActor(
    createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
  );
  const deferred = (ledgerPartyId: typeof owner.id, subject: string) =>
    insertWithShortcode(ctx.db, "email", {
      ledgerPartyId,
      mailboxId,
      subject,
      messageId: crypto.randomUUID(),
      checksum: "e".repeat(64),
      classification: "uncertain",
      classificationReason: BROAD_MAIL_DEFERRED_REASON,
      status: "pending",
    });
  const review = () => mailSourcePauseReview(context, { mailboxId });
  const first = await review();
  await deferred(another.id, "Private synthetic mail");
  expect((await review()).revision).toBe(first.revision);
  const own = await deferred(owner.id, "Synthetic deferred mail");
  const pause = (reviewRevision: string) =>
    changeMailImport(context, {
      mailboxId,
      enabled: false,
      sourceControl: {
        intent: "pause",
        revision: enabled.mailboxControls?.[mailboxId]?.revision ?? null,
        reviewRevision,
        reason: "Check the mailbox",
      },
    });
  await expect(pause(first.revision)).rejects.toThrow(/refresh the review/i);
  expect((await readMailImportSettings(ctx.db)).enabledMailboxes).toContain(
    mailboxId,
  );
  const updated = await review();
  expect(updated.recordCount).toBe(1);
  expect(updated.records).toMatchObject([
    { id: own.shortcode, label: "Synthetic deferred mail" },
  ]);
  await pause(updated.revision);
  expect((await readMailImportSettings(ctx.db)).enabledMailboxes).not.toContain(
    mailboxId,
  );

  // The previous UI sends only the existing Settings switch fields.
  await changeMailImport(context, { mailboxId, enabled: true });
  expect((await readMailImportSettings(ctx.db)).enabledMailboxes).toContain(
    mailboxId,
  );
});
