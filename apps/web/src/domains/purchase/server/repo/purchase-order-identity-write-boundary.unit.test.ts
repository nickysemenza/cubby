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
 * The single owning runtime module allowed to execute direct `"Purchase"`
 * inserts or identity-column updates (`vendorId`, `orderId`, `deletedAt`).
 */
const OWNING_PURCHASE_ORDER_IDENTITY_WRITER =
  "src/domains/purchase/server/repo/purchase-order-identity.ts";

/**
 * Audited generic multi-entity infrastructure call sites that dynamically index
 * `purchaseEventTables[entity]`, `SHORTCODE_TABLE[entity]`, or `repointEdge`.
 * Every entry is pinned by exact file, enclosing function name, kind, excerpt
 * match, and max count — never a whole-file bypass — and sites that mutate
 * Purchase identity columns must invoke `deferPurchaseVendorOrderIdentity` in
 * the same function (or delegate to a verified guarded helper).
 */
type AuditedGenericCallSite = {
  file: string;
  enclosingFunction: string;
  kind: BoundaryViolation["kind"];
  excerptIncludes: string;
  maxCount: number;
  requiresOrderIdentityGuard?: boolean;
  requiresPurchaseBranchGuard?: "patch_helper" | "throw_or_return";
};

const AUDITED_GENERIC_CALL_SITES: readonly AuditedGenericCallSite[] = [
  {
    file: "src/domains/vendor/server/repo/vendor.ts",
    enclosingFunction: "foldPurchases",
    kind: "table_helper_mutation",
    excerptIncludes: 'repointEdge(tx, "vendor", "Purchase.vendorId"',
    maxCount: 1,
  },
  {
    file: "src/domains/financial-transaction/server/repo/purchase-event-mutations.ts",
    enclosingFunction: "updatePurchaseEventRecordsReturning",
    kind: "table_helper_mutation",
    excerptIncludes: "moneyPatchSql(table, group)",
    maxCount: 1,
    requiresPurchaseBranchGuard: "patch_helper",
  },
  {
    file: "src/domains/financial-transaction/server/repo/purchase-event-mutations.ts",
    enclosingFunction: "updatePurchaseEventWhere",
    kind: "raw_sql_mutation",
    excerptIncludes: 'UPDATE "Purchase" SET',
    maxCount: 1,
    requiresOrderIdentityGuard: true,
  },
  {
    file: "src/domains/financial-transaction/server/repo/purchase-event-mutations.ts",
    enclosingFunction: "rejectPurchaseEventWhere",
    kind: "drizzle_mutation",
    excerptIncludes: ".update(table)",
    maxCount: 1,
    requiresPurchaseBranchGuard: "throw_or_return",
  },
  {
    file: "src/server/generic/shortcode/repo/shortcode-utils.ts",
    enclosingFunction: "insertManyWithShortcode",
    kind: "table_helper_mutation",
    excerptIncludes: "insertPayloadsWithIdentities(",
    maxCount: 1,
    requiresOrderIdentityGuard: true,
  },
  {
    file: "src/server/generic/shortcode/repo/shortcode-utils.ts",
    enclosingFunction: "EntityInsertLayer.insert",
    kind: "drizzle_mutation",
    excerptIncludes: ".insert(table)",
    maxCount: 1,
    requiresOrderIdentityGuard: true,
  },
  {
    file: "src/server/entity-kernel/repo/column-update.ts",
    enclosingFunction: "updateColumns",
    kind: "table_helper_mutation",
    excerptIncludes: "bulkPatchEntities(",
    maxCount: 1,
  },
  {
    file: "src/server/entity-kernel/repo/entity-emoji.ts",
    enclosingFunction: "writeRecordEmoji",
    kind: "raw_sql_mutation",
    excerptIncludes: 'UPDATE "Purchase" SET',
    maxCount: 1,
  },
  {
    file: "src/server/generic/removal/repo/entity.ts",
    enclosingFunction: "removeEntity",
    kind: "table_helper_mutation",
    excerptIncludes: "removeRows(tx, { table, where, mode:",
    maxCount: 2,
  },
];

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

const OBJECT_MUTATOR_METHODS = new Map<string, Set<string>>([
  ["Object", new Set(["assign", "defineProperty", "defineProperties"])],
  ["Reflect", new Set(["set", "defineProperty", "deleteProperty"])],
]);

const SCOPE_NODE_TYPES = new Set([
  "Program",
  "BlockStatement",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "CatchClause",
  "SwitchStatement",
  "ClassDeclaration",
  "ClassExpression",
]);

const QUOTED_IDENT = '"(?:""|[^"])+"';
const UNQUOTED_IDENT = "[A-Za-z_][\\w$]*";
const SCHEMA_PREFIX = `(?:(?:${QUOTED_IDENT}|${UNQUOTED_IDENT})\\s*\\.\\s*)?`;
const PURCHASE_TABLE_TARGET = `(?:${SCHEMA_PREFIX}(?:"Purchase"|Purchase(?![A-Za-z0-9_$])))`;
const ALIAS_CLAUSE = `(?:\\s+(?:AS\\s+)?(?:${QUOTED_IDENT}|${UNQUOTED_IDENT}))?`;

const RAW_SQL_MUTATION_RE = new RegExp(
  `\\b(?:INSERT\\s+INTO\\s+${PURCHASE_TABLE_TARGET}(?=\\s|\\(|$|;)|UPDATE(?:\\s+ONLY)?\\s+${PURCHASE_TABLE_TARGET}${ALIAS_CLAUSE}\\s+SET\\b)`,
  "iu",
);

type AstNode = Record<string, unknown> & {
  type?: string;
  start?: number;
  end?: number;
};

type Scope = {
  parent: Scope | null;
  declared: Set<string>;
  mutated: Set<string>;
  aliases: Map<string, Set<{ scope: Scope; name: string }>>;
  constStrings: Map<string, string>;
  constObjects: Map<string, AstNode>;
  purchaseTypedBindings: Set<string>;
  tableEntryAliases: Set<string>;
};

type BoundaryViolation = {
  file: string;
  line: number;
  kind: "drizzle_mutation" | "table_helper_mutation" | "raw_sql_mutation";
  enclosingFunction: string;
  callsOrderIdentityGuard: boolean;
  purchaseBranchGuard: "patch_helper" | "throw_or_return" | null;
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

// Strip PostgreSQL line comments (`-- ...\n`) and arbitrarily nested block
// comments (`/* ... /* ... */ ... */`) while preserving single-quoted strings
// (`'...'` with `''` escapes) and double-quoted identifiers (`"..."` with `""`
// escapes) verbatim.
function stripSqlComments(sqlText: string): string {
  let out = "";
  let i = 0;
  const len = sqlText.length;
  while (i < len) {
    const ch = sqlText[i]!;
    const next = i + 1 < len ? sqlText[i + 1] : "";
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const cur = sqlText[i]!;
        out += cur;
        i += 1;
        if (cur === quote) {
          if (i < len && sqlText[i] === quote) {
            out += sqlText[i]!;
            i += 1;
            continue;
          }
          break;
        }
      }
      continue;
    }
    if (ch === "-" && next === "-") {
      out += " ";
      i += 2;
      while (i < len && sqlText[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sqlText[i] === "/" && i + 1 < len && sqlText[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (
          sqlText[i] === "*" &&
          i + 1 < len &&
          sqlText[i + 1] === "/"
        ) {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function isPurchaseSqlIdentifierText(text: string): boolean {
  const cleaned = stripSqlComments(text).trim();
  return new RegExp(`^${PURCHASE_TABLE_TARGET}$`, "u").test(cleaned);
}

function createScope(parent: Scope | null): Scope {
  return {
    parent,
    declared: new Set(),
    mutated: new Set(),
    aliases: new Map(),
    constStrings: new Map(),
    constObjects: new Map(),
    purchaseTypedBindings: new Set(),
    tableEntryAliases: new Set(),
  };
}

function findDeclaringScope(
  start: Scope | undefined,
  name: string,
): Scope | null {
  let current: Scope | null = start ?? null;
  while (current) {
    if (current.declared.has(name)) return current;
    current = current.parent;
  }
  return null;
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

function typeAnnotationIncludesStringLiteral(
  node: unknown,
  wanted: string,
): boolean {
  const typeNode = isAstNode(node) ? node : null;
  if (!typeNode) return false;
  if (typeNode.type === "TSTypeAnnotation") {
    return typeAnnotationIncludesStringLiteral(typeNode.typeAnnotation, wanted);
  }
  if (typeNode.type === "TSLiteralType") {
    const lit = isAstNode(typeNode.literal) ? typeNode.literal : null;
    return lit?.type === "Literal" && lit.value === wanted;
  }
  if (typeNode.type === "TSUnionType" && Array.isArray(typeNode.types)) {
    return typeNode.types.some((member) =>
      typeAnnotationIncludesStringLiteral(member, wanted),
    );
  }
  if (typeNode.type === "TSParenthesizedType") {
    return typeAnnotationIncludesStringLiteral(typeNode.typeAnnotation, wanted);
  }
  return false;
}

function rootIdentifierOfMember(node: unknown): AstNode | null {
  let current = unwrapExpression(node);
  while (current?.type === "MemberExpression") {
    current = unwrapExpression(current.object);
  }
  return current?.type === "Identifier" && typeof current.name === "string"
    ? current
    : null;
}

function addAlias(set: Set<string>, name: string): boolean {
  if (set.has(name)) return false;
  set.add(name);
  return true;
}

function recordScopeDeclarations(
  node: AstNode,
  scope: Scope,
  parentScope: Scope | null,
): void {
  if (node.type === "VariableDeclarator") {
    const names: string[] = [];
    collectBoundPatternNames(node.id, names);
    for (const name of names) scope.declared.add(name);
    const id = isAstNode(node.id) ? node.id : null;
    if (
      id?.type === "Identifier" &&
      typeof id.name === "string" &&
      typeAnnotationIncludesStringLiteral(id.typeAnnotation, "purchase")
    ) {
      scope.purchaseTypedBindings.add(id.name);
    }
    return;
  }
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    if (
      node.type === "FunctionDeclaration" &&
      isAstNode(node.id) &&
      typeof node.id.name === "string" &&
      parentScope
    ) {
      parentScope.declared.add(node.id.name);
    }
    const params = Array.isArray(node.params) ? node.params : [];
    for (const param of params) {
      const names: string[] = [];
      collectBoundPatternNames(param, names);
      for (const name of names) scope.declared.add(name);
      const paramNode = isAstNode(param) ? param : null;
      const ident =
        paramNode?.type === "AssignmentPattern" && isAstNode(paramNode.left)
          ? paramNode.left
          : paramNode;
      if (
        ident?.type === "Identifier" &&
        typeof ident.name === "string" &&
        typeAnnotationIncludesStringLiteral(ident.typeAnnotation, "purchase")
      ) {
        scope.purchaseTypedBindings.add(ident.name);
      }
    }
    return;
  }
  if (node.type === "CatchClause" && node.param) {
    const names: string[] = [];
    collectBoundPatternNames(node.param, names);
    for (const name of names) scope.declared.add(name);
    return;
  }
  if (node.type === "ImportDeclaration" && Array.isArray(node.specifiers)) {
    for (const spec of node.specifiers) {
      if (
        isAstNode(spec) &&
        isAstNode(spec.local) &&
        typeof spec.local.name === "string"
      ) {
        scope.declared.add(spec.local.name);
      }
    }
  }
}

function buildScopeTree(program: unknown): {
  nodes: AstNode[];
  parentMap: WeakMap<AstNode, AstNode | null>;
  nodeScope: WeakMap<AstNode, Scope>;
} {
  const nodes: AstNode[] = [];
  const parentMap = new WeakMap<AstNode, AstNode | null>();
  const nodeScope = new WeakMap<AstNode, Scope>();
  const rootScope = createScope(null);

  const visit = (
    value: unknown,
    parent: AstNode | null,
    enclosingScope: Scope,
  ): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, parent, enclosingScope);
      return;
    }
    if (!isAstNode(value)) return;
    const activeScope =
      value === program
        ? rootScope
        : SCOPE_NODE_TYPES.has(value.type ?? "")
          ? createScope(enclosingScope)
          : enclosingScope;
    nodes.push(value);
    parentMap.set(value, parent);
    nodeScope.set(value, activeScope);
    recordScopeDeclarations(value, activeScope, enclosingScope);

    for (const key of Object.keys(value)) {
      if (key === "type" || key === "start" || key === "end") continue;
      const child = value[key];
      if (child && typeof child === "object") {
        visit(child, value, activeScope);
      }
    }
  };

  visit(program, null, rootScope);
  return { nodes, parentMap, nodeScope };
}

function linkScopeBindings(s1: Scope, n1: string, s2: Scope, n2: string): void {
  if (s1 === s2 && n1 === n2) return;
  let edges1 = s1.aliases.get(n1);
  if (!edges1) {
    edges1 = new Set();
    s1.aliases.set(n1, edges1);
  }
  edges1.add({ scope: s2, name: n2 });
  let edges2 = s2.aliases.get(n2);
  if (!edges2) {
    edges2 = new Set();
    s2.aliases.set(n2, edges2);
  }
  edges2.add({ scope: s1, name: n1 });
}

function collectAliasedIdentifiers(raw: unknown, out: AstNode[]): void {
  const expr = unwrapExpression(raw);
  if (!expr) return;
  if (expr.type === "Identifier" && typeof expr.name === "string") {
    out.push(expr);
    return;
  }
  if (expr.type === "ConditionalExpression") {
    collectAliasedIdentifiers(expr.consequent, out);
    collectAliasedIdentifiers(expr.alternate, out);
    return;
  }
  if (expr.type === "LogicalExpression") {
    collectAliasedIdentifiers(expr.left, out);
    collectAliasedIdentifiers(expr.right, out);
    return;
  }
  if (expr.type === "ObjectExpression" && Array.isArray(expr.properties)) {
    for (const prop of expr.properties) {
      if (isAstNode(prop) && prop.type === "Property") {
        collectAliasedIdentifiers(prop.value, out);
      }
    }
    return;
  }
  if (expr.type === "ArrayExpression" && Array.isArray(expr.elements)) {
    for (const el of expr.elements) {
      if (isAstNode(el) && el.type !== "SpreadElement") {
        collectAliasedIdentifiers(el, out);
      }
    }
  }
}

function markMutatedBindings(
  nodes: readonly AstNode[],
  nodeScope: WeakMap<AstNode, Scope>,
): void {
  const mutatedQueue: { scope: Scope; name: string }[] = [];
  const markIdent = (ident: AstNode | null): void => {
    if (ident?.type !== "Identifier" || typeof ident.name !== "string") return;
    const scope = findDeclaringScope(nodeScope.get(ident), ident.name);
    if (scope && !scope.mutated.has(ident.name)) {
      scope.mutated.add(ident.name);
      mutatedQueue.push({ scope, name: ident.name });
    }
  };
  const linkTargetToRhs = (
    targetScope: Scope | null,
    targetName: string,
    rhs: unknown,
  ): void => {
    if (!targetScope) return;
    const refs: AstNode[] = [];
    collectAliasedIdentifiers(rhs, refs);
    for (const ref of refs) {
      if (typeof ref.name !== "string") continue;
      const refScope = findDeclaringScope(nodeScope.get(ref), ref.name);
      if (refScope)
        linkScopeBindings(targetScope, targetName, refScope, ref.name);
    }
  };

  for (const node of nodes) {
    if (node.type === "VariableDeclarator" && node.init) {
      const id = isAstNode(node.id) ? node.id : null;
      if (id?.type === "Identifier" && typeof id.name === "string") {
        const declScope = findDeclaringScope(nodeScope.get(node), id.name);
        linkTargetToRhs(declScope, id.name, node.init);
      }
    } else if (node.type === "AssignmentExpression") {
      const left = unwrapExpression(node.left);
      const targetIdent =
        left?.type === "Identifier"
          ? left
          : left?.type === "MemberExpression"
            ? rootIdentifierOfMember(left)
            : null;
      markIdent(targetIdent);
      if (
        targetIdent?.type === "Identifier" &&
        typeof targetIdent.name === "string"
      ) {
        const targetScope = findDeclaringScope(
          nodeScope.get(targetIdent),
          targetIdent.name,
        );
        linkTargetToRhs(targetScope, targetIdent.name, node.right);
      }
    } else if (node.type === "UpdateExpression") {
      const arg = unwrapExpression(node.argument);
      if (arg?.type === "Identifier") markIdent(arg);
      else if (arg?.type === "MemberExpression") {
        markIdent(rootIdentifierOfMember(arg));
      }
    } else if (node.type === "UnaryExpression" && node.operator === "delete") {
      markIdent(rootIdentifierOfMember(node.argument));
    } else if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      const args = Array.isArray(node.arguments) ? node.arguments : [];
      if (
        callee?.type === "MemberExpression" &&
        !callee.computed &&
        isAstNode(callee.object) &&
        callee.object.type === "Identifier" &&
        typeof callee.object.name === "string" &&
        isAstNode(callee.property) &&
        callee.property.type === "Identifier" &&
        typeof callee.property.name === "string" &&
        OBJECT_MUTATOR_METHODS.get(callee.object.name)?.has(
          callee.property.name,
        ) &&
        args.length >= 1
      ) {
        const target = unwrapExpression(args[0]);
        if (target?.type === "Identifier") markIdent(target);
        else if (target?.type === "MemberExpression") {
          markIdent(rootIdentifierOfMember(target));
        }
      }
    }
  }

  // Propagate mutations across lexical object-alias chains (`const alias = patch; alias.orderId = ...`).
  for (let head = 0; head < mutatedQueue.length; head += 1) {
    const { scope, name } = mutatedQueue[head]!;
    const neighbors = scope.aliases.get(name);
    if (!neighbors) continue;
    for (const neighbor of neighbors) {
      if (!neighbor.scope.mutated.has(neighbor.name)) {
        neighbor.scope.mutated.add(neighbor.name);
        mutatedQueue.push(neighbor);
      }
    }
  }
}

const ORDER_IDENTITY_GUARD_EXPORTS = new Set([
  "deferPurchaseVendorOrderIdentity",
  "assertPurchaseVendorOrderIdentity",
]);

const PATCH_GUARD_HELPER_EXPORTS = new Set([
  "patchPurchaseRowsWithOrderIdentity",
]);

type VerifiedGuardBindings = {
  orderIdentityGuards: WeakMap<Scope, Set<string>>;
  guardObjects: WeakMap<Scope, Set<string>>;
  patchHelpers: WeakMap<Scope, Set<string>>;
};

function addScopedBinding(
  map: WeakMap<Scope, Set<string>>,
  scope: Scope | null | undefined,
  name: string,
): void {
  if (!scope) return;
  let set = map.get(scope);
  if (!set) {
    set = new Set();
    map.set(scope, set);
  }
  set.add(name);
}

function hasVerifiedScopedBinding(
  ident: AstNode,
  nodeScope: WeakMap<AstNode, Scope>,
  map: WeakMap<Scope, Set<string>>,
): boolean {
  if (ident.type !== "Identifier" || typeof ident.name !== "string") {
    return false;
  }
  const declaring = findDeclaringScope(nodeScope.get(ident), ident.name);
  if (!declaring || declaring.mutated.has(ident.name)) return false;
  return map.get(declaring)?.has(ident.name) ?? false;
}

function isOrderIdentityModuleSource(importSource: string): boolean {
  return /(?:^|\/)purchase-order-identity(?:\.ts)?$/u.test(importSource);
}

function isEntityKernelPluginsSource(importSource: string): boolean {
  return /(?:^|\/)entity-kernel\/plugins(?:\.ts)?$/u.test(importSource);
}

function importedSpecifierName(spec: AstNode): string | null {
  if (!isAstNode(spec.imported)) return null;
  if (typeof spec.imported.name === "string") return spec.imported.name;
  if (typeof spec.imported.value === "string") return spec.imported.value;
  return null;
}

function isGuardLoaderCall(
  raw: unknown,
  nodeScope: WeakMap<AstNode, Scope>,
  guardLoaders: WeakMap<Scope, Set<string>>,
): boolean {
  let expr = unwrapExpression(raw);
  if (expr?.type === "AwaitExpression") {
    expr = unwrapExpression(expr.argument);
  }
  if (expr?.type !== "CallExpression") return false;
  const callee = unwrapExpression(expr.callee);
  return Boolean(
    callee && hasVerifiedScopedBinding(callee, nodeScope, guardLoaders),
  );
}

/**
 * Collect lexically-scoped bindings genuinely bound to the order-identity guard
 * (`deferPurchaseVendorOrderIdentity` / `assertPurchaseVendorOrderIdentity` /
 * `patchPurchaseRowsWithOrderIdentity`) via verified imports from
 * `purchase-order-identity` or `loadPurchaseOrderIdentityGuard()` from
 * `entity-kernel/plugins`. Bindings are keyed by their declaring `Scope` so a
 * genuine binding in a sibling function or outer scope can never authenticate a
 * shadowing local stub.
 */
function collectVerifiedGuardBindings(
  nodes: readonly AstNode[],
  nodeScope: WeakMap<AstNode, Scope>,
): VerifiedGuardBindings {
  const orderIdentityGuards = new WeakMap<Scope, Set<string>>();
  const guardObjects = new WeakMap<Scope, Set<string>>();
  const patchHelpers = new WeakMap<Scope, Set<string>>();
  const guardLoaders = new WeakMap<Scope, Set<string>>();

  for (const node of nodes) {
    if (node.type !== "ImportDeclaration") continue;
    const declScope = nodeScope.get(node);
    const importSource =
      isAstNode(node.source) && typeof node.source.value === "string"
        ? node.source.value
        : "";
    const specifiers = Array.isArray(node.specifiers) ? node.specifiers : [];
    for (const spec of specifiers) {
      if (!isAstNode(spec) || spec.type !== "ImportSpecifier") continue;
      const local =
        isAstNode(spec.local) && typeof spec.local.name === "string"
          ? spec.local.name
          : null;
      const imported = importedSpecifierName(spec);
      if (!local || !imported) continue;
      if (isOrderIdentityModuleSource(importSource)) {
        if (ORDER_IDENTITY_GUARD_EXPORTS.has(imported)) {
          addScopedBinding(orderIdentityGuards, declScope, local);
        }
        if (PATCH_GUARD_HELPER_EXPORTS.has(imported)) {
          addScopedBinding(patchHelpers, declScope, local);
        }
      } else if (
        isEntityKernelPluginsSource(importSource) &&
        imported === "loadPurchaseOrderIdentityGuard"
      ) {
        addScopedBinding(guardLoaders, declScope, local);
      }
    }
  }

  for (const node of nodes) {
    if (node.type !== "VariableDeclarator" || !node.init) continue;
    if (!isGuardLoaderCall(node.init, nodeScope, guardLoaders)) continue;
    const declScope = nodeScope.get(node);
    const id = isAstNode(node.id) ? node.id : null;
    if (!id) continue;
    if (id.type === "Identifier" && typeof id.name === "string") {
      addScopedBinding(guardObjects, declScope, id.name);
    } else if (id.type === "ObjectPattern" && Array.isArray(id.properties)) {
      for (const prop of id.properties) {
        if (!isAstNode(prop) || prop.type !== "Property") continue;
        const keyNode = unwrapExpression(prop.key);
        const keyName =
          !prop.computed &&
          keyNode?.type === "Identifier" &&
          typeof keyNode.name === "string"
            ? keyNode.name
            : keyNode?.type === "Literal" && typeof keyNode.value === "string"
              ? keyNode.value
              : null;
        const valNode = isAstNode(prop.value) ? prop.value : null;
        const localName =
          valNode?.type === "Identifier" && typeof valNode.name === "string"
            ? valNode.name
            : null;
        if (keyName && localName && ORDER_IDENTITY_GUARD_EXPORTS.has(keyName)) {
          addScopedBinding(orderIdentityGuards, declScope, localName);
        }
      }
    }
  }

  return { orderIdentityGuards, guardObjects, patchHelpers };
}

function walkAstSubtree(
  root: unknown,
  predicate: (node: AstNode) => boolean,
): boolean {
  if (!root || typeof root !== "object") return false;
  if (Array.isArray(root)) {
    return root.some((item) => walkAstSubtree(item, predicate));
  }
  if (!isAstNode(root)) return false;
  if (predicate(root)) return true;
  for (const key of Object.keys(root)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (walkAstSubtree(root[key], predicate)) return true;
  }
  return false;
}

function astSubtreeCallsVerifiedGuard(
  root: AstNode | null,
  nodeScope: WeakMap<AstNode, Scope>,
  directBindings: WeakMap<Scope, Set<string>>,
  objectBindings: WeakMap<Scope, Set<string>>,
  memberNames: ReadonlySet<string>,
): boolean {
  if (!root) return false;
  return walkAstSubtree(root, (node) => {
    if (node.type !== "CallExpression") return false;
    const callee = unwrapExpression(node.callee);
    if (!callee) return false;
    if (
      callee.type === "Identifier" &&
      hasVerifiedScopedBinding(callee, nodeScope, directBindings)
    ) {
      return true;
    }
    if (callee.type === "MemberExpression" && !callee.computed) {
      const obj = unwrapExpression(callee.object);
      const prop = unwrapExpression(callee.property);
      if (
        obj?.type === "Identifier" &&
        hasVerifiedScopedBinding(obj, nodeScope, objectBindings) &&
        prop?.type === "Identifier" &&
        typeof prop.name === "string" &&
        memberNames.has(prop.name)
      ) {
        return true;
      }
    }
    return false;
  });
}

function isEntityEqualsPurchaseTest(raw: unknown): boolean {
  const expr = unwrapExpression(raw);
  if (
    expr?.type !== "BinaryExpression" ||
    (expr.operator !== "===" && expr.operator !== "==")
  ) {
    return false;
  }
  const left = unwrapExpression(expr.left);
  const right = unwrapExpression(expr.right);
  const isPurchaseLiteral = (node: AstNode | null) =>
    node?.type === "Literal" && node.value === "purchase";
  const isIdent = (node: AstNode | null) =>
    node?.type === "Identifier" && typeof node.name === "string";
  return (
    (isIdent(left) && isPurchaseLiteral(right)) ||
    (isIdent(right) && isPurchaseLiteral(left))
  );
}

function purchaseBranchGuardForNode(
  node: AstNode,
  parentMap: WeakMap<AstNode, AstNode | null>,
  nodeScope: WeakMap<AstNode, Scope>,
  patchHelpers: WeakMap<Scope, Set<string>>,
): "patch_helper" | "throw_or_return" | null {
  let child: AstNode = node;
  let parent = parentMap.get(child) ?? null;
  while (parent) {
    if (
      parent.type === "IfStatement" &&
      parent.alternate === child &&
      isEntityEqualsPurchaseTest(parent.test)
    ) {
      const consequent = isAstNode(parent.consequent)
        ? parent.consequent
        : null;
      if (
        astSubtreeCallsVerifiedGuard(
          consequent,
          nodeScope,
          patchHelpers,
          new WeakMap(),
          PATCH_GUARD_HELPER_EXPORTS,
        )
      ) {
        return "patch_helper";
      }
      if (
        walkAstSubtree(
          consequent,
          (sub) =>
            sub.type === "ThrowStatement" || sub.type === "ReturnStatement",
        )
      ) {
        return "throw_or_return";
      }
    }
    child = parent;
    parent = parentMap.get(child) ?? null;
  }
  return null;
}

function findNamedFunctionNode(
  nodes: readonly AstNode[],
  parentMap: WeakMap<AstNode, AstNode | null>,
  functionName: string,
): AstNode | null {
  for (const node of nodes) {
    if (
      node.type === "FunctionDeclaration" &&
      isAstNode(node.id) &&
      node.id.name === functionName
    ) {
      return node;
    }
    if (
      (node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression") &&
      parentMap.get(node)?.type === "VariableDeclarator"
    ) {
      const declarator = parentMap.get(node)!;
      if (
        isAstNode(declarator.id) &&
        declarator.id.type === "Identifier" &&
        declarator.id.name === functionName
      ) {
        return node;
      }
    }
  }
  return null;
}

const DELEGATED_ORDER_IDENTITY_GUARD_FUNCTIONS = [
  {
    file: "src/server/generic/merge/repo/core.ts",
    functionName: "repointEdge",
  },
  {
    file: "src/server/entity-kernel/repo/entity-patch.ts",
    functionName: "patchEntityRows",
  },
  {
    file: "src/server/entity-kernel/repo/entity-patch.ts",
    functionName: "bulkPatchEntities",
  },
] as const;

function functionHasVerifiedOrderIdentityGuardCall(
  relPath: string,
  source: string,
  functionName: string,
): boolean {
  const { program } = parseSync(relPath, source);
  const { nodes, parentMap, nodeScope } = buildScopeTree(program);
  markMutatedBindings(nodes, nodeScope);
  const bindings = collectVerifiedGuardBindings(nodes, nodeScope);
  const fnNode = findNamedFunctionNode(nodes, parentMap, functionName);
  return astSubtreeCallsVerifiedGuard(
    fnNode,
    nodeScope,
    bindings.orderIdentityGuards,
    bindings.guardObjects,
    ORDER_IDENTITY_GUARD_EXPORTS,
  );
}

function auditPurchaseOrderIdentityFile(
  relPath: string,
  source: string,
): BoundaryViolation[] {
  if (relPath === OWNING_PURCHASE_ORDER_IDENTITY_WRITER) return [];
  const found = findDirectPurchaseIdentityMutationViolations(relPath, source);
  const pinnedSites = AUDITED_GENERIC_CALL_SITES.filter(
    (site) => site.file === relPath,
  );
  if (pinnedSites.length === 0) return found;

  const violations: BoundaryViolation[] = [];
  const matched = new Set<BoundaryViolation>();
  for (const site of pinnedSites) {
    const hits = found.filter(
      (v) =>
        v.enclosingFunction === site.enclosingFunction &&
        v.kind === site.kind &&
        v.excerpt.includes(site.excerptIncludes),
    );
    if (hits.length > site.maxCount) {
      violations.push({
        file: relPath,
        line: hits[0]?.line ?? 1,
        kind: site.kind,
        enclosingFunction: site.enclosingFunction,
        callsOrderIdentityGuard: false,
        purchaseBranchGuard: null,
        excerpt: `expected at most ${site.maxCount} pinned call(s) in ${site.enclosingFunction}, found ${hits.length}`,
      });
    }
    for (const hit of hits) {
      if (site.requiresOrderIdentityGuard && !hit.callsOrderIdentityGuard) {
        violations.push({
          ...hit,
          excerpt: `missing verified AST deferPurchaseVendorOrderIdentity() call in ${site.enclosingFunction}: ${hit.excerpt}`,
        });
      }
      if (
        site.requiresPurchaseBranchGuard &&
        hit.purchaseBranchGuard !== site.requiresPurchaseBranchGuard
      ) {
        violations.push({
          ...hit,
          excerpt: `missing entity === "purchase" ${site.requiresPurchaseBranchGuard} guard branch in ${site.enclosingFunction}: ${hit.excerpt}`,
        });
      }
      matched.add(hit);
    }
  }
  for (const v of found) {
    if (!matched.has(v)) violations.push(v);
  }
  return violations;
}

function findDirectPurchaseIdentityMutationViolations(
  relPath: string,
  source: string,
): BoundaryViolation[] {
  if (
    !/\bpurchase\b|"Purchase"|purchaseEventTables|SHORTCODE_TABLE|schema\s*\[|\b(?:INSERT\s+INTO|UPDATE\b)\b/iu.test(
      source,
    )
  ) {
    return [];
  }

  const { program } = parseSync(relPath, source);
  const { nodes, parentMap, nodeScope } = buildScopeTree(program);
  markMutatedBindings(nodes, nodeScope);
  const guardBindings = collectVerifiedGuardBindings(nodes, nodeScope);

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
    if (expr.type === "BinaryExpression" && expr.operator === "+") {
      const left = staticStringValue(expr.left);
      const right = staticStringValue(expr.right);
      if (left !== null && right !== null) return left + right;
      return null;
    }
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      const declaring = findDeclaringScope(nodeScope.get(expr), expr.name);
      if (
        declaring &&
        !declaring.mutated.has(expr.name) &&
        declaring.constStrings.has(expr.name)
      ) {
        return declaring.constStrings.get(expr.name)!;
      }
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

  // Collect lexically scoped unmutated const string & object-literal bindings to a fixed point.
  const collectConstBindings = (): void => {
    let constChanged = true;
    while (constChanged) {
      constChanged = false;
      for (const node of nodes) {
        if (node.type !== "VariableDeclarator") continue;
        const id = isAstNode(node.id) ? node.id : null;
        if (
          !id ||
          id.type !== "Identifier" ||
          typeof id.name !== "string" ||
          !node.init
        ) {
          continue;
        }
        const scope = nodeScope.get(node);
        if (!scope || scope.mutated.has(id.name)) continue;
        const str = staticStringValue(node.init);
        if (str !== null && !scope.constStrings.has(id.name)) {
          scope.constStrings.set(id.name, str);
          constChanged = true;
        }
        const initExpr = unwrapExpression(node.init);
        if (
          initExpr?.type === "ObjectExpression" &&
          !scope.constObjects.has(id.name)
        ) {
          scope.constObjects.set(id.name, initExpr);
          constChanged = true;
        }
      }
    }
  };
  collectConstBindings();

  const tableAliases = new Set<string>(["purchase"]);
  const schemaNamespaceAliases = new Set<string>(["schema"]);
  const tableMapAliases = new Set<string>([
    "purchaseEventTables",
    "SHORTCODE_TABLE",
  ]);
  const helperAliases = new Map<string, string>();
  for (const name of ALL_TRACKED_HELPER_NAMES) {
    helperAliases.set(name, name);
  }
  const sqlTokenAliases = new Set<string>();
  const objectPropertyTableAliases = new Map<string, Set<string>>();
  const objectPropertySqlTokenAliases = new Map<string, Set<string>>();

  const addScopedTableEntryAlias = (node: AstNode, name: string): boolean => {
    const scope =
      findDeclaringScope(nodeScope.get(node), name) ?? nodeScope.get(node);
    if (!scope || scope.tableEntryAliases.has(name)) return false;
    scope.tableEntryAliases.add(name);
    return true;
  };

  const hasScopedTableEntryAlias = (expr: AstNode): boolean => {
    if (expr.type !== "Identifier" || typeof expr.name !== "string") {
      return false;
    }
    const declaring = findDeclaringScope(nodeScope.get(expr), expr.name);
    if (declaring) return declaring.tableEntryAliases.has(expr.name);
    return nodeScope.get(expr)?.tableEntryAliases.has(expr.name) ?? false;
  };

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

  const isPurchaseTypedIdentifier = (expr: AstNode | null): boolean => {
    if (expr?.type !== "Identifier" || typeof expr.name !== "string") {
      return false;
    }
    const declaring = findDeclaringScope(nodeScope.get(expr), expr.name);
    return declaring?.purchaseTypedBindings.has(expr.name) ?? false;
  };

  const isSchemaNamespaceExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    return Boolean(
      expr?.type === "Identifier" &&
      typeof expr.name === "string" &&
      schemaNamespaceAliases.has(expr.name),
    );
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
      return hasScopedTableEntryAlias(expr);
    }
    if (expr.type === "MemberExpression") {
      if (isPurchaseTableEntryExpr(expr.object)) return true;
      if (isTableMapExpr(expr.object)) {
        const prop = staticPropertyName(expr.property, Boolean(expr.computed));
        if (prop === "purchase") return true;
        // Any computed lookup on a table map holding `purchase` (e.g.
        // `purchaseEventTables[entity].table` or `SHORTCODE_TABLE[entity]`)
        // that is not statically proven to name another key fails closed.
        if (Boolean(expr.computed) && prop === null) return true;
        if (
          Boolean(expr.computed) &&
          isPurchaseTypedIdentifier(unwrapExpression(expr.property))
        ) {
          return true;
        }
      }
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
      if (Boolean(expr.computed) && isSchemaNamespaceExpr(expr.object)) {
        // Any computed `schema[key]` not statically proven to name another table
        // is treated as potentially targeting `purchase` (fail-closed).
        if (prop === null) return true;
      }
      if (
        Boolean(expr.computed) &&
        isPurchaseTypedIdentifier(unwrapExpression(expr.property))
      ) {
        return true;
      }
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
    staticStringValue(raw) === "purchase" ||
    isPurchaseTypedIdentifier(unwrapExpression(raw));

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
        return isPurchaseSqlIdentifierText(val?.cooked ?? val?.raw ?? "");
      });
      return (
        hasRawName ||
        expressions.some((subExpr) => isPurchaseSqlTokenExpr(subExpr))
      );
    }
    return false;
  };

  const renderSqlExpr = (raw: unknown): string => {
    const expr = unwrapExpression(raw);
    if (!expr) return "__EXPR__";
    if (expr.type === "Literal" && typeof expr.value === "string") {
      return expr.value;
    }
    if (expr.type === "TemplateLiteral") {
      const quasis = Array.isArray(expr.quasis) ? expr.quasis : [];
      const expressions = Array.isArray(expr.expressions)
        ? expr.expressions
        : [];
      let rendered = "";
      for (let i = 0; i < quasis.length; i += 1) {
        const quasi = quasis[i] as AstNode | undefined;
        const val = quasi?.value as
          | { cooked?: string; raw?: string }
          | undefined;
        rendered += val?.cooked ?? val?.raw ?? "";
        if (i < expressions.length) {
          const sub = expressions[i];
          const nextQuasi = quasis[i + 1] as AstNode | undefined;
          const nextVal = nextQuasi?.value as
            | { cooked?: string; raw?: string }
            | undefined;
          const nextPart = nextVal?.cooked ?? nextVal?.raw ?? "";
          if (isPurchaseSqlTokenExpr(sub)) {
            const alreadyQuoted =
              rendered.endsWith('"') && nextPart.startsWith('"');
            rendered += alreadyQuoted ? "Purchase" : '"Purchase"';
          } else {
            rendered += renderSqlExpr(sub);
          }
        }
      }
      return rendered;
    }
    if (expr.type === "BinaryExpression" && expr.operator === "+") {
      const parts: AstNode[] = [];
      const flatten = (part: unknown): void => {
        const unwrapped = unwrapExpression(part);
        if (!unwrapped) return;
        if (
          unwrapped.type === "BinaryExpression" &&
          unwrapped.operator === "+"
        ) {
          flatten(unwrapped.left);
          flatten(unwrapped.right);
          return;
        }
        parts.push(unwrapped);
      };
      flatten(expr);
      const renderedParts = parts.map((part) => ({
        isToken: isPurchaseSqlTokenExpr(part),
        text: isPurchaseSqlTokenExpr(part) ? '"Purchase"' : renderSqlExpr(part),
      }));
      let rendered = "";
      for (let i = 0; i < renderedParts.length; i += 1) {
        const current = renderedParts[i]!;
        if (current.isToken) {
          const nextText = renderedParts[i + 1]?.text ?? "";
          const alreadyQuoted =
            rendered.endsWith('"') && nextText.startsWith('"');
          rendered += alreadyQuoted ? "Purchase" : '"Purchase"';
        } else {
          rendered += current.text;
        }
      }
      return rendered;
    }
    if (isPurchaseSqlTokenExpr(expr)) return '"Purchase"';
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      const str = staticStringValue(expr);
      return str ?? "__EXPR__";
    }
    if (expr.type === "CallExpression") {
      const args = Array.isArray(expr.arguments) ? expr.arguments : [];
      if (args.length === 1) return renderSqlExpr(args[0]);
    }
    return "__EXPR__";
  };

  /**
   * Returns `true` ONLY when `raw` resolves (in its lexical scope!) to an
   * unmutated object literal with NO spread elements and NO keys in
   * `vendorId | orderId | deletedAt`. Any cross-scope shadow, property mutation,
   * spread, computed dynamic key, or unknown expression fails closed (`false`).
   */
  const isStaticallyNonIdentityPatch = (raw: unknown): boolean => {
    let expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      const declaring = findDeclaringScope(nodeScope.get(expr), expr.name);
      if (!declaring || declaring.mutated.has(expr.name)) return false;
      const obj = declaring.constObjects.get(expr.name);
      if (!obj) return false;
      expr = obj;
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

  // Pass 1: collect import aliases & schema namespace imports.
  const collectImportAliases = (): void => {
    for (const node of nodes) {
      if (node.type !== "ImportDeclaration") continue;
      const importSource =
        isAstNode(node.source) && typeof node.source.value === "string"
          ? node.source.value
          : "";
      const specifiers = Array.isArray(node.specifiers) ? node.specifiers : [];
      for (const spec of specifiers) {
        if (!isAstNode(spec)) continue;
        const local =
          isAstNode(spec.local) && typeof spec.local.name === "string"
            ? spec.local.name
            : null;
        if (!local) continue;
        if (
          spec.type === "ImportNamespaceSpecifier" &&
          /(?:\/db\/schema|\/db\/tables\/|drizzle-schema)/u.test(importSource)
        ) {
          schemaNamespaceAliases.add(local);
          continue;
        }
        if (spec.type !== "ImportSpecifier") continue;
        const imported = isAstNode(spec.imported)
          ? typeof spec.imported.name === "string"
            ? spec.imported.name
            : typeof spec.imported.value === "string"
              ? spec.imported.value
              : null
          : null;
        if (!imported) continue;
        if (imported === "purchase") tableAliases.add(local);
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
    }
  };
  collectImportAliases();

  const exprContainsPurchaseTable = (raw: unknown): boolean => {
    if (isPurchaseTableExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      return expr.properties.some(
        (prop) =>
          isAstNode(prop) &&
          prop.type === "Property" &&
          exprContainsPurchaseTable(prop.value),
      );
    }
    if (expr.type === "ArrayExpression" && Array.isArray(expr.elements)) {
      return expr.elements.some(
        (el) => isAstNode(el) && exprContainsPurchaseTable(el),
      );
    }
    return false;
  };

  const propagateIdentifierAlias = (
    declNode: AstNode,
    name: string,
    rhs: unknown,
  ): boolean => {
    let updated = false;
    if (isPurchaseTableExpr(rhs)) {
      if (isPurchaseTableEntryExpr(rhs)) {
        updated ||= addScopedTableEntryAlias(declNode, name);
      } else {
        updated ||= addAlias(tableAliases, name);
      }
    }
    if (isSchemaNamespaceExpr(rhs)) {
      updated ||= addAlias(schemaNamespaceAliases, name);
    }
    if (isTableMapExpr(rhs)) updated ||= addAlias(tableMapAliases, name);
    if (isPurchaseTableEntryExpr(rhs)) {
      updated ||= addScopedTableEntryAlias(declNode, name);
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
    if (
      (expr?.type === "ObjectExpression" || expr?.type === "ArrayExpression") &&
      exprContainsPurchaseTable(expr)
    ) {
      updated ||= addAlias(tableMapAliases, name);
    }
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

  const taintScopedTableEntryPattern = (
    declNode: AstNode,
    target: unknown,
  ): boolean => {
    const names: string[] = [];
    collectBoundPatternNames(target, names);
    let updated = false;
    for (const name of names) {
      updated ||= addScopedTableEntryAlias(declNode, name);
    }
    return updated;
  };

  const propagateObjectPatternAliases = (
    declNode: AstNode,
    pattern: AstNode,
    init: unknown,
  ): boolean => {
    if (!Array.isArray(pattern.properties)) return false;
    if (isPurchaseTableEntryExpr(init)) {
      return taintScopedTableEntryPattern(declNode, pattern);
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
        updated ||= taintScopedTableEntryPattern(declNode, prop.value);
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

  // Pass 2: propagate aliases to a fixed point.
  const propagateLocalAliases = (): void => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of nodes) {
        if (node.type === "VariableDeclarator") {
          const id = isAstNode(node.id) ? node.id : null;
          if (!id || !node.init) continue;
          if (id.type === "Identifier" && typeof id.name === "string") {
            changed ||= propagateIdentifierAlias(node, id.name, node.init);
          } else if (id.type === "ObjectPattern") {
            changed ||= propagateObjectPatternAliases(node, id, node.init);
          }
        } else if (node.type === "AssignmentExpression") {
          const left = isAstNode(node.left) ? node.left : null;
          if (left?.type === "Identifier" && typeof left.name === "string") {
            changed ||= propagateIdentifierAlias(left, left.name, node.right);
          } else if (left?.type === "ObjectPattern") {
            changed ||= propagateObjectPatternAliases(left, left, node.right);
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
      }
    }
  };
  propagateLocalAliases();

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

  // Pass 3: detect direct Drizzle mutations, table-mutating helpers, and raw/interpolated/concatenated SQL DML.
  const violations: BoundaryViolation[] = [];
  const excerptFor = (node: AstNode) =>
    typeof node.start === "number" && typeof node.end === "number"
      ? source
          .slice(node.start, Math.min(node.end, node.start + 140))
          .replaceAll(/\s+/gu, " ")
          .trim()
      : "";

  const enclosingFunctionNodeOf = (node: AstNode): AstNode | null => {
    let current: AstNode | null = node;
    while (current) {
      if (
        current.type === "FunctionDeclaration" ||
        current.type === "FunctionExpression" ||
        current.type === "ArrowFunctionExpression"
      ) {
        return current;
      }
      current = parentMap.get(current) ?? null;
    }
    return null;
  };

  const enclosingFunctionNameOf = (fnNode: AstNode | null): string => {
    if (!fnNode) return "<top-level>";
    if (
      fnNode.type === "FunctionDeclaration" &&
      isAstNode(fnNode.id) &&
      typeof fnNode.id.name === "string"
    ) {
      return fnNode.id.name;
    }
    const parent = parentMap.get(fnNode) ?? null;
    if (parent?.type === "MethodDefinition") {
      const methodName = staticPropertyName(
        parent.key,
        Boolean(parent.computed),
      );
      let cursor: AstNode | null = parentMap.get(parent) ?? null;
      while (cursor && cursor.type !== "ClassDeclaration") {
        cursor = parentMap.get(cursor) ?? null;
      }
      const className =
        cursor && isAstNode(cursor.id) && typeof cursor.id.name === "string"
          ? cursor.id.name
          : null;
      if (methodName) {
        return className ? `${className}.${methodName}` : methodName;
      }
    }
    if (
      parent?.type === "VariableDeclarator" &&
      isAstNode(parent.id) &&
      parent.id.type === "Identifier" &&
      typeof parent.id.name === "string"
    ) {
      return parent.id.name;
    }
    if (parent?.type === "Property") {
      const propName = staticPropertyName(parent.key, Boolean(parent.computed));
      if (propName) return propName;
    }
    // Walk out of inline callbacks (e.g., `withTransaction(db, async (tx) => ...)`)
    // to report the owning named function/method.
    return enclosingFunctionNameOf(
      parent ? enclosingFunctionNodeOf(parent) : null,
    );
  };

  const functionCallsOrderIdentityGuard = (fnNode: AstNode | null): boolean => {
    if (!fnNode) return false;
    // Walk up to the nearest named function/method so callbacks inside
    // `withTransaction` / `repositorySavepoint` still see the owning function's guard.
    let target: AstNode = fnNode;
    while (true) {
      const parent = parentMap.get(target) ?? null;
      const isNamed =
        (target.type === "FunctionDeclaration" && isAstNode(target.id)) ||
        parent?.type === "MethodDefinition" ||
        (parent?.type === "VariableDeclarator" &&
          isAstNode(parent.id) &&
          parent.id.type === "Identifier");
      if (isNamed || !parent) break;
      const outer = enclosingFunctionNodeOf(parent);
      if (!outer) break;
      target = outer;
    }
    return astSubtreeCallsVerifiedGuard(
      target,
      nodeScope,
      guardBindings.orderIdentityGuards,
      guardBindings.guardObjects,
      ORDER_IDENTITY_GUARD_EXPORTS,
    );
  };

  const pushViolation = (
    node: AstNode,
    kind: BoundaryViolation["kind"],
    excerpt: string,
  ): void => {
    const fnNode = enclosingFunctionNodeOf(node);
    violations.push({
      file: relPath,
      line: lineNumberAt(source, node.start ?? 0),
      kind,
      enclosingFunction: enclosingFunctionNameOf(fnNode),
      callsOrderIdentityGuard: functionCallsOrderIdentityGuard(fnNode),
      purchaseBranchGuard: purchaseBranchGuardForNode(
        node,
        parentMap,
        nodeScope,
        guardBindings.patchHelpers,
      ),
      excerpt,
    });
  };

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
      pushViolation(node, "table_helper_mutation", excerptFor(node));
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
        pushViolation(
          node,
          "drizzle_mutation",
          `.insert(${excerptFor(args[0] as AstNode)})`,
        );
      } else if (
        method === "update" &&
        args.length >= 1 &&
        isPurchaseTableExpr(args[0])
      ) {
        const setArg = chainedSetArgForUpdate(node);
        if (setArg === undefined || !isStaticallyNonIdentityPatch(setArg)) {
          pushViolation(
            node,
            "drizzle_mutation",
            `.update(${excerptFor(args[0] as AstNode)})`,
          );
        }
      }
    }
    inspectTableHelperCall(node, callee, args);
  };

  const recordSqlMatch = (node: AstNode, rendered: string): void => {
    const match = RAW_SQL_MUTATION_RE.exec(stripSqlComments(rendered));
    if (match) {
      pushViolation(
        node,
        "raw_sql_mutation",
        match[0].replaceAll(/\s+/gu, " ").trim(),
      );
    }
  };

  const scanViolations = (): void => {
    for (const node of nodes) {
      if (node.type === "CallExpression") {
        inspectCallExpression(node);
        continue;
      }
      if (node.type === "TemplateLiteral") {
        const parent = parentMap.get(node);
        if (parent?.type === "BinaryExpression" && parent.operator === "+") {
          continue;
        }
        recordSqlMatch(node, renderSqlExpr(node));
        continue;
      }
      if (node.type === "BinaryExpression" && node.operator === "+") {
        const parent = parentMap.get(node);
        if (parent?.type === "BinaryExpression" && parent.operator === "+") {
          continue;
        }
        recordSqlMatch(node, renderSqlExpr(node));
        continue;
      }
      if (node.type === "Literal" && typeof node.value === "string") {
        const parent = parentMap.get(node);
        if (parent?.type === "BinaryExpression" && parent.operator === "+") {
          continue;
        }
        recordSqlMatch(node, node.value);
      }
    }
  };
  scanViolations();

  return violations;
}

describe('Purchase ("Purchase" / purchase) vendor+order identity write boundary', () => {
  it('forbids direct "Purchase" inserts and identity-column updates outside purchase-order-identity.ts across src/ and tooling/', () => {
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

    expect(files).toContain(OWNING_PURCHASE_ORDER_IDENTITY_WRITER);
    expect(files).toContain("tooling/scenarios/performance.ts");
    for (const site of AUDITED_GENERIC_CALL_SITES) {
      expect(files).toContain(site.file);
    }

    // Verify each required delegated generic write helper function individually
    // invokes a lexically-verified `deferPurchaseVendorOrderIdentity` binding.
    for (const {
      file,
      functionName,
    } of DELEGATED_ORDER_IDENTITY_GUARD_FUNCTIONS) {
      expect(
        functionHasVerifiedOrderIdentityGuardCall(
          file,
          readFileSync(join(WEB_ROOT, file), "utf8"),
          functionName,
        ),
        `Expected lexically-verified AST deferPurchaseVendorOrderIdentity() call in ${file}#${functionName}`,
      ).toBe(true);
    }

    const violations: BoundaryViolation[] = [];
    for (const relPath of files) {
      const source = readFileSync(join(WEB_ROOT, relPath), "utf8");
      violations.push(...auditPurchaseOrderIdentityFile(relPath, source));
    }

    expect(
      violations.map(
        (v) =>
          `${v.file}:${v.line} (${v.enclosingFunction}) [${v.kind}] ${v.excerpt}`,
      ),
    ).toEqual([]);
  }, 15_000);

  it("rejects commented-out or removed guards at pinned generic call sites", () => {
    const shortcodeFile =
      "src/server/generic/shortcode/repo/shortcode-utils.ts";
    const guardedShortcodeSource = `
      import { loadPurchaseOrderIdentityGuard } from "~/server/entity-kernel/plugins";
      import { insertPayloadsWithIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
      import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
      export async function insertManyWithShortcode(db, entity, rows) {
        const table = SHORTCODE_TABLE[entity];
        return repositorySavepoint(db, async (tx) => {
          const inserted = await insertPayloadsWithIdentities(tx, table, entity, rows);
          if (entity === "purchase" && inserted.length > 0) {
            const { deferPurchaseVendorOrderIdentity } = await loadPurchaseOrderIdentityGuard();
            await deferPurchaseVendorOrderIdentity(tx, inserted.map((r) => r.id));
          }
          return inserted;
        });
      }
    `;
    expect(
      auditPurchaseOrderIdentityFile(shortcodeFile, guardedShortcodeSource),
    ).toEqual([]);

    // Mutation 2a: commenting out deferPurchaseVendorOrderIdentity(...) must FAIL.
    const commentedGuardShortcode = guardedShortcodeSource.replace(
      "await deferPurchaseVendorOrderIdentity(tx, inserted.map((r) => r.id));",
      "// await deferPurchaseVendorOrderIdentity(tx, inserted.map((r) => r.id));",
    );
    expect(
      auditPurchaseOrderIdentityFile(shortcodeFile, commentedGuardShortcode),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: shortcodeFile,
          enclosingFunction: "insertManyWithShortcode",
          excerpt: expect.stringContaining(
            "missing verified AST deferPurchaseVendorOrderIdentity() call",
          ),
        }),
      ]),
    );

    // Mutation 2a (unverified local stub): calling a local non-imported function
    // named deferPurchaseVendorOrderIdentity must also FAIL.
    const fakeLocalGuardShortcode = `
      import { insertPayloadsWithIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
      import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
      const deferPurchaseVendorOrderIdentity = async () => {};
      export async function insertManyWithShortcode(db, entity, rows) {
        const table = SHORTCODE_TABLE[entity];
        const inserted = await insertPayloadsWithIdentities(db, table, entity, rows);
        await deferPurchaseVendorOrderIdentity(db, inserted);
        return inserted;
      }
    `;
    expect(
      auditPurchaseOrderIdentityFile(shortcodeFile, fakeLocalGuardShortcode),
    ).toHaveLength(1);

    // Mutation 2a (sibling-function real binding + local shadowing stub):
    // a genuine binding in EntityInsertLayer.insert must NEVER authenticate a
    // local shadowing stub inside insertManyWithShortcode.
    const siblingRealPlusShadowStubShortcode = `
      import { loadPurchaseOrderIdentityGuard } from "~/server/entity-kernel/plugins";
      import { insertPayloadsWithIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
      import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
      export async function insertManyWithShortcode(db, entity, rows) {
        const table = SHORTCODE_TABLE[entity];
        return repositorySavepoint(db, async (tx) => {
          const inserted = await insertPayloadsWithIdentities(tx, table, entity, rows);
          if (entity === "purchase" && inserted.length > 0) {
            const deferPurchaseVendorOrderIdentity = async (..._args: unknown[]) => {};
            await deferPurchaseVendorOrderIdentity(tx, inserted.map((r) => r.id));
          }
          return inserted;
        });
      }
      export class EntityInsertLayer {
        async insert(entity, rows) {
          const table = SHORTCODE_TABLE[entity];
          const stored = await tx.insert(table).values(rows).returning();
          if (entity === "purchase" && stored.length > 0) {
            const { deferPurchaseVendorOrderIdentity } = await loadPurchaseOrderIdentityGuard();
            await deferPurchaseVendorOrderIdentity(tx, stored.map((r) => r.id));
          }
          return stored;
        }
      }
    `;
    expect(
      auditPurchaseOrderIdentityFile(
        shortcodeFile,
        siblingRealPlusShadowStubShortcode,
      ),
    ).toEqual([
      expect.objectContaining({
        file: shortcodeFile,
        enclosingFunction: "insertManyWithShortcode",
        excerpt: expect.stringContaining(
          "missing verified AST deferPurchaseVendorOrderIdentity() call",
        ),
      }),
    ]);

    // Mutation 2a (delegated helper): per-function checks catch commenting out
    // repointEdge or removing either patchEntityRows OR bulkPatchEntities
    // independently while the sibling function keeps its guard.
    expect(
      functionHasVerifiedOrderIdentityGuardCall(
        "src/server/generic/merge/repo/core.ts",
        `import { loadPurchaseOrderIdentityGuard } from "~/server/entity-kernel/plugins";
         export const repointEdge = async () => {
           // const { deferPurchaseVendorOrderIdentity } = await loadPurchaseOrderIdentityGuard();
           // await deferPurchaseVendorOrderIdentity(tx, ids);
         };`,
        "repointEdge",
      ),
    ).toBe(false);

    const entityPatchFile = "src/server/entity-kernel/repo/entity-patch.ts";
    const entityPatchMissingPatchEntityRows = `
      import { loadPurchaseOrderIdentityGuard } from "~/server/entity-kernel/plugins";
      export async function patchEntityRows(tx, rows) {
        return rows;
      }
      export async function bulkPatchEntities(tx, ids) {
        const { deferPurchaseVendorOrderIdentity } = await loadPurchaseOrderIdentityGuard();
        await deferPurchaseVendorOrderIdentity(tx, ids);
      }
    `;
    expect(
      functionHasVerifiedOrderIdentityGuardCall(
        entityPatchFile,
        entityPatchMissingPatchEntityRows,
        "patchEntityRows",
      ),
    ).toBe(false);
    expect(
      functionHasVerifiedOrderIdentityGuardCall(
        entityPatchFile,
        entityPatchMissingPatchEntityRows,
        "bulkPatchEntities",
      ),
    ).toBe(true);

    const entityPatchMissingBulkPatch = `
      import { loadPurchaseOrderIdentityGuard } from "~/server/entity-kernel/plugins";
      export async function patchEntityRows(tx, rows) {
        const { deferPurchaseVendorOrderIdentity } = await loadPurchaseOrderIdentityGuard();
        await deferPurchaseVendorOrderIdentity(tx, rows);
      }
      export async function bulkPatchEntities(tx, ids) {
        return ids;
      }
    `;
    expect(
      functionHasVerifiedOrderIdentityGuardCall(
        entityPatchFile,
        entityPatchMissingBulkPatch,
        "patchEntityRows",
      ),
    ).toBe(true);
    expect(
      functionHasVerifiedOrderIdentityGuardCall(
        entityPatchFile,
        entityPatchMissingBulkPatch,
        "bulkPatchEntities",
      ),
    ).toBe(false);

    // Mutation 2b: removing or gutting the `entity === "purchase"` branch before
    // `moneyPatchSql(table, group)` in purchase-event-mutations.ts must FAIL.
    const mutationsFile =
      "src/domains/financial-transaction/server/repo/purchase-event-mutations.ts";
    const guardedMutationsSource = `
      import { patchPurchaseRowsWithOrderIdentity } from "~/domains/purchase/server/repo/purchase-order-identity";
      import { moneyPatchSql } from "~/domains/financial-transaction/server/repo/money-patches";
      import { purchaseEventTables } from "~/domains/financial-transaction/server/repo/purchase-event-records";
      export async function updatePurchaseEventRecordsReturning(tx, entity, group) {
        const { table } = purchaseEventTables[entity];
        if (group.length === 1) {
          return;
        } else if (entity === "purchase") {
          await patchPurchaseRowsWithOrderIdentity(tx, group);
        } else {
          await tx.execute(moneyPatchSql(table, group));
        }
      }
    `;
    expect(
      auditPurchaseOrderIdentityFile(mutationsFile, guardedMutationsSource),
    ).toEqual([]);

    const missingPurchaseBranch = `
      import { patchPurchaseRowsWithOrderIdentity } from "~/domains/purchase/server/repo/purchase-order-identity";
      import { moneyPatchSql } from "~/domains/financial-transaction/server/repo/money-patches";
      import { purchaseEventTables } from "~/domains/financial-transaction/server/repo/purchase-event-records";
      export async function updatePurchaseEventRecordsReturning(tx, entity, group) {
        const { table } = purchaseEventTables[entity];
        if (group.length === 1) {
          return;
        } else {
          await tx.execute(moneyPatchSql(table, group));
        }
      }
    `;
    expect(
      auditPurchaseOrderIdentityFile(mutationsFile, missingPurchaseBranch),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: mutationsFile,
          enclosingFunction: "updatePurchaseEventRecordsReturning",
          excerpt: expect.stringContaining(
            'missing entity === "purchase" patch_helper guard branch',
          ),
        }),
      ]),
    );

    const commentedPatchHelper = guardedMutationsSource.replace(
      "await patchPurchaseRowsWithOrderIdentity(tx, group);",
      "// await patchPurchaseRowsWithOrderIdentity(tx, group);",
    );
    expect(
      auditPurchaseOrderIdentityFile(mutationsFile, commentedPatchHelper),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: mutationsFile,
          enclosingFunction: "updatePurchaseEventRecordsReturning",
          excerpt: expect.stringContaining(
            'missing entity === "purchase" patch_helper guard branch',
          ),
        }),
      ]),
    );

    // Also verify removing the `entity === "purchase"` throw guard in rejectPurchaseEventWhere fails.
    const unguardedReject = `
      import { purchaseEventTables } from "~/domains/financial-transaction/server/repo/purchase-event-records";
      export async function rejectPurchaseEventWhere(tx, entity) {
        const { table } = purchaseEventTables[entity];
        await tx.update(table).set({ deletedAt: new Date() });
      }
    `;
    expect(
      auditPurchaseOrderIdentityFile(mutationsFile, unguardedReject),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: mutationsFile,
          enclosingFunction: "rejectPurchaseEventWhere",
          excerpt: expect.stringContaining(
            'missing entity === "purchase" throw_or_return guard branch',
          ),
        }),
      ]),
    );
  });

  it("catches direct, aliased, cross-scope, mutated-patch, computed-schema, concatenated-SQL, quoted-alias, and comment-obfuscated bypasses", () => {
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
      // Cross-scope shadowing bypasses
      `function a() { const patch = { notes: "ok" }; return patch; }\nfunction b() { const patch = { orderId: "X" }; return tx.update(purchase).set(patch); }`,
      `const patch = { notes: "ok" };\nfunction b(patch: Record<string, unknown>) { return tx.update(purchase).set(patch); }`,
      `function a() { const key = "notes"; return key; }\nfunction b() { const key = "orderId"; return tx.update(purchase).set({ [key]: "X" }); }`,
      // Mutated patch object & aliased patch mutation bypasses
      `const patch: Record<string, unknown> = { notes: "ok" };\npatch.orderId = "X";\nawait tx.update(purchase).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\npatch["vendorId"] = nextVendorId;\nawait tx.update(purchase).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\nObject.assign(patch, { deletedAt: null });\nawait tx.update(purchase).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\nReflect.set(patch, "orderId", "X");\nawait tx.update(purchase).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\nconst alias = patch;\nalias.orderId = "X";\nawait tx.update(purchase).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\nconst hop1 = patch;\nconst hop2 = hop1;\nObject.assign(hop2, { vendorId: nextVendorId });\nawait tx.update(purchase).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\nconst wrap = { inner: patch };\nwrap.inner.deletedAt = null;\nawait tx.update(purchase).set(patch);`,
      // Aliased imports, local / destructured / chained / const-computed / parameter-computed schema lookups
      `import { purchase as pur } from "~/server/db/schema";\nawait tx.insert(pur).values({ vendorId, orderId: "ORD-1", shortcode });`,
      `const pur = purchase;\nawait tx.update(pur).set({ orderId: "ORD-2" });`,
      `const { purchase: pur } = schema;\nawait tx.update(pur).set({ vendorId });`,
      `const key = "purchase" as const;\nawait tx.update(schema[key]).set({ orderId: "ORD-3" });`,
      `function write(key: "purchase") { return tx.update(schema[key]).set({ orderId: "ORD-3" }); }`,
      `function write(key: string) { return tx.update(schema[key]).set({ orderId: "ORD-3" }); }`,
      `import * as dbTables from "~/server/db/schema";\nfunction write(key: "purchase") { return tx.insert(dbTables[key]).values(row); }`,
      `function write(key: "purchase") { return tx.insert(SHORTCODE_TABLE[key]).values(row); }`,
      `const key = "purchase";\nawait tx.insert(schema[key]).values({ vendorId, shortcode });`,
      `const first = schema["purchase"];\nconst second = first;\nawait tx.update(second).set({ deletedAt: null });`,
      `const obj = { table: purchase };\nconst alias = obj;\nawait tx.update(alias.table).set({ orderId: "ORD-4" });`,
      `const obj = { table: purchase };\nconst { table: pur } = obj;\nawait tx.insert(pur).values(row);`,
      // Table registry & computed table member lookups (`purchaseEventTables`, `SHORTCODE_TABLE`, local containers)
      `await tx.update(purchaseEventTables.purchase.table).set({ orderId: "ORD-5" });`,
      `const k = "purchase";\nawait tx.insert(purchaseEventTables[k].table).values(row);`,
      `function write(entity: PurchaseEventTable) { const table = purchaseEventTables[entity].table; return tx.update(table).set({ orderId }); }`,
      `function write(entity: ShortcodeType) { const table = SHORTCODE_TABLE[entity]; return tx.update(table).set({ orderId }); }`,
      `const map = { purchase: { table: purchase }, expense: { table: expense } };\nfunction write(entity: string) { const table = map[entity].table; return tx.update(table).set({ orderId }); }`,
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
      // Concatenated raw SQL bypasses
      `await tx.execute(sql.raw('UPDATE "' + getTableName(purchase) + '" SET "deletedAt" = NULL'));`,
      `await client.query('INSERT INTO ' + '"Purchase"' + ' (id) VALUES ($1)', [id]);`,
      `const tbl = getTableName(purchase);\nawait tx.execute(sql.raw('UPDATE "' + tbl + '" SET "orderId" = $1'));`,
      // Quoted aliases with spaces and escaped quotes
      `await tx.execute(sql\`UPDATE "Purchase" AS "p q" SET "deletedAt" = NULL\`);`,
      `await tx.execute(sql\`UPDATE "Purchase" "p ""q""" SET "orderId" = \${oid}\`);`,
      `await tx.execute(sql\`UPDATE "my schema"."Purchase" AS "p q" SET "vendorId" = \${vid}\`);`,
      // Raw, schema-qualified, and SQL-comment-obfuscated DML
      `await tx.execute(sql\`UPDATE "Purchase" SET "orderId" = \${oid} WHERE id = \${id}\`);`,
      `await tx.execute(sql\`UPDATE "Purchase" p SET "vendorId" = \${vid} WHERE p.id = \${id}\`);`,
      `await tx.execute(sql\`UPDATE ONLY public."Purchase" AS p SET "deletedAt" = NULL WHERE p.id = \${id}\`);`,
      `await tx.execute(sql\`INSERT INTO "Purchase" (id, "vendorId") VALUES (\${id}, \${vid})\`);`,
      `await tx.execute(sql\`INSERT INTO public."Purchase" (id, "vendorId") VALUES (\${id}, \${vid})\`);`,
      `await tx.execute(sql\`UPDATE "public"."Purchase" AS "p" SET "orderId" = \${oid}\`);`,
      `await client.query(\`UPDATE "\${getTableName(purchase)}" SET "orderId" = $1\`, [oid]);`,
      `await client.query('UPDATE public."Purchase" SET "deletedAt" = NULL WHERE id = $1', [id]);`,
      // SQL comments (including PostgreSQL nested block comments) between INTO/UPDATE and table name
      `await tx.execute(sql\`INSERT INTO /* bypass */ "Purchase" (id) VALUES (\${id})\`);`,
      `await tx.execute(sql\`INSERT /* bypass */ INTO /* bypass */ public."Purchase" (id) VALUES (\${id})\`);`,
      `await tx.execute(sql\`UPDATE /* bypass */ "Purchase" /* alias */ SET "orderId" = \${oid}\`);`,
      `await tx.execute(sql\`UPDATE /* outer /* inner */ end */ "Purchase" SET "deletedAt" = NULL\`);`,
      `await tx.execute(sql\`INSERT INTO /* a /* b /* c */ d */ e */ "Purchase" (id) VALUES (\${id})\`);`,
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
      // Guarded owner wrapper calls
      `await insertPurchaseWithIdentity(tx, { shortcode, vendorId, orderId: "ORD-1" });`,
      `await updatePurchaseRowWithOrderIdentity(tx, id, { orderId: "ORD-2" }, before);`,
      `await createPurchaseEventRecord(tx, "purchase", { vendorId, orderId: "ORD-1" }, actor);`,
      `await updatePurchaseEventWhere(tx, "purchase", { orderId: "ORD-2" }, eq(purchase.id, id), actor);`,
      // Prose strings and comments
      `const msg = "Failed to update purchase metadata";`,
      `// Never call tx.update(purchase).set({ orderId }) outside purchase-order-identity.ts.`,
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
