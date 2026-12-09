import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import { z } from "zod";

const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
export const noPlainErrorRefusalBaselinePath =
  "tools/oxlint/cubby/no-plain-error-refusal-baseline.json";
const baseline = z
  .record(z.number().int().positive())
  .parse(
    JSON.parse(
      readFileSync(resolve(repoRoot, noPlainErrorRefusalBaselinePath), "utf8"),
    ),
  );

/** `throw new Error(...)` or `throw Error(...)`; subclasses and rethrows pass. */
const throwsPlainError = (node: ESTree.ThrowStatement) =>
  (node.argument.type === "NewExpression" ||
    node.argument.type === "CallExpression") &&
  node.argument.callee.type === "Identifier" &&
  node.argument.callee.name === "Error";

/**
 * Operation code refuses callers with typed `AppError`s: a plain `Error`
 * reaches MCP and HTTP callers as an unclassified 500 and lands in Sentry.
 * Existing sites are ratcheted per file by the baseline.
 */
export const noPlainErrorRefusalRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow new `throw new Error(...)` in server operations; refuse with createAppError(reason, message).",
    },
    messages: {
      plainError:
        "Plain Error throws in this file: {{actual}}, above its baseline of {{allowed}}. Refuse with createAppError(reason, message) from ~/server/errors/app-error so callers get a typed refusal.",
      staleBaseline:
        "Plain Error throws in this file: {{actual}}, below its baseline of {{allowed}}; lower its entry in " +
        noPlainErrorRefusalBaselinePath +
        ".",
    },
  },
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    const relativeFilename = filename.startsWith(`${repoRoot}/`)
      ? filename.slice(repoRoot.length + 1)
      : filename;
    const sites: ESTree.Node[] = [];
    let program: ESTree.Program | undefined;
    return {
      Program(node) {
        program = node;
      },
      ThrowStatement(node) {
        if (throwsPlainError(node)) sites.push(node);
      },
      "Program:exit"() {
        const allowed = baseline[relativeFilename] ?? 0;
        const actual = sites.length;
        if (actual < allowed)
          context.report({
            node: program!,
            messageId: "staleBaseline",
            data: { actual, allowed },
          });
        // Any site may be the new one, so name every site past the allowance.
        for (const node of sites.slice(allowed))
          context.report({
            node,
            messageId: "plainError",
            data: { actual, allowed },
          });
      },
    };
  },
});
