#!/usr/bin/env node
/**
 * Guard public-repo commit messages against leaking real Cubby household entity
 * shortcodes (derived from the canonical entity shortcode registry and alphabet).
 * Synthetic placeholders (digits-only, repeated chars, `TEST`/`DEMO`/`FAKE`,
 * `2ABC`, `SAMPLE`) and messages marked `[allow-shortcode]` are allowed.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SHORTCODE_PREFIX } from "../packages/schemas/src/values/entity-identities.ts";
import { SHORTCODE_BODY_PATTERN } from "../packages/schemas/src/values/shortcode-alphabet.ts";

const CANONICAL_PREFIXES = [...new Set(Object.values(SHORTCODE_PREFIX))].map(
  (prefix) => prefix.replace(/-$/u, ""),
);

const SHORTCODE_RE = new RegExp(
  `\\b(${CANONICAL_PREFIXES.join("|")})-(${SHORTCODE_BODY_PATTERN})\\b`,
  "g",
);

const SYNTHETIC_SUFFIXES = new Set([
  "XXXX",
  "XXXXX",
  "AAAA",
  "AAAAA",
  "ABCD",
  "ABCDE",
  "TEST",
  "DEMO",
  "FAKE",
  "2ABC",
  "2ABCD",
  "9999",
  "99999",
]);

function isSyntheticSuffix(suffix: string): boolean {
  if (SYNTHETIC_SUFFIXES.has(suffix)) return true;
  if (/^(.)\1+$/u.test(suffix)) return true;
  if (/^\d+$/u.test(suffix)) return true;
  if (/^(?:TEST|DEMO|FAKE)/u.test(suffix)) return true;
  return false;
}

function findDisallowedShortcodes(text: string): string[] {
  if (!text || text.includes("[allow-shortcode]")) return [];
  const hits = new Set<string>();
  for (const match of text.matchAll(SHORTCODE_RE)) {
    const full = match[0];
    const suffix = match[2];
    if (suffix && !isSyntheticSuffix(suffix)) hits.add(full);
  }
  return [...hits];
}

function main(): void {
  const args = process.argv.slice(2);
  let text: string;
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
        "This repository is public. Replace real household shortcodes with synthetic examples (e.g. EXP-XXXX, FTX-2ABC), or include [allow-shortcode] if intentional.",
      ].join("\n"),
    );
    process.exit(1);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(fileURLToPath(import.meta.url)) ===
    path.resolve(process.argv[1]);

if (isEntrypoint) {
  main();
}
