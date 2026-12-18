import { defineRule } from "vite-plus/lint/plugins";

const SPAWN_METHODS = new Set([
  "spawn",
  "spawnSync",
  "execFile",
  "execFileSync",
]);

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
