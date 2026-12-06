import assert from "node:assert/strict";
import { test } from "vitest";

import {
  buildEntityLintPatterns,
  ENTITY_HREF_RE,
  RAW_SHORTCODE_IDENT_RE,
} from "./rules/generic-paths.ts";

test("generic-paths derives entity route and id catalogs from schema metadata", () => {
  assert.equal(ENTITY_HREF_RE.test("/financial-accounts/FAC-1234"), true);
  assert.equal(ENTITY_HREF_RE.test("/financial-transactions/FTX-1234"), true);
  assert.equal(ENTITY_HREF_RE.test("/ledger-parties/MEM-1234"), true);
  assert.equal(ENTITY_HREF_RE.test("/finance/expenses/EXP-1234"), true);
  assert.equal(RAW_SHORTCODE_IDENT_RE.test("financialAccountId"), true);
  assert.equal(RAW_SHORTCODE_IDENT_RE.test("financialTransactionId"), true);
  assert.equal(RAW_SHORTCODE_IDENT_RE.test("sourceOccurrenceId"), true);

  const synthetic = buildEntityLintPatterns([
    { key: "warrantyClaim", basePath: "warranties/claims" },
    { key: "appliance", basePath: null },
  ]);
  assert.equal(synthetic.entityHrefRe.test("/warranties/claims/WCL-1"), true);
  assert.equal(synthetic.entityHrefRe.test("/appliances/APP-1"), true);
  assert.equal(synthetic.rawShortcodeIdentRe.test("warrantyClaimId"), true);
  assert.equal(synthetic.rawShortcodeIdentRe.test("applianceId"), true);
});
