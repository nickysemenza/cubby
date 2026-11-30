/**
 * The writer's purchaser check: inside the writer transaction, after the
 * household gate, before any Vendor Account upsert or link-derived binding.
 * Owner evidence (Gmail profile addresses) is read before the transaction;
 * here only the member decision, the purchaser party and the target
 * account's effective owner are re-read, with no provider call.
 */
import {
  type EmailId,
  type LedgerPartyId,
  ledgerPartyId,
  parseEntityId,
  type UserId,
  type VendorAccountId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { decisionChannel } from "@cubby/schemas/kernel/stage";
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";

import {
  distinctSenderDomain,
  senderAddress,
  SHARED_SENDER_DOMAINS,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { decision } from "~/server/db/kernel-schema";
import {
  ledgerParty,
  purchase,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { recordSubject, resolveForWrite } from "~/server/kernel/api";

import { normalizeOrderKey } from "../policy/order-identity";
import {
  purchaserProof,
  type PurchaserEvidenceInput,
  type PurchaserProof,
} from "../policy/purchaser-evidence";
import { ensureMailVendorAccount } from "./gmail/mail-account";

/** The Decision slot a member's purchaser answer for one Email checksum holds. */
const purchaserDecisionSlot = (checksum: string) => `purchaser:${checksum}`;

/**
 * P1: the newest purchaser assignment for this Email at this checksum, when a
 * member made it. A Member session's or agent's call never counts (ADR 0031).
 */
async function readPurchaserDecision(
  db: Database,
  email: { emailId: EmailId; checksum: string },
): Promise<{ partyId: LedgerPartyId } | null> {
  const [row] = await getDb(db)
    .select({
      kind: decision.kind,
      value: decision.value,
      actorKind: decision.actorKind,
    })
    .from(decision)
    .where(
      and(
        eq(decision.subject, recordSubject("email", email.emailId)),
        eq(decision.channel, decisionChannel.enum.assignment),
        eq(decision.slot, purchaserDecisionSlot(email.checksum)),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id))
    .limit(1);
  const partyId = ledgerPartyId.safeParse(row?.value);
  return row?.kind === "set" && row.actorKind === "member" && partyId.success
    ? { partyId: partyId.data }
    : purchaserPrecedent(email);
}

/**
 * TODO(sub-lane β): a member's cluster precedent (`precedent:<clusterKey>`,
 * recorded by `machinery.decideCluster`) covering this Email's
 * `(vendor, sender class)` cluster also counts as P1. Absent until that lands.
 */
function purchaserPrecedent(_email: {
  emailId: EmailId;
  checksum: string;
}): { partyId: LedgerPartyId } | null {
  return null;
}

const purchaserEvidenceRequired = (
  absent: "household_forward" | "ambiguous",
  detail: string,
) =>
  createAppError(
    "PURCHASER_EVIDENCE_REQUIRED",
    `absent=${absent}: ${detail} ${
      absent === "household_forward"
        ? "Resolve the Email unresolved, category missing_evidence, waiting on the order: the other member's Mail import imports the original."
        : "Resolve the Email unresolved, category identity_ambiguity, for the member to name the purchaser."
    }`,
  );

/**
 * The proof for one source, with P1 read under this transaction. Callers
 * pass everything else as read before the transaction.
 */
export async function readPurchaserProof(
  tx: Database,
  input: Omit<
    PurchaserEvidenceInput,
    "decision" | "session" | "sellerSender"
  > & {
    vendorId: VendorId;
    session: { partyId: LedgerPartyId; url: string; quote: string } | null;
    email: { emailId: EmailId; checksum: string } | null;
  },
): Promise<PurchaserProof> {
  const { senderProofVendor } = await import("./import-vendor");
  const [seller] = await getDb(tx)
    .select({ website: vendor.website })
    .from(vendor)
    .where(eq(vendor.id, input.vendorId))
    .limit(1);
  const site = vendorWebsiteDomain(seller?.website ?? null);
  const sessionSite = input.session
    ? vendorWebsiteDomain(input.session.url)
    : null;
  return purchaserProof({
    ...input,
    session: input.session
      ? {
          partyId: input.session.partyId,
          quote: input.session.quote,
          sellerSite:
            !!site && sessionSite === site && !SHARED_SENDER_DOMAINS.has(site),
        }
      : null,
    // Seller-bound: the sender proves this Vendor, or writes from the
    // Vendor's own website domain.
    sellerSender: input.mail
      ? (!!site &&
          !SHARED_SENDER_DOMAINS.has(site) &&
          distinctSenderDomain(senderAddress(input.mail.sender) ?? "") ===
            site) ||
        (await senderProofVendor(tx, input.mail.sender))?.vendor.id ===
          input.vendorId
      : false,
    decision: input.email ? await readPurchaserDecision(tx, input.email) : null,
  });
}

/**
 * The Vendor Account a proven purchaser's evidence binds, created only on
 * proof. Refuses an absent proof, a purchaser who is no longer a live member
 * with a user (or, for P2, is not the caller), an absorbed Vendor, and a
 * Run-supplied account whose effective owner is another member or Vendor.
 */
export async function assertPurchaserBinding(
  tx: Database,
  input: {
    vendorId: VendorId;
    proof: PurchaserProof;
    actorUserId: UserId;
    accountId?: VendorAccountId | null;
  },
): Promise<{
  accountId: VendorAccountId;
  partyId: LedgerPartyId;
}> {
  const { proof } = input;
  if ("absent" in proof)
    throw purchaserEvidenceRequired(
      proof.absent,
      "Cubby has no evidence that a specific member bought this order: mailbox custody, a forward or a Cc copy never proves the purchaser.",
    );
  const database = getDb(tx);
  const [party] = await database
    .select({ id: ledgerParty.id, userId: ledgerParty.userId })
    .from(ledgerParty)
    .innerJoin(user, eq(user.id, ledgerParty.userId))
    .where(
      and(
        eq(ledgerParty.id, proof.partyId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .limit(1);
  if (!party)
    throw purchaserEvidenceRequired(
      "ambiguous",
      "The proven purchaser is no longer a live household member.",
    );
  if (
    proof.basis === "authenticated_account" &&
    party.userId !== input.actorUserId
  )
    throw purchaserEvidenceRequired(
      "ambiguous",
      "A signed-in vendor account proves only the calling member's own purchase.",
    );
  // An absorbed Vendor refuses: the binding belongs to its survivor.
  await resolveForWrite(tx, "vendor", input.vendorId);
  if (input.accountId) {
    const [account] = await database
      .select({
        id: vendorAccount.id,
        ledgerPartyId: vendorAccount.ledgerPartyId,
        vendorId: vendorAccount.vendorId,
      })
      .from(vendorAccount)
      .where(
        and(eq(vendorAccount.id, input.accountId), notDeleted(vendorAccount)),
      )
      .for("share")
      .limit(1);
    if (
      !account ||
      account.ledgerPartyId !== party.id ||
      account.vendorId !== input.vendorId
    )
      throw purchaserEvidenceRequired(
        "ambiguous",
        "The Run's Vendor Account is not the proven purchaser's account at this Vendor.",
      );
    return { accountId: account.id, partyId: party.id };
  }
  const account = await ensureMailVendorAccount(tx, {
    vendorId: input.vendorId,
    ledgerPartyId: party.id,
  });
  return { accountId: account.id, partyId: party.id };
}

/**
 * A proven purchaser's evidence never lands on another member's Purchase:
 * the named target, or the live Purchase holding this order id at the
 * Vendor, must be unowned or effectively owned (purchaser override, else
 * Vendor Account member) by the proven purchaser.
 */
export async function assertTargetOwnedBy(
  tx: Database,
  input: {
    vendorId: VendorId;
    orderId: string | null;
    targetPurchaseId: string | null;
    partyId: LedgerPartyId;
  },
): Promise<void> {
  if (!input.targetPurchaseId && !input.orderId) return;
  const rows = await getDb(tx)
    .select({
      owner: sql<
        string | null
      >`coalesce(${purchase.purchaserOverrideId}, ${vendorAccount.ledgerPartyId})`,
      orderId: purchase.orderId,
    })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .where(
      and(
        notDeleted(purchase),
        input.targetPurchaseId
          ? eq(purchase.id, parseEntityId("purchase", input.targetPurchaseId))
          : and(
              eq(purchase.vendorId, input.vendorId),
              isNotNull(purchase.orderId),
            ),
      ),
    );
  const key = input.orderId ? normalizeOrderKey(input.orderId) : null;
  const targets = input.targetPurchaseId
    ? rows
    : rows.filter(
        (row) => row.orderId && normalizeOrderKey(row.orderId) === key,
      );
  if (targets.some((row) => row.owner && row.owner !== input.partyId))
    throw purchaserEvidenceRequired(
      "ambiguous",
      "The order's existing Purchase belongs to another member than the one its evidence names.",
    );
}

/**
 * A Run-supplied Vendor Account for a non-mail source (a member's own vendor
 * export or upload): used only while it is live, the Run member's, and at the
 * order's Vendor; otherwise the order binds no account.
 */
export async function runVendorAccountFor(
  tx: Database,
  input: {
    accountId: VendorAccountId;
    vendorId: VendorId;
    ledgerPartyId: LedgerPartyId;
  },
): Promise<VendorAccountId | null> {
  const [account] = await getDb(tx)
    .select({ id: vendorAccount.id })
    .from(vendorAccount)
    .where(
      and(
        eq(vendorAccount.id, input.accountId),
        eq(vendorAccount.vendorId, input.vendorId),
        eq(vendorAccount.ledgerPartyId, input.ledgerPartyId),
        notDeleted(vendorAccount),
      ),
    )
    .for("share")
    .limit(1);
  return account?.id ?? null;
}
