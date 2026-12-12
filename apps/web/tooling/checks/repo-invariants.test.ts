import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { parseSync } from "oxc-parser";
import { test } from "vite-plus/test";
import { z } from "zod";
import { SKILLS_ROOT } from "../../generator/playbook-skills.ts";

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

test("apps/web keeps PWA manifests and native fieldwork routes absent", () => {
  for (const forbidden of [
    "apps/web/public/manifest.json",
    "apps/web/public/manifest.webmanifest",
    "apps/web/src/routes/_authenticated/scan.tsx",
    "apps/web/src/routes/_authenticated/scan.index.tsx",
    "apps/web/src/routes/_authenticated/inventory.session.tsx",
    "apps/web/src/routes/_authenticated/locations.photo-pass.tsx",
  ]) {
    assert.equal(
      existsSync(join(repoRoot, forbidden)),
      false,
      `${forbidden} must stay absent: native apps own fieldwork and web is not a PWA.`,
    );
  }
  const manifests = globSync("apps/web/**/manifest.{json,webmanifest}", {
    cwd: repoRoot,
  });
  assert.deepEqual(manifests, []);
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

  assert.deepEqual(
    [...rawColorLiteralVars(rootBlock)].filter(
      (name) => !declaredVars(darkBlock).has(name),
    ),
    [],
    "Every literal color in :root, [data-theme] must have a dark counterpart in [data-theme='dark'].",
  );
  assert.equal(
    /^:root\[data-hosted-workspace\]/mu.test(css),
    false,
    "Sunroom Hybrid unifies web and native tokens; hosted workspaces must inherit the shared theme rather than pinning a separate color block.",
  );
});

test("project.json cubby-checks:generate.outputs covers every generated artifact", () => {
  const projectJsonRaw = read("project.json").replace(/^\s*\/\/.*$/gmu, "");
  const project = z
    .object({
      targets: z.object({
        generate: z.object({ outputs: z.array(z.string()) }),
      }),
    })
    .parse(JSON.parse(projectJsonRaw));
  const patterns = project.targets.generate.outputs.map((entry) =>
    entry.replace(/^\{workspaceRoot\}\//u, ""),
  );
  const manifest = z
    .array(z.string())
    .parse(JSON.parse(read("apps/web/src/lib/generated/artifacts.gen.json")));
  const uncovered = manifest.filter(
    (artifactPath) =>
      !patterns.some(
        (pattern) =>
          artifactPath === pattern ||
          artifactPath.startsWith(`${pattern}/`) ||
          posix.matchesGlob(artifactPath, pattern),
      ),
  );
  assert.deepEqual(uncovered, []);
});

test("test-services.ts IntegreSQL image digest matches CI", () => {
  const ci = read(".github/workflows/ci.yaml");
  const testServices = read("apps/web/tooling/dev-services/test-services.ts");
  const pattern = /ghcr\.io\/allaboutapps\/integresql@sha256:[0-9a-f]{64}/u;
  const ciImage = pattern.exec(ci)?.[0];
  const localImage = pattern.exec(testServices)?.[0];
  assert.ok(ciImage, "Missing IntegreSQL digest in ci.yaml");
  assert.equal(localImage, ciImage);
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

function findStaticImportCycles(options: {
  rootDir: string;
  webSrc: string;
  includeFile?: (file: string) => boolean;
  ignoreCycle?: (component: readonly string[]) => boolean;
}): string[][] {
  const { rootDir, webSrc, includeFile, ignoreCycle } = options;
  const files = globSync("**/*.{ts,tsx}", { cwd: rootDir })
    .map((rel) => join(rootDir, rel))
    .filter(
      (file) =>
        !/\.(?:test|spec|fixtures|live-eval)\.tsx?$/u.test(file) &&
        !file.endsWith(".d.ts") &&
        (includeFile ? includeFile(file) : true),
    );
  const fileSet = new Set(files);
  const resolveImport = (from: string, spec: string): string | null => {
    let base: string | null = null;
    if (spec.startsWith("~/")) base = join(webSrc, spec.slice(2));
    else if (spec.startsWith(".")) base = resolve(dirname(from), spec);
    else return null;
    const stem = base.replace(/\.(?:[cm]?js|jsx)$/u, "");
    for (const candidate of [
      base,
      `${stem}.ts`,
      `${stem}.tsx`,
      join(stem, "index.ts"),
      join(stem, "index.tsx"),
    ]) {
      if (fileSet.has(candidate)) return candidate;
    }
    return null;
  };

  const adj = new Map<string, string[]>();
  for (const file of files) {
    const parsed = parseSync(file, readFileSync(file, "utf8"));
    const targets: string[] = [];
    for (const stmt of parsed.program.body) {
      if (
        stmt.type === "ImportDeclaration" &&
        stmt.importKind !== "type" &&
        stmt.source?.value
      ) {
        const hasValueSpecifier =
          stmt.specifiers.length === 0 ||
          stmt.specifiers.some(
            (specifier) =>
              !("importKind" in specifier) || specifier.importKind !== "type",
          );
        if (hasValueSpecifier) {
          const target = resolveImport(file, String(stmt.source.value));
          if (target) targets.push(target);
        }
      } else if (
        (stmt.type === "ExportAllDeclaration" ||
          stmt.type === "ExportNamedDeclaration") &&
        stmt.exportKind !== "type" &&
        stmt.source?.value
      ) {
        const target = resolveImport(file, String(stmt.source.value));
        if (target) targets.push(target);
      }
    }
    adj.set(file, targets);
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const visit = (node: string) => {
    indices.set(node, index);
    lowlink.set(node, index);
    index++;
    stack.push(node);
    onStack.add(node);

    for (const next of adj.get(node) ?? []) {
      if (!indices.has(next)) {
        visit(next);
        lowlink.set(node, Math.min(lowlink.get(node)!, lowlink.get(next)!));
      } else if (onStack.has(next)) {
        lowlink.set(node, Math.min(lowlink.get(node)!, indices.get(next)!));
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component: string[] = [];
      while (stack.length > 0) {
        const member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      const isSelfCycle =
        component.length === 1 && (adj.get(node) ?? []).includes(node);
      if (
        (component.length > 1 || isSelfCycle) &&
        !(ignoreCycle && ignoreCycle(component))
      ) {
        cycles.push(
          component
            .map((member) =>
              member.slice(rootDir.length + 1).replaceAll("\\", "/"),
            )
            .sort(),
        );
      }
    }
  };

  for (const file of files) {
    if (!indices.has(file)) visit(file);
  }
  return cycles;
}

function findServerStaticImportCycles(serverRoot: string, webSrc: string) {
  const generatedTablesRel = "generated/entity-table-definitions.gen.ts";
  const normalizeServerRel = (file: string) =>
    posix.normalize(file.slice(serverRoot.length + 1).replaceAll("\\", "/"));
  const isDrizzleTableSchema = (file: string) => {
    const rel = normalizeServerRel(file);
    return (
      rel.startsWith("db/tables/") ||
      rel === generatedTablesRel ||
      rel === "db/observability-schema.ts"
    );
  };
  const nonSchemaCycles = findStaticImportCycles({
    rootDir: serverRoot,
    webSrc,
    ignoreCycle: (component) => component.every(isDrizzleTableSchema),
  });
  const handWrittenCycles = findStaticImportCycles({
    rootDir: serverRoot,
    webSrc,
    includeFile: (file) => normalizeServerRel(file) !== generatedTablesRel,
  });
  return { nonSchemaCycles, handWrittenCycles };
}

test("apps/web/src/server non-schema modules have no static import cycles", () => {
  const webSrc = join(repoRoot, "apps/web/src");
  const serverRoot = join(webSrc, "server");
  const { nonSchemaCycles, handWrittenCycles } = findServerStaticImportCycles(
    serverRoot,
    webSrc,
  );
  assert.deepEqual(
    nonSchemaCycles,
    [],
    `Found static import cycles in apps/web/src/server: ${JSON.stringify(nonSchemaCycles)}`,
  );
  assert.deepEqual(
    handWrittenCycles,
    [],
    `Hand-written schema modules must not import each other in a cycle: ${JSON.stringify(handWrittenCycles)}`,
  );
});

test("two-pass cycle guard catches hand-written schema cycles hidden inside a gen↔A↔B SCC", () => {
  const work = mkdtempSync(join(tmpdir(), "cubby-schema-cycle-"));
  try {
    const webSrc = join(work, "src");
    const serverRoot = join(webSrc, "server");
    mkdirSync(join(serverRoot, "generated"), { recursive: true });
    mkdirSync(join(serverRoot, "db/tables"), { recursive: true });
    writeFileSync(
      join(serverRoot, "generated/entity-table-definitions.gen.ts"),
      `import { tableA } from "~/server/db/tables/a";\nexport const gen = tableA;\n`,
    );
    writeFileSync(
      join(serverRoot, "db/tables/a.ts"),
      `import { gen } from "~/server/generated/entity-table-definitions.gen";\nimport { tableB } from "~/server/db/tables/b";\nexport const tableA = [gen, tableB];\n`,
    );
    writeFileSync(
      join(serverRoot, "db/tables/b.ts"),
      `import { tableA } from "~/server/db/tables/a";\nexport const tableB = [tableA];\n`,
    );
    const { nonSchemaCycles, handWrittenCycles } = findServerStaticImportCycles(
      serverRoot,
      webSrc,
    );
    assert.deepEqual(nonSchemaCycles, []);
    assert.deepEqual(handWrittenCycles, [["db/tables/a.ts", "db/tables/b.ts"]]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("apps/web/src non-server modules have no static import cycles", () => {
  const webSrc = join(repoRoot, "apps/web/src");
  const serverPrefix = `${join(webSrc, "server")}/`;
  const cycles = findStaticImportCycles({
    rootDir: webSrc,
    webSrc,
    includeFile: (file) =>
      !file
        .replaceAll("\\", "/")
        .startsWith(serverPrefix.replaceAll("\\", "/")),
  });
  assert.deepEqual(
    cycles,
    [],
    `Found static import cycles in apps/web/src (non-server): ${JSON.stringify(cycles)}`,
  );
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
    ".agents/skills/product-enrichment/SKILL.md": 1900,
    ".agents/skills/purchase-import/SKILL.md": 800,
    ".agents/skills/record-work/SKILL.md": 300,
    ".agents/skills/verify-cubby/SKILL.md": 1600,
    "AGENTS.md": 300,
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

test("Pi workflow prompts stay within character budgets", async () => {
  const rootUrl = pathToFileURL(`${repoRoot}/`);
  const workflowUrl = new URL(
    "apps/web/src/server/domains/purchase-agent/service/import-run-workflows.ts",
    rootUrl,
  );
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const match = /^cubby\/agent-skills\/(.+\.md)\?raw$/u.exec(specifier);
      return match
        ? {
            url: new URL(`${SKILLS_ROOT}/${match[1]}`, rootUrl).href,
            shortCircuit: true,
          }
        : next(specifier, context);
    },
    load(url, context, next) {
      return url.startsWith(new URL(`${SKILLS_ROOT}/`, rootUrl).href) &&
        url.endsWith(".md")
        ? {
            format: "module",
            source: `export default ${JSON.stringify(readFileSync(new URL(url), "utf8"))};`,
            shortCircuit: true,
          }
        : next(url, context);
    },
  });
  try {
    const { workflowForRun } = (await import(workflowUrl.href)) as {
      workflowForRun: (
        purpose: "mail_import" | "photo_inventory",
        runId: string,
        options: { escalation: boolean },
      ) => { instructions: string };
    };
    const budgets = {
      mail_import: 61_000,
      photo_inventory: 3_600,
    } as const;
    const errors: string[] = [];
    for (const purpose of ["mail_import", "photo_inventory"] as const) {
      const budget = budgets[purpose];
      const prompt = workflowForRun(purpose, "RUN-XXXXXXXX", {
        escalation: true,
      }).instructions;
      if (prompt.length > budget)
        errors.push(
          `Pi ${purpose}: ${prompt.length} characters, budget ${budget}`,
        );
    }
    assert.deepEqual(errors, [], errors.join("\n"));
  } finally {
    hooks.deregister();
  }
});
