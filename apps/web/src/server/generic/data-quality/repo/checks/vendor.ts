import {
  entityQualityCheckState,
  type EntityQualityCheckState,
} from "@cubby/schemas/data-quality-shape";
import { imageAssociationRole } from "@cubby/schemas/image-processing";
import { itemizationExpectation } from "@cubby/schemas/purchase-evidence-policy";
import {
  type VendorKind,
  vendorKind,
  vendorOrderEvidence,
} from "@cubby/schemas/vendor-import-fields";
import { and, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { hasTextSql } from "~/server/db/computed/text-whitespace";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import { vendor } from "~/server/db/retained-tables";
import { sqlEnumConstant, sqlEnumList } from "~/server/db/sql-enum";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { displayableImageSql } from "~/server/entity-kernel/repo/image-media-sql";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import {
  defineStoredEntityChecks,
  type PurchaseVisibility,
} from "~/server/generic/data-quality/repo/stored-registry";

const logoRole = sqlEnumConstant(
  imageAssociationRole,
  imageAssociationRole.enum.logo,
);
const notExpectedOrderEvidence = sqlEnumConstant(
  vendorOrderEvidence,
  vendorOrderEvidence.enum.not_expected,
);
const onlineAccountOrderEvidence = sqlEnumConstant(
  vendorOrderEvidence,
  vendorOrderEvidence.enum.online_account,
);
const requiredItemization = sqlEnumConstant(
  itemizationExpectation,
  itemizationExpectation.enum.required,
);
const availableOrderEvidence = sqlEnumList(vendorOrderEvidence, [
  vendorOrderEvidence.enum.online_account,
  vendorOrderEvidence.enum.receipt_only,
]);

const individualKind = sqlEnumConstant(vendorKind, vendorKind.enum.individual);

const VENDOR_QUALITY_RULES_VERSION = 4;

const livePurchases = (t: typeof vendor, visible?: PurchaseVisibility) => sql`
  SELECT 1 FROM "Purchase" dq_vendor_purchase
  WHERE dq_vendor_purchase."vendorId" = ${outer(t.id)}
    AND ${notDeleted("dq_vendor_purchase")} ${visible ? sql`AND ${visible.includes(sql`dq_vendor_purchase.id`)}` : sql``}
`;

// Logos and websites are business identity; an individual Vendor has neither.
const catalogResearchApplies = (
  t: typeof vendor,
  visible?: PurchaseVisibility,
) => sql`
  ${t.systemKey} IS NULL AND ${t.kind} <> ${individualKind} AND (
    ${t.orderEvidence} IN (${availableOrderEvidence})
    OR EXISTS (
      SELECT 1 FROM "Product" dq_brand_product
      WHERE dq_brand_product."brandId" = ${outer(t.id)}
        AND ${notDeleted("dq_brand_product")}
    )
    OR EXISTS (${livePurchases(t, visible)} OFFSET 2)
  )
`;

const hasDisplayableLogo = (t: typeof vendor) => sql`EXISTS (
        SELECT 1 FROM "EntityAttachment" dq_vendor_attachment
        JOIN "Image" dq_vendor_image
          ON dq_vendor_image."id" = dq_vendor_attachment."imageId"
        WHERE dq_vendor_attachment."entityId" = ${outer(t.id)}
          AND dq_vendor_attachment."role" = ${logoRole}
          AND ${notDeleted("dq_vendor_attachment")}
          AND ${notDeleted("dq_vendor_image")}
          AND ${displayableImageSql("dq_vendor_image")}
      )`;

const liveChecks = (t: typeof vendor, visible?: PurchaseVisibility) => ({
  vendor_order_evidence: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN NOT EXISTS (${livePurchases(t, visible)}) THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${t.orderEvidence} IS NOT NULL THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
  vendor_order_evidence_conflict: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN ${t.orderEvidence} = ${notExpectedOrderEvidence} AND ${t.itemizationExpectation} = ${requiredItemization} THEN ${entityQualityCheckState.enum.gap}::text ELSE ${entityQualityCheckState.enum.pass}::text END`,
  vendor_logo: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN (${catalogResearchApplies(t, visible)}) IS NOT TRUE THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${hasDisplayableLogo(t)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
  vendor_website: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN (${catalogResearchApplies(t, visible)}) IS NOT TRUE THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${hasTextSql(sql`${t.website}`)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
  vendor_capture_routing: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN ${t.systemKey} IS NOT NULL OR ${t.kind} = ${individualKind} OR ${t.orderEvidence} IS DISTINCT FROM ${onlineAccountOrderEvidence} OR NOT EXISTS (${livePurchases(t, visible)}) THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN cardinality(${t.browserDomains}) > 0 OR cardinality(${t.orderEmailSenders}) > 0 THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
});

export const vendorChecks = defineStoredEntityChecks({
  entity: "vendor",
  table: vendor,
  rulesVersion: VENDOR_QUALITY_RULES_VERSION,
  load: loadVendorQualityRecords,
  liveChecks,
  checks: {
    vendor_display_image: qualityCheck.when<{
      kind: VendorKind;
      hasDisplayImage: boolean;
    }>((r) => r.kind !== vendorKind.enum.individual, qualityCheck.hasImage),
    vendor_order_evidence: (r) => r.vendor_order_evidence,
    vendor_order_evidence_conflict: (r) => r.vendor_order_evidence_conflict,
    vendor_logo: (r) => r.vendor_logo,
    vendor_website: (r) => r.vendor_website,
    vendor_capture_routing: (r) => r.vendor_capture_routing,
  },
});

async function loadVendorQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  return unwrapDb(db)
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      kind: vendor.kind,
      ...liveChecks(vendor),
      hasDisplayImage: sql<boolean>`${await entityDisplayImagePresenceSql(
        "vendor",
        outer(vendor.id),
      )}`,
    })
    .from(vendor)
    .where(
      and(notDeleted(vendor), sql`${vendor.id} = ANY(${uuidArrayParam(ids)})`),
    );
}
