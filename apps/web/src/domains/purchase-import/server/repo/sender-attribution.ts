import type { ActorContext } from "@cubby/schemas/context";
import type { VendorId } from "@cubby/schemas/identifiers";
import type { SenderAttribution } from "@cubby/schemas/mail-coverage";
import type { setVendorSenderInput } from "@cubby/schemas/vendor";
import { vendorEmailSenderPolicies } from "@cubby/schemas/vendor-import-fields";
import { and, eq, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  isMoreSpecificSiblingVendor,
  siblingRetailerDomains,
} from "~/domains/purchase-money/server/policy/sibling-retailers";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  broadcastSender,
  distinctSenderDomain,
  senderAddress,
  senderDomain,
  SHARED_PLATFORM_DOMAINS,
} from "~/lib/vendor/domains";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { vendor } from "~/server/db/retained-tables";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
type Db = Database | DrizzleTransaction;

/** Acquire in address order before Vendor locks; late receipt learning must never wait on a merger. */
export async function lockSenderAttributionAddress(
  db: Db,
  address: string,
  tryOnly = false,
): Promise<boolean> {
  // Receipt learning and member reassignment can claim the same previously unmapped address.
  const key = `vendor-sender:${address}`;
  const client = unwrapDb(db);
  if (tryOnly) {
    const result = z
      .object({ rows: z.array(z.object({ acquired: z.boolean() })) })
      .parse(
        await client.execute(
          sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS acquired`,
        ),
      ).rows[0];
    if (!result?.acquired) return false;
  } else
    await client.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
    );
  return true;
}

/** On a domain that serves many senders, only a platform's tagged address
 * (`store+<id>@`) names one seller; a member adds any other. */
const namesOneSeller = (address: string): boolean =>
  distinctSenderDomain(address) !== null ||
  (/\+[^@]+@/u.test(address) &&
    SHARED_PLATFORM_DOMAINS.has(senderDomain(address) ?? ""));

async function isLessSpecificSiblingSenderForVendor(
  db: Db,
  address: string,
  vendorId: VendorId,
): Promise<boolean> {
  const domain = distinctSenderDomain(address);
  if (!domain) return false;
  const [row] = await unwrapDb(db)
    .select({
      website: vendor.website,
      browserDomains: vendor.browserDomains,
    })
    .from(vendor)
    .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
    .limit(1);
  if (!row) return false;
  const siblings = siblingRetailerDomains(row);
  if (!siblings.includes(domain)) return false;
  return isMoreSpecificSiblingVendor(row, {
    website: `https://${domain}`,
    browserDomains: [],
  });
}

/** Accepted receipt evidence can add an address that names one seller. A member's
 * exclusion is never automatically reversed. */
export async function learnAcceptedSender(
  db: Db,
  sender: string | null,
  vendorId: VendorId,
  actor: ActorContext,
): Promise<boolean> {
  const address = senderAddress(sender);
  if (!address || !namesOneSeller(address)) return false;
  if (await isLessSpecificSiblingSenderForVendor(db, address, vendorId))
    return false;
  const [proof] = await readSenderAttributions(db, [address]);
  return proof ? learnFromProof(db, proof, vendorId, actor) : false;
}

async function learnFromProof(
  db: Db,
  proof: SenderAttribution,
  vendorId: VendorId,
  actor: ActorContext,
): Promise<boolean> {
  const address = proof.sender;
  if (
    !proof ||
    proof.state !== "unmapped" ||
    proof.evidenceCount === 0 ||
    new Set(proof.evidence.map((item) => item.vendorId)).size !== 1
  )
    return false;
  const client = unwrapDb(db);
  if (!(await lockSenderAttributionAddress(db, address, true))) return false;
  const [row] = await client
    .select()
    .from(vendor)
    .where(and(eq(vendor.id, vendorId), notDeleted(vendor)))
    .for("no key update");
  if (
    !row ||
    proof.evidence[0]?.vendorId !== row.shortcode ||
    row.orderEmailSenders.length >= 50
  )
    return false;
  const policies = vendorEmailSenderPolicies.parse(
    row.orderEmailSenderPolicies,
  );
  if (
    policies[address] === "excluded" ||
    row.orderEmailSenders.some((value) => senderAddress(value) === address)
  )
    return false;
  // Recheck both ownership and the positive evidence after acquiring the lock.
  const [current] = await readSenderAttributions(db, [address]);
  if (
    !current ||
    current.state !== "unmapped" ||
    current.evidenceCount === 0 ||
    current.evidence[0]?.vendorId !== row.shortcode ||
    current.evidence.some((item) => item.vendorId !== row.shortcode)
  )
    return false;
  const senders = [...new Set([...row.orderEmailSenders, address])];
  await client
    .update(vendor)
    .set({
      orderEmailSenders: senders,
      orderEmailSenderPolicies: { ...policies, [address]: "learned" },
    })
    .where(eq(vendor.id, vendorId));
  await logAuditEntry(db, actor, {
    entityKind: "vendor",
    entityId: vendorId,
    action: "update",
    changes: {
      orderEmailSenders: { from: row.orderEmailSenders, to: senders },
    },
  });
  await recordChange(db, { kind: "source", categories: ["vendor", "email"] });
  return true;
}

/** Optimistic ownership check prevents a stale inspector from silently moving a newer decision. */
export async function setSenderAttribution(
  db: Db,
  input: z.infer<typeof setVendorSenderInput>,
  actor: ActorContext,
): Promise<void> {
  if (broadcastSender(input.sender) && input.vendorId)
    throw new Error(
      "This provider-wide address serves multiple sellers; use receipt-level attribution.",
    );
  const client = unwrapDb(db);
  await lockSenderAttributionAddress(db, input.sender);
  const rows = await client
    .select()
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        or(
          sql`EXISTS (SELECT 1 FROM unnest(${vendor.orderEmailSenders}) AS known(address) WHERE lower(trim(known.address)) = ${input.sender})`,
          input.vendorId ? eq(vendor.shortcode, input.vendorId) : undefined,
        ),
      ),
    )
    .orderBy(vendor.id)
    .for("no key update");
  const owners = rows.filter((row) =>
    row.orderEmailSenders.some(
      (value) => senderAddress(value) === input.sender,
    ),
  );
  if (
    JSON.stringify(owners.map((row) => row.shortcode).sort()) !==
    JSON.stringify([...input.expectedVendorIds].sort())
  )
    throw new Error(
      "Sender attribution changed. Refresh coverage before saving.",
    );
  const target = input.vendorId
    ? rows.find((row) => row.shortcode === input.vendorId)
    : null;
  if (input.vendorId && !target) throw new Error("Vendor not found.");
  for (const row of rows.filter(
    (row) =>
      row.id === target?.id || owners.some((owner) => owner.id === row.id),
  )) {
    const policies = vendorEmailSenderPolicies.parse(
      row.orderEmailSenderPolicies,
    );
    const senders =
      row.id === target?.id
        ? [...new Set([...row.orderEmailSenders, input.sender])]
        : row.orderEmailSenders.filter(
            (address) => senderAddress(address) !== input.sender,
          );
    if (senders.length > 50)
      throw new Error("This Vendor already has fifty sender addresses.");
    policies[input.sender] = row.id === target?.id ? "confirmed" : "excluded";
    await client
      .update(vendor)
      .set({ orderEmailSenders: senders, orderEmailSenderPolicies: policies })
      .where(eq(vendor.id, row.id));
    await logAuditEntry(db, actor, {
      entityKind: "vendor",
      entityId: row.id,
      action: "update",
      changes: {
        orderEmailSenders: { from: row.orderEmailSenders, to: senders },
      },
    });
  }
  await recordChange(db, { kind: "source", categories: ["vendor", "email"] });
}

/** Senders one bootstrap page can learn. */
const LEARN_PAGE = 50;

/**
 * Bootstrap existing accepted receipts without a parallel mapping registry or
 * source rewrite, one page at a time. Return only addresses learned in this pass.
 */
export async function learnAcceptedSenders(
  db: Db,
  actor: ActorContext,
  knownAttributions?: Awaited<ReturnType<typeof readSenderAttributions>>,
): Promise<string[]> {
  const proofs = knownAttributions ?? (await readSenderAttributions(db));
  const candidates = proofs.flatMap((proof) => {
    const code = proof.evidence[0]?.vendorId;
    return proof.state === "unmapped" && code && namesOneSeller(proof.sender)
      ? [{ proof, code }]
      : [];
  });
  if (!candidates.length) return [];

  const client = unwrapDb(db);
  const vendors = await client
    .select({
      id: vendor.id,
      code: vendor.shortcode,
      website: vendor.website,
      browserDomains: vendor.browserDomains,
      senderCount: sql<number>`cardinality(${vendor.orderEmailSenders})`,
    })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        sql`${vendor.shortcode} = ANY(${textArrayParam(candidates.map(({ code }) => code))})`,
      ),
    );
  const vendorByCode = new Map(vendors.map((row) => [row.code, row]));
  const eligibleCandidates = candidates.filter(({ proof, code }) => {
    const row = vendorByCode.get(code);
    if (!row) return false;
    const domain = distinctSenderDomain(proof.sender);
    if (
      domain &&
      siblingRetailerDomains(row).includes(domain) &&
      isMoreSpecificSiblingVendor(row, {
        website: `https://${domain}`,
        browserDomains: [],
      })
    )
      return false;
    return true;
  });
  if (!eligibleCandidates.length) return [];
  const capacity = new Map(
    vendors.map(({ code, id, senderCount }) => [
      code,
      { id, remaining: 50 - senderCount },
    ]),
  );
  // Allocate Vendor slots in proof order, then acquire address locks in order.
  const eligible = eligibleCandidates
    .flatMap(({ proof, code }) => {
      const seller = capacity.get(code);
      if (!seller || seller.remaining <= 0) return [];
      seller.remaining--;
      return [{ proof, vendorId: seller.id }];
    })
    .sort((a, b) => a.proof.sender.localeCompare(b.proof.sender))
    .slice(0, LEARN_PAGE);
  for (const { proof } of eligible)
    await lockSenderAttributionAddress(db, proof.sender);
  const learned: string[] = [];
  for (const { proof, vendorId } of eligible) {
    if (await learnFromProof(db, proof, vendorId, actor))
      learned.push(proof.sender);
  }
  return learned;
}
