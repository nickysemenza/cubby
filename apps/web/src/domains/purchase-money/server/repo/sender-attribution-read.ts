import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { SenderAttribution } from "@cubby/schemas/mail-coverage";
import {
  vendorEmailSenderList,
  vendorEmailSenderPolicies,
} from "@cubby/schemas/vendor-import-fields";
import { and, arrayOverlaps, or, sql } from "drizzle-orm";
import { z } from "zod";

import { currentMailSourceSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { broadcastSender, senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { senderAddressSql } from "~/server/db/helpers/sender-address";
import type { RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/retained-tables";
type Db = Database | DrizzleTransaction;
export const SENDER_EVIDENCE_PREVIEW_LIMIT = 20;
/**
 * Above this many senders, probing each one's receipts costs more than joining
 * every observation once. Email-first cost grows with each sender's receipts
 * (about 550 buffers per 60 in the integration fixture) while the join is
 * fixed, so ten keeps short lookups on the sender index without letting a page
 * of busy senders outrun a statement timeout.
 */
const OBSERVED_EMAILS_FIRST_ABOVE = 10;

const senderEvidencePreviewRowSchema = z.object({
  emailId: z.string(),
  purchaseId: z.string(),
  vendorId: z.string(),
  vendorName: z.string(),
});

const senderEvidenceRowSchema = senderEvidencePreviewRowSchema.extend({
  sender: z.string(),
});

const senderEvidenceSummaryRowSchema = z.object({
  sender: z.string(),
  evidenceCount: z.number(),
  vendorIds: z.array(z.string()),
  preview: z.array(senderEvidencePreviewRowSchema),
});

type SenderEvidencePreviewRow = z.infer<typeof senderEvidencePreviewRowSchema>;
export type SenderEvidenceRow = z.infer<typeof senderEvidenceRowSchema>;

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
  const policies = vendors.map((row) => {
    const normalized = new Map<string, "learned" | "confirmed" | "excluded">();
    for (const [rawAddress, policy] of Object.entries(
      vendorEmailSenderPolicies.parse(row.policies),
    )) {
      const address = validSenderAddress(rawAddress);
      if (!address) continue;
      const existing = normalized.get(address);
      if (
        !existing ||
        policy === "excluded" ||
        (policy === "confirmed" && existing === "learned")
      )
        normalized.set(address, policy);
    }
    return { ...row, policies: normalized };
  });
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
    for (const [address, policy] of row.policies)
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
    ...new Set([...ownersBySender.keys(), ...evidenceBySender.keys()]),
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
    const ownerPolicy = owner?.policies.get(sender);
    const state = broadcastSender(sender)
      ? "shared"
      : owners.length > 0 &&
          (sellerIds.size > 1 ||
            (ownerPolicy === "learned" && evidenceCount === 0))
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
      origin: owner ? (ownerPolicy === "learned" ? "learned" : "member") : null,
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

const REIMPORT_FILTER_SQL = sql`reimport.channel = ${sql.raw("'assignment'")}
  AND reimport.field = ${sql.raw("'reimport-purchase'")}
  AND reimport.kind = ${sql.raw("'set'")}
  AND reimport.value->>'observationId' IS NOT NULL`;

/**
 * Materialized CTEs for `distinct_evidence` (each accepted receipt's sender,
 * Email, live Purchase and Vendor).
 *
 * - A few senders: collect their Emails from `Email_sender_address_idx`, then
 *   probe each Email's observations, Purchase and Vendor.
 * - Large batches and unscoped reads (`requested` omitted): materialize merged
 *   `Entity` rows via `Entity_mergedIntoId_idx`, join every observation to
 *   `Purchase`/`VendorAccount`/`Vendor` with hash joins, then probe only the
 *   observed `Email` PKs and keep the requested senders. The cost is fixed by
 *   the observation count, so a misjudged busy sender cannot multiply probes.
 */
function distinctEvidenceCtesSql(requested?: readonly string[]) {
  if (requested && requested.length <= OBSERVED_EMAILS_FIRST_ABOVE) {
    return sql`
      scoped_emails AS MATERIALIZED (
        SELECT e.id, e."ledgerPartyId", e.shortcode, e.checksum, e."orderMailId",
          ${senderAddressSql(sql`e.sender`)} AS sender
        FROM "Email" e
        WHERE ${notDeleted("e")}
          AND ${senderAddressSql(sql`e.sender`)} = ANY(${textArrayParam(requested)})
      ),
      distinct_evidence AS (
        SELECT DISTINCT se.sender,
          se.shortcode AS "emailId",
          p.shortcode AS "purchaseId",
          v.shortcode AS "vendorId",
          v.name AS "vendorName"
        FROM (
          SELECT observation."emailId", observation."ledgerPartyId", observation.checksum,
            observation."sourceKind",
            coalesce(owner."mergedIntoId", observation."purchaseId") AS "boundPurchaseId"
          FROM "SourceOrderObservation" observation
          LEFT JOIN "Entity" owner ON owner.id = observation."purchaseId"
          WHERE observation."emailId" = ANY(ARRAY(SELECT id FROM scoped_emails))
          UNION ALL
          SELECT observation."emailId", observation."ledgerPartyId", observation.checksum,
            observation."sourceKind",
            coalesce(owner."mergedIntoId", (reimport.value->>'purchaseId')::uuid) AS "boundPurchaseId"
          FROM "Decision" reimport
          JOIN "SourceOrderObservation" observation
            ON observation.id = (reimport.value->>'observationId')::uuid
          JOIN scoped_emails se_r ON se_r.id = observation."emailId"
          LEFT JOIN "Entity" owner ON owner.id = (reimport.value->>'purchaseId')::uuid
          WHERE ${REIMPORT_FILTER_SQL}
        ) accepted
        INNER JOIN scoped_emails se
          ON se.id = accepted."emailId"
          AND se."ledgerPartyId" = accepted."ledgerPartyId"
          AND ${currentMailSourceSql(sql`accepted`, sql`se`)}
        INNER JOIN "Purchase" p
          ON p.id = accepted."boundPurchaseId" AND ${notDeleted("p")}
        LEFT JOIN "VendorAccount" va
          ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
        INNER JOIN "Vendor" v
          ON v.id = p."vendorId" AND ${notDeleted("v")}
        WHERE (va."ledgerPartyId" IS NULL OR va."ledgerPartyId" = se."ledgerPartyId")
      )`;
  }

  // `= ANY` also rejects the NULL senders the unscoped read filters out.
  const senderScope = requested
    ? sql`= ANY(${textArrayParam(requested)})`
    : sql`IS NOT NULL`;
  return sql`
    merged_entities AS MATERIALIZED (
      SELECT id, "mergedIntoId" FROM "Entity" WHERE "mergedIntoId" IS NOT NULL
    ),
    obs AS MATERIALIZED (
      SELECT accepted."emailId", accepted."ledgerPartyId", accepted.checksum,
        accepted."sourceKind",
        p.shortcode AS "purchaseId",
        v.shortcode AS "vendorId",
        v.name AS "vendorName",
        va."ledgerPartyId" AS "accountPartyId"
      FROM (
        SELECT observation."emailId", observation."ledgerPartyId", observation.checksum,
          observation."sourceKind",
          coalesce(owner."mergedIntoId", observation."purchaseId") AS "boundPurchaseId"
        FROM "SourceOrderObservation" observation
        LEFT JOIN merged_entities owner ON owner.id = observation."purchaseId"
        WHERE observation."emailId" IS NOT NULL
        UNION ALL
        SELECT observation."emailId", observation."ledgerPartyId", observation.checksum,
          observation."sourceKind",
          coalesce(owner."mergedIntoId", (reimport.value->>'purchaseId')::uuid) AS "boundPurchaseId"
        FROM "Decision" reimport
        JOIN "SourceOrderObservation" observation
          ON observation.id = (reimport.value->>'observationId')::uuid
        LEFT JOIN merged_entities owner ON owner.id = (reimport.value->>'purchaseId')::uuid
        WHERE ${REIMPORT_FILTER_SQL}
          AND observation."emailId" IS NOT NULL
      ) accepted
      INNER JOIN "Purchase" p
        ON p.id = accepted."boundPurchaseId" AND ${notDeleted("p")}
      LEFT JOIN "VendorAccount" va
        ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      INNER JOIN "Vendor" v
        ON v.id = p."vendorId" AND ${notDeleted("v")}
    ),
    obs_emails AS MATERIALIZED (
      SELECT e.id, e."ledgerPartyId", e.shortcode, e.checksum, e."orderMailId",
        ${senderAddressSql(sql`e.sender`)} AS sender
      FROM "Email" e
      WHERE e.id = ANY(ARRAY(SELECT DISTINCT "emailId" FROM obs))
        AND ${notDeleted("e")}
        AND ${senderAddressSql(sql`e.sender`)} ${senderScope}
    ),
    distinct_evidence AS (
      SELECT DISTINCT e.sender,
        e.shortcode AS "emailId",
        accepted."purchaseId",
        accepted."vendorId",
        accepted."vendorName"
      FROM obs accepted
      INNER JOIN obs_emails e
        ON e.id = accepted."emailId"
        AND e."ledgerPartyId" = accepted."ledgerPartyId"
        AND (accepted."accountPartyId" IS NULL OR accepted."accountPartyId" = e."ledgerPartyId")
        AND ${currentMailSourceSql(sql`accepted`, sql`e`)}
    )`;
}

/** SQL query for summarized sender evidence; exported for plan/equivalence tests. */
export function senderEvidenceSummaryQuerySql(requested?: readonly string[]) {
  return sql`
    WITH ${distinctEvidenceCtesSql(requested)},
    numbered_evidence AS (
      SELECT sender, "emailId", "purchaseId", "vendorId", "vendorName",
        row_number() OVER (
          PARTITION BY sender
          ORDER BY "emailId", "purchaseId", "vendorId", "vendorName"
        ) AS rn
      FROM distinct_evidence
    )
    SELECT sender,
      count(*)::int AS "evidenceCount",
      array_agg(DISTINCT "vendorId") AS "vendorIds",
      coalesce(
        jsonb_agg(
          jsonb_build_object(
            'emailId', "emailId",
            'purchaseId', "purchaseId",
            'vendorId', "vendorId",
            'vendorName', "vendorName"
          )
          ORDER BY rn
        ) FILTER (WHERE rn <= ${sql.raw(String(SENDER_EVIDENCE_PREVIEW_LIMIT))}),
        '[]'::jsonb
      ) AS preview
    FROM numbered_evidence
    GROUP BY sender
  `;
}

/** Each accepted receipt's sender, Email, live Purchase and Vendor. */
export async function acceptedSenderEvidence(
  client: ReturnType<typeof unwrapDb>,
  requested?: readonly string[],
): Promise<SenderEvidenceRow[]> {
  if (requested && requested.length === 0) return [];
  const rows = await client.execute(
    sql`
      WITH ${distinctEvidenceCtesSql(requested)}
      SELECT sender, "emailId", "purchaseId", "vendorId", "vendorName"
      FROM distinct_evidence
    `,
    "objects",
  );
  return z.array(senderEvidenceRowSchema).parse(rows);
}

export type SenderAttributionDetails = {
  /** Complete distinct configured + accepted Vendor shortcodes (uncapped). */
  allVendorCodes: string[];
  /** Live Vendor shortcodes that explicitly exclude this sender. */
  excludedVendorCodes: string[];
};

/** Whole accepted-source population establishes conflicts; also returns complete uncapped vendor sets and exclusions. */
export async function readSenderAttributionContext(
  db: Db,
  addresses?: readonly string[],
  options?: { preloadedVendors?: readonly SenderAttributionVendorRow[] },
): Promise<{
  attributions: SenderAttribution[];
  detailsBySender: Map<string, SenderAttributionDetails>;
}> {
  const requested = addresses
    ?.map(validSenderAddress)
    .filter((value): value is string => value !== null);
  if (requested && requested.length === 0)
    return { attributions: [], detailsBySender: new Map() };
  const client = unwrapDb(db);
  const vendors =
    options?.preloadedVendors ??
    (await client
      .select({
        code: vendor.shortcode,
        name: vendor.name,
        senders: vendor.orderEmailSenders,
        policies: vendor.orderEmailSenderPolicies,
      })
      .from(vendor)
      .where(
        and(
          notDeleted(vendor),
          // Historical policy keys can have uppercase letters. Include those
          // rules even when neither the exact policy key nor sender list matches.
          requested
            ? or(
                arrayOverlaps(vendor.orderEmailSenders, [...requested]),
                sql`${vendor.orderEmailSenderPolicies} ?| ${textArrayParam(requested)}`,
                sql`EXISTS (
                    SELECT 1 FROM jsonb_object_keys(${vendor.orderEmailSenderPolicies}) AS policy(address)
                    WHERE lower(policy.address) = ANY(${textArrayParam(requested)})
                  )`,
              )
            : undefined,
        ),
      ));
  // Reduce in SQL to one row per sender: full distinct vendor set for conflict
  // detection, exact distinct evidence count, and a capped deterministic
  // preview. The window sort key matches the 5-column DISTINCT key so Postgres
  // can satisfy DISTINCT, row_number(), and GROUP BY without extra passes.
  const rows = await client.execute(
    senderEvidenceSummaryQuerySql(requested),
    "objects",
  );
  const evidence = z.array(senderEvidenceSummaryRowSchema).parse(rows);
  const attributions = buildSenderAttributions(vendors, evidence, requested);

  const allVendorsBySender = new Map<string, Set<string>>();
  const excludedBySender = new Map<string, Set<string>>();
  const addTo = (map: Map<string, Set<string>>, key: string, code: string) => {
    const existing = map.get(key);
    if (existing) existing.add(code);
    else map.set(key, new Set([code]));
  };
  for (const row of vendors) {
    const parsedPolicies = vendorEmailSenderPolicies.parse(row.policies);
    for (const [rawAddress, policy] of Object.entries(parsedPolicies)) {
      const address = validSenderAddress(rawAddress);
      if (address && policy === "excluded")
        addTo(excludedBySender, address, row.code);
    }
    for (const raw of row.senders) {
      const address = validSenderAddress(raw);
      if (address) addTo(allVendorsBySender, address, row.code);
    }
  }
  for (const row of evidence) {
    const address = validSenderAddress(row.sender);
    if (!address) continue;
    for (const code of row.vendorIds) addTo(allVendorsBySender, address, code);
  }
  const detailsBySender = new Map<string, SenderAttributionDetails>();
  for (const attribution of attributions) {
    detailsBySender.set(attribution.sender, {
      allVendorCodes: [
        ...(allVendorsBySender.get(attribution.sender) ?? []),
      ].sort(),
      excludedVendorCodes: [
        ...(excludedBySender.get(attribution.sender) ?? []),
      ].sort(),
    });
  }
  return { attributions, detailsBySender };
}

/** Whole accepted-source population establishes conflicts; only the evidence preview is capped. */
export async function readSenderAttributions(
  db: Db,
  addresses?: readonly string[],
): Promise<SenderAttribution[]> {
  return (await readSenderAttributionContext(db, addresses)).attributions;
}
