import { normalizeGtin } from "@cubby/schemas/external-id";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  productId,
  expenseId,
  vendorId,
  vendorAccountId,
  purchaseId,
  emailId,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import {
  vendorWebsiteDomain,
  SHARED_SENDER_DOMAINS,
} from "~/lib/vendor/domains";
import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import {
  email,
  expense,
  inventoryEntry,
  planting,
  shipment,
  sourceTransactionRecord,
  product,
  purchase,
  run,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { loadPrimaryGtins } from "~/server/domains/product/repo/gtin";
import { assertPiRecordLeases } from "~/server/domains/run/repo/member-session";
import { latestWorkClaim } from "~/server/domains/run/repo/run-operation";
import { resolveForRead } from "~/server/kernel/identity";

import { senderProofVendor } from "./import-vendor";

export type PublicResearchSubject = { home: string; gtin: string | null };

async function researchProduct(
  db: Database,
  target: NonNullable<Awaited<ReturnType<typeof resolveForRead>>>,
) {
  const q = getDb(db);
  if (target.entity === "product") return productId.parse(target.id);
  if (target.entity === "expense") {
    const [line] = await q
      .select({ product: expense.productId })
      .from(expense)
      .where(eq(expense.id, expenseId.parse(target.id)));
    return line?.product ?? null;
  } else if (target.entity === "inventory") {
    const [entry] = await q
      .select({ product: inventoryEntry.productId })
      .from(inventoryEntry)
      .where(eq(inventoryEntry.id, parseEntityId("inventory", target.id)));
    return entry?.product ?? null;
  } else if (target.entity === "planting") {
    const [source] = await q
      .select({ product: planting.sourceProductId })
      .from(planting)
      .where(eq(planting.id, parseEntityId("planting", target.id)));
    return source?.product ?? null;
  }
  return null;
}

/** Build the outbound request from retained catalog identity. No model prose crosses this boundary. */
export async function publicResearchSubject(
  db: Database,
  id: RunId,
  record?: string,
): Promise<PublicResearchSubject | null> {
  const q = getDb(db);
  const [owner] = await q
    .select({ user: run.actorUserId, purpose: run.purpose })
    .from(run)
    .where(
      and(
        eq(run.id, id),
        eq(run.status, "running"),
        isNull(run.deletedAt),
        isNull(run.retiredAt),
      ),
    );
  const claim = await latestWorkClaim(q, id);
  if (!owner || !claim) return null;
  let website: string | null = null;
  let barcode: string | null = null;
  if (owner.purpose === "mail_import") {
    const source = z
      .object({
        kind: z.literal("email"),
        email: z.object({
          mailboxId: z.string(),
          messageId: z.string(),
          checksum: z.string(),
        }),
      })
      .safeParse(claim.result).data?.email;
    if (!source) return null;
    const [original] = await q
      .select({ sender: email.sender })
      .from(email)
      .where(
        and(
          eq(email.runId, id),
          eq(email.mailboxId, source.mailboxId),
          eq(email.messageId, source.messageId),
          eq(email.checksum, source.checksum),
          eq(email.status, "researching"),
          isNull(email.deletedAt),
        ),
      );
    const seller = original && (await senderProofVendor(db, original.sender));
    if (seller)
      website =
        (
          await q
            .select({ site: vendor.website })
            .from(vendor)
            .where(eq(vendor.id, seller.vendor.id))
        )[0]?.site ?? null;
  } else if (owner.purpose === "agent_work" && record) {
    const target = await resolveForRead(db, record);
    if (!target || target.shortcode !== record) return null;
    await assertPiRecordLeases(db, id, owner.user, [
      { entity: target.entity, id: record },
    ]);
    const item = await researchProduct(db, target);
    if (item) {
      barcode = normalizeGtin(
        (await loadPrimaryGtins(db, [item])).get(item) ?? "",
      );
      const [maker] = await q
        .select({ site: vendor.website })
        .from(product)
        .innerJoin(vendor, eq(vendor.id, product.brandId))
        .where(
          and(
            eq(product.id, item),
            isNull(product.deletedAt),
            isNull(vendor.deletedAt),
          ),
        );
      website = maker?.site ?? null;
    } else if (target.entity === "email") {
      const [original] = await q
        .select({ sender: email.sender })
        .from(email)
        .where(
          and(eq(email.id, emailId.parse(target.id)), isNull(email.deletedAt)),
        );
      const seller = original && (await senderProofVendor(db, original.sender));
      if (seller)
        website =
          (
            await q
              .select({ site: vendor.website })
              .from(vendor)
              .where(
                and(eq(vendor.id, seller.vendor.id), isNull(vendor.deletedAt)),
              )
          )[0]?.site ?? null;
    } else if (target.entity === "shipment") {
      const [carrier] = await q
        .select({ site: vendor.website })
        .from(shipment)
        .innerJoin(vendor, eq(shipment.carrierId, vendor.id))
        .where(
          and(
            eq(shipment.id, parseEntityId("shipment", target.id)),
            isNull(vendor.deletedAt),
          ),
        );
      website = carrier?.site ?? null;
    } else if (target.entity === "sourceTransactionRecord") {
      // Match inside the household. Only an unambiguous registered public site can leave it.
      const merchants = await q
        .select({ site: vendor.website })
        .from(sourceTransactionRecord)
        .innerJoin(vendor, eq(sourceTransactionRecord.merchant, vendor.name))
        .where(
          and(
            eq(
              sourceTransactionRecord.id,
              parseEntityId("sourceTransactionRecord", target.id),
            ),
            isNull(vendor.deletedAt),
          ),
        )
        .limit(2);
      website = merchants.length === 1 ? (merchants[0]?.site ?? null) : null;
    } else if (target.entity === "vendor") {
      website =
        (
          await q
            .select({ site: vendor.website })
            .from(vendor)
            .where(eq(vendor.id, vendorId.parse(target.id)))
        )[0]?.site ?? null;
    } else if (
      target.entity === "purchase" ||
      target.entity === "vendorAccount"
    ) {
      const seller =
        target.entity === "purchase"
          ? (
              await q
                .select({ id: purchase.vendorId })
                .from(purchase)
                .where(eq(purchase.id, purchaseId.parse(target.id)))
            )[0]
          : (
              await q
                .select({ id: vendorAccount.vendorId })
                .from(vendorAccount)
                .where(eq(vendorAccount.id, vendorAccountId.parse(target.id)))
            )[0];
      if (seller?.id)
        website =
          (
            await q
              .select({ site: vendor.website })
              .from(vendor)
              .where(and(eq(vendor.id, seller.id), isNull(vendor.deletedAt)))
          )[0]?.site ?? null;
    }
  }
  return publicIdentity(website, barcode);
}

function publicIdentity(website: string | null, barcode: string | null) {
  const domain = vendorWebsiteDomain(website);
  if (!website || !domain || SHARED_SENDER_DOMAINS.has(domain)) return null;
  const site = new URL(website);
  if (
    site.protocol !== "https:" ||
    site.port ||
    site.username ||
    site.password ||
    site.hostname.replace(/^www\./u, "") !== domain ||
    site.pathname !== "/" ||
    site.search ||
    site.hash
  )
    return null;
  return { home: site.href, gtin: barcode };
}

/** A host-observed research refusal names a reopening event on the leased record. */
export async function recordResearchWait(
  db: Database,
  id: RunId,
  record: string,
  reason: "identity" | "citation" | "page",
) {
  const { householdWrite } = await import("~/server/kernel/gate");
  return householdWrite(db, async (tx) => {
    const q = getDb(tx);
    const [owner] = await q
      .select({ user: run.actorUserId, party: run.ledgerPartyId })
      .from(run)
      .where(
        and(
          eq(run.id, id),
          eq(run.purpose, "agent_work"),
          eq(run.status, "running"),
          isNull(run.retiredAt),
          isNull(run.deletedAt),
        ),
      );
    if (!owner?.party) return;
    const target = await resolveForRead(tx, record);
    if (!target || target.shortcode !== record) return;
    await assertPiRecordLeases(tx, id, owner.user, [
      { entity: target.entity, id: record },
    ]);
    const text = {
      identity:
        "Waiting for a verified public seller or maker. Published public identity evidence reopens research.",
      citation:
        "Waiting for a literal citation on the verified public page. A new public source reopens research.",
      page: "Waiting for readable text at the verified public destination. A reachable public source reopens research.",
    }[reason];
    const { publishCohortWait } =
      await import("~/server/domains/run/repo/run-finding");
    const finding = await publishCohortWait(
      tx,
      id,
      owner.party,
      text,
      `public-research:${reason}`,
    );
    const { insertOperation } =
      await import("~/server/domains/run/repo/run-operation");
    await insertOperation(
      q,
      {
        runId: id,
        kind: "public_research_wait",
        operationId: `research-wait:${target.id}:${reason}`,
        inputFingerprint: target.id,
        state: "failed",
        error: text,
        result: {
          record,
          findingId: finding.id,
          createdEvidenceWait: finding.created,
        },
      },
      { ifAbsent: true },
    );
  });
}
