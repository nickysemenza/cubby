import { defineRule, type ESTree } from "vite-plus/lint/plugins";

/**
 * Enforcement layer for the "error surfaces stay raw" product rule (see
 * AGENTS.md "Product constraints"): the trusted household is the only
 * audience, so a caught error must reach the user (toast/Details) or be
 * rethrown — never silently dropped. Flags both shapes Cubby uses:
 *
 *   try { ... } catch (error) { ...swallowed... }
 *   promise.catch((error) => { ...swallowed... })
 *
 * Scope decisions (documented, not oversights):
 *  - A destructured/array catch or callback binding (`catch ({ message })`)
 *    is not analyzed for references — skipped entirely rather than risk a
 *    false positive, since the overwhelming common case is `catch (error)`.
 *  - "References the binding" follows scope analysis, so a member or key
 *    NAME (`x.error`, `{ error: 1 }`) or a shadowing inner binding is not a use.
 *  - The `console.<x>(...)` exception matches the bare identifier or a
 *    non-computed member chain off it (`console.error(error)`,
 *    `console.error(error.message)`) passed directly as one of the call's
 *    arguments. A reference buried deeper (e.g. wrapped in a helper call
 *    before reaching console) is NOT exempted and counts as a real
 *    reference, so it does not on its own trigger this rule.
 *  - An arrow `.catch()` callback with a concise (expression) body produces
 *    a value, the same intent as an explicit `return`, so it is not flagged —
 *    except when that value is the literal `undefined`, `null`, or `void 0`
 *    AND the `.catch()` result itself is discarded, which is the plainest
 *    swallow shape of all.
 */

const MESSAGE =
  "Caught error is discarded: surface it (showErrorToast / render getAppErrorDetails(error).message / rethrow) or annotate the catch body with `// SILENT: <reason>`.";

const SILENT_PATTERN = /^\s*SILENT:\s*\S/u;

/** Statement/declaration kinds the leading-comment search stops climbing at. */
const SILENT_COMMENT_OWNER_KINDS = new Set([
  "CatchClause",
  "ExpressionStatement",
  "VariableDeclaration",
  "ReturnStatement",
  "ThrowStatement",
  "PropertyDefinition",
]);
// Track terminal paths through ordinary catch statements. Complex statements
// such as loops and try/finally are left to the error-reference check.
type EscapePaths = { fallsThrough: boolean; swallows: boolean };

function escapePaths(statement: ESTree.Statement): EscapePaths {
  switch (statement.type) {
    case "ThrowStatement":
      return { fallsThrough: false, swallows: false };
    case "ReturnStatement":
      return { fallsThrough: false, swallows: statement.argument === null };
    case "IfStatement": {
      const yes = escapePaths(statement.consequent);
      const no = statement.alternate
        ? escapePaths(statement.alternate)
        : { fallsThrough: true, swallows: false };
      return {
        fallsThrough: yes.fallsThrough || no.fallsThrough,
        swallows: yes.swallows || no.swallows,
      };
    }
    case "BlockStatement": {
      let swallows = false;
      for (const child of statement.body) {
        const paths = escapePaths(child);
        swallows ||= paths.swallows;
        if (!paths.fallsThrough) return { fallsThrough: false, swallows };
      }
      return { fallsThrough: true, swallows };
    }
    default:
      return { fallsThrough: true, swallows: false };
  }
}

/** `undefined`, `null`, or `void 0` as a concise arrow body. */
function isNothingLiteral(node: ESTree.Expression): boolean {
  return (
    (node.type === "Identifier" && node.name === "undefined") ||
    (node.type === "Literal" && node.value === null) ||
    (node.type === "UnaryExpression" && node.operator === "void")
  );
}

function isDiscardedResult(node: ESTree.CallExpression): boolean {
  const { parent } = node;
  return (
    parent.type === "ExpressionStatement" ||
    (parent.type === "UnaryExpression" && parent.operator === "void")
  );
}

function isPromiseCatchCall(node: ESTree.CallExpression): boolean {
  const { callee } = node;
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier" &&
    callee.property.name === "catch"
  );
}

function isConsoleCallee(callee: ESTree.Expression): boolean {
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "console"
  );
}

/** True when `node` is only reached through a non-computed member chain
 * (`error`, `error.message`, `error.cause.message`, …) passed directly as
 * one of the arguments of a `console.<x>(...)` call. */
function isConsoleLoggingReference(node: ESTree.Node): boolean {
  let current: ESTree.Node = node;
  while (
    current.parent?.type === "MemberExpression" &&
    !current.parent.computed &&
    current.parent.object === current
  ) {
    current = current.parent;
  }
  const { parent } = current;
  return (
    parent?.type === "CallExpression" &&
    isConsoleCallee(parent.callee) &&
    parent.arguments.some((argument) => argument === current)
  );
}

/** Port of the `cubby/require-safety-comment-for-type-assertion` climb:
 * check the node's own leading comment, then its enclosing statement's, and
 * so on outward, stopping at the first statement/declaration boundary. */
function hasLeadingSilentComment(
  sourceCode: {
    getCommentsBefore(node: ESTree.Node): readonly { value: string }[];
  },
  node: ESTree.CatchClause | ESTree.CallExpression,
): boolean {
  let current: ESTree.Node = node;
  while (true) {
    if (
      sourceCode
        .getCommentsBefore(current)
        .some((comment) => SILENT_PATTERN.test(comment.value))
    )
      return true;
    if (
      SILENT_COMMENT_OWNER_KINDS.has(current.type) ||
      current.parent.type === "Program"
    )
      return false;
    current = current.parent;
  }
}

function hasTrailingSameLineSilentComment(
  allComments: readonly ESTree.Comment[],
  node: ESTree.CatchClause | ESTree.CallExpression,
): boolean {
  const line = node.loc.start.line;
  return allComments.some(
    (comment) =>
      comment.start > node.start &&
      comment.loc.start.line === line &&
      SILENT_PATTERN.test(comment.value),
  );
}

/** The natural annotation spot — the first line inside the catch body
 * (`} catch { // SILENT: … }`) or inside a `.catch(() => { // SILENT: … })`
 * callback — so a reason never has to sit between `}` and `catch`. */
function hasSilentCommentInsideBody(
  allComments: readonly ESTree.Comment[],
  body: ESTree.BlockStatement,
): boolean {
  return allComments.some(
    (comment) =>
      comment.start > body.start &&
      comment.end < body.end &&
      SILENT_PATTERN.test(comment.value),
  );
}

/** Cubby's "discarded catch" gate: a caught error that is neither surfaced
 * nor rethrown/returned, and isn't annotated as an intentional `SILENT:` drop. */
export const noSwallowedCatchRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow a catch clause or promise `.catch()` callback that discards the caught error instead of surfacing or rethrowing it.",
    },
    messages: {
      swallowedCatch: MESSAGE,
    },
  },
  createOnce(context) {
    const blockCallback = (node: ESTree.CallExpression) => {
      const [callback] = node.arguments;
      if (
        (callback?.type === "ArrowFunctionExpression" ||
          callback?.type === "FunctionExpression") &&
        callback.body?.type === "BlockStatement"
      ) {
        return { owner: callback, body: callback.body };
      }
      return undefined;
    };

    function evaluate(
      reportNode: ESTree.CatchClause | ESTree.CallExpression,
      owner: ESTree.Node,
      body: ESTree.BlockStatement,
      param: ESTree.Node | null | undefined,
    ) {
      const paths = escapePaths(body);
      if (!paths.fallsThrough && !paths.swallows) return;
      // Destructured bindings are not analyzed: skipped, never guessed at.
      if (param && param.type !== "Identifier") return;
      if (
        param &&
        context.sourceCode
          .getDeclaredVariables(owner)
          .find((variable) => variable.name === param.name)
          ?.references.some(
            (reference) => !isConsoleLoggingReference(reference.identifier),
          )
      )
        return;
      const comments = context.sourceCode.getAllComments();
      if (
        hasLeadingSilentComment(context.sourceCode, reportNode) ||
        hasTrailingSameLineSilentComment(comments, reportNode) ||
        hasSilentCommentInsideBody(comments, body)
      )
        return;
      context.report({ node: reportNode, messageId: "swallowedCatch" });
    }

    return {
      "CatchClause:exit"(node) {
        evaluate(node, node, node.body, node.param);
      },
      CallExpression(node) {
        if (!isPromiseCatchCall(node)) return;
        const [callback] = node.arguments;
        if (
          callback?.type !== "ArrowFunctionExpression" ||
          callback.body.type === "BlockStatement"
        )
          return;
        // `await x.catch(() => null)` is a value fallback the caller reads;
        // only a discarded result (`void x.catch(() => undefined)`, or the
        // call as a bare statement) is a swallow.
        if (
          isNothingLiteral(callback.body) &&
          isDiscardedResult(node) &&
          !hasLeadingSilentComment(context.sourceCode, node) &&
          !hasTrailingSameLineSilentComment(
            context.sourceCode.getAllComments(),
            node,
          )
        )
          context.report({ node, messageId: "swallowedCatch" });
      },
      "CallExpression:exit"(node) {
        if (!isPromiseCatchCall(node)) return;
        const callback = blockCallback(node);
        if (!callback) return;
        evaluate(node, callback.owner, callback.body, callback.owner.params[0]);
      },
    };
  },
});
