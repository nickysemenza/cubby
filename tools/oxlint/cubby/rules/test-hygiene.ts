import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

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
const TEST_ROOTS = new Set(["test", "it", "describe"]);
const BANNED_TEST_MODIFIERS = new Set(["skip", "fixme", "only", "todo"]);

function propertyKeyName(property: ESTree.ObjectProperty): string | undefined {
  if (!property.computed && property.key.type === "Identifier")
    return property.key.name;
  if (property.key.type === "Literal" && typeof property.key.value === "string")
    return property.key.value;
  return undefined;
}

/** Reject `.skip`, `.fixme`, `.only`, `.todo`, and `describe.configure({ retries })`. */
export const noDisabledOrRetriedTestsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow skipped, focused, todo, or retried test suites.",
    },
    messages: {
      disabled:
        "Do not call `.{{modifier}}` on tests or suites; wait on the real condition or delete obsolete tests.",
      retries:
        "Do not configure test retries (`describe.configure({ retries })`); fix the underlying flake or delete the test.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== "MemberExpression" || callee.computed) return;
        if (callee.property.type !== "Identifier") return;
        const prop = callee.property.name;
        if (
          BANNED_TEST_MODIFIERS.has(prop) &&
          (callee.object.type === "Identifier"
            ? TEST_ROOTS.has(callee.object.name)
            : callee.object.type === "MemberExpression" &&
              !callee.object.computed &&
              callee.object.object.type === "Identifier" &&
              callee.object.object.name === "test" &&
              callee.object.property.type === "Identifier" &&
              callee.object.property.name === "describe")
        ) {
          context.report({
            node,
            messageId: "disabled",
            data: { modifier: prop },
          });
          return;
        }
        if (
          prop === "configure" &&
          callee.object.type === "MemberExpression" &&
          !callee.object.computed &&
          callee.object.property.type === "Identifier" &&
          callee.object.property.name === "describe"
        ) {
          const options = node.arguments[0];
          if (
            options?.type === "ObjectExpression" &&
            options.properties.some(
              (entry) =>
                entry.type === "Property" &&
                propertyKeyName(entry) === "retries",
            )
          )
            context.report({ node, messageId: "retries" });
        }
      },
    };
  },
});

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
