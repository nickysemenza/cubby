import { normalizeGtin } from "@cubby/schemas/external-id";
import type { RunId } from "@cubby/schemas/identifiers";
import {
  productId,
  expenseId,
  vendorId,
  vendorAccountId,
  purchaseId,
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
    let item = target.entity === "product" ? productId.parse(target.id) : null;
    if (target.entity === "expense") {
      const [line] = await q
        .select({ product: expense.productId })
        .from(expense)
        .where(eq(expense.id, expenseId.parse(target.id)));
      item = line?.product ?? null;
    }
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
