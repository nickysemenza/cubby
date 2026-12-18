import { defineRule, type ESTree } from "vite-plus/lint/plugins";

const ALLOWED_E2E_USE_KEYS = new Set([
  "signedIn",
  "workerdProfile",
  "storageState",
]);
const SPAWN_METHODS = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
]);

function propertyKeyName(property: ESTree.ObjectProperty): string | undefined {
  if (!property.computed && property.key.type === "Identifier")
    return property.key.name;
  if (property.key.type === "Literal" && typeof property.key.value === "string")
    return property.key.value;
  return undefined;
}

/** Prevent accidental Playwright worker splitting in E2E specs. */
export const noE2eWorkerScopedUseRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Restrict E2E test.use() to signedIn, workerdProfile, and storageState.",
    },
    messages: {
      workerSplit:
        "`test.use({ {{key}} })` splits Playwright workers; only `signedIn`, `workerdProfile`, and `storageState` are allowed in E2E specs.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type !== "MemberExpression" ||
          node.callee.computed ||
          node.callee.object.type !== "Identifier" ||
          node.callee.object.name !== "test" ||
          node.callee.property.type !== "Identifier" ||
          node.callee.property.name !== "use"
        )
          return;
        const options = node.arguments[0];
        if (options?.type !== "ObjectExpression") return;
        for (const property of options.properties) {
          if (property.type !== "Property") continue;
          const key = propertyKeyName(property);
          if (key && !ALLOWED_E2E_USE_KEYS.has(key))
            context.report({
              node: property,
              messageId: "workerSplit",
              data: { key },
            });
        }
      },
    };
  },
});

/** Reject shelling out to `pnpm` inside tests; call scripts or `process.execPath` directly. */
export const noPnpmInTestsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow spawning pnpm from inside Vitest/Playwright tests.",
    },
    messages: {
      pnpmInTest:
        "Do not spawn `pnpm` from a test; invoke the module directly or run `process.execPath`.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const name =
          node.callee.type === "Identifier"
            ? node.callee.name
            : node.callee.type === "MemberExpression" &&
                !node.callee.computed &&
                node.callee.property.type === "Identifier"
              ? node.callee.property.name
              : undefined;
        if (!name || !SPAWN_METHODS.has(name)) return;
        const command = node.arguments[0];
        if (
          command?.type === "Literal" &&
          typeof command.value === "string" &&
          /^pnpm(?:\.cmd)?$/u.test(command.value)
        )
          context.report({ node, messageId: "pnpmInTest" });
      },
    };
  },
});
