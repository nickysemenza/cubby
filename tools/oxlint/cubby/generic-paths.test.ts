import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vite-plus/test";

import {
  buildEntityLintPatterns,
  ENTITY_HREF_RE,
  RAW_SHORTCODE_IDENT_RE,
  SHORTCODE_PREFIX_RE,
} from "./rules/generic-paths.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

test("generic-paths derives entity route and id catalogs from schema metadata", () => {
  assert.equal(ENTITY_HREF_RE.test("/financial-accounts/FAC-1234"), true);
  assert.equal(ENTITY_HREF_RE.test("/financial-transactions/FTX-1234"), true);
  assert.equal(ENTITY_HREF_RE.test("/ledger-parties/MEM-1234"), true);
  assert.equal(ENTITY_HREF_RE.test("/finance/expenses/EXP-1234"), true);
  assert.equal(RAW_SHORTCODE_IDENT_RE.test("financialAccountId"), true);
  assert.equal(RAW_SHORTCODE_IDENT_RE.test("financialTransactionId"), true);
  assert.equal(RAW_SHORTCODE_IDENT_RE.test("sourceTransactionRecordId"), true);
  assert.equal(RAW_SHORTCODE_IDENT_RE.test("entityId"), true);
  assert.equal(RAW_SHORTCODE_IDENT_RE.test("recordId"), true);
  assert.equal(RAW_SHORTCODE_IDENT_RE.test("targetEntityId"), true);
  assert.equal(SHORTCODE_PREFIX_RE.test("PUR-"), true);
  assert.equal(SHORTCODE_PREFIX_RE.test("EXP-"), true);
  assert.equal(SHORTCODE_PREFIX_RE.test("RCP-"), true);

  const synthetic = buildEntityLintPatterns([
    {
      key: "warrantyClaim",
      basePath: "warranties/claims",
      shortcodePrefix: "WCL-",
    },
    { key: "appliance", basePath: null, shortcodePrefix: "APP-" },
  ]);
  assert.equal(synthetic.entityHrefRe.test("/warranties/claims/WCL-1"), true);
  assert.equal(synthetic.entityHrefRe.test("/appliances/APP-1"), true);
  assert.equal(synthetic.rawShortcodeIdentRe.test("warrantyClaimId"), true);
  assert.equal(synthetic.rawShortcodeIdentRe.test("applianceId"), true);
  assert.equal(synthetic.shortcodePrefixRe.test("WCL-"), true);
  assert.equal(synthetic.shortcodePrefixRe.test("APP-"), true);
});

test("no-raw-entity-shortcode rejects raw entityId, recordId, and prefix templates while allowing EntityRefLink", () => {
  const directory = mkdtempSync(
    join(root, "apps/web/src/domains/.lint-fixture-"),
  );
  const file = join(directory, "raw-shortcode.tsx");
  writeFileSync(
    file,
    [
      "declare function EntityRefLink(props: { entity: string; id: string }): unknown;",
      "export function Bad(props: { entityId: string; recordId: string; code: string; purchaseId: string }) {",
      "  return (",
      "    <div>",
      "      <span>{props.entityId}</span>",
      "      <span>{props.recordId}</span>",
      "      <span>{`EXP-${props.code}`}</span>",
      "      <span>{props.purchaseId}</span>",
      '      <EntityRefLink entity="purchase" id={props.purchaseId} />',
      "    </div>",
      "  );",
      "}",
    ].join("\n"),
  );
  try {
    const result = spawnSync(
      process.execPath,
      [
        join(root, "node_modules/vite-plus/bin/vp"),
        "lint",
        "--format",
        "json",
        file,
      ],
      { cwd: root, encoding: "utf8" },
    );
    assert.equal(result.status, 1, result.stderr);
    const output: {
      diagnostics: {
        code: string;
        message: string;
        labels: { span: { line: number } }[];
      }[];
    } = JSON.parse(result.stdout);
    const failures = output.diagnostics.filter(
      (entry) => entry.code === "cubby(no-raw-entity-shortcode)",
    );
    assert.deepEqual(
      failures
        .map((diagnostic) => diagnostic.labels[0]?.span.line)
        .sort((left, right) => (left ?? 0) - (right ?? 0)),
      [5, 6, 7, 8],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
