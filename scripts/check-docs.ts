import { globSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

import {
  PLAYBOOK_SKILLS,
  SKILLS_ROOT,
} from "../apps/web/generator/playbook-skills.ts";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const files = (patterns: string[]) =>
  globSync(patterns, { cwd: fileURLToPath(root) }).sort();

const wordBudgets = new Map(
  Object.entries({
    ".agents/skills/cubby-adversarial-plan-review/SKILL.md": 400,
    ".agents/skills/cubby-meal-logging/SKILL.md": 550,
    ".agents/skills/cubby-pr-ci-maintenance/SKILL.md": 500,
    ".agents/skills/cubby-ui-design-audit/SKILL.md": 450,
    ".agents/skills/decision-grading/SKILL.md": 2250,
    ".agents/skills/financial-evidence-import/SKILL.md": 2600,
    ".agents/skills/garden-plan-import/SKILL.md": 1150,
    ".agents/skills/log-household-maintenance/SKILL.md": 400,
    ".agents/skills/photo-inventory-import/SKILL.md": 1950,
    ".agents/skills/product-enrichment/SKILL.md": 1850,
    ".agents/skills/purchase-import/SKILL.md": 800,
    ".agents/skills/record-work/SKILL.md": 300,
    ".agents/skills/repo-audit/SKILL.md": 500,
    "AGENTS.md": 1400,
    "apps/apple/AGENTS.md": 2600,
    "apps/web/AGENTS.md": 400,
    "docs/agents/domain-rules.md": 4000,
    "docs/agents/generic-paths.md": 4500,
    "docs/agents/issues.md": 850,
    "docs/agents/mcp.md": 3000,
    "docs/agents/operations.md": 700,
    "docs/agents/validation-quality.md": 1100,
    "docs/agents/validation-tests.md": 5450,
    "docs/agents/validation.md": 4000,
  }),
);
const budgetedPatterns = [
  "AGENTS.md",
  "apps/*/AGENTS.md",
  "docs/agents/*.md",
  ".agents/skills/*/SKILL.md",
];

if (process.argv[2] === "--playbook-paths") {
  console.log(
    PLAYBOOK_SKILLS.map((skill) => `${SKILLS_ROOT}/${skill}`).join(" "),
  );
} else {
  await checkDocs();
}

async function checkDocs() {
  const errors: string[] = [];
  const budgetedFiles = files(budgetedPatterns);
  const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
  const sentences = new Map<string, string>();
  const words = (text: string) => text.match(/[\p{L}\p{N}]+/gu) ?? [];
  const historical =
    /\b(?:no\s+longer|previously|cutover)\b|(?<![\w&])#\d+\b/giu;
  const date = /\b\d{4}-\d{2}-\d{2}\b/gu;
  const fence = /^\s*(?:```|~~~)[^\n]*\n[\s\S]*?^\s*(?:```|~~~)[^\n]*$/gmu;

  for (const path of budgetedFiles) {
    const size = words(read(path)).length;
    const budget = wordBudgets.get(path);
    if (budget === undefined || size > budget)
      errors.push(`${path}: ${size} words, budget ${budget ?? "missing"}`);
  }
  for (const path of wordBudgets.keys()) {
    if (!budgetedFiles.includes(path))
      errors.push(`${path}: obsolete word budget`);
  }
  for (const path of files([
    "{docs,.agents}/**/*.{md,mdx,py,yaml,yml,sh,ts,js}",
  ])) {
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
  await checkPrompt(errors);
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
}

async function checkPrompt(errors: string[]) {
  // Load the same raw Markdown modules that Vite supplies to the Run.
  const workflowUrl = new URL(
    "apps/web/src/server/domains/purchase-agent/service/import-run-workflows.ts",
    root,
  );
  const referenceUrl = new URL("./import-run-skill-references.ts", workflowUrl);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        context.parentURL === workflowUrl.href &&
        specifier === "./import-run-skill-references"
      )
        return { url: referenceUrl.href, shortCircuit: true };

      const match = /^cubby\/agent-skills\/(.+\.md)\?raw$/u.exec(specifier);
      return match
        ? {
            url: new URL(`${SKILLS_ROOT}/${match[1]}`, root).href,
            shortCircuit: true,
          }
        : next(specifier, context);
    },
    load(url, context, next) {
      if (url === referenceUrl.href) {
        const references = Object.fromEntries(
          PLAYBOOK_SKILLS.map((name) => [
            name,
            Object.fromEntries(
              files([`${SKILLS_ROOT}/${name}/references/*.md`]).map((path) => [
                path,
                read(path),
              ]),
            ),
          ]),
        );
        return {
          format: "module",
          source: `export const skillReferences = ${JSON.stringify(references)};`,
          shortCircuit: true,
        };
      }
      return url.startsWith(new URL(`${SKILLS_ROOT}/`, root).href) &&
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
    const { workflowForRun } = await import(workflowUrl.href);
    const budgets = {
      agent_work: 3000,
      mail_import: 61_000,
      photo_inventory: 3_600,
    } as const;
    for (const purpose of [
      "agent_work",
      "mail_import",
      "photo_inventory",
    ] as const) {
      const budget = budgets[purpose];

      const prompt: string = workflowForRun(purpose, "RUN-XXXXXXXX", {
        escalation: true,
      }).instructions;
      const size = prompt.length;
      if (size > budget)
        errors.push(`Pi ${purpose}: ${size} characters, budget ${budget}`);
    }
  } finally {
    hooks.deregister();
  }
}
