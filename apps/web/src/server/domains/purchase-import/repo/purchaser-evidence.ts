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
  parseShortcodeFor,
  type UserId,
  type VendorAccountId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  GROUP_ANSWER_FIELD,
  decisionChannel,
  type GroupAnswer,
} from "@cubby/schemas/kernel/stage";
import type { KernelGapAction } from "@cubby/schemas/kernel/stage";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  distinctSenderDomain,
  senderAddress,
  SHARED_SENDER_DOMAINS,
  vendorWebsiteDomain,
} from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { user } from "~/server/db/auth.schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { decision } from "~/server/db/kernel-schema";
import {
  email,
  ledgerParty,
  purchase,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { orderMail, runOperation } from "~/server/db/schema";
import {
  retainedMailProjection,
  retainedMailJoin,
  type RetainedMail,
} from "~/server/domains/mail/repo/retained-mail";
import { normalizeOrderKey } from "~/server/domains/purchase-import/policy/order-identity";
import { purchaserKey } from "~/server/domains/vendor-account/repo/purchaser-key";
import { updateVendorAccount } from "~/server/domains/vendor-account/repo/vendor-account";
import { createAppError } from "~/server/errors/app-error";
import { recordSubject, resolveForWrite } from "~/server/kernel/api";
import { groupAnswerFor } from "~/server/kernel/keys";

import {
  purchaserProof,
  type PurchaserEvidenceInput,
  type PurchaserProof,
} from "../policy/purchaser-evidence";
import { ensureMailVendorAccount } from "./gmail/mail-account";

/** The Decision field a member's purchaser answer for one Email holds. */
const PURCHASER_DECISION_FIELD = "purchaser";
const purchaserAnswer = z.object({
  partyId: ledgerPartyId,
  checksum: z.string(),
});

/**
 * P1: the newest purchaser assignment for this Email, when a member made it
 * for its current checksum. An answer covers only the Email it names: it is
 * never a precedent for another Email. A Member session's or agent's call
 * never counts (ADR 0031).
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
        eq(decision.slot, PURCHASER_DECISION_FIELD),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id))
    .limit(1);
  const answer = purchaserAnswer.safeParse(row?.value);
  return row?.kind === "set" &&
    row.actorKind === "member" &&
    answer.success &&
    answer.data.checksum === email.checksum
    ? { partyId: answer.data.partyId }
    : null;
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
        : "Resolve the Email unresolved, category identity_ambiguity, question purchaser, for the member to name the purchaser."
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
    allowStanding?: boolean;
  },
): Promise<PurchaserProof> {
  const { senderProofVendor } =
    await import("~/server/domains/purchase-import/repo/import-vendor");
  const [seller] = await getDb(tx)
    .select({ website: vendor.website })
    .from(vendor)
    .where(and(eq(vendor.id, input.vendorId), notDeleted(vendor)))
    .limit(1);
  const address = senderAddress(input.mail?.sender ?? null);
  const site = vendorWebsiteDomain(seller?.website ?? null);
  const sessionSite = input.session
    ? vendorWebsiteDomain(input.session.url)
    : null;
  const direct = purchaserProof({
    ...input,
    session: input.session
      ? {
          partyId: input.session.partyId,
          quote: input.session.quote,
          sellerSite:
            !!site && sessionSite === site && !SHARED_SENDER_DOMAINS.has(site),
        }
      : null,
    // Seller-bound: the sender writes from the Vendor's own website domain,
    // or Sender proof names this Vendor.
    sellerSender:
      !!address &&
      ((!!site &&
        !SHARED_SENDER_DOMAINS.has(site) &&
        distinctSenderDomain(address) === site) ||
        (await senderProofVendor(tx, input.mail?.sender ?? null))?.vendor.id ===
          input.vendorId),
    decision: input.email ? await readPurchaserDecision(tx, input.email) : null,
  });
  if (
    !input.allowStanding ||
    !input.email ||
    input.judgment === "third_party" ||
    ("basis" in direct && direct.basis !== "direct_mail") ||
    ("absent" in direct &&
      (direct.absent === "household_forward" || input.owner?.evidence))
  )
    return direct;
  const current = await readPurchaserGroup(
    tx,
    input.email.emailId,
    input.email.checksum,
    input.htmlText,
  );
  if (
    current?.vendorId !== input.vendorId ||
    current.partyId !== input.sourcePartyId
  )
    return direct;
  const [account] = await getDb(tx)
    .select({ id: vendorAccount.id })
    .from(vendorAccount)
    .where(
      and(
        eq(vendorAccount.vendorId, input.vendorId),
        eq(vendorAccount.ledgerPartyId, input.sourcePartyId),
        eq(vendorAccount.standingMailPurchaser, true),
        notDeleted(vendorAccount),
      ),
    )
    .for("share")
    .limit(1);
  return account
    ? {
        basis: "standing_vendor_account",
        partyId: current.partyId,
        accountId: account.id,
      }
    : direct;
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
  const accountId =
    input.accountId ??
    (proof.basis === "standing_vendor_account" ? proof.accountId : null);
  if (accountId) {
    const [account] = await database
      .select({
        id: vendorAccount.id,
        ledgerPartyId: vendorAccount.ledgerPartyId,
        vendorId: vendorAccount.vendorId,
        standingMailPurchaser: vendorAccount.standingMailPurchaser,
      })
      .from(vendorAccount)
      .where(and(eq(vendorAccount.id, accountId), notDeleted(vendorAccount)))
      .for("share")
      .limit(1);
    if (
      !account ||
      account.ledgerPartyId !== party.id ||
      account.vendorId !== input.vendorId ||
      (proof.basis === "standing_vendor_account" &&
        (account.id !== proof.accountId || !account.standingMailPurchaser))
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

/**
 * Needs you's answers to a purchaser question: one per live household member
 * with a user, each recording that member's purchaser decision for the Email
 * at its current checksum. A verified seller and direct recipient can also
 * establish the standing answer from the original, regardless of when the
 * question was recorded.
 */
export async function purchaserQuestionActions(
  db: Database,
  shortcodes: readonly string[],
  trackAccounts?: (keys: readonly string[]) => Promise<void>,
): Promise<Map<string, KernelGapAction[]>> {
  if (!shortcodes.length) return new Map();
  const database = getDb(db);
  const emails = await database
    .select({
      id: email.id,
      shortcode: email.shortcode,
      checksum: email.checksum,
      original: retainedMailProjection,
    })
    .from(email)
    .leftJoin(
      orderMail,
      and(retainedMailJoin, eq(orderMail.rawChecksum, email.checksum)),
    )
    .where(and(inArray(email.shortcode, [...shortcodes]), notDeleted(email)));
  const [members, outcomes] = await Promise.all([
    database
      .select({
        partyId: ledgerParty.id,
        name: ledgerParty.name,
        shortcode: ledgerParty.shortcode,
        address: user.email,
        addressVerified: user.emailVerified,
      })
      .from(ledgerParty)
      .innerJoin(user, eq(user.id, ledgerParty.userId))
      .where(and(eq(ledgerParty.kind, "member"), notDeleted(ledgerParty)))
      .orderBy(ledgerParty.name, ledgerParty.id),
    currentPurchaserQuestions(
      db,
      emails.map((row) => row.id),
    ),
  ]);
  // SAFETY: A retained Mail id comes from the matched OrderMail row, so
  // every required OrderMail column in the nested projection is present.
  const originals = emails.flatMap((row) =>
    row.original?.id && outcomes.get(row.id)?.checksum === row.checksum
      ? [row.original as RetainedMail]
      : [],
  );
  const { senderProofVendors } = await import("./import-vendor");
  const sellers = await senderProofVendors(
    db,
    originals.map((mail) => mail.sender),
  );
  const groups = new Map(
    originals.flatMap((mail) => {
      const address = senderAddress(mail.sender);
      const seller = address ? sellers.get(address) : undefined;
      const group = provePurchaserGroup(mail, members, seller?.id);
      const recorded = outcomes.get(mail.emailId)?.purchaserGroup;
      return group &&
        (!recorded ||
          (recorded.partyId === group.partyId &&
            recorded.vendorId === group.vendorId))
        ? [[mail.emailId, group] as const]
        : [];
    }),
  );
  await trackAccounts?.(
    [...groups.values()].map(({ partyId, vendorId }) =>
      purchaserKey(partyId, vendorId),
    ),
  );
  const accounts = groups.size
    ? await database
        .select({
          partyId: vendorAccount.ledgerPartyId,
          vendorId: vendorAccount.vendorId,
          updatedAt: vendorAccount.updatedAt,
        })
        .from(vendorAccount)
        .where(
          and(
            inArray(vendorAccount.vendorId, [
              ...new Set([...groups.values()].map((group) => group.vendorId)),
            ]),
            eq(vendorAccount.standingMailPurchaser, true),
            notDeleted(vendorAccount),
          ),
        )
    : [];
  const standingByGroup = new Map(
    accounts.map((account) => [
      purchaserKey(account.partyId, account.vendorId),
      account,
    ]),
  );
  const questions = new Map<string, KernelGapAction[]>();
  for (const row of emails) {
    if (!row.checksum) continue;
    const outcome = outcomes.get(row.id);
    const question = outcome?.checksum === row.checksum ? outcome : undefined;
    const group = groups.get(row.id);
    const standing = group
      ? standingByGroup.get(purchaserKey(group.partyId, group.vendorId))
      : undefined;
    if (standing && question && standing.updatedAt > question.completedAt) {
      questions.set(row.shortcode, []);
      continue;
    }
    questions.set(
      row.shortcode,
      members.flatMap((member): KernelGapAction[] => {
        const exact: KernelGapAction = {
          channel: decisionChannel.enum.assignment,
          kind: "set",
          subject: recordSubject("email", row.id),
          field: PURCHASER_DECISION_FIELD,
          value: { partyId: member.partyId, checksum: row.checksum },
          label: `Bought by ${member.name}`,
        };
        return question &&
          group &&
          !standing &&
          member.partyId === group.partyId
          ? [
              {
                ...exact,
                field: GROUP_ANSWER_FIELD,
                value: groupAnswerFor(
                  "vendorAccount",
                  purchaserKey(group.partyId, group.vendorId),
                  member.shortcode,
                  question.id,
                ),
                label: `Use ${member.name} for this seller's own mail`,
              },
              exact,
            ]
          : [exact];
      }),
    );
  }
  return questions;
}

/** The retained original, its direct recipient and its proven seller define the group. */
export async function readPurchaserGroup(
  db: Database,
  emailId: EmailId,
  checksum: string,
  htmlText?: string | null,
): Promise<{ partyId: LedgerPartyId; vendorId: VendorId } | undefined> {
  const q = getDb(db);
  const [mail] = await q
    .select(retainedMailProjection)
    .from(orderMail)
    .innerJoin(email, retainedMailJoin)
    .where(
      and(
        eq(email.id, emailId),
        eq(email.checksum, checksum),
        eq(orderMail.rawChecksum, checksum),
        notDeleted(email),
      ),
    )
    .limit(1);
  if (!mail) return;
  const members = await q
    .select({
      partyId: ledgerParty.id,
      name: ledgerParty.name,
      address: user.email,
      addressVerified: user.emailVerified,
    })
    .from(ledgerParty)
    .innerJoin(user, eq(user.id, ledgerParty.userId))
    .where(and(eq(ledgerParty.kind, "member"), notDeleted(ledgerParty)));
  if (
    !members.some(
      (row) => row.partyId === mail.ledgerPartyId && row.addressVerified,
    )
  )
    return;
  const { senderProofVendor } =
    await import("~/server/domains/purchase-import/repo/import-vendor");
  const seller = await senderProofVendor(db, mail.sender);
  return provePurchaserGroup(mail, members, seller?.vendor.id, htmlText);
}

/** A member's answer for this original and its seller proof bound a new account. */
export async function provenAccountForEmail(
  db: Database,
  source: { emailId: EmailId; checksum: string },
) {
  const decision = await readPurchaserDecision(db, source);
  if (!decision) return;
  const [mail] = await getDb(db)
    .select(retainedMailProjection)
    .from(orderMail)
    .innerJoin(email, retainedMailJoin)
    .where(
      and(
        eq(email.id, source.emailId),
        eq(email.checksum, source.checksum),
        eq(orderMail.rawChecksum, source.checksum),
        notDeleted(email),
      ),
    )
    .limit(1);
  if (!mail) return;
  const { senderProofVendor } = await import("./import-vendor");
  const seller = await senderProofVendor(db, mail.sender);
  if (!seller || (mail.vendorId && mail.vendorId !== seller.vendor.id)) return;
  return { partyId: decision.partyId, vendorId: seller.vendor.id };
}

function provePurchaserGroup(
  mail: RetainedMail,
  members: readonly {
    partyId: LedgerPartyId;
    name: string;
    address: string;
    addressVerified: boolean;
  }[],
  vendorId?: VendorId,
  htmlText?: string | null,
) {
  if (!vendorId || (mail.vendorId && mail.vendorId !== vendorId)) return;
  const owner = members.find((row) => row.partyId === mail.ledgerPartyId);
  if (!owner?.addressVerified) return;
  const others = members
    .filter((row) => row.partyId !== owner.partyId)
    .map((row) => ({ ...row, addresses: [row.address], mailImport: false }));
  const proof = purchaserProof({
    sourcePartyId: owner.partyId,
    mail,
    htmlText: htmlText ?? mail.content.bodyHtml ?? null,
    owner: {
      evidence: {
        owner: { ...owner, addresses: [owner.address] },
        householdMembers: others,
      },
      members: others,
      warnings: [],
    },
    sellerSender: true,
    orderId: null,
  });
  if ("partyId" in proof && proof.partyId === owner.partyId)
    return { partyId: owner.partyId, vendorId };
}

const recordedPurchaserQuestion = z.object({
  mailOutcome: z.object({
    id: z.string(),
    checksum: z.string(),
    purchaserGroup: z
      .object({ partyId: ledgerPartyId, vendorId: z.string() })
      .optional(),
    judgment: z.object({ question: z.literal("purchaser") }),
  }),
});

async function currentPurchaserQuestion(
  db: Database,
  emailId: EmailId,
  checksum: string,
) {
  const question = (await currentPurchaserQuestions(db, [emailId])).get(
    emailId,
  );
  return question?.checksum === checksum ? question : undefined;
}

async function currentPurchaserQuestions(
  db: Database,
  emailIds: readonly EmailId[],
): Promise<
  Map<
    string,
    z.infer<typeof recordedPurchaserQuestion>["mailOutcome"] & {
      completedAt: Date;
    }
  >
> {
  if (!emailIds.length) return new Map();
  const target = sql<string>`${runOperation.result} #>> '{target,entityId}'`;
  const rows = await getDb(db)
    .selectDistinctOn([target], {
      target,
      result: runOperation.result,
      completedAt: runOperation.completedAt,
    })
    .from(runOperation)
    .where(sql`${runOperation.kind} = ${"target_outcome"}
      AND ${runOperation.state} = ${"completed"}
      AND ${runOperation.result}->'mailOutcome' IS NOT NULL
      AND (${target}) = ANY(${textArrayParam(emailIds)})`)
    .orderBy(target, desc(runOperation.completedAt), desc(runOperation.id));
  return new Map(
    rows.flatMap((row) => {
      const outcome = recordedPurchaserQuestion.safeParse(row.result).data
        ?.mailOutcome;
      return outcome && row.completedAt
        ? [[row.target, { ...outcome, completedAt: row.completedAt }] as const]
        : [];
    }),
  );
}

async function checkedPurchaserGroup(
  db: Database,
  id: EmailId,
  question: z.infer<typeof recordedPurchaserQuestion>["mailOutcome"],
) {
  const current = await readPurchaserGroup(db, id, question.checksum);
  if (
    current &&
    (!question.purchaserGroup ||
      (current.partyId === question.purchaserGroup.partyId &&
        current.vendorId === question.purchaserGroup.vendorId))
  )
    return current;
}

async function standingAccount(
  db: Database,
  group: NonNullable<Awaited<ReturnType<typeof readPurchaserGroup>>>,
) {
  const [account] = await getDb(db)
    .select({
      updatedAt: vendorAccount.updatedAt,
      evidence: sql<string>`'standing-purchaser:' || ${vendorAccount.id}::text || ':' || ${vendorAccount.updatedAt}::text`,
    })
    .from(vendorAccount)
    .where(
      and(
        eq(vendorAccount.ledgerPartyId, group.partyId),
        eq(vendorAccount.vendorId, group.vendorId),
        eq(vendorAccount.standingMailPurchaser, true),
        notDeleted(vendorAccount),
      ),
    )
    .limit(1);
  return account;
}

/** Reopen a held original using the same current proof that offered its group. */
export async function readStandingPurchaserRecheck(
  db: Database,
  id: EmailId,
  checksum: string,
  outcomeId: string,
) {
  const question = await currentPurchaserQuestion(db, id, checksum);
  if (question?.id !== outcomeId) return;
  const group = await checkedPurchaserGroup(db, id, question);
  const account = group ? await standingAccount(db, group) : null;
  if (account && account.updatedAt > question.completedAt) return account;
}

export async function answerStandingPurchaser(
  db: Database,
  actor: import("@cubby/schemas/context").ActorContext,
  subject: string,
  value: GroupAnswer,
) {
  const id = parseEntityId("email", subject.slice("email:".length));
  const [message] = await getDb(db)
    .select({ checksum: email.checksum })
    .from(email)
    .where(and(eq(email.id, id), notDeleted(email)))
    .limit(1);
  const question = message?.checksum
    ? await currentPurchaserQuestion(db, id, message.checksum)
    : null;
  const current = question
    ? await checkedPurchaserGroup(db, id, question)
    : null;
  const [party] = current
    ? await getDb(db)
        .select({ shortcode: ledgerParty.shortcode })
        .from(ledgerParty)
        .where(
          and(eq(ledgerParty.id, current.partyId), notDeleted(ledgerParty)),
        )
        .limit(1)
    : [];
  if (
    !current ||
    !question ||
    !party ||
    value.revision !==
      groupAnswerFor(
        "vendorAccount",
        purchaserKey(current.partyId, current.vendorId),
        party.shortcode,
        question.id,
      ).revision
  )
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "The purchaser evidence changed. Refresh the question.",
    );
  const account = await ensureMailVendorAccount(db, {
    vendorId: current.vendorId,
    ledgerPartyId: current.partyId,
  });
  if (!account.standingMailPurchaser)
    await updateVendorAccount(
      db,
      parseShortcodeFor("vendorAccount", account.shortcode),
      { standingMailPurchaser: true },
      actor,
    );
}
