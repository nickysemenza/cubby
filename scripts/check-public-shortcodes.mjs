#!/usr/bin/env node
/**
 * Guard public-repo commit messages against leaking real Cubby household entity
 * shortcodes (e.g. `EXP-2YA64`, `FTX-VGFD4`, `PUR-UJQQ`). Synthetic examples
 * (all-repeated letters, digits-only placeholders, `TEST`/`DEMO`/`FAKE`/`2ABC`,
 * or ellipsis `…`) and messages marked `[allow-shortcode]` are allowed.
 */

import fs from "node:fs";

const ENTITY_PREFIXES = [
  "EXP",
  "FTX",
  "PUR",
  "PRD",
  "VEN",
  "PRJ",
  "SHIP",
  "RUN",
  "MEL",
  "RCP",
  "SHO",
  "STR",
  "FAC",
  "EML",
  "IMG",
  "TSK",
  "ING",
  "PLN",
  "RUL",
  "LOC",
];

const SHORTCODE_RE = new RegExp(
  `\\b(${ENTITY_PREFIXES.join("|")})-([A-Z0-9]{4,8})\\b`,
  "g",
);

const SYNTHETIC_SUFFIXES = new Set([
  "XXXX",
  "XXXXX",
  "XXXXXX",
  "XXXXXXXX",
  "AAAA",
  "ABCD",
  "TEST",
  "DEMO",
  "FAKE",
  "2ABC",
  "1234",
  "12345",
  "0000",
  "0001",
  "9999",
  "SAMPLE",
]);

function isSyntheticSuffix(suffix) {
  if (SYNTHETIC_SUFFIXES.has(suffix)) return true;
  if (/^(.)\1+$/u.test(suffix)) return true;
  if (/^\d+$/u.test(suffix)) return true;
  if (/^(?:TEST|DEMO|FAKE|EX|SAMPLE)/u.test(suffix)) return true;
  return false;
}

function findDisallowedShortcodes(text) {
  if (!text || text.includes("[allow-shortcode]")) return [];
  const hits = new Set();
  for (const match of text.matchAll(SHORTCODE_RE)) {
    const full = match[0];
    const suffix = match[2];
    if (!isSyntheticSuffix(suffix)) hits.add(full);
  }
  return [...hits];
}

function main() {
  const args = process.argv.slice(2);
  let text = "";
  if (args[0] === "--file" && args[1]) {
    text = fs.readFileSync(args[1], "utf8");
  } else if (args.length > 0) {
    text = args.join("\n");
  } else {
    text = fs.readFileSync(0, "utf8");
  }

  const hits = findDisallowedShortcodes(text);
  if (hits.length > 0) {
    console.error(
      [
        "Refusing commit/push: potential real Cubby household entity shortcode(s) detected in commit message:",
        `  ${hits.join(", ")}`,
        "This repository is public. Replace real household shortcodes with synthetic examples (e.g. EXP-XXXX, FTX-TEST1), or include [allow-shortcode] if intentional.",
      ].join("\n"),
    );
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
