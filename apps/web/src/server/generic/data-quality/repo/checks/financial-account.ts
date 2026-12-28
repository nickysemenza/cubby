import { financialAccount } from "~/server/db/retained-tables";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { present } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadFinancialAccountQualityRecords = qualityRecords(
  "financialAccount",
  financialAccount,
  {
    identity: financialAccount.identity,
    ledgerPartyId: financialAccount.ledgerPartyId,
    providerVendorId: financialAccount.providerVendorId,
  },
);

/** Bump when the rules or their declared scoring metadata change. */
const FINANCIAL_ACCOUNT_QUALITY_RULES_VERSION = 4;
export const financialAccountChecks = defineStoredEntityChecks({
  entity: "financialAccount",
  table: financialAccount,
  rulesVersion: FINANCIAL_ACCOUNT_QUALITY_RULES_VERSION,
  load: loadFinancialAccountQualityRecords,
  facts: { ledgerPartyId: "owner" },
  checks: {
    financial_account_ledger_party: { pass: { ledgerPartyId: present } },
    financial_account_provider: {
      when: {
        custom: {
          label: "not a cash account",
          test: (r) => r.identity.kind !== "cash",
        },
      },
      pass: { providerVendorId: present },
    },
  },
});
