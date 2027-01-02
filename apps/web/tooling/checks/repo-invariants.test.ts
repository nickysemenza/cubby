import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { test } from "vite-plus/test";
import { CONTRACT_SNAPSHOT } from "../../generator/artifacts.ts";
import { assertOperationDiscoveryInvariants } from "../../generator/operations/collect.ts";
import { MCP_TOOL_DATA } from "../../src/server/generated/mcp-tool-data.gen.ts";
import config from "cubby/tooling/vite-config";

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const read = (relativePath: string) =>
  readFileSync(join(repoRoot, relativePath), "utf8");

test("pnpm-lock.yaml contains no private registry-gateway tarballs", () => {
  const lockfile = read("pnpm-lock.yaml");
  assert.equal(
    lockfile.includes("registry-gateway"),
    false,
    "Remove registry-gateway tarball URLs from pnpm-lock.yaml before committing.",
  );
});

test("package.json and pnpm-workspace.yaml contain no patchedDependencies", () => {
  const pkg = JSON.parse(read("package.json")) as Record<string, unknown>;
  assert.equal("patchedDependencies" in pkg, false);
  const pnpm = (pkg.pnpm as Record<string, unknown> | undefined) ?? {};
  assert.equal("patchedDependencies" in pnpm, false);
  assert.equal(
    /^\s*patchedDependencies\s*:/mu.test(read("pnpm-workspace.yaml")),
    false,
  );
});

test("apps/web/src/styles.css overrides every literal color in dark mode with unified hosted theme", () => {
  const css = read("apps/web/src/styles.css");
  const extractBlock = (selector: RegExp) => {
    const match = selector.exec(css);
    assert.ok(match?.[1], `Missing theme block ${selector}`);
    return match[1];
  };
  const declaredVars = (block: string) =>
    new Set(
      Array.from(block.matchAll(/--([a-z0-9-]+)\s*:/gu), (m) => m[1] ?? ""),
    );
  const rawColorLiteralVars = (block: string) => {
    const vars = new Set<string>();
    for (const declaration of block.split(";")) {
      const colon = declaration.indexOf(":");
      if (colon < 0) continue;
      const key = /--([a-z0-9-]+)/u.exec(declaration.slice(0, colon))?.[1];
      const value = declaration.slice(colon + 1);
      if (
        key &&
        /(?:#[0-9a-fA-F]|oklch\(|rgb\()/u.test(value) &&
        !value.includes("var(")
      ) {
        vars.add(key);
      }
    }
    return vars;
  };

  const rootBlock = extractBlock(/^:root,\s*\[data-theme\]\s*\{([^}]+)\}/mu);
  const darkBlock = extractBlock(
    /^:root\[data-theme="dark"\],\s*\[data-theme="dark"\]\s*\{([^}]+)\}/mu,
  );

  const darkVars = declaredVars(darkBlock);
  assert.deepEqual(
    [...rawColorLiteralVars(rootBlock)].filter((name) => !darkVars.has(name)),
    [],
    "Every literal color in :root, [data-theme] must have a dark counterpart in [data-theme='dark'].",
  );
  assert.equal(
    /^:root\[data-hosted-workspace\]/mu.test(css),
    false,
    "Sunroom Hybrid unifies web and native tokens; hosted workspaces must inherit the shared theme rather than pinning a separate color block.",
  );
});

test("the task cache restores only the private contract snapshot, never live generated files", () => {
  const { snapshot, contracts } = config.run?.tasks ?? {};
  assert.ok(snapshot && typeof snapshot === "object" && "cache" in snapshot);
  assert.ok(typeof snapshot.cache === "object");
  assert.deepEqual(snapshot.cache.output, [CONTRACT_SNAPSHOT]);
  assert.ok(contracts && typeof contracts === "object" && "cache" in contracts);
  assert.equal(contracts.cache, false);
});

test("parse_statement_csv.py emits batches matching recordSourceTransactionRecordsInput", () => {
  const work = mkdtempSync(join(tmpdir(), "cubby-parse-csv-"));
  try {
    const monarchCsv = join(work, "monarch.csv");
    const monarchOut = join(work, "monarch.json");
    writeFileSync(
      monarchCsv,
      [
        "Date,Merchant,Category,Account,Original Statement,Notes,Amount,Status,Id",
        "2026-03-01,Corner Market,Groceries,Primary Card,CORNER MARKET #12,, -42.50,posted,txn_1",
        "2026-03-02,Refund Credit,Groceries,Primary Card,REFUND CREDIT,,10.00,pending,txn_2",
      ].join("\n"),
    );
    execFileSync(
      "python3",
      [
        join(
          repoRoot,
          ".agents/skills/financial-evidence-import/scripts/parse_statement_csv.py",
        ),
        monarchCsv,
        "--output",
        monarchOut,
        "--id-column",
        "Id",
        "--status-column",
        "Status",
      ],
      { encoding: "utf8" },
    );
    const parsedMonarch = JSON.parse(readFileSync(monarchOut, "utf8")) as {
      batches: unknown[];
    };
    assert.equal(parsedMonarch.batches.length, 1);
    const result = recordSourceTransactionRecordsInput.parse(
      parsedMonarch.batches[0],
    );
    assert.equal(result.rows[0]?.providerAmount, -42.5);
    assert.equal(result.rows[1]?.providerAmount, 10);

    const appleCsv = join(work, "apple.csv");
    const appleOut = join(work, "apple.json");
    writeFileSync(
      appleCsv,
      [
        "Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD)",
        "03/05/2026,03/06/2026,HARDWARE STORE,Hardware Store,Home,Purchase,19.99",
      ].join("\n"),
    );
    execFileSync(
      "python3",
      [
        join(
          repoRoot,
          ".agents/skills/financial-evidence-import/scripts/parse_statement_csv.py",
        ),
        appleCsv,
        "--output",
        appleOut,
      ],
      { encoding: "utf8" },
    );
    const parsedApple = JSON.parse(readFileSync(appleOut, "utf8")) as {
      batches: unknown[];
    };
    const appleBatch = recordSourceTransactionRecordsInput.parse(
      parsedApple.batches[0],
    );
    assert.equal(appleBatch.rows[0]?.providerAmount, -19.99);
    assert.equal(appleBatch.import.dateKind, "transaction");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("operation contracts, handlers, and browser catalogs stay within bounded discovery and client-safe boundaries", () => {
  assert.doesNotThrow(() => {
    assertOperationDiscoveryInvariants();
  });
});

const DOC_WORD_BUDGETS = new Map(
  Object.entries({
    ".agents/skills/audit-ledger-data/SKILL.md": 650,
    ".agents/skills/cubby-meal-logging/SKILL.md": 550,
    ".agents/skills/cubby-triage/SKILL.md": 750,
    ".agents/skills/diagnose-silent-feed/SKILL.md": 240,
    ".agents/skills/financial-evidence-import/SKILL.md": 2800,
    ".agents/skills/garden-plan-import/SKILL.md": 1150,
    ".agents/skills/log-household-maintenance/SKILL.md": 400,
    ".agents/skills/photo-inventory-import/SKILL.md": 2050,
    ".agents/skills/product-enrichment/SKILL.md": 2100,
    ".agents/skills/purchase-import/SKILL.md": 800,
    ".agents/skills/record-work/SKILL.md": 300,
    ".agents/skills/verify-cubby/SKILL.md": 1800,
    "AGENTS.md": 325,
  }),
);

test("documentation and skills stay within word budgets and avoid dated or duplicate prose", () => {
  const errors: string[] = [];
  const budgetedFiles = globSync(
    [
      "AGENTS.md",
      "apps/*/AGENTS.md",
      "docs/agents/*.md",
      ".agents/skills/*/SKILL.md",
    ],
    { cwd: repoRoot },
  ).sort();
  const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
  const sentences = new Map<string, string>();
  const words = (text: string) => text.match(/[\p{L}\p{N}]+/gu) ?? [];
  const historical =
    /\b(?:no\s+longer|previously|cutover)\b|(?<![\w&])#\d+\b/giu;
  const date = /\b\d{4}-\d{2}-\d{2}\b/gu;
  const fence = /^\s*(?:```|~~~)[^\n]*\n[\s\S]*?^\s*(?:```|~~~)[^\n]*$/gmu;

  for (const path of budgetedFiles) {
    const size = words(read(path)).length;
    const budget = DOC_WORD_BUDGETS.get(path);
    if (budget === undefined || size > budget)
      errors.push(`${path}: ${size} words, budget ${budget ?? "missing"}`);
  }
  for (const path of DOC_WORD_BUDGETS.keys()) {
    if (!budgetedFiles.includes(path))
      errors.push(`${path}: obsolete word budget`);
  }
  for (const path of globSync(
    ["{docs,.agents}/**/*.{md,mdx,py,yaml,yml,sh,ts,js}"],
    { cwd: repoRoot },
  ).sort()) {
    const source = read(path);
    const markdown = /\.mdx?$/u.test(path);
    const text = markdown
      ? source
          .replaceAll(/\]\((?:[^()\n]|\([^()\n]*\))*\)/gu, "]")
          .replaceAll(/^(\s*\[[^\]\n]+\]:)\s*\S+/gmu, "$1")
          .replaceAll(/<https?:[^>\n]+>/gu, "")
      : source
          .split("\n")
          .map(
            (line) => line.match(/^\s*(?:#|\/\/|\/\*|\*)\s+(.*)$/u)?.[1] ?? "",
          )
          .join("\n");
    const prose = text.replaceAll(fence, (block) =>
      block.replaceAll(/[^\n]/gu, " "),
    );
    for (const match of [...text.matchAll(historical), ...prose.matchAll(date)])
      errors.push(
        `${path}:${text.slice(0, match.index).split("\n").length}: ${match[0]}`,
      );

    if (!markdown) continue;
    const paragraphs = prose
      .replaceAll(/^---\n[\s\S]*?\n---\n/gu, "")
      .replaceAll(/^\s*(?:#|\|).*$/gmu, "");
    for (const paragraph of paragraphs.split(/\n\s*\n/u)) {
      for (const { segment } of segmenter.segment(
        paragraph.replaceAll(/\s+/gu, " "),
      )) {
        const tokens = words(segment.toLowerCase());
        if (tokens.length < 12) continue;
        const sentence = tokens.join(" ");
        const owner = sentences.get(sentence);
        if (owner && owner !== path)
          errors.push(`${path}: duplicates ${owner}: ${segment.trim()}`);
        else sentences.set(sentence, path);
      }
    }
  }
  assert.deepEqual(errors, [], errors.join("\n"));
});

test("MCP_SERVER_INSTRUCTIONS avoids retired ADR 0036/0045 terms and references only live tool.action pairs", () => {
  const serverSource = read("apps/web/src/server/mcp/server.ts");
  const marker = "export const MCP_SERVER_INSTRUCTIONS = `";
  const start = serverSource.indexOf(marker);
  assert.ok(
    start >= 0,
    "Could not locate MCP_SERVER_INSTRUCTIONS in server.ts",
  );
  const end = serverSource.indexOf("`;\n", start + marker.length);
  assert.ok(
    end > start,
    "Could not locate end of MCP_SERVER_INSTRUCTIONS in server.ts",
  );
  const instructions = serverSource.slice(start + marker.length, end);

  const retiredTerms: ReadonlyArray<readonly [string, RegExp]> = [
    ["retired Suggestions façade (ADR 0036)", /\bSuggestions\b/gu],
    [
      "removed paid household AI budget (ADR 0045)",
      /\b(?:paid\s+(?:model\s+work|budget)|household\s+AI\s+budget|Unified\s+Billing)\b/giu,
    ],
    [
      "retired ADR 0036/0045 machinery or model",
      /\b(?:WorkItem|ScopeState|ManualEntry|MachineryLens|previewDrift|approveDrift|clef-flash)\b/gu,
    ],
    ["dated historical phrasing", /\b(?:no\s+longer|previously|cutover)\b/giu],
  ];
  const staleHits: string[] = [];
  for (const [label, pattern] of retiredTerms) {
    for (const match of instructions.matchAll(pattern)) {
      staleHits.push(`${label}: ${match[0]}`);
    }
  }
  assert.deepEqual(staleHits, [], staleHits.join("\n"));

  const nonToolDottedTokens = new Set([
    "e.g",
    "input.actions",
    "input.entity",
    "input.includeOutputSchema",
    "tool.action",
  ]);
  const actionsByTool = new Map<string, ReadonlySet<string>>(
    Object.entries(MCP_TOOL_DATA).map(([tool, binding]) => [
      tool,
      new Set(Object.keys(binding.actions)),
    ]),
  );
  assert.ok(actionsByTool.size > 0, "MCP_TOOL_DATA should list live MCP tools");

  const invalidRefs: string[] = [];
  let checked = 0;
  for (const match of instructions.matchAll(
    /\b([a-z][a-z0-9_]*)\.([a-z][a-zA-Z0-9_]*)\b/gu,
  )) {
    const token = match[0];
    const tool = match[1];
    const action = match[2];
    if (!tool || !action || nonToolDottedTokens.has(token)) continue;
    checked++;
    const allowed = actionsByTool.get(tool);
    if (!allowed || !allowed.has(action)) {
      invalidRefs.push(token);
    }
  }
  assert.ok(
    checked >= 25,
    `Expected at least 25 tool.action references in MCP_SERVER_INSTRUCTIONS, found ${checked}`,
  );
  assert.deepEqual(
    invalidRefs,
    [],
    `Stale or unknown tool.action references in MCP_SERVER_INSTRUCTIONS: ${invalidRefs.join(", ")}`,
  );
});
