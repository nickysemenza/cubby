import { buildActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, userId } from "@cubby/schemas/identifiers";

import {
  currentInvestigationConnection,
  findInvestigationConnection,
  investigationOriginalUnavailable,
  selectedInvestigationOriginal,
  type InvestigationGmailContext,
  type InvestigationGmailOriginal,
} from "~/domains/purchase-import/server/repo/gmail/investigation";
import { readEmail } from "~/domains/purchase-import/server/repo/gmail/persistence";
import { hasLiveReclassificationTarget } from "~/domains/purchase-import/server/repo/gmail/reclassify-state";
import type { Database } from "~/server/db/database";

import { ingestGmailMessages } from "./ingest";

/** Retain only the selected original through the mailbox owner's acquisition path. */
export async function acquireInvestigationGmail(
  ctx: InvestigationGmailContext,
  {
    candidate,
    signal,
    assertCurrent,
  }: {
    candidate: InvestigationGmailOriginal;
    signal?: AbortSignal;
    assertCurrent?: (tx: Database) => Promise<void>;
  },
) {
  if (candidate.anchor.kind === "merchant")
    throw investigationOriginalUnavailable();
  const { message, connection, provider } = await selectedInvestigationOriginal(
    ctx,
    candidate,
    signal,
  );
  signal?.throwIfAborted();
  await ingestGmailMessages(ctx.db, provider, {
    ledgerPartyId: connection.ledgerPartyId,
    mailboxId: candidate.mailboxId,
    messageIds: [message.id],
    searchActor: buildActorContext(userId.parse(connection.userId), "system"),
    selectedSearch: {
      message,
      assertCurrent: async (tx) => {
        signal?.throwIfAborted();
        await assertCurrent?.(tx);
        const current = await currentInvestigationConnection(
          { ...ctx, db: tx },
          candidate,
          true,
        );
        if (current.ledgerPartyId !== connection.ledgerPartyId)
          throw investigationOriginalUnavailable();
      },
    },
  });
  const status = await readInvestigationGmailStatus(ctx, { candidate });
  if (status.status === "unavailable") throw investigationOriginalUnavailable();
  return status;
}

/** Read the selected original after its classifier advances, without fetching Gmail again. */
export async function readInvestigationGmailStatus(
  ctx: InvestigationGmailContext,
  { candidate }: { candidate: InvestigationGmailOriginal },
) {
  const unavailable = { status: "unavailable" } as const;
  if (candidate.anchor.kind === "merchant") return unavailable;
  const connection = await findInvestigationConnection(ctx, candidate);
  if (!connection) return unavailable;
  const identity = {
    ledgerPartyId: connection.ledgerPartyId,
    mailboxId: candidate.mailboxId,
    messageId: candidate.messageId,
  };
  const readRetained = async () => {
    const row = await readEmail(ctx.db, identity);
    if (
      !row?.orderMailId ||
      row.checksum !== candidate.checksum ||
      row.deletedAt ||
      row.contentClearedAt ||
      row.status === "deleted" ||
      row.status === "excluded" ||
      row.classification === "unrelated"
    )
      return null;
    return row;
  };
  let retained = await readRetained();
  if (!retained) return unavailable;
  if (
    retained.classification !== "related" &&
    !(await hasLiveReclassificationTarget(
      ctx.db,
      userId.parse(connection.userId),
      retained,
    ))
  ) {
    // The classifier may have published its verdict since the first read.
    retained = await readRetained();
    if (retained?.classification !== "related") return unavailable;
  }
  return {
    status:
      retained.classification === "related"
        ? ("ready" as const)
        : ("classification_pending" as const),
    emailId: parseShortcodeFor("email", retained.shortcode),
    ledgerPartyId: connection.ledgerPartyId,
    checksum: candidate.checksum,
  };
}
