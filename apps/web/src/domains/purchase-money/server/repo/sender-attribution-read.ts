import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { SenderAttribution } from "@cubby/schemas/mail-coverage";
import {
  vendorEmailSenderList,
  vendorEmailSenderPolicies,
} from "@cubby/schemas/vendor-import-fields";
import { and, arrayOverlaps, eq, or, sql } from "drizzle-orm";

import {
  acceptedOrderPurchasesSql,
  acceptedOrdersForEmailIdsSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import { broadcastSender, senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import type { RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import {
  email,
  purchase,
  vendor,
  vendorAccount,
} from "~/server/db/retained-tables";
type Db = Database | DrizzleTransaction;
const normalizedSender = senderAddressSql(email.sender);
export const SENDER_EVIDENCE_PREVIEW_LIMIT = 20;
const SCOPED_EMAIL_INDEX_THRESHOLD = 50;

type SenderEvidencePreviewRow = {
  emailId: string;
  purchaseId: string;
  vendorId: string;
  vendorName: string;
};

export type SenderEvidenceSummaryRow = {
  sender: string;
  evidenceCount: number;
  vendorIds: string[];
  preview?: SenderEvidencePreviewRow[];
};

export type SenderAttributionVendorRow = {
  code: string;
  name: string;
  senders: readonly string[];
  policies: unknown;
};

const validSenderAddress = (value: string | null) => {
  const parsed = vendorEmailSenderList.element.safeParse(senderAddress(value));
  return parsed.success ? parsed.data : null;
};

/** Single-owner derivation of sender attribution state from Vendor rules and accepted evidence. */
export function buildSenderAttributions(
  vendors: readonly SenderAttributionVendorRow[],
  evidence: readonly SenderEvidenceSummaryRow[],
  addresses?: readonly string[],
): SenderAttribution[] {
  const requested = addresses
    ?.map(validSenderAddress)
    .filter((value): value is string => value !== null);
  if (requested && requested.length === 0) return [];
  const policies = vendors.map((row) => ({
    ...row,
    policies: vendorEmailSenderPolicies.parse(row.policies),
  }));
  const ownersBySender = new Map<string, typeof policies>();
  const evidenceBySender = new Map<
    string,
    {
      evidenceCount: number;
      vendorIds: Set<string>;
      preview: SenderEvidencePreviewRow[];
    }
  >();
  const excludedSenders = new Set<string>();
  for (const row of policies) {
    for (const [address, policy] of Object.entries(row.policies))
      if (policy === "excluded") excludedSenders.add(address);
    for (const address of new Set(
      row.senders
        .map(validSenderAddress)
        .filter((value): value is string => value !== null),
    )) {
      const owners = ownersBySender.get(address);
      if (owners) owners.push(row);
      else ownersBySender.set(address, [row]);
    }
  }
  for (const row of evidence) {
    const address = validSenderAddress(row.sender);
    if (!address) continue;
    const preview = row.preview ?? [];
    const existing = evidenceBySender.get(address);
    if (existing) {
      // Different SQL normalized senders come from distinct Email rows (and
      // thus disjoint email.shortcode values), so if two ever fold into one JS
      // validAddress, counts add and vendor sets union cleanly.
      existing.evidenceCount += row.evidenceCount;
      for (const vendorId of row.vendorIds) existing.vendorIds.add(vendorId);
      if (existing.preview.length < SENDER_EVIDENCE_PREVIEW_LIMIT) {
        existing.preview.push(
          ...preview.slice(
            0,
            SENDER_EVIDENCE_PREVIEW_LIMIT - existing.preview.length,
          ),
        );
      }
    } else {
      evidenceBySender.set(address, {
        evidenceCount: row.evidenceCount,
        vendorIds: new Set(row.vendorIds),
        preview: preview.slice(0, SENDER_EVIDENCE_PREVIEW_LIMIT),
      });
    }
  }
  const senders = requested ?? [
    ...new Set([
      ...vendors.flatMap((row) =>
        row.senders
          .map(validSenderAddress)
          .filter((value): value is string => value !== null),
      ),
      ...evidenceBySender.keys(),
    ]),
  ];
  return senders.map((sender) => {
    const owners = ownersBySender.get(sender) ?? [];
    const summary = evidenceBySender.get(sender);
    const evidenceCount = summary?.evidenceCount ?? 0;
    const sellerIds = new Set([
      ...owners.map((row) => row.code),
      ...(summary?.vendorIds ?? []),
    ]);
    const excluded = excludedSenders.has(sender);
    const owner = owners.length === 1 ? owners[0] : undefined;
    const state = broadcastSender(sender)
      ? "shared"
      : owners.length > 0 &&
          (sellerIds.size > 1 ||
            (owner?.policies[sender] === "learned" && evidenceCount === 0))
        ? "disputed"
        : owners.length === 0 && sellerIds.size > 1
          ? "shared"
          : owner
            ? "verified"
            : excluded
              ? "excluded"
              : "unmapped";
    return {
      sender,
      state,
      origin: owner
        ? owner.policies[sender] === "learned"
          ? "learned"
          : "member"
        : null,
      vendorId:
        state === "verified" && owner
          ? parseShortcodeFor("vendor", owner.code)
          : null,
      vendors: owners.map((row) => ({
        id: parseShortcodeFor("vendor", row.code),
        name: row.name,
      })),
      evidenceCount,
      evidence: (summary?.preview ?? []).map(
        ({ emailId, purchaseId, vendorId, vendorName }) => ({
          emailId: parseShortcodeFor("email", emailId),
          purchaseId: parseShortcodeFor("purchase", purchaseId),
          vendorId: parseShortcodeFor("vendor", vendorId),
          vendorName,
        }),
      ),
    };
  });
}

/** Each accepted receipt's sender, Email, live Purchase and Vendor. */
function acceptedSenderEvidence(
  client: ReturnType<typeof unwrapDb>,
  requested?: readonly string[],
) {
  // For small batches (e.g. a single email or SERIALIZABLE page), scope
  // SourceOrderObservation through `Email_sender_address_idx` ->
  // `SourceOrderObservation_email_idx`. For large address sets (>50), scanning
  // SourceOrderObservation directly avoids probing thousands of unrelated
  // Email rows for every sender.
  const acceptedSource =
    requested && requested.length <= SCOPED_EMAIL_INDEX_THRESHOLD
      ? acceptedOrdersForEmailIdsSql(
          sql`SELECT e.id FROM "Email" e WHERE ${notDeleted("e")} AND ${senderAddressSql(sql`e.sender`)} = ANY(${textArrayParam(requested)})`,
        )
      : acceptedOrderPurchasesSql;
  return client
    .selectDistinct({
      sender: sql<string>`${normalizedSender}`.as("sender"),
      emailId: sql<string>`${email.shortcode}`.as("emailId"),
      purchaseId: sql<string>`${purchase.shortcode}`.as("purchaseId"),
      vendorId: sql<string>`${vendor.shortcode}`.as("vendorId"),
      vendorName: sql<string>`${vendor.name}`.as("vendorName"),
    })
    .from(sql`${acceptedSource} accepted`)
    .innerJoin(
      email,
      and(
        sql`${email.id} = accepted."emailId"`,
        sql`${email.ledgerPartyId} = accepted."ledgerPartyId"`,
        sql`accepted.checksum IS NOT DISTINCT FROM ${email.checksum}`,
        notDeleted(email),
      ),
    )
    .innerJoin(
      purchase,
      and(
        sql`${purchase.id} = accepted."boundPurchaseId"`,
        notDeleted(purchase),
      ),
    )
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .innerJoin(
      vendor,
      and(eq(vendor.id, purchase.vendorId), notDeleted(vendor)),
    )
    .where(
      and(
        sql`accepted."emailId" IS NOT NULL`,
        sql`(${vendorAccount.ledgerPartyId} IS NULL OR ${vendorAccount.ledgerPartyId} = ${email.ledgerPartyId})`,
        requested
          ? sql`${normalizedSender} = ANY(${textArrayParam(requested)})`
          : sql`${normalizedSender} IS NOT NULL`,
      ),
    );
}

/** How many accepted Emails from an address each Vendor's live Purchases have. */
export async function readSenderVendorMails(db: Db, address: string) {
  const client = unwrapDb(db);
  const evidence = client
    .$with("sender_evidence")
    .as(acceptedSenderEvidence(client, [address]));
  return client
    .with(evidence)
    .select({
      vendorId: evidence.vendorId,
      mails: sql<number>`count(DISTINCT ${evidence.emailId})::int`,
    })
    .from(evidence)
    .groupBy(evidence.vendorId);
}

/** Whole accepted-source population establishes conflicts; only the evidence preview is capped. */
export async function readSenderAttributions(
  db: Db,
  addresses?: readonly string[],
): Promise<SenderAttribution[]> {
  const requested = addresses
    ?.map(validSenderAddress)
    .filter((value): value is string => value !== null);
  if (requested && requested.length === 0) return [];
  const client = unwrapDb(db);
  const vendors = await client
    .select({
      id: vendor.id,
      code: vendor.shortcode,
      name: vendor.name,
      senders: vendor.orderEmailSenders,
      policies: vendor.orderEmailSenderPolicies,
    })
    .from(vendor)
    .where(
      and(
        notDeleted(vendor),
        // Only Vendors naming a requested address can own, dispute or exclude
        // it; GIN-backed, so a SERIALIZABLE caller reads index pages rather
        // than the whole Vendor table.
        requested
          ? requested.length === 0
            ? sql`false`
            : or(
                arrayOverlaps(vendor.orderEmailSenders, [...requested]),
                sql`${vendor.orderEmailSenderPolicies} ?| ${textArrayParam(requested)}`,
              )
          : undefined,
      ),
    );
  const distinctEvidence = client
    .$with("distinct_evidence")
    .as(acceptedSenderEvidence(client, requested));
  // Reduce in SQL to one row per sender: full distinct vendor set for conflict
  // detection, exact distinct evidence count, and a capped deterministic
  // preview. The window sort key matches the 5-column DISTINCT key so Postgres
  // can satisfy DISTINCT, row_number(), and GROUP BY without extra passes.
  const numberedEvidence = client.$with("numbered_evidence").as(
    client
      .select({
        sender: distinctEvidence.sender,
        emailId: distinctEvidence.emailId,
        purchaseId: distinctEvidence.purchaseId,
        vendorId: distinctEvidence.vendorId,
        vendorName: distinctEvidence.vendorName,
        rn: sql<number>`row_number() OVER (PARTITION BY ${distinctEvidence.sender} ORDER BY ${distinctEvidence.emailId}, ${distinctEvidence.purchaseId}, ${distinctEvidence.vendorId}, ${distinctEvidence.vendorName})`.as(
          "rn",
        ),
      })
      .from(distinctEvidence),
  );
  const evidence = await client
    .with(distinctEvidence, numberedEvidence)
    .select({
      sender: numberedEvidence.sender,
      evidenceCount: sql<number>`count(*)::int`,
      vendorIds: sql<
        string[]
      >`array_agg(DISTINCT ${numberedEvidence.vendorId})`,
      preview: sql<SenderEvidencePreviewRow[]>`coalesce(
        jsonb_agg(
          jsonb_build_object(
            'emailId', ${numberedEvidence.emailId},
            'purchaseId', ${numberedEvidence.purchaseId},
            'vendorId', ${numberedEvidence.vendorId},
            'vendorName', ${numberedEvidence.vendorName}
          )
          ORDER BY ${numberedEvidence.rn}
        ) FILTER (WHERE ${numberedEvidence.rn} <= ${sql.raw(String(SENDER_EVIDENCE_PREVIEW_LIMIT))}),
        '[]'::jsonb
      )`,
    })
    .from(numberedEvidence)
    .groupBy(numberedEvidence.sender);
  return buildSenderAttributions(vendors, evidence, requested);
}
