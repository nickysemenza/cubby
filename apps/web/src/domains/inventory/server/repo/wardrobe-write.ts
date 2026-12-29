import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  editWardrobeOut,
  type EditWardrobeInput,
  type EditWardrobeOut,
} from "@cubby/schemas/wardrobe";
import { eq } from "drizzle-orm";

import { discardFromInventoryEntries } from "~/domains/product/server/repo/discard";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { touchUpdatedAt } from "~/server/db/helpers/crud";
import { acquireMoneyLock } from "~/server/db/money-lock";
import { expense, inventoryEntry, product } from "~/server/db/schema";
import { wardrobeWriteReceipt } from "~/server/db/tables/wardrobe-write";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { loadEffectiveInventoryOwnership } from "./ownership";
import {
  emptyWardrobeCare,
  loadWardrobeCare,
  nextWardrobeCare,
  saveWardrobeCare,
  wardrobeCareAfterDiscard,
} from "./wardrobe-care";
import { applyWardrobeCorrection } from "./wardrobe-correction";
import { wardrobeUndoPlan } from "./wardrobe-undo-plan";
import {
  assertWardrobeDependenciesClear,
  wardrobeCareStockEdge,
} from "./wardrobe-write-dependencies";
import { beginWardrobeRequest } from "./wardrobe-write-receipt";
import { changeWardrobeReminder } from "./wardrobe-write-reminder";
import {
  assertWardrobeStock,
  loadWardrobeVersions,
  lockWardrobeProducts,
  lockWardrobeReminders,
  lockWardrobeStock,
  requireWardrobeMember,
  wardrobeHold,
  wardrobeRevision,
  wardrobeStale,
} from "./wardrobe-write-state";

export async function editWardrobe(
  db: Database,
  actor: ActorContext,
  input: EditWardrobeInput,
): Promise<EditWardrobeOut> {
  return withTransaction(db, async (tx) => {
    const transactionDb = databaseForTransaction(tx);
    // The money gate serializes request receipts with their stock and ledger writes.
    await acquireMoneyLock(tx);
    const member = await requireWardrobeMember(tx, actor);
    const { fingerprint, receipt } = await beginWardrobeRequest(
      tx,
      actor,
      input,
    );
    if (receipt) return editWardrobeOut.parse(receipt.result);

    const id = await resolveLiveShortcode(tx, input.inventoryId, "inventory");
    if (!id) throw wardrobeStale();
    const [pointer] = await tx
      .select({ productId: inventoryEntry.productId })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, id));
    if (!pointer) throw wardrobeStale();
    const [variant] = await lockWardrobeProducts(tx, [pointer.productId]);
    const siblings = await lockWardrobeStock(tx, [pointer.productId], [id]);
    const entry = siblings.find((row) => row.id === id);
    if (
      !variant ||
      variant.deletedAt ||
      !entry ||
      entry.deletedAt ||
      entry.amountValue <= 0
    )
      throw wardrobeStale();
    await assertWardrobeStock(tx, id, variant.id);

    const owners = await loadEffectiveInventoryOwnership(tx, [entry]);
    if (owners.get(id)?.effectiveOwner?.id !== member.shortcode)
      throw wardrobeHold("Only the owner can edit this garment in Wardrobe.");
    await lockWardrobeReminders(tx, [id]);
    const versions = await loadWardrobeVersions(transactionDb, [id]);
    if (versions.get(id) !== input.version) throw wardrobeStale();

    const previousCare = (await loadWardrobeCare(transactionDb, [id])).get(id);
    let care = previousCare ?? emptyWardrobeCare;
    let written = { id, shortcode: entry.shortcode };
    let correction = null;
    let exit = null;
    let reminder = null;
    const { change } = input;
    if (change.kind === "correction") {
      const corrected = await applyWardrobeCorrection(
        transactionDb,
        tx,
        actor,
        member,
        entry,
        variant,
        siblings,
        previousCare,
        change,
      );
      correction = corrected.inverse;
      if (corrected.entryId !== id) {
        const [separate] = await tx
          .select({
            id: inventoryEntry.id,
            shortcode: inventoryEntry.shortcode,
          })
          .from(inventoryEntry)
          .where(eq(inventoryEntry.id, corrected.entryId));
        if (!separate) throw wardrobeStale();
        written = separate;
      }
    } else {
      if (change.kind === "discard") {
        if (
          !change.confirmed ||
          entry.amountUnit !== "each" ||
          !Number.isSafeInteger(entry.amountValue) ||
          change.quantity > entry.amountValue
        )
          throw wardrobeHold(
            "Choose the number of pieces that left this stock.",
          );
        if (change.quantity === entry.amountValue)
          await assertWardrobeDependenciesClear(
            tx,
            "inventory",
            id,
            "This stock has linked records. Review them before discarding the last piece.",
            wardrobeCareStockEdge,
          );
        care =
          wardrobeCareAfterDiscard(
            previousCare,
            entry.amountValue,
            change.quantity,
            entry.amountUnit,
          ) ?? emptyWardrobeCare;
      } else if (change.kind === "reminder") {
        if (change.dueDate && care.tailoringCount === 0)
          throw wardrobeHold(
            "Mark a piece as needing tailoring before adding its reminder.",
          );
      } else {
        care = nextWardrobeCare(
          previousCare,
          change,
          entry.amountValue,
          entry.amountUnit,
        );
      }

      const previousReminder = previousCare?.reminder ?? null;
      if (change.kind === "reminder" || (previousReminder && !care.reminder)) {
        const changed = await changeWardrobeReminder(
          transactionDb,
          tx,
          actor,
          member,
          id,
          variant.name,
          previousReminder,
          change.kind === "reminder" ? change.dueDate : null,
        );
        reminder = changed.inverse;
        care = { ...care, reminder: changed.reminder };
      }
      if (change.kind === "discard") {
        const discarded = await discardFromInventoryEntries(
          transactionDb,
          {
            items: [{ inventoryEntryId: id, quantity: change.quantity }],
            date: householdLocalDate(),
            reason: null,
          },
          actor,
        );
        const [line] = discarded.items;
        if (!line) throw wardrobeStale();
        const [saved] = await tx
          .select({ revision: wardrobeRevision(expense) })
          .from(expense)
          .where(eq(expense.id, line.expenseId));
        if (!saved) throw wardrobeStale();
        exit = {
          code: line.expenseShortcode,
          revision: saved.revision,
          amount: entry.amountValue,
        };
      }
      await saveWardrobeCare(transactionDb, id, care);
      if (change.kind !== "discard") {
        await touchUpdatedAt(tx, inventoryEntry, [id]);
        await logAuditEntry(tx, actor, {
          entityKind: "inventory",
          entityId: id,
          action: "update",
          changes: { wardrobeCare: { from: null, to: change.kind } },
        });
      }
    }

    const after = await loadWardrobeVersions(transactionDb, [
      ...new Set([id, written.id]),
    ]);
    const version = after.get(written.id);
    if (!version || !after.has(id)) throw wardrobeStale();
    const [original] = await tx
      .select({ revision: wardrobeRevision(product) })
      .from(product)
      .where(eq(product.id, variant.id));
    if (!original) throw wardrobeStale();
    const result: EditWardrobeOut = {
      inventoryId: parseShortcodeFor("inventory", written.shortcode),
      version,
      undoToken: input.requestId,
    };
    const inverse = wardrobeUndoPlan.parse({
      memberId: member.id,
      stockId: id,
      productId: variant.id,
      productRevision: original.revision,
      versions: [...after],
      care: previousCare ?? null,
      reminder,
      correction,
      exit,
      originalOwner: {
        mode: entry.ownershipMode,
        id: entry.ownerLedgerPartyId,
      },
    });
    await tx.insert(wardrobeWriteReceipt).values({
      userId: actor.userId,
      requestId: input.requestId,
      fingerprint,
      result,
      inverse,
    });
    await recordChange(tx, {
      kind: "source",
      categories: [
        "inventory",
        ...(correction || exit ? ["product" as const] : []),
        ...(exit ? ["expense" as const] : []),
        ...(reminder ? ["task" as const] : []),
      ],
    });
    return result;
  });
}

export { undoWardrobe } from "./wardrobe-undo";
