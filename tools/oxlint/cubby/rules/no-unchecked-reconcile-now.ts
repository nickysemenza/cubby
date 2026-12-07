import { defineRule, type ESTree } from "@oxlint/plugins";

function hasReviveOption(node: ESTree.CallExpression): boolean {
  const options = node.arguments[2];
  if (!options || options.type !== "ObjectExpression") return false;
  return options.properties.some(
    (prop) =>
      prop.type === "Property" &&
      !prop.computed &&
      prop.key.type === "Identifier" &&
      prop.key.name === "revive",
  );
}

function isDiscardedCall(node: ESTree.CallExpression): boolean {
  let parent = node.parent;
  while (parent && parent.type === "AwaitExpression") {
    parent = parent.parent;
  }
  return parent?.type === "ExpressionStatement";
}

function enclosingFunctionName(node: ESTree.Node): string | null {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === "FunctionDeclaration" && cur.id) {
      return cur.id.name;
    }
    if (
      (cur.type === "FunctionExpression" ||
        cur.type === "ArrowFunctionExpression") &&
      cur.parent?.type === "VariableDeclarator" &&
      cur.parent.id.type === "Identifier"
    ) {
      return cur.parent.id.name;
    }
  }
  return null;
}

/**
 * Guard against silent drops of member/agent record updates when an in-tx
 * `reconcileNow` returns `waiting` (leased by another worker) or `clean`
 * (merged scope). Update mutations in `*-mutations.ts` must call
 * `reconcileMemberMutation()` from `~/server/kernel/api`, and no mutation
 * module may discard the return value of `reconcileNow(..., { revive })`.
 */
export const noUncheckedReconcileNowRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Use reconcileMemberMutation() instead of raw or unchecked reconcileNow() in record update mutations.",
    },
    messages: {
      useMemberHelper:
        "Use reconcileMemberMutation() from ~/server/kernel/api instead of raw reconcileNow() in update mutations so failed, conflicted, or unapplied (clean / unblocked waiting) scopes are refused.",
      discardedOutcome:
        "Do not discard the return value of reconcileNow(..., { revive }); use reconcileMemberMutation() from ~/server/kernel/api or explicitly verify the returned outcomes.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const isReconcileNow =
          (node.callee.type === "Identifier" &&
            node.callee.name === "reconcileNow") ||
          (node.callee.type === "MemberExpression" &&
            !node.callee.computed &&
            node.callee.property.type === "Identifier" &&
            node.callee.property.name === "reconcileNow");
        if (!isReconcileNow) return;

        const fnName = enclosingFunctionName(node);
        if (fnName && /^update[A-Z]/.test(fnName)) {
          context.report({ node, messageId: "useMemberHelper" });
          return;
        }
        if (hasReviveOption(node) && isDiscardedCall(node)) {
          context.report({ node, messageId: "discardedOutcome" });
        }
      },
    };
  },
});
