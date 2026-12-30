import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { sql, type SQL } from "drizzle-orm";

import { related } from "~/server/db/helpers/related";
import { ledgerParty, vendor } from "~/server/db/schema";

export const hasLiveVendor = (vendorId: SQL) =>
  related(vendor, (row) => sql`${row.id} = ${vendorId}`).exists();

export const hasHouseholdMember = (ledgerPartyId: SQL) =>
  related(
    ledgerParty,
    (row) =>
      sql`${row.id} = ${ledgerPartyId} AND ${row.kind} = ${ledgerPartyKind.enum.member}`,
  ).exists();
