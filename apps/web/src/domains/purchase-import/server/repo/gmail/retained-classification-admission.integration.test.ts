import { createHash } from "node:crypto";

import { mailReclassificationCheckpoint } from "@cubby/schemas/email-actions";
import { retainedMailClassificationWait } from "@cubby/schemas/mailbox-research";
import { mailReclassifyRunInput } from "@cubby/schemas/run-fields";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { writeEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import * as retainedMail from "~/domains/mail/server/repo/retained-mail";
import { mutateWorkPriority } from "~/domains/work/server/repo/work-priority";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import * as runFeature from "~/server/ai/run-feature";
import { account } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { email, run } from "~/server/db/schema";
import { withTestRunExecution } from "~/server/testing/background-queue";

import { retainedMailFixture } from "../../operations/order-import.fixtures";
import { advanceReclassificationRun } from "../../service/gmail/reclassification-run";
import { admitRetainedMailClassification } from "../../service/gmail/retained-classification-admission";
import { setMailImport } from "../mail-import-settings";
import { selectRetainedClassificationTargets } from "./retained-classification-admission";

const mailboxId = "synthetic-mailbox";
const confirmation = "Your synthetic order is confirmed";
const modelAnswer = {
  relevance: "related",
  kind: "order",
  evidence: [{ kind: "confirmation", quote: confirmation }],
};

describe("retained classification snooze", () => {
  const ctx = withTestDb();
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setup() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic member",
      userId: ctx.actor.userId,
    });
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      userId: ctx.actor.userId,
      providerId: "google",
      accountId: mailboxId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId, enabled: true });

    async function original(messageId: string, ageMinutes = 0) {
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId,
        checksum: createHash("sha256").update(messageId).digest("hex"),
        bodyText: `${confirmation}. Synthetic reference: ${messageId}.`,
        receivedAt: new Date(Date.now() - ageMinutes * 60_000),
      });
      await writeEmailStateWhere(
        ctx.db,
        {
          classification: "uncertain",
          classificationStage: "model",
          classificationReason: retainedMailClassificationWait.invalid_evidence,
        },
        eq(email.id, mail.emailId),
      );
      const [row] = await getDb(ctx.db)
        .select({ id: email.id, shortcode: email.shortcode })
        .from(email)
        .where(eq(email.id, mail.emailId));
      return row!;
    }

    const snooze = (id: string) =>
      mutateWorkPriority(ctx.db, ctx.actor, party.id, {
        id,
        check: "email_relevance_undecided",
        intent: "snooze",
        until: new Date(Date.now() + 86_400_000).toISOString(),
        reason: "Synthetic snooze",
        revision: null,
      });
    return { original, snooze, party };
  }

  const admit = () =>
    admitRetainedMailClassification(ctx.db, (work) =>
      withTransactionDatabase(ctx.db, work),
    );
  const runs = () =>
    getDb(ctx.db).select().from(run).where(eq(run.purpose, "mail_reclassify"));
  const advance = (runId: (typeof run.$inferSelect)["id"]) =>
    withTestRunExecution(ctx.db, runId, (attempt) =>
      advanceReclassificationRun(ctx.db, { runId, attempt }),
    );

  it("excludes a target snoozed between selection and admission", async () => {
    const { original, snooze } = await setup();
    const only = await original("snoozed-during-admission");
    let reachedAdmission = false;
    await admitRetainedMailClassification(ctx.db, async (work) => {
      reachedAdmission = true;
      await snooze(only.shortcode);
      return withTransactionDatabase(ctx.db, work);
    });
    expect(reachedAdmission).toBe(true);
    expect(await runs()).toEqual([]);
  });

  it("continues a frozen roster past a snoozed target", async () => {
    const { original, snooze, party } = await setup();
    const sleeping = await original("snoozed-after-freeze");
    const next = await original("next-on-roster", 1);
    await admit();
    const [batch] = await runs();
    expect(
      mailReclassifyRunInput
        .parse(batch?.input)
        .emails.map(({ emailId }) => emailId),
    ).toEqual([sleeping.id, next.id]);
    const { priority } = await snooze(sleeping.shortcode);
    const model = vi
      .spyOn(runFeature, "runStructuredFeature")
      .mockResolvedValue(modelAnswer);

    expect(await advance(batch!.id)).toBe(1);
    expect(model).not.toHaveBeenCalled();
    expect(await advance(batch!.id)).toBe(0);
    expect(model).toHaveBeenCalledTimes(1);
    const [finished] = await runs();
    expect(finished?.status).toBe("completed");
    expect(
      mailReclassificationCheckpoint.parse(finished?.progress).results,
    ).toMatchObject([
      { id: sleeping.shortcode, outcome: "frozen" },
      { id: next.shortcode, outcome: "replaced", classification: "related" },
    ]);
    expect(finished?.input).toEqual(batch?.input);

    await mutateWorkPriority(ctx.db, ctx.actor, party.id, {
      id: sleeping.shortcode,
      check: "email_relevance_undecided",
      intent: "undo",
      reason: "Synthetic snooze undone",
      revision: priority!.revision,
    });
    expect(
      (await selectRetainedClassificationTargets(ctx.db)).map(({ id }) => id),
    ).toEqual([sleeping.id]);
    await admit();
    expect(await runs()).toHaveLength(1);
  });

  it("publishes a classifier request already in flight when the member snoozes", async () => {
    const { original, snooze } = await setup();
    const target = await original("snoozed-during-request");
    await admit();
    const [batch] = await runs();
    const model = vi
      .spyOn(runFeature, "runStructuredFeature")
      .mockImplementationOnce(async () => {
        await snooze(target.shortcode);
        return modelAnswer;
      });

    expect(await advance(batch!.id)).toBe(0);
    expect(model).toHaveBeenCalledTimes(1);
    const [finished] = await runs();
    expect(
      mailReclassificationCheckpoint.parse(finished?.progress).results,
    ).toMatchObject([
      { id: target.shortcode, outcome: "replaced", classification: "related" },
    ]);
  });

  it("rechecks snooze after preparing the original for a request", async () => {
    const { original, snooze } = await setup();
    const target = await original("snoozed-during-preparation");
    await admit();
    const [batch] = await runs();
    const prepare = vi
      .spyOn(retainedMail, "readRetainedMailAttachmentNames")
      .mockImplementationOnce(async () => {
        await snooze(target.shortcode);
        return [];
      });
    const model = vi
      .spyOn(runFeature, "runStructuredFeature")
      .mockResolvedValue(modelAnswer);

    expect(await advance(batch!.id)).toBe(0);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(model).not.toHaveBeenCalled();
    const [finished] = await runs();
    expect(
      mailReclassificationCheckpoint.parse(finished?.progress).results,
    ).toMatchObject([{ id: target.shortcode, outcome: "frozen" }]);
  });
});
