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
const PLAYWRIGHT_SKIP_METHODS = new Set(["skip", "only", "fixme"]);

function isTestDescribe(node: ESTree.Expression): boolean {
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "test" &&
    node.property.type === "Identifier" &&
    node.property.name === "describe"
  );
}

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

/** Catch nested `test.describe.{skip,only,fixme}` and `test.describe.configure({ retries })` in Playwright specs. */
export const noPlaywrightSkipOrRetriesRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow test.describe.skip/only/fixme and test.describe.configure({ retries }) in Playwright specs.",
    },
    messages: {
      disabledDescribe:
        "Do not skip, focus, or mark describe blocks fixme; wait on the real condition or delete obsolete tests.",
      retries:
        "Do not configure retries in a Playwright spec; fix the race or wait on the real condition.",
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        if (
          !node.computed &&
          node.property.type === "Identifier" &&
          PLAYWRIGHT_SKIP_METHODS.has(node.property.name) &&
          isTestDescribe(node.object)
        ) {
          context.report({ node, messageId: "disabledDescribe" });
        }
      },
      CallExpression(node) {
        if (
          node.callee.type !== "MemberExpression" ||
          node.callee.computed ||
          node.callee.property.type !== "Identifier" ||
          node.callee.property.name !== "configure" ||
          !isTestDescribe(node.callee.object)
        )
          return;
        const options = node.arguments[0];
        if (options?.type !== "ObjectExpression") return;
        for (const property of options.properties) {
          if (
            property.type === "Property" &&
            propertyKeyName(property) === "retries"
          ) {
            context.report({ node: property, messageId: "retries" });
          }
        }
      },
    };
  },
});
