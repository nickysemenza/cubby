import type { ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyShortcode, UserId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Atomically maintains the one-login-to-one-member ownership relation. */
export async function setMemberLoginParty(
  db: Database,
  targetUserId: UserId,
  shortcode: LedgerPartyShortcode | null,
  actor: ActorContext,
): Promise<void> {
  await withTransaction(db, async (tx) => {
    // Reconcilers read a party's login; the gate precedes the row locks.
    await enterRemovalGate(tx);
    const [authUser] = await tx
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, targetUserId))
      .limit(1);
    if (!authUser) {
      throw createAppError("CONSTRAINT_VIOLATION", "Login not found.");
    }

    const current = await tx
      .select()
      .from(ledgerParty)
      .where(and(eq(ledgerParty.userId, targetUserId), notDeleted(ledgerParty)))
      .for("update");

    let target: typeof ledgerParty.$inferSelect | null = null;
    if (shortcode) {
      const targetId = await resolveOrThrow(tx, "ledgerParty", shortcode);
      const [row] = await tx
        .select()
        .from(ledgerParty)
        .where(
          and(
            eq(ledgerParty.id, targetId),
            eq(ledgerParty.kind, "member"),
            notDeleted(ledgerParty),
          ),
        )
        .for("update")
        .limit(1);
      if (!row) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Only member ledger parties can be linked to a login.",
        );
      }
      if (row.userId && row.userId !== targetUserId) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "That ledger party is already linked to another login.",
        );
      }
      target = row;
    }

    const now = new Date();
    for (const party of current) {
      if (party.id === target?.id) continue;
      await tx
        .update(ledgerParty)
        .set({ userId: null, updatedAt: now })
        .where(
          and(
            eq(ledgerParty.id, party.id),
            eq(ledgerParty.userId, targetUserId),
          ),
        );
      await logAuditEntry(tx, actor, {
        entityKind: "ledgerParty",
        entityId: party.id,
        action: "update",
        changes: { userId: { from: targetUserId, to: null } },
      });
    }

    if (target && target.userId !== targetUserId) {
      await tx
        .update(ledgerParty)
        .set({ userId: targetUserId, updatedAt: now })
        .where(eq(ledgerParty.id, target.id));
      await logAuditEntry(tx, actor, {
        entityKind: "ledgerParty",
        entityId: target.id,
        action: "update",
        changes: { userId: { from: target.userId, to: targetUserId } },
      });
    }
  });
}
