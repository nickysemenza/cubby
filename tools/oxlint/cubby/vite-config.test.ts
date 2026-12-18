import assert from "node:assert/strict";
import { matchesGlob } from "node:path";
import { test } from "vite-plus/test";

import config from "../../../vite.config.ts";

type Options = {
  paths?: { name?: string; importNames?: string[] }[];
  patterns?: { regex?: string; group?: string[] }[];
};
type Rules = Record<string, unknown>;
type Override = { files: string[]; excludeFiles?: string[]; rules?: Rules };

const { lint } = config as unknown as {
  lint: { rules: Rules; overrides: Override[] };
};
const IMPORTS = "no-restricted-imports";
const PROPERTIES = "eslint/no-restricted-properties";
const GLOBALS = "eslint/no-restricted-globals";

const importBans: Record<string, (options: Options) => boolean> = {
  icon: (o) => !!o.patterns?.some((p) => p.regex === "^@phosphor-icons/"),
  dialog: (o) =>
    !!o.patterns?.some((p) => p.regex?.includes("primitives/(?:dialog")),
  testOnly: (o) => !!o.patterns?.some((p) => p.regex?.includes("vitest")),
  pgPool: (o) => !!o.paths?.some((p) => p.name === "pg"),
  web: (o) => !!o.patterns?.some((p) => p.regex?.startsWith("^d3")),
  picker: (o) => !!o.paths?.some((p) => p.importNames?.includes("Select")),
  seed: (o) => !!o.paths?.some((p) => p.name === "drizzle-seed"),
  listScaffold: (o) =>
    !!o.patterns?.some((p) => p.regex?.includes("db/helpers/query")),
  agentAllowlist: (o) => !!o.patterns?.some((p) => p.group?.includes("!zod")),
};
const propertyBans: Record<string, (bans: Rules[]) => boolean> = {
  queryInvalidation: (b) =>
    b.some((ban) => ban.property === "invalidateQueries"),
  pgPool: (b) => b.some((ban) => ban.object === "pg"),
  webUi: (b) => b.some((ban) => ban.property === "setColumnOrder"),
  serverInterval: (b) => b.some((ban) => ban.object === "globalThis"),
  agentEnv: (b) => b.some((ban) => ban.property === "env"),
  testSkip: (b) => b.some((ban) => ban.property === "skip"),
};

/** A rule's options for one file: later overrides replace, never merge. */
function effective(path: string, rule: string) {
  let value = lint.rules[rule];
  for (const { files, excludeFiles = [], rules = {} } of lint.overrides)
    if (
      rule in rules &&
      files.some((glob) => matchesGlob(path, glob)) &&
      !excludeFiles.some((glob) => matchesGlob(path, glob))
    )
      value = rules[rule];
  return value as unknown[];
}

const bans = <T>(checks: Record<string, (value: T) => boolean>, value: T) =>
  Object.keys(checks).filter((name) => checks[name]!(value));
const always = ["icon", "dialog"];
const source = [...always, "testOnly", "pgPool"];
const web = [...source, "web", "picker"];
const server = [...web, "listScaffold"];

const importCases: Record<string, string[]> = {
  "tools/oxlint/cubby/index.ts": source,
  "apps/web/src/lib/format.ts": web,
  "apps/web/src/routes/index.tsx": web,
  "apps/web/src/server/http/request-context.ts": server,
  "apps/web/src/domains/run/server/repo/purpose-policy.ts": server,
  "apps/web/src/server/generic/list/repo/read.ts": web,
  "apps/web/src/domains/purchase-agent/server/agent.ts": [
    ...server,
    "agentAllowlist",
  ],
  "apps/web/src/ui/primitives/button.tsx": [...source, "web"],
  "apps/web/src/ui/primitives/dialog.tsx": [
    "icon",
    "testOnly",
    "pgPool",
    "web",
  ],
  "apps/web/src/ui/surfaces/overlay.tsx": [
    "icon",
    "testOnly",
    "pgPool",
    "web",
    "picker",
  ],
  "apps/web/src/ui/icons/search.gen.ts": [
    "dialog",
    "testOnly",
    "pgPool",
    "web",
    "picker",
  ],
  "packages/schemas/src/entity-definitions/product.entity.ts": source,
  "apps/web/src/server/db/helpers/query.unit.test.ts": [...always, "seed"],
  "apps/web/tooling/dev/worker.ts": [...always, "pgPool", "seed"],
  "apps/web/tooling/test/test-setup.ts": [...always, "pgPool", "seed"],
};

test("every import scope keeps the shared bans it inherits", () => {
  for (const [path, expected] of Object.entries(importCases)) {
    const [, options] = effective(path, IMPORTS) as [string, Options];
    assert.deepEqual(bans(importBans, options), expected, path);
  }
});

test("every property scope keeps the shared bans it inherits", () => {
  const cases: Record<string, string[]> = {
    "apps/web/src/server/http/request-context.unit.test.ts": [
      "queryInvalidation",
    ],
    "apps/web/tooling/dev/worker.ts": ["queryInvalidation", "pgPool"],
    "apps/web/src/ui/data-ink/table/column-layout.ts": [
      "queryInvalidation",
      "pgPool",
      "webUi",
    ],
    "apps/web/src/server/http/request-context.ts": [
      "queryInvalidation",
      "pgPool",
      "webUi",
      "serverInterval",
    ],
    "apps/web/src/domains/purchase-agent/server/agent.ts": [
      "queryInvalidation",
      "pgPool",
      "webUi",
      "serverInterval",
      "agentEnv",
    ],
    "apps/web/tests/e2e/calendar.spec.ts": ["queryInvalidation", "testSkip"],
    "apps/chrome/tests/browser-evidence.spec.ts": [
      "queryInvalidation",
      "testSkip",
    ],
  };
  for (const [path, expected] of Object.entries(cases)) {
    const [, ...options] = effective(path, PROPERTIES) as [string, ...Rules[]];
    assert.deepEqual(bans(propertyBans, options), expected, path);
  }
  const agentGlobals = effective(
    "apps/web/src/domains/purchase-agent/server/agent.ts",
    GLOBALS,
  ).slice(1) as { name: string }[];
  assert.deepEqual(
    agentGlobals.map(({ name }) => name),
    ["setInterval", "process", "globalThis", "self", "require"],
  );
});

test("only the owning modules drop the icon or dialog bans", () => {
  for (const { files, rules = {} } of [
    { files: [], rules: lint.rules },
    ...lint.overrides,
  ]) {
    if (!(IMPORTS in rules)) continue;
    const [, options] = rules[IMPORTS] as [string, Options];
    const missing = always.filter((name) => !importBans[name]!(options));
    const owner = files.includes("apps/web/src/ui/icon.ts")
      ? ["icon"]
      : files.includes("apps/web/src/ui/primitives/dialog.tsx") ||
          files.includes("apps/web/src/ui/surfaces/overlay.tsx")
        ? ["dialog"]
        : [];
    assert.deepEqual(missing, owner, files.join(", "));
    // A negated group ends Oxlint's pattern scan, so an allowlist goes last.
    const groupIndex = options.patterns!.findIndex((p) =>
      p.group?.some((glob) => glob.startsWith("!")),
    );
    if (
      groupIndex >= 0 &&
      !files.includes("apps/web/tooling/test/test-setup.ts")
    )
      assert.equal(groupIndex, options.patterns!.length - 1, files.join(", "));
  }
});
