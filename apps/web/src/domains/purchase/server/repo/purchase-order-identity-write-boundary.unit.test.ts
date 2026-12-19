import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vite-plus/test";

import {
  createPurchaseOrderIdentityIsolationError,
  createPurchaseOrderIdentityViolationError,
  purchasePatchTouchesOrderIdentity,
} from "~/domains/purchase/server/repo/purchase-order-identity";
import {
  findPgError,
  isIntegrityViolation,
  isPgDeadlock,
  isTransientConnectionError,
  isUniqueViolation,
  PURCHASE_ORDER_IDENTITY_CONSTRAINT,
  translateDatabaseError,
  translateDatabaseWriteFailure,
} from "~/server/errors/db-errors";

const WEB_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../..",
);

/**
 * Audited runtime modules that legitimately execute `"Purchase"` inserts or
 * identity-column updates (`vendorId`, `orderId`, `deletedAt`) and invoke
 * `assertPurchaseVendorOrderIdentity(...)` in the same transaction.
 */
const AUDITED_PURCHASE_IDENTITY_OWNERS = new Set([
  "src/domains/financial-transaction/server/repo/purchase-event-mutations.ts",
  "src/domains/purchase-money/server/repo/reconcile-purchase-order.ts",
]);

const VENDOR_MERGE_REPO = "src/domains/vendor/server/repo/vendor.ts";

const IDENTITY_COLUMNS = new Set(["vendorId", "orderId", "deletedAt"]);

const INSERT_HELPER_NAMES = new Set([
  "insertAndReturn",
  "insertPayloadWithIdentity",
  "insertPayloadsWithIdentities",
]);

const SHORTCODE_INSERT_HELPER_NAMES = new Set([
  "insertWithShortcode",
  "insertManyWithShortcode",
  "findOrCreateWithShortcode",
]);

const SINGLE_UPDATE_HELPER_NAMES = new Set([
  "updateAndReturn",
  "updateLiveAndReturn",
]);

const OPAQUE_TABLE_MUTATING_HELPER_NAMES = new Set([
  "moneyPatchSql",
  "updateManyAndReturn",
  "batchUpdateWithCaseWhen",
  "removeRows",
]);

const ENTITY_PATCH_HELPER_NAMES = new Set([
  "patchEntityRows",
  "bulkPatchEntities",
]);

const REPOINT_HELPER_NAMES = new Set(["repointEdge"]);

const ALL_TRACKED_HELPER_NAMES = new Set([
  ...INSERT_HELPER_NAMES,
  ...SHORTCODE_INSERT_HELPER_NAMES,
  ...SINGLE_UPDATE_HELPER_NAMES,
  ...OPAQUE_TABLE_MUTATING_HELPER_NAMES,
  ...ENTITY_PATCH_HELPER_NAMES,
  ...REPOINT_HELPER_NAMES,
]);

const PURCHASE_TABLE_TARGET =
  '(?:(?:"?[A-Za-z_][\\w$]*"?\\s*\\.\\s*)?(?:"Purchase"|Purchase(?![A-Za-z0-9_$])))';

const RAW_SQL_MUTATION_RE = new RegExp(
  `\\b(?:INSERT\\s+INTO\\s+${PURCHASE_TABLE_TARGET}(?=\\s|\\(|$|;)|UPDATE(?:\\s+ONLY)?\\s+${PURCHASE_TABLE_TARGET}(?:\\s+(?:AS\\s+)?(?:"[A-Za-z_][\\w$]*"|[A-Za-z_][\\w$]*))?\\s+SET\\b)`,
  "iu",
);

type AstNode = Record<string, unknown> & {
  type?: string;
  start?: number;
  end?: number;
};

type BoundaryViolation = {
  file: string;
  line: number;
  kind: "drizzle_mutation" | "table_helper_mutation" | "raw_sql_mutation";
  excerpt: string;
};

function lineNumberAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AstNode).type === "string"
  );
}

function walkAstWithParent(
  root: unknown,
  visit: (node: AstNode, parent: AstNode | null) => void,
): void {
  const stack: Array<{ node: unknown; parent: AstNode | null }> = [
    { node: root, parent: null },
  ];
  while (stack.length > 0) {
    const { node: current, parent } = stack.pop()!;
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push({ node: current[i], parent });
      }
      continue;
    }
    if (isAstNode(current)) {
      visit(current, parent);
      const keys = Object.keys(current);
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i]!;
        if (key === "type" || key === "start" || key === "end") continue;
        const child = current[key];
        if (child && typeof child === "object") {
          stack.push({ node: child, parent: current });
        }
      }
    }
  }
}

function unwrapExpression(node: unknown): AstNode | null {
  let current = isAstNode(node) ? node : null;
  while (current) {
    if (
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ParenthesizedExpression" ||
      current.type === "ChainExpression"
    ) {
      current = isAstNode(current.expression) ? current.expression : null;
      continue;
    }
    break;
  }
  return current;
}

function stripSqlComments(sqlText: string): string {
  // Replace SQL block comments (`/* ... */`) and line comments (`-- ...\n`)
  // with a single space while preserving single- and double-quoted segments.
  return sqlText.replace(
    /'(?:''|[^'])*'|"(?:""|[^"])*"|\/\*[\s\S]*?\*\/|--[^\n]*/gu,
    (match) => (match.startsWith("'") || match.startsWith('"') ? match : " "),
  );
}

function isPurchaseSqlIdentifierText(text: string): boolean {
  const cleaned = stripSqlComments(text).trim();
  return /^(?:(?:"?[A-Za-z_][\w$]*"?\s*\.\s*)?"?Purchase"?)$/u.test(cleaned);
}

function collectBoundPatternNames(node: unknown, out: string[]): void {
  const target = isAstNode(node) ? node : null;
  if (!target) return;
  if (target.type === "Identifier" && typeof target.name === "string") {
    out.push(target.name);
    return;
  }
  if (target.type === "AssignmentPattern") {
    collectBoundPatternNames(target.left, out);
    return;
  }
  if (target.type === "RestElement") {
    collectBoundPatternNames(target.argument, out);
    return;
  }
  if (target.type === "ObjectPattern" && Array.isArray(target.properties)) {
    for (const prop of target.properties) {
      if (!isAstNode(prop)) continue;
      if (prop.type === "RestElement") {
        collectBoundPatternNames(prop.argument, out);
      } else if (prop.type === "Property") {
        collectBoundPatternNames(prop.value, out);
      }
    }
    return;
  }
  if (target.type === "ArrayPattern" && Array.isArray(target.elements)) {
    for (const element of target.elements) {
      collectBoundPatternNames(element, out);
    }
  }
}

function addAlias(set: Set<string>, name: string): boolean {
  if (set.has(name)) return false;
  set.add(name);
  return true;
}

function addAliases(set: Set<string>, names: readonly string[]): boolean {
  let updated = false;
  for (const name of names) {
    updated ||= addAlias(set, name);
  }
  return updated;
}

function findDirectPurchaseIdentityMutationViolations(
  relPath: string,
  source: string,
): BoundaryViolation[] {
  // Fast prefilter: every detectable `"Purchase"` write mentions `purchase`
  // (case-insensitive) or a SQL DML keyword; skipping unrelated UI files avoids
  // parsing thousands of files with zero loss of coverage.
  if (
    !/\bpurchase\b|"Purchase"|purchaseEventTables|SHORTCODE_TABLE|\b(?:INSERT\s+INTO|UPDATE\b)\b/iu.test(
      source,
    )
  ) {
    return [];
  }

  const { program } = parseSync(relPath, source);

  // Track static string constants (e.g. `const key = "purchase"`, `const col = "orderId"`)
  // and static object-literal initializers for `.set(patch)` safety checks.
  const constStrings = new Map<string, string>();
  const constObjects = new Map<string, AstNode>();
  const mutatedIdentifiers = new Set<string>();

  walkAstWithParent(program, (node) => {
    if (node.type === "AssignmentExpression") {
      const left = unwrapExpression(node.left);
      if (left?.type === "Identifier" && typeof left.name === "string") {
        mutatedIdentifiers.add(left.name);
      }
    } else if (node.type === "UpdateExpression") {
      const arg = unwrapExpression(node.argument);
      if (arg?.type === "Identifier" && typeof arg.name === "string") {
        mutatedIdentifiers.add(arg.name);
      }
    }
  });

  const staticStringValue = (raw: unknown): string | null => {
    const expr = unwrapExpression(raw);
    if (!expr) return null;
    if (expr.type === "Literal" && typeof expr.value === "string") {
      return expr.value;
    }
    if (
      expr.type === "TemplateLiteral" &&
      Array.isArray(expr.expressions) &&
      expr.expressions.length === 0 &&
      Array.isArray(expr.quasis) &&
      expr.quasis.length === 1
    ) {
      const quasi = expr.quasis[0] as AstNode | undefined;
      const value = quasi?.value as
        | { cooked?: string; raw?: string }
        | undefined;
      return value?.cooked ?? value?.raw ?? null;
    }
    if (
      expr.type === "Identifier" &&
      typeof expr.name === "string" &&
      constStrings.has(expr.name)
    ) {
      return constStrings.get(expr.name)!;
    }
    return null;
  };

  const staticPropertyName = (
    node: unknown,
    computed: boolean,
  ): string | null => {
    const expr = unwrapExpression(node);
    if (!expr) return null;
    if (
      !computed &&
      expr.type === "Identifier" &&
      typeof expr.name === "string"
    ) {
      return expr.name;
    }
    return staticStringValue(expr);
  };

  // Pre-pass: collect unmutated string & object-literal declarations to a fixed point.
  let constChanged = true;
  while (constChanged) {
    constChanged = false;
    walkAstWithParent(program, (node) => {
      if (node.type !== "VariableDeclarator") return;
      const id = isAstNode(node.id) ? node.id : null;
      if (
        !id ||
        id.type !== "Identifier" ||
        typeof id.name !== "string" ||
        !node.init ||
        mutatedIdentifiers.has(id.name)
      ) {
        return;
      }
      const str = staticStringValue(node.init);
      if (str !== null && !constStrings.has(id.name)) {
        constStrings.set(id.name, str);
        constChanged = true;
      }
      const initExpr = unwrapExpression(node.init);
      if (initExpr?.type === "ObjectExpression" && !constObjects.has(id.name)) {
        constObjects.set(id.name, initExpr);
        constChanged = true;
      }
    });
  }

  const tableAliases = new Set<string>(["purchase"]);
  const tableMapAliases = new Set<string>([
    "purchaseEventTables",
    "SHORTCODE_TABLE",
  ]);
  const tableEntryAliases = new Set<string>();
  const helperAliases = new Map<string, string>();
  for (const name of ALL_TRACKED_HELPER_NAMES) {
    helperAliases.set(name, name);
  }
  const sqlTokenAliases = new Set<string>();
  const objectPropertyTableAliases = new Map<string, Set<string>>();
  const objectPropertySqlTokenAliases = new Map<string, Set<string>>();
  const parentMap = new WeakMap<AstNode, AstNode | null>();

  const addObjectPropAlias = (
    map: Map<string, Set<string>>,
    objName: string,
    propName: string,
  ): boolean => {
    let props = map.get(objName);
    if (!props) {
      props = new Set<string>();
      map.set(objName, props);
    }
    if (props.has(propName)) return false;
    props.add(propName);
    return true;
  };

  const isTableMapExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return tableMapAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      return prop === "purchaseEventTables" || prop === "SHORTCODE_TABLE";
    }
    return false;
  };

  const isPurchaseTableEntryExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return tableEntryAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      if (isPurchaseTableEntryExpr(expr.object)) return true;
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      if (prop === "purchase" && isTableMapExpr(expr.object)) return true;
    }
    return false;
  };

  const isPurchaseTableExpr = (raw: unknown): boolean => {
    if (isPurchaseTableEntryExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return tableAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      if (prop === "purchase") return true;
      const obj = unwrapExpression(expr.object);
      if (
        prop !== null &&
        obj?.type === "Identifier" &&
        typeof obj.name === "string" &&
        objectPropertyTableAliases.get(obj.name)?.has(prop)
      ) {
        return true;
      }
    }
    return false;
  };

  const resolveHelperKind = (raw: unknown): string | null => {
    const expr = unwrapExpression(raw);
    if (!expr) return null;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return helperAliases.get(expr.name) ?? null;
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      if (prop !== null && ALL_TRACKED_HELPER_NAMES.has(prop)) return prop;
    }
    return null;
  };

  const containsPurchaseTableArg = (raw: unknown): boolean => {
    if (isPurchaseTableExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (expr?.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      return expr.properties.some((prop) => {
        if (!isAstNode(prop) || prop.type !== "Property") return false;
        const key = staticPropertyName(prop.key, Boolean(prop.computed));
        return key === "table" && isPurchaseTableExpr(prop.value);
      });
    }
    return false;
  };

  const isPurchaseEntityArg = (raw: unknown): boolean =>
    staticStringValue(raw) === "purchase";

  const isPurchaseSqlTokenExpr = (raw: unknown): boolean => {
    if (isPurchaseTableExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      if (sqlTokenAliases.has(expr.name)) return true;
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      const obj = unwrapExpression(expr.object);
      if (
        prop !== null &&
        obj?.type === "Identifier" &&
        typeof obj.name === "string" &&
        objectPropertySqlTokenAliases.get(obj.name)?.has(prop)
      ) {
        return true;
      }
    }
    const text = staticStringValue(expr);
    if (text !== null && isPurchaseSqlIdentifierText(text)) {
      return true;
    }
    if (expr.type === "CallExpression") {
      const args = Array.isArray(expr.arguments) ? expr.arguments : [];
      return args.some((arg) => isPurchaseSqlTokenExpr(arg));
    }
    if (expr.type === "TaggedTemplateExpression") {
      return isPurchaseSqlTokenExpr(expr.quasi);
    }
    if (expr.type === "TemplateLiteral") {
      const quasis = Array.isArray(expr.quasis) ? expr.quasis : [];
      const expressions = Array.isArray(expr.expressions)
        ? expr.expressions
        : [];
      const hasRawName = quasis.some((quasi) => {
        const val = (quasi as AstNode | undefined)?.value as
          | { cooked?: string; raw?: string }
          | undefined;
        const part = val?.cooked ?? val?.raw ?? "";
        return isPurchaseSqlIdentifierText(part);
      });
      return (
        hasRawName ||
        expressions.some((subExpr) => isPurchaseSqlTokenExpr(subExpr))
      );
    }
    return false;
  };

  /**
   * Returns `true` ONLY when `raw` is statically proven to be an object literal
   * (or unmutated const object literal) with NO spread elements and NO keys in
   * `vendorId | orderId | deletedAt` (and every key is statically resolved).
   * Any dynamic key, spread, or unknown expression fails closed (`false`).
   */
  const isStaticallyNonIdentityPatch = (raw: unknown): boolean => {
    let expr = unwrapExpression(raw);
    if (!expr) return false;
    if (
      expr.type === "Identifier" &&
      typeof expr.name === "string" &&
      constObjects.has(expr.name)
    ) {
      expr = constObjects.get(expr.name)!;
    }
    if (expr.type !== "ObjectExpression" || !Array.isArray(expr.properties)) {
      return false;
    }
    for (const prop of expr.properties) {
      if (!isAstNode(prop) || prop.type !== "Property") return false;
      const keyName = staticPropertyName(prop.key, Boolean(prop.computed));
      if (keyName === null) return false;
      if (IDENTITY_COLUMNS.has(keyName)) return false;
    }
    return true;
  };

  // Pass 1: collect import aliases & parent pointers.
  walkAstWithParent(program, (node, parent) => {
    parentMap.set(node, parent);
    if (node.type !== "ImportDeclaration") return;
    const specifiers = Array.isArray(node.specifiers) ? node.specifiers : [];
    for (const spec of specifiers) {
      if (!isAstNode(spec) || spec.type !== "ImportSpecifier") continue;
      const imported = isAstNode(spec.imported)
        ? typeof spec.imported.name === "string"
          ? spec.imported.name
          : typeof spec.imported.value === "string"
            ? spec.imported.value
            : null
        : null;
      const local =
        isAstNode(spec.local) && typeof spec.local.name === "string"
          ? spec.local.name
          : null;
      if (!imported || !local) continue;
      if (imported === "purchase") {
        tableAliases.add(local);
      }
      if (
        imported === "purchaseEventTables" ||
        imported === "SHORTCODE_TABLE"
      ) {
        tableMapAliases.add(local);
      }
      if (ALL_TRACKED_HELPER_NAMES.has(imported)) {
        helperAliases.set(local, imported);
      }
    }
  });

  const propagateIdentifierAlias = (name: string, rhs: unknown): boolean => {
    let updated = false;
    if (isPurchaseTableExpr(rhs)) updated ||= addAlias(tableAliases, name);
    if (isTableMapExpr(rhs)) updated ||= addAlias(tableMapAliases, name);
    if (isPurchaseTableEntryExpr(rhs)) {
      updated ||= addAlias(tableEntryAliases, name);
    }
    const helperKind = resolveHelperKind(rhs);
    if (helperKind && !helperAliases.has(name)) {
      helperAliases.set(name, helperKind);
      updated = true;
    }
    if (isPurchaseSqlTokenExpr(rhs)) {
      updated ||= addAlias(sqlTokenAliases, name);
    }
    const expr = unwrapExpression(rhs);
    if (expr?.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      for (const prop of expr.properties) {
        if (!isAstNode(prop) || prop.type !== "Property") continue;
        const propName = staticPropertyName(prop.key, Boolean(prop.computed));
        if (!propName) continue;
        if (isPurchaseTableExpr(prop.value)) {
          updated ||= addObjectPropAlias(
            objectPropertyTableAliases,
            name,
            propName,
          );
        }
        if (isPurchaseSqlTokenExpr(prop.value)) {
          updated ||= addObjectPropAlias(
            objectPropertySqlTokenAliases,
            name,
            propName,
          );
        }
      }
    } else if (expr?.type === "Identifier" && typeof expr.name === "string") {
      for (const propName of objectPropertyTableAliases.get(expr.name) ?? []) {
        updated ||= addObjectPropAlias(
          objectPropertyTableAliases,
          name,
          propName,
        );
      }
      for (const propName of objectPropertySqlTokenAliases.get(expr.name) ??
        []) {
        updated ||= addObjectPropAlias(
          objectPropertySqlTokenAliases,
          name,
          propName,
        );
      }
    }
    return updated;
  };

  const patternLocalName = (target: AstNode | null): string | null => {
    if (target?.type === "Identifier" && typeof target.name === "string") {
      return target.name;
    }
    if (
      target?.type === "AssignmentPattern" &&
      isAstNode(target.left) &&
      target.left.type === "Identifier" &&
      typeof target.left.name === "string"
    ) {
      return target.left.name;
    }
    return null;
  };

  const taintPattern = (
    target: unknown,
    sets: readonly Set<string>[],
  ): boolean => {
    const names: string[] = [];
    collectBoundPatternNames(target, names);
    let updated = false;
    for (const set of sets) {
      updated ||= addAliases(set, names);
    }
    return updated;
  };

  const propagateObjectPatternAliases = (
    pattern: AstNode,
    init: unknown,
  ): boolean => {
    if (!Array.isArray(pattern.properties)) return false;
    if (isPurchaseTableEntryExpr(init)) {
      return taintPattern(pattern, [tableAliases, tableEntryAliases]);
    }
    const initExpr = unwrapExpression(init);
    const initObjName =
      initExpr?.type === "Identifier" && typeof initExpr.name === "string"
        ? initExpr.name
        : null;
    let updated = false;
    for (const prop of pattern.properties) {
      if (!isAstNode(prop) || prop.type !== "Property") continue;
      const keyName = staticPropertyName(prop.key, Boolean(prop.computed));
      if (keyName === "purchase" && isTableMapExpr(init)) {
        updated ||= taintPattern(prop.value, [tableAliases, tableEntryAliases]);
        continue;
      }
      const localName = patternLocalName(
        isAstNode(prop.value) ? prop.value : null,
      );
      if (!keyName || !localName) continue;
      if (
        keyName === "purchase" ||
        (initObjName !== null &&
          objectPropertyTableAliases.get(initObjName)?.has(keyName))
      ) {
        updated ||= addAlias(tableAliases, localName);
      } else if (
        keyName === "purchaseEventTables" ||
        keyName === "SHORTCODE_TABLE"
      ) {
        updated ||= addAlias(tableMapAliases, localName);
      } else if (ALL_TRACKED_HELPER_NAMES.has(keyName)) {
        if (!helperAliases.has(localName)) {
          helperAliases.set(localName, keyName);
          updated = true;
        }
      }
      if (
        initObjName !== null &&
        objectPropertySqlTokenAliases.get(initObjName)?.has(keyName)
      ) {
        updated ||= addAlias(sqlTokenAliases, localName);
      }
    }
    return updated;
  };

  // Pass 2: propagate local variable / destructuring / assignment aliases to a fixed point.
  let changed = true;
  while (changed) {
    changed = false;
    walkAstWithParent(program, (node) => {
      if (node.type === "VariableDeclarator") {
        const id = isAstNode(node.id) ? node.id : null;
        if (!id || !node.init) return;
        if (id.type === "Identifier" && typeof id.name === "string") {
          changed ||= propagateIdentifierAlias(id.name, node.init);
        } else if (id.type === "ObjectPattern") {
          changed ||= propagateObjectPatternAliases(id, node.init);
        }
      } else if (node.type === "AssignmentExpression") {
        const left = isAstNode(node.left) ? node.left : null;
        if (left?.type === "Identifier" && typeof left.name === "string") {
          changed ||= propagateIdentifierAlias(left.name, node.right);
        } else if (left?.type === "ObjectPattern") {
          changed ||= propagateObjectPatternAliases(left, node.right);
        } else if (left?.type === "MemberExpression") {
          const obj = unwrapExpression(left.object);
          const propName = staticPropertyName(
            left.property,
            Boolean(left.computed),
          );
          if (
            obj?.type === "Identifier" &&
            typeof obj.name === "string" &&
            propName !== null
          ) {
            if (isPurchaseTableExpr(node.right)) {
              changed ||= addObjectPropAlias(
                objectPropertyTableAliases,
                obj.name,
                propName,
              );
            }
            if (isPurchaseSqlTokenExpr(node.right)) {
              changed ||= addObjectPropAlias(
                objectPropertySqlTokenAliases,
                obj.name,
                propName,
              );
            }
          }
        }
      }
    });
  }

  // Helper to locate a chained `.set(arg)` directly above `tx.update(purchase)`.
  const chainedSetArgForUpdate = (updateCall: AstNode): unknown => {
    let current: AstNode = updateCall;
    let parent = parentMap.get(current) ?? null;
    while (
      parent &&
      (parent.type === "ParenthesizedExpression" ||
        parent.type === "TSAsExpression" ||
        parent.type === "TSNonNullExpression" ||
        parent.type === "ChainExpression")
    ) {
      current = parent;
      parent = parentMap.get(current) ?? null;
    }
    if (
      parent?.type === "MemberExpression" &&
      parent.object === current &&
      staticPropertyName(parent.property, Boolean(parent.computed)) === "set"
    ) {
      const grand = parentMap.get(parent) ?? null;
      if (grand?.type === "CallExpression" && grand.callee === parent) {
        const setArgs = Array.isArray(grand.arguments) ? grand.arguments : [];
        return setArgs[0];
      }
    }
    return undefined;
  };

  // Pass 3: detect direct Drizzle mutations, table-mutating helpers, and raw/interpolated SQL DML.
  const violations: BoundaryViolation[] = [];
  const excerptFor = (node: AstNode) =>
    typeof node.start === "number" && typeof node.end === "number"
      ? source
          .slice(node.start, Math.min(node.end, node.start + 140))
          .replaceAll(/\s+/gu, " ")
          .trim()
      : "";

  const inspectTableHelperCall = (
    node: AstNode,
    callee: AstNode | null,
    args: unknown[],
  ): void => {
    const helperKind = resolveHelperKind(callee);
    if (helperKind === null) return;
    const isViolation =
      (INSERT_HELPER_NAMES.has(helperKind) &&
        args.some((arg) => containsPurchaseTableArg(arg))) ||
      (SHORTCODE_INSERT_HELPER_NAMES.has(helperKind) &&
        args.length >= 2 &&
        isPurchaseEntityArg(args[1])) ||
      (SINGLE_UPDATE_HELPER_NAMES.has(helperKind) &&
        args.length >= 2 &&
        containsPurchaseTableArg(args[1]) &&
        (args[2] === undefined || !isStaticallyNonIdentityPatch(args[2]))) ||
      (OPAQUE_TABLE_MUTATING_HELPER_NAMES.has(helperKind) &&
        args.some((arg) => containsPurchaseTableArg(arg))) ||
      (ENTITY_PATCH_HELPER_NAMES.has(helperKind) &&
        args.length >= 3 &&
        containsPurchaseTableArg(args[2]) &&
        (args[4] === undefined || !isStaticallyNonIdentityPatch(args[4]))) ||
      (REPOINT_HELPER_NAMES.has(helperKind) &&
        args.length >= 3 &&
        staticStringValue(args[2]) === "Purchase.vendorId");
    if (isViolation) {
      violations.push({
        file: relPath,
        line: lineNumberAt(source, node.start ?? 0),
        kind: "table_helper_mutation",
        excerpt: excerptFor(node),
      });
    }
  };

  const inspectCallExpression = (node: AstNode): void => {
    const callee = unwrapExpression(node.callee);
    const args = Array.isArray(node.arguments) ? node.arguments : [];
    if (callee?.type === "MemberExpression") {
      const method = staticPropertyName(
        callee.property,
        Boolean(callee.computed),
      );
      if (
        method === "insert" &&
        args.length >= 1 &&
        isPurchaseTableExpr(args[0])
      ) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, node.start ?? 0),
          kind: "drizzle_mutation",
          excerpt: `.insert(${excerptFor(args[0] as AstNode)})`,
        });
      } else if (
        method === "update" &&
        args.length >= 1 &&
        isPurchaseTableExpr(args[0])
      ) {
        const setArg = chainedSetArgForUpdate(node);
        if (setArg === undefined || !isStaticallyNonIdentityPatch(setArg)) {
          violations.push({
            file: relPath,
            line: lineNumberAt(source, node.start ?? 0),
            kind: "drizzle_mutation",
            excerpt: `.update(${excerptFor(args[0] as AstNode)})`,
          });
        }
      }
    }
    inspectTableHelperCall(node, callee, args);
  };

  const inspectTemplateLiteral = (node: AstNode): void => {
    const quasis = Array.isArray(node.quasis) ? node.quasis : [];
    const expressions = Array.isArray(node.expressions) ? node.expressions : [];
    let rendered = "";
    for (let i = 0; i < quasis.length; i += 1) {
      const quasi = quasis[i] as AstNode | undefined;
      const val = quasi?.value as { cooked?: string; raw?: string } | undefined;
      rendered += val?.cooked ?? val?.raw ?? "";
      if (i < expressions.length) {
        const expr = expressions[i];
        if (isPurchaseSqlTokenExpr(expr)) {
          const nextQuasi = quasis[i + 1] as AstNode | undefined;
          const nextVal = nextQuasi?.value as
            | { cooked?: string; raw?: string }
            | undefined;
          const nextPart = nextVal?.cooked ?? nextVal?.raw ?? "";
          const alreadyQuoted =
            rendered.endsWith('"') && nextPart.startsWith('"');
          rendered += alreadyQuoted ? "Purchase" : '"Purchase"';
        } else {
          rendered += "__EXPR__";
        }
      }
    }
    const match = RAW_SQL_MUTATION_RE.exec(stripSqlComments(rendered));
    if (match) {
      violations.push({
        file: relPath,
        line: lineNumberAt(source, node.start ?? 0),
        kind: "raw_sql_mutation",
        excerpt: match[0].replaceAll(/\s+/gu, " ").trim(),
      });
    }
  };

  walkAstWithParent(program, (node) => {
    if (node.type === "CallExpression") {
      inspectCallExpression(node);
      return;
    }
    if (node.type === "TemplateLiteral") {
      inspectTemplateLiteral(node);
      return;
    }
    if (node.type === "Literal" && typeof node.value === "string") {
      const match = RAW_SQL_MUTATION_RE.exec(stripSqlComments(node.value));
      if (match) {
        violations.push({
          file: relPath,
          line: lineNumberAt(source, node.start ?? 0),
          kind: "raw_sql_mutation",
          excerpt: match[0].replaceAll(/\s+/gu, " ").trim(),
        });
      }
    }
  });

  return violations;
}

describe('Purchase ("Purchase" / purchase) vendor+order identity write boundary', () => {
  it('forbids direct "Purchase" inserts and identity-column updates outside audited owners across src/ and tooling/', () => {
    const files = globSync("{src,tooling}/**/*.{ts,tsx}", { cwd: WEB_ROOT })
      .map((file) => file.replaceAll("\\", "/"))
      .filter(
        (file) =>
          !/\.(?:test|spec|fixtures|live-eval)\.tsx?$/u.test(file) &&
          !file.endsWith(".d.ts") &&
          // Test-only harness helpers under src/server/testing/* and tooling/test/*
          // and DDL definitions under tooling/db-ddl/* are outside the runtime
          // write boundary.
          !file.startsWith("src/server/testing/") &&
          !file.startsWith("tooling/test/") &&
          !file.startsWith("tooling/db-ddl/"),
      )
      .sort();

    for (const owner of AUDITED_PURCHASE_IDENTITY_OWNERS) {
      expect(files).toContain(owner);
      const ownerSource = readFileSync(join(WEB_ROOT, owner), "utf8");
      expect(ownerSource).toContain("assertPurchaseVendorOrderIdentity");
    }
    expect(files).toContain(VENDOR_MERGE_REPO);
    expect(files).toContain("tooling/scenarios/performance.ts");
    expect(
      readFileSync(
        join(WEB_ROOT, "src/server/generic/merge/repo/core.ts"),
        "utf8",
      ),
    ).toContain("assertPurchaseVendorOrderIdentity");

    const violations: BoundaryViolation[] = [];
    for (const relPath of files) {
      if (AUDITED_PURCHASE_IDENTITY_OWNERS.has(relPath)) continue;
      const source = readFileSync(join(WEB_ROOT, relPath), "utf8");
      const found = findDirectPurchaseIdentityMutationViolations(
        relPath,
        source,
      );
      if (relPath === VENDOR_MERGE_REPO) {
        // Vendor merge may only perform its single audited `repointEdge` call
        // on `"Purchase.vendorId"`, which runs `assertPurchaseVendorOrderIdentity`
        // inside `merge/repo/core.ts`.
        const allowed = found.filter(
          (v) =>
            v.kind === "table_helper_mutation" &&
            v.excerpt.includes('repointEdge(tx, "vendor", "Purchase.vendorId"'),
        );
        const unexpected = found.filter((v) => !allowed.includes(v));
        if (allowed.length > 1) {
          violations.push({
            file: relPath,
            line: 1,
            kind: "table_helper_mutation",
            excerpt: `expected at most 1 repointEdge("Purchase.vendorId") call, found ${allowed.length}`,
          });
        }
        violations.push(...unexpected);
        continue;
      }
      violations.push(...found);
    }

    expect(
      violations.map((v) => `${v.file}:${v.line} [${v.kind}] ${v.excerpt}`),
    ).toEqual([]);
  });

  it("catches direct, aliased, const-computed, table-helper, interpolated-SQL, sql.raw, sql.identifier, getTableName, and SQL-comment bypasses", () => {
    const bypassSamples = [
      // Direct Drizzle inserts & identity-column updates
      `await tx.insert(purchase).values({ vendorId, orderId: "ORD-1", shortcode });`,
      `await tx.update(purchase).set({ orderId: "ORD-1" }).where(eq(purchase.id, id));`,
      `await tx.update(purchase).set({ vendorId: nextVendorId }).where(eq(purchase.id, id));`,
      `await tx.update(purchase).set({ deletedAt: null }).where(eq(purchase.id, id));`,
      `await tx.update(purchase).set({ deletedAt: new Date() }).where(eq(purchase.id, id));`,
      // Dynamic / spread / variable-backed / unchained Drizzle updates (fail closed)
      `await tx.update(purchase).set({ ...dynamicPatch }).where(eq(purchase.id, id));`,
      `const patch = { orderId: "ORD-1" };\nawait tx.update(purchase).set(patch).where(eq(purchase.id, id));`,
      `const key = "orderId";\nawait tx.update(purchase).set({ [key]: "ORD-1" }).where(eq(purchase.id, id));`,
      `const q = tx.update(purchase);\nawait q.set({ orderId: "ORD-1" });`,
      // Aliased imports, local / destructured / chained / const-computed table aliases
      `import { purchase as pur } from "~/server/db/schema";\nawait tx.insert(pur).values({ vendorId, orderId: "ORD-1", shortcode });`,
      `const pur = purchase;\nawait tx.update(pur).set({ orderId: "ORD-2" });`,
      `const { purchase: pur } = schema;\nawait tx.update(pur).set({ vendorId });`,
      `const key = "purchase";\nawait tx.update(schema[key]).set({ orderId: "ORD-3" });`,
      `const key = "purchase";\nawait tx.insert(schema[key]).values({ vendorId, shortcode });`,
      `const first = schema["purchase"];\nconst second = first;\nawait tx.update(second).set({ deletedAt: null });`,
      `const obj = { table: purchase };\nconst alias = obj;\nawait tx.update(alias.table).set({ orderId: "ORD-4" });`,
      `const obj = { table: purchase };\nconst { table: pur } = obj;\nawait tx.insert(pur).values(row);`,
      // Table registry lookups (`purchaseEventTables`, `SHORTCODE_TABLE`)
      `await tx.update(purchaseEventTables.purchase.table).set({ orderId: "ORD-5" });`,
      `const k = "purchase";\nawait tx.insert(purchaseEventTables[k].table).values(row);`,
      `const { purchase: { table } } = purchaseEventTables;\nawait tx.update(table).set({ vendorId });`,
      `const k = "purchase";\nawait tx.insert(SHORTCODE_TABLE[k]).values(row);`,
      // Generic table-mutating helpers
      `await insertAndReturn(tx, purchase, row);`,
      `await insertPayloadWithIdentity(tx, purchase, "purchase", row);`,
      `await insertPayloadsWithIdentities(tx, purchase, "purchase", [row]);`,
      `await insertWithShortcode(tx, "purchase", row);`,
      `await insertManyWithShortcode(tx, "purchase", [row]);`,
      `await findOrCreateWithShortcode(tx, "purchase", { where, values: () => row });`,
      `await updateAndReturn(tx, purchase, { orderId: "ORD-6" }, where);`,
      `await updateLiveAndReturn(tx, purchase, { deletedAt: null }, id);`,
      `await updateManyAndReturn(tx, purchase, { key: "id", returning: ["id"], changes });`,
      `await batchUpdateWithCaseWhen(tx, purchase, updates);`,
      `await tx.execute(moneyPatchSql(purchase, patches));`,
      `await removeRows(tx, { table: purchase, where, mode: "soft" }, now);`,
      `await repointEdge(tx, "vendor", "Purchase.vendorId", { from: losers, to: keepId, liveOnly: true });`,
      `import { insertPayloadWithIdentity as insPay } from "~/server/entity-kernel/repo/entity-identity-writer";\nawait insPay(tx, purchase, "purchase", row);`,
      // Interpolated Drizzle SQL templates (direct, aliased, sql.identifier, sql.raw, getTableName, const-computed)
      `await tx.execute(sql\`INSERT INTO \${purchase} (id, "vendorId", "orderId") VALUES (\${id}, \${vid}, \${oid})\`);`,
      `const pur = purchase;\nawait tx.execute(sql\`UPDATE \${pur} SET "orderId" = \${oid} WHERE id = \${id}\`);`,
      `const key = "purchase";\nawait tx.execute(sql\`UPDATE \${schema[key]} SET "vendorId" = \${vid} WHERE id = \${id}\`);`,
      `const ident = sql.identifier("Purchase");\nawait tx.execute(sql\`UPDATE \${ident} SET "deletedAt" = NULL WHERE id = \${id}\`);`,
      `await tx.execute(sql\`UPDATE \${sql.identifier(getTableName(purchase))} SET "orderId" = \${oid} WHERE id = \${id}\`);`,
      `import { getTableName as tblName, sql as rawSql } from "drizzle-orm";\nconst name = tblName(purchase);\nconst ident = rawSql.identifier(name);\nawait tx.execute(rawSql\`INSERT INTO \${ident} (id) VALUES (\${id})\`);`,
      `const rawTable = sql.raw('public."Purchase"');\nawait tx.execute(sql\`INSERT INTO \${rawTable} (id, "vendorId") VALUES (\${id}, \${vid})\`);`,
      `const tbl = sql\`"Purchase"\`;\nawait tx.execute(sql\`UPDATE \${tbl} p SET "orderId" = \${oid} WHERE p.id = \${id}\`);`,
      // Raw, schema-qualified, and SQL-comment-obfuscated DML
      `await tx.execute(sql\`UPDATE "Purchase" SET "orderId" = \${oid} WHERE id = \${id}\`);`,
      `await tx.execute(sql\`UPDATE "Purchase" p SET "vendorId" = \${vid} WHERE p.id = \${id}\`);`,
      `await tx.execute(sql\`UPDATE ONLY public."Purchase" AS p SET "deletedAt" = NULL WHERE p.id = \${id}\`);`,
      `await tx.execute(sql\`INSERT INTO "Purchase" (id, "vendorId") VALUES (\${id}, \${vid})\`);`,
      `await tx.execute(sql\`INSERT INTO public."Purchase" (id, "vendorId") VALUES (\${id}, \${vid})\`);`,
      `await tx.execute(sql\`UPDATE "public"."Purchase" AS "p" SET "orderId" = \${oid}\`);`,
      `await client.query(\`UPDATE "\${getTableName(purchase)}" SET "orderId" = $1\`, [oid]);`,
      `await client.query('UPDATE public."Purchase" SET "deletedAt" = NULL WHERE id = $1', [id]);`,
      // SQL comments between INTO/UPDATE and table name
      `await tx.execute(sql\`INSERT INTO /* bypass */ "Purchase" (id) VALUES (\${id})\`);`,
      `await tx.execute(sql\`INSERT /* bypass */ INTO /* bypass */ public."Purchase" (id) VALUES (\${id})\`);`,
      `await tx.execute(sql\`UPDATE /* bypass */ "Purchase" /* alias */ SET "orderId" = \${oid}\`);`,
      `await client.query("UPDATE -- comment\\n \\"Purchase\\" SET \\"vendorId\\" = $1", [vid]);`,
    ];

    for (const sample of bypassSamples) {
      expect(
        findDirectPurchaseIdentityMutationViolations(
          "synthetic/bypass.ts",
          sample,
        ),
        `Expected bypass to be caught:\n${sample}`,
      ).toHaveLength(1);
    }

    const allowedSamples = [
      // Read-only queries
      `await tx.select().from(purchase).where(eq(purchase.id, id));`,
      `await tx.execute(sql\`SELECT id, "orderId" FROM "Purchase" WHERE id = \${id}\`);`,
      `await tx.execute(sql\`SELECT e.id FROM "Expense" e JOIN "Purchase" p ON p.id = e."purchaseId"\`);`,
      `await tx.execute(sql\`SELECT * FROM public."Purchase" WHERE id = \${id}\`);`,
      // Other tables whose names start with Purchase
      `await tx.execute(sql\`INSERT INTO "PurchaseReadSnapshot" ("purchaseId") VALUES (\${id})\`);`,
      `await tx.execute(sql\`UPDATE "PurchaseProduct" SET quantity = 2 WHERE id = \${id}\`);`,
      // Non-identity column updates on Purchase (notes, displayLabel, statedTotal, purchaserOverrideId, updatedAt)
      `await tx.update(purchase).set({ notes: "Updated memo" }).where(eq(purchase.id, id));`,
      `await tx.update(purchase).set({ displayLabel: "Grocery order", updatedAt: new Date() }).where(eq(purchase.id, id));`,
      `await tx.update(purchase).set({ purchaserOverrideId: partyId, updatedAt: now }).where(eq(purchase.id, id));`,
      `const safePatch = { notes: "ok", statedTotal: 1500n };\nawait tx.update(purchase).set(safePatch).where(eq(purchase.id, id));`,
      `const safeKey = "displayLabel";\nawait tx.update(purchase).set({ [safeKey]: "Order" }).where(eq(purchase.id, id));`,
      `await updateAndReturn(tx, purchase, { notes: "ok", updatedAt: now }, eq(purchase.id, id));`,
      `await touchUpdatedAt(tx, purchase, [id]);`,
      // Guarded owner wrapper calls (safe because purchase-event-mutations.ts enforces the guard)
      `await createPurchaseEventRecord(tx, "purchase", { vendorId, orderId: "ORD-1" }, actor);`,
      `await updatePurchaseEventWhere(tx, "purchase", { orderId: "ORD-2" }, eq(purchase.id, id), actor);`,
      // Prose strings and comments
      `const msg = "Failed to update purchase metadata";`,
      `// Never call tx.update(purchase).set({ orderId }) outside audited owners.`,
    ];

    for (const sample of allowedSamples) {
      expect(
        findDirectPurchaseIdentityMutationViolations(
          "synthetic/allowed.ts",
          sample,
        ),
        `Expected sample to be allowed:\n${sample}`,
      ).toEqual([]);
    }
  });

  it("emits errors matching the legacy PostgreSQL trigger shape for db-errors.ts", () => {
    const conflict = createPurchaseOrderIdentityViolationError();
    expect(isUniqueViolation(conflict)).toBe(true);
    expect(
      isUniqueViolation(conflict, PURCHASE_ORDER_IDENTITY_CONSTRAINT),
    ).toBe(true);
    expect(isUniqueViolation(conflict, "Other_constraint")).toBe(false);
    expect(isIntegrityViolation(conflict)).toBe(true);
    expect(isTransientConnectionError(conflict)).toBe(false);
    expect(translateDatabaseWriteFailure(conflict)).toBeNull();
    expect(translateDatabaseError(conflict)).toMatchObject({
      code: "CONFLICT",
      reason: "ORDER_IDENTITY_CANDIDATE",
      message: expect.stringContaining(
        "This Vendor and printed order ID already have a Purchase",
      ),
    });

    const isolation = createPurchaseOrderIdentityIsolationError();
    expect(findPgError(isolation)).toMatchObject({
      code: "40001",
      message: "Order identity writes require read committed",
    });
    expect(isPgDeadlock(isolation)).toBe(true);
    expect(isUniqueViolation(isolation)).toBe(false);
    expect(isIntegrityViolation(isolation)).toBe(false);

    expect(purchasePatchTouchesOrderIdentity({ vendorId: "v1" })).toBe(true);
    expect(purchasePatchTouchesOrderIdentity({ orderId: "ORD-1" })).toBe(true);
    expect(purchasePatchTouchesOrderIdentity({ orderId: null })).toBe(false);
    expect(purchasePatchTouchesOrderIdentity({ deletedAt: null })).toBe(true);
    expect(purchasePatchTouchesOrderIdentity({ deletedAt: new Date() })).toBe(
      false,
    );
    expect(
      purchasePatchTouchesOrderIdentity({
        notes: "memo",
        displayLabel: "label",
        statedTotal: 500n,
      }),
    ).toBe(false);
  });
});
