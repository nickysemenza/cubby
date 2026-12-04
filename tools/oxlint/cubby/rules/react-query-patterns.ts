import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const UNSTABLE_DEFAULT_HOOK =
  /^use(?:.*Query|Queries|EntityList|Search|.*Mutation)$/u;

function unwrapInit(
  node: ESTree.Expression | null | undefined,
): ESTree.Node | undefined {
  let current: ESTree.Node | null | undefined = node;
  while (
    current &&
    (current.type === "AwaitExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "ParenthesizedExpression")
  ) {
    current =
      current.type === "AwaitExpression"
        ? current.argument
        : current.expression;
  }
  return current ?? undefined;
}

function hookCalleeName(callee: ESTree.Expression): string | undefined {
  if (callee.type === "Identifier") return callee.name;
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier"
  )
    return callee.property.name;
  return undefined;
}

function isFreshAllocation(node: ESTree.Expression): boolean {
  const value = unwrapInit(node);
  return (
    value?.type === "ArrayExpression" ||
    value?.type === "ObjectExpression" ||
    value?.type === "NewExpression"
  );
}

function checkPatternDefaults(
  pattern: ESTree.Node,
  report: (node: ESTree.AssignmentPattern) => void,
) {
  if (pattern.type === "AssignmentPattern") {
    if (isFreshAllocation(pattern.right)) report(pattern);
    checkPatternDefaults(pattern.left, report);
    return;
  }
  if (pattern.type === "ObjectPattern") {
    for (const property of pattern.properties) {
      if (property.type === "Property")
        checkPatternDefaults(property.value, report);
    }
    return;
  }
  if (pattern.type === "ArrayPattern") {
    for (const element of pattern.elements) {
      if (element) checkPatternDefaults(element, report);
    }
  }
}

/** Destructuring `= []` / `= {}` / `= new X()` on query results breaks referential stability while loading. */
export const noUnstableHookDefaultRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow fresh inline allocation defaults when destructuring query or hook results.",
    },
    messages: {
      unstableDefault:
        "Do not default a destructured hook result to an inline array, object, or `new` expression; hoist a module-level constant so loading renders stay referentially stable.",
    },
  },
  createOnce(context) {
    return {
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern") return;
        const init = unwrapInit(node.init);
        if (init?.type !== "CallExpression") return;
        const name = hookCalleeName(init.callee);
        if (!name || !UNSTABLE_DEFAULT_HOOK.test(name)) return;
        checkPatternDefaults(node.id, (assignment) => {
          context.report({ node: assignment, messageId: "unstableDefault" });
        });
      },
    };
  },
});

/** `useQueries` returns a fresh array every render unless `combine` structurally shares the output. */
export const requireUseQueriesCombineRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require `combine` on `useQueries` for structural sharing.",
    },
    messages: {
      missingCombine:
        "Pass `combine` to `useQueries({ queries, combine })` so TanStack Query structurally shares the derived result across renders.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (hookCalleeName(node.callee) !== "useQueries") return;
        const options = node.arguments[0];
        if (options?.type !== "ObjectExpression") return;
        const hasCombineOrSpread = options.properties.some(
          (property) =>
            property.type === "SpreadElement" ||
            (property.type === "Property" &&
              !property.computed &&
              property.key.type === "Identifier" &&
              property.key.name === "combine"),
        );
        if (!hasCombineOrSpread)
          context.report({ node, messageId: "missingCombine" });
      },
    };
  },
});
