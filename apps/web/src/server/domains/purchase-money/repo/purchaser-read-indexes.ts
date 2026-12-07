import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { vendorEmailSenderPolicies } from "@cubby/schemas/vendor-import-fields";
import { arrayOverlaps, sql } from "drizzle-orm";

import { distinctWebsiteDomain } from "~/lib/vendor/domains";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, vendor } from "~/server/db/schema";
import { defineReadIndex } from "~/server/kernel/declare";

export const purchaserMembers = defineReadIndex(ledgerParty, {
  name: "ledgerParty.purchaserMembers",
  values: (row) =>
    row.kind === "member" && row.userId && !row.deletedAt ? ["member"] : [],
  project: (row) => JSON.stringify([row.userId, row.name, row.shortcode]),
  where: () =>
    sql`${ledgerParty.kind} = ${ledgerPartyKind.enum.member} AND ${ledgerParty.userId} IS NOT NULL AND ${notDeleted(ledgerParty)}`,
});

export const purchaserSender = defineReadIndex(vendor, {
  name: "vendor.purchaserSender",
  values: (row) => {
    if (row.deletedAt) return [];
    const domain = distinctWebsiteDomain(row.website);
    return [
      ...(row.orderEmailSenders ?? []),
      ...Object.keys(
        vendorEmailSenderPolicies.parse(row.orderEmailSenderPolicies ?? {}),
      ),
      ...(domain ? [domain] : []),
    ];
  },
  project: (row, value) => {
    // Website proof is its domain membership. An address also reads that
    // address's sender policy, independent of the Vendor's other senders.
    if (!value.includes("@")) return null;
    const policies = vendorEmailSenderPolicies.parse(
      row.orderEmailSenderPolicies ?? {},
    );
    return JSON.stringify([
      row.orderEmailSenders?.includes(value) ?? false,
      policies[value],
    ]);
  },
  where: (values) => {
    const names = textArrayParam(values);
    return sql`${notDeleted(vendor)} AND (
      ${arrayOverlaps(vendor.orderEmailSenders, [...values])} OR ${vendor.orderEmailSenderPolicies} ?| ${names}
      OR ${vendor.website} ILIKE ANY(${textArrayParam(values.map((value) => `%${value}%`))})
    )`;
  },
});
