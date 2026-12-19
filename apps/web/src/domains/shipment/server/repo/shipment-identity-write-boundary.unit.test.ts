import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vite-plus/test";

import {
  createShipmentLockSetIncompleteError,
  createShipmentTrackingPeriodCheckError,
  createShipmentTrackingPeriodUniqueError,
  SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT,
  SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
  SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT,
  shipmentObservationPatchTouchesIdentity,
  shipmentPatchTouchesIdentity,
  shipmentPatchTouchesTrackingKeys,
} from "~/domains/shipment/server/repo/shipment-identity-writer";
import {
  findPgError,
  isIntegrityViolation,
  isUniqueViolation,
  translateDatabaseError,
} from "~/server/errors/db-errors";

const WEB_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../..",
);
const REPO_ROOT = resolve(WEB_ROOT, "../..");

/**
 * The single owning runtime module allowed to execute direct `"Shipment"`
 * inserts/deletes/identity-column updates and any `"ShipmentObservation"` DML.
 */
const OWNING_SHIPMENT_IDENTITY_WRITER =
  "src/domains/shipment/server/repo/shipment-identity-writer.ts";

/**
 * Audited generic multi-entity infrastructure call sites and the single
 * non-identity seller projection update (`shipment-vendor.ts`). Every entry is
 * pinned by exact file, enclosing function name, kind, excerpt match, and max
 * count — never a whole-file bypass — and every site that can mutate Shipment
 * or ShipmentObservation identity columns must invoke lexically-verified
 * prepare + finalize guard bindings in the same function (or delegate to a
 * verified guarded helper).
 */
type AuditedGenericCallSite = {
  file: string;
  enclosingFunction: string;
  kind: BoundaryViolation["kind"];
  excerptIncludes: string;
  maxCount: number;
  requiresShipmentInsertGuard?: boolean;
  requiresShipmentRowGuard?: boolean;
  /** Strict allowlist for the raw SQL SET clause on non-identity UPDATE sites. */
  allowedRawSqlSetPattern?: RegExp;
};

const AUDITED_GENERIC_CALL_SITES: readonly AuditedGenericCallSite[] = [
  {
    file: "src/domains/shipment/server/repo/shipment-vendor.ts",
    enclosingFunction: "refreshShipmentSellers",
    kind: "raw_sql_mutation",
    excerptIncludes: 'UPDATE "Shipment" target SET',
    maxCount: 1,
    allowedRawSqlSetPattern:
      /^\s*"resolvedSellerVendorId"\s*=\s*[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?\s*$/u,
  },
  {
    file: "src/server/generic/shortcode/repo/shortcode-utils.ts",
    enclosingFunction: "insertManyWithShortcode",
    kind: "table_helper_mutation",
    excerptIncludes: "insertPayloadsWithIdentities(",
    maxCount: 1,
    requiresShipmentInsertGuard: true,
  },
  {
    file: "src/server/generic/shortcode/repo/shortcode-utils.ts",
    enclosingFunction: "EntityInsertLayer.insert",
    kind: "drizzle_mutation",
    excerptIncludes: ".insert(table)",
    maxCount: 1,
    requiresShipmentInsertGuard: true,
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
    excerptIncludes: 'UPDATE "Shipment" SET',
    maxCount: 1,
    allowedRawSqlSetPattern: /^\s*"emoji"\s*=\s*__EXPR__\s*$/u,
  },
  {
    file: "src/server/generic/removal/repo/entity.ts",
    enclosingFunction: "removeEntity",
    kind: "table_helper_mutation",
    excerptIncludes: "removeRows(tx, { table, where, mode:",
    maxCount: 2,
  },
];

const SHIPMENT_IDENTITY_COLUMNS = new Set([
  "carrierId",
  "trackingNumber",
  "extraTrackingNumbers",
  "deletedAt",
]);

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
const SHIPMENT_TABLE_TARGET = `(?:${SCHEMA_PREFIX}(?:"Shipment"|Shipment(?![A-Za-z0-9_$])))`;
const OBSERVATION_TABLE_TARGET = `(?:${SCHEMA_PREFIX}(?:"ShipmentObservation"|ShipmentObservation(?![A-Za-z0-9_$])))`;
const ALIAS_CLAUSE = `(?:\\s+(?:AS\\s+)?(?:${QUOTED_IDENT}|${UNQUOTED_IDENT}))?`;

const RAW_SQL_SHIPMENT_MUTATION_RE = new RegExp(
  `\\b(?:INSERT\\s+INTO\\s+${SHIPMENT_TABLE_TARGET}(?=\\s|\\(|$|;)|UPDATE(?:\\s+ONLY)?\\s+${SHIPMENT_TABLE_TARGET}${ALIAS_CLAUSE}\\s+SET\\b|DELETE\\s+FROM(?:\\s+ONLY)?\\s+${SHIPMENT_TABLE_TARGET}(?=\\s|$|;)|MERGE\\s+INTO(?:\\s+ONLY)?\\s+${SHIPMENT_TABLE_TARGET}(?=\\s|$|;))`,
  "iu",
);

const RAW_SQL_OBSERVATION_MUTATION_RE = new RegExp(
  `\\b(?:INSERT\\s+INTO\\s+${OBSERVATION_TABLE_TARGET}(?=\\s|\\(|$|;)|UPDATE(?:\\s+ONLY)?\\s+${OBSERVATION_TABLE_TARGET}${ALIAS_CLAUSE}\\s+SET\\b|DELETE\\s+FROM(?:\\s+ONLY)?\\s+${OBSERVATION_TABLE_TARGET}(?=\\s|$|;)|MERGE\\s+INTO(?:\\s+ONLY)?\\s+${OBSERVATION_TABLE_TARGET}(?=\\s|$|;))`,
  "iu",
);

const LEGACY_SHIPMENT_SQL_FUNCTION_RE =
  /\bshipment_(?:event_day|carrier_key|tracking_key|tracking_refs|identity_window|identity_candidates|identity_lock|identity_check|tracking_key_sync_trigger)\s*\(/u;

const RAW_SQL_SHIPMENT_IDENTITY_COL_RE =
  /(?:(?:"(?:carrierId|trackingNumber|extraTrackingNumbers|deletedAt)"|\b(?:carrierId|trackingNumber|extraTrackingNumbers|deletedAt)\b)\s*=|\([^)]*(?:"(?:carrierId|trackingNumber|extraTrackingNumbers|deletedAt)"|\b(?:carrierId|trackingNumber|extraTrackingNumbers|deletedAt)\b)[^)]*\)\s*=)/iu;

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
  constArrays: Map<string, AstNode>;
  recordEmojiFieldBindings: Set<string>;
  shipmentTypedBindings: Set<string>;
  tableEntryAliases: Set<string>;
};

type BoundaryViolation = {
  file: string;
  line: number;
  kind: "drizzle_mutation" | "table_helper_mutation" | "raw_sql_mutation";
  target: "shipment" | "shipmentObservation";
  enclosingFunction: string;
  callsShipmentInsertGuard: boolean;
  callsShipmentRowGuard: boolean;
  rawSqlTouchesIdentityColumn: boolean;
  rawSqlSetClause: string | null;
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

/**
 * Strip PostgreSQL line comments (`-- ...\n`) and arbitrarily nested block
 * comments (`/* ... /* ... *\/ ... *\/`) while preserving single-quoted strings
 * and double-quoted identifiers verbatim.
 */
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

function isShipmentSqlIdentifierText(text: string): boolean {
  const cleaned = stripSqlComments(text).trim();
  return new RegExp(`^${SHIPMENT_TABLE_TARGET}$`, "u").test(cleaned);
}

function isObservationSqlIdentifierText(text: string): boolean {
  const cleaned = stripSqlComments(text).trim();
  return new RegExp(`^${OBSERVATION_TABLE_TARGET}$`, "u").test(cleaned);
}

function createScope(parent: Scope | null): Scope {
  return {
    parent,
    declared: new Set(),
    mutated: new Set(),
    aliases: new Map(),
    constStrings: new Map(),
    constObjects: new Map(),
    constArrays: new Map(),
    recordEmojiFieldBindings: new Set(),
    shipmentTypedBindings: new Set(),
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
      typeAnnotationIncludesStringLiteral(id.typeAnnotation, "shipment")
    ) {
      scope.shipmentTypedBindings.add(id.name);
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
        typeAnnotationIncludesStringLiteral(ident.typeAnnotation, "shipment")
      ) {
        scope.shipmentTypedBindings.add(ident.name);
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

/**
 * Record every `CallExpression` / `NewExpression` that receives a binding (or
 * any expression containing it, e.g. `{ inner: patch }`) as an argument so
 * `isStaticallyNonIdentityShipmentPatch` treats any patch passed to another
 * function (such as `mutatePatch(patch)`) as potentially mutated / opaque.
 */
function collectObjectCallUses(
  nodes: readonly AstNode[],
  nodeScope: WeakMap<AstNode, Scope>,
): WeakMap<Scope, Map<string, Set<AstNode>>> {
  const uses = new WeakMap<Scope, Map<string, Set<AstNode>>>();
  const addUse = (scope: Scope, name: string, callNode: AstNode): void => {
    let byName = uses.get(scope);
    if (!byName) {
      byName = new Map();
      uses.set(scope, byName);
    }
    let set = byName.get(name);
    if (!set) {
      set = new Set();
      byName.set(name, set);
    }
    set.add(callNode);
  };

  for (const node of nodes) {
    if (node.type !== "CallExpression" && node.type !== "NewExpression") {
      continue;
    }
    const args = Array.isArray(node.arguments) ? node.arguments : [];
    for (const arg of args) {
      const refs: AstNode[] = [];
      collectAliasedIdentifiers(arg, refs);
      for (const ref of refs) {
        if (typeof ref.name !== "string") continue;
        const scope = findDeclaringScope(nodeScope.get(ref), ref.name);
        if (scope) addUse(scope, ref.name, node);
      }
    }
  }
  return uses;
}

function bindingEscapedToOtherCall(
  startScope: Scope,
  startName: string,
  owningCallNode: AstNode | null,
  uses: WeakMap<Scope, Map<string, Set<AstNode>>>,
): boolean {
  const visited = new WeakMap<Scope, Set<string>>();
  const queue: { scope: Scope; name: string }[] = [
    { scope: startScope, name: startName },
  ];
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head]!;
    let seen = visited.get(current.scope);
    if (!seen) {
      seen = new Set();
      visited.set(current.scope, seen);
    }
    if (seen.has(current.name)) continue;
    seen.add(current.name);
    const calls = uses.get(current.scope)?.get(current.name);
    if (calls) {
      for (const callNode of calls) {
        if (callNode !== owningCallNode) return true;
      }
    }
    for (const neighbor of current.scope.aliases.get(current.name) ?? []) {
      queue.push(neighbor);
    }
  }
  return false;
}

const SHIPMENT_INSERT_PREPARE_EXPORTS = new Set(["prepareShipmentInsertGuard"]);
const SHIPMENT_ROW_PREPARE_EXPORTS = new Set(["prepareShipmentRowsWriteGuard"]);
const SHIPMENT_ROW_FINALIZE_EXPORTS = new Set([
  "finalizeShipmentRowsWriteGuard",
]);
const OBSERVATION_ROW_PREPARE_EXPORTS = new Set([
  "prepareShipmentObservationRowsWriteGuard",
]);
const OBSERVATION_ROW_FINALIZE_EXPORTS = new Set([
  "finalizeShipmentObservationRowsWriteGuard",
]);

type VerifiedShipmentGuardBindings = {
  insertPrepares: WeakMap<Scope, Set<string>>;
  rowPrepares: WeakMap<Scope, Set<string>>;
  rowFinalizes: WeakMap<Scope, Set<string>>;
  obsPrepares: WeakMap<Scope, Set<string>>;
  obsFinalizes: WeakMap<Scope, Set<string>>;
  guardObjects: WeakMap<Scope, Set<string>>;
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

function isShipmentIdentityWriterSource(importSource: string): boolean {
  return /(?:^|\/)shipment-identity-writer(?:\.ts)?$/u.test(importSource);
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
  if (expr?.type === "ConditionalExpression") {
    return (
      isGuardLoaderCall(expr.consequent, nodeScope, guardLoaders) ||
      isGuardLoaderCall(expr.alternate, nodeScope, guardLoaders)
    );
  }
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
 * Collect lexically-scoped bindings genuinely bound to shipment identity guards
 * via verified imports from `shipment-identity-writer` or
 * `loadShipmentIdentityGuard()` from `entity-kernel/plugins`.
 */
function collectVerifiedShipmentGuardBindings(
  nodes: readonly AstNode[],
  nodeScope: WeakMap<AstNode, Scope>,
): VerifiedShipmentGuardBindings {
  const insertPrepares = new WeakMap<Scope, Set<string>>();
  const rowPrepares = new WeakMap<Scope, Set<string>>();
  const rowFinalizes = new WeakMap<Scope, Set<string>>();
  const obsPrepares = new WeakMap<Scope, Set<string>>();
  const obsFinalizes = new WeakMap<Scope, Set<string>>();
  const guardObjects = new WeakMap<Scope, Set<string>>();
  const guardLoaders = new WeakMap<Scope, Set<string>>();

  const registerExport = (
    scope: Scope | undefined,
    imported: string,
    local: string,
  ): void => {
    if (SHIPMENT_INSERT_PREPARE_EXPORTS.has(imported)) {
      addScopedBinding(insertPrepares, scope, local);
    }
    if (SHIPMENT_ROW_PREPARE_EXPORTS.has(imported)) {
      addScopedBinding(rowPrepares, scope, local);
    }
    if (SHIPMENT_ROW_FINALIZE_EXPORTS.has(imported)) {
      addScopedBinding(rowFinalizes, scope, local);
    }
    if (OBSERVATION_ROW_PREPARE_EXPORTS.has(imported)) {
      addScopedBinding(obsPrepares, scope, local);
    }
    if (OBSERVATION_ROW_FINALIZE_EXPORTS.has(imported)) {
      addScopedBinding(obsFinalizes, scope, local);
    }
  };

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
      if (isShipmentIdentityWriterSource(importSource)) {
        registerExport(declScope, imported, local);
      } else if (
        isEntityKernelPluginsSource(importSource) &&
        imported === "loadShipmentIdentityGuard"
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
        if (keyName && localName) {
          registerExport(declScope, keyName, localName);
        }
      }
    }
  }

  return {
    insertPrepares,
    rowPrepares,
    rowFinalizes,
    obsPrepares,
    obsFinalizes,
    guardObjects,
  };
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

type DelegatedGuardCheck = {
  file: string;
  functionName: string;
  requireShipmentRowGuard?: boolean;
  requireObservationRowGuard?: boolean;
};

const DELEGATED_SHIPMENT_GUARD_FUNCTIONS: readonly DelegatedGuardCheck[] = [
  {
    file: "src/server/generic/removal/repo/entity.ts",
    functionName: "removeRows",
    requireShipmentRowGuard: true,
    requireObservationRowGuard: true,
  },
  {
    file: "src/server/generic/removal/repo/dispositions.ts",
    functionName: "detach",
    requireShipmentRowGuard: true,
    requireObservationRowGuard: true,
  },
  {
    file: "src/server/generic/removal/repo/dispositions.ts",
    functionName: "applyMergePolicy",
    requireShipmentRowGuard: true,
    requireObservationRowGuard: true,
  },
  {
    file: "src/server/generic/merge/repo/core.ts",
    functionName: "repointEdge",
    requireShipmentRowGuard: true,
    requireObservationRowGuard: true,
  },
  {
    file: "src/server/generic/merge/repo/core.ts",
    functionName: "finalizeMerge",
    requireShipmentRowGuard: true,
  },
  {
    file: "src/server/entity-kernel/repo/entity-patch.ts",
    functionName: "patchEntityRows",
    requireShipmentRowGuard: true,
  },
  {
    file: "src/server/entity-kernel/repo/entity-patch.ts",
    functionName: "bulkPatchEntities",
    requireShipmentRowGuard: true,
  },
  {
    file: "src/server/ai/fields/fill-job.ts",
    functionName: "writeFieldValue",
    requireShipmentRowGuard: true,
  },
  {
    file: "src/server/ai/fields/repo/direct-field-actions.ts",
    functionName: "applyDirectFieldAuthorityAction",
    requireShipmentRowGuard: true,
  },
];

function functionHasVerifiedShipmentGuardCalls(
  relPath: string,
  source: string,
  spec: DelegatedGuardCheck,
): boolean {
  const { program } = parseSync(relPath, source);
  const { nodes, parentMap, nodeScope } = buildScopeTree(program);
  markMutatedBindings(nodes, nodeScope);
  const bindings = collectVerifiedShipmentGuardBindings(nodes, nodeScope);
  const fnNode = findNamedFunctionNode(nodes, parentMap, spec.functionName);
  if (!fnNode) return false;

  if (spec.requireShipmentRowGuard) {
    const hasPrepare = astSubtreeCallsVerifiedGuard(
      fnNode,
      nodeScope,
      bindings.rowPrepares,
      bindings.guardObjects,
      SHIPMENT_ROW_PREPARE_EXPORTS,
    );
    const hasFinalize = astSubtreeCallsVerifiedGuard(
      fnNode,
      nodeScope,
      bindings.rowFinalizes,
      bindings.guardObjects,
      SHIPMENT_ROW_FINALIZE_EXPORTS,
    );
    if (!hasPrepare || !hasFinalize) return false;
  }

  if (spec.requireObservationRowGuard) {
    const hasPrepare = astSubtreeCallsVerifiedGuard(
      fnNode,
      nodeScope,
      bindings.obsPrepares,
      bindings.guardObjects,
      OBSERVATION_ROW_PREPARE_EXPORTS,
    );
    const hasFinalize = astSubtreeCallsVerifiedGuard(
      fnNode,
      nodeScope,
      bindings.obsFinalizes,
      bindings.guardObjects,
      OBSERVATION_ROW_FINALIZE_EXPORTS,
    );
    if (!hasPrepare || !hasFinalize) return false;
  }

  return true;
}

function auditShipmentIdentityFile(
  relPath: string,
  source: string,
): BoundaryViolation[] {
  if (relPath === OWNING_SHIPMENT_IDENTITY_WRITER) return [];
  const found = findDirectShipmentIdentityMutationViolations(relPath, source);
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
        target: hits[0]?.target ?? "shipment",
        enclosingFunction: site.enclosingFunction,
        callsShipmentInsertGuard: false,
        callsShipmentRowGuard: false,
        rawSqlTouchesIdentityColumn: false,
        rawSqlSetClause: null,
        excerpt: `expected at most ${site.maxCount} pinned call(s) in ${site.enclosingFunction}, found ${hits.length}`,
      });
    }
    for (const hit of hits) {
      if (site.requiresShipmentInsertGuard && !hit.callsShipmentInsertGuard) {
        violations.push({
          ...hit,
          excerpt: `missing verified AST prepareShipmentInsertGuard + finalizeShipmentRowsWriteGuard in ${site.enclosingFunction}: ${hit.excerpt}`,
        });
      }
      if (site.requiresShipmentRowGuard && !hit.callsShipmentRowGuard) {
        violations.push({
          ...hit,
          excerpt: `missing verified AST prepareShipmentRowsWriteGuard + finalizeShipmentRowsWriteGuard in ${site.enclosingFunction}: ${hit.excerpt}`,
        });
      }
      if (
        site.allowedRawSqlSetPattern &&
        (hit.rawSqlTouchesIdentityColumn ||
          hit.rawSqlSetClause === null ||
          !site.allowedRawSqlSetPattern.test(hit.rawSqlSetClause))
      ) {
        violations.push({
          ...hit,
          excerpt: `audited non-identity raw SQL site mutated disallowed column(s) in ${site.enclosingFunction}: ${hit.excerpt} (SET ${hit.rawSqlSetClause?.trim() ?? "<none>"})`,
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

function findDirectShipmentIdentityMutationViolations(
  relPath: string,
  source: string,
): BoundaryViolation[] {
  if (
    !/\bshipment\b|\bshipmentObservation\b|"Shipment"|"ShipmentObservation"|SHORTCODE_TABLE|schema\s*\[|import\s+\*\s+as\b|\b(?:INSERT\s+INTO|UPDATE\b|DELETE\s+FROM|MERGE\s+INTO)\b/iu.test(
      source,
    )
  ) {
    return [];
  }

  const { program } = parseSync(relPath, source);
  const { nodes, parentMap, nodeScope } = buildScopeTree(program);
  markMutatedBindings(nodes, nodeScope);
  const objectCallUses = collectObjectCallUses(nodes, nodeScope);
  const guardBindings = collectVerifiedShipmentGuardBindings(nodes, nodeScope);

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
        if (
          initExpr?.type === "ArrayExpression" &&
          !scope.constArrays.has(id.name)
        ) {
          scope.constArrays.set(id.name, initExpr);
          constChanged = true;
        }
        if (
          initExpr?.type === "MemberExpression" &&
          staticPropertyName(initExpr.property, Boolean(initExpr.computed)) ===
            "recordEmojiField"
        ) {
          const obj = unwrapExpression(initExpr.object);
          const root =
            obj?.type === "MemberExpression"
              ? unwrapExpression(obj.object)
              : null;
          if (
            root?.type === "Identifier" &&
            root.name === "entityKernelFacts" &&
            !scope.recordEmojiFieldBindings.has(id.name)
          ) {
            scope.recordEmojiFieldBindings.add(id.name);
            constChanged = true;
          }
        }
      }
    }
  };
  collectConstBindings();

  const shipmentTableAliases = new Set<string>(["shipment"]);
  const observationTableAliases = new Set<string>(["shipmentObservation"]);
  const schemaNamespaceAliases = new Set<string>(["schema"]);
  const tableMapAliases = new Set<string>(["SHORTCODE_TABLE"]);
  type DrizzleMethodBinding = {
    method: "insert" | "update" | "delete";
    boundTableArg?: unknown;
  };
  const drizzleMethodAliases = new WeakMap<
    Scope,
    Map<string, DrizzleMethodBinding[]>
  >();
  const arrayExprAliases = new WeakMap<Scope, Map<string, AstNode[]>>();

  const addScopedDrizzleMethodBinding = (
    node: AstNode,
    name: string,
    binding: DrizzleMethodBinding,
  ): boolean => {
    const scope =
      findDeclaringScope(nodeScope.get(node), name) ?? nodeScope.get(node);
    if (!scope) return false;
    let byName = drizzleMethodAliases.get(scope);
    if (!byName) {
      byName = new Map();
      drizzleMethodAliases.set(scope, byName);
    }
    let list = byName.get(name);
    if (!list) {
      list = [];
      byName.set(name, list);
    }
    const duplicate = list.some(
      (item) =>
        item.method === binding.method &&
        item.boundTableArg === binding.boundTableArg,
    );
    if (duplicate) return false;
    list.push(binding);
    return true;
  };

  const addScopedArrayExprAlias = (
    node: AstNode,
    name: string,
    expr: AstNode,
  ): boolean => {
    const scope =
      findDeclaringScope(nodeScope.get(node), name) ?? nodeScope.get(node);
    if (!scope) return false;
    let byName = arrayExprAliases.get(scope);
    if (!byName) {
      byName = new Map();
      arrayExprAliases.set(scope, byName);
    }
    let list = byName.get(name);
    if (!list) {
      list = [];
      byName.set(name, list);
    }
    if (list.includes(expr)) return false;
    list.push(expr);
    return true;
  };
  const helperAliases = new Map<string, string>();
  for (const name of ALL_TRACKED_HELPER_NAMES) {
    helperAliases.set(name, name);
  }
  const shipmentSqlTokenAliases = new Set<string>();
  const observationSqlTokenAliases = new Set<string>();
  const objectPropertyShipmentTableAliases = new Map<string, Set<string>>();
  const objectPropertyObservationTableAliases = new Map<string, Set<string>>();
  const objectPropertyShipmentSqlTokenAliases = new Map<string, Set<string>>();
  const objectPropertyObservationSqlTokenAliases = new Map<
    string,
    Set<string>
  >();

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

  const isShipmentTypedIdentifier = (expr: AstNode | null): boolean => {
    if (expr?.type !== "Identifier" || typeof expr.name !== "string") {
      return false;
    }
    const declaring = findDeclaringScope(nodeScope.get(expr), expr.name);
    return declaring?.shipmentTypedBindings.has(expr.name) ?? false;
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
      return prop === "SHORTCODE_TABLE";
    }
    return false;
  };

  const isShipmentTableEntryExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "ConditionalExpression") {
      return (
        isShipmentTableEntryExpr(expr.consequent) ||
        isShipmentTableEntryExpr(expr.alternate)
      );
    }
    if (expr.type === "LogicalExpression") {
      return (
        isShipmentTableEntryExpr(expr.left) ||
        isShipmentTableEntryExpr(expr.right)
      );
    }
    if (expr.type === "SequenceExpression" && Array.isArray(expr.expressions)) {
      return expr.expressions.some((sub) => isShipmentTableEntryExpr(sub));
    }
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return hasScopedTableEntryAlias(expr);
    }
    if (expr.type === "MemberExpression") {
      if (isShipmentTableEntryExpr(expr.object)) return true;
      if (isTableMapExpr(expr.object)) {
        const prop = staticPropertyName(expr.property, Boolean(expr.computed));
        if (prop === "shipment") return true;
        if (Boolean(expr.computed) && prop === null) return true;
        if (
          Boolean(expr.computed) &&
          isShipmentTypedIdentifier(unwrapExpression(expr.property))
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const isObservationTableExpr = (raw: unknown): boolean => {
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "ConditionalExpression") {
      return (
        isObservationTableExpr(expr.consequent) ||
        isObservationTableExpr(expr.alternate)
      );
    }
    if (expr.type === "LogicalExpression") {
      return (
        isObservationTableExpr(expr.left) || isObservationTableExpr(expr.right)
      );
    }
    if (expr.type === "SequenceExpression" && Array.isArray(expr.expressions)) {
      return expr.expressions.some((sub) => isObservationTableExpr(sub));
    }
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return observationTableAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      if (prop === "shipmentObservation") return true;
      if (Boolean(expr.computed) && isSchemaNamespaceExpr(expr.object)) {
        if (prop === null) return true;
      }
      const obj = unwrapExpression(expr.object);
      if (
        prop !== null &&
        obj?.type === "Identifier" &&
        typeof obj.name === "string" &&
        objectPropertyObservationTableAliases.get(obj.name)?.has(prop)
      ) {
        return true;
      }
    }
    return false;
  };

  const isShipmentTableExpr = (raw: unknown): boolean => {
    if (isShipmentTableEntryExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "ConditionalExpression") {
      return (
        isShipmentTableExpr(expr.consequent) ||
        isShipmentTableExpr(expr.alternate)
      );
    }
    if (expr.type === "LogicalExpression") {
      return isShipmentTableExpr(expr.left) || isShipmentTableExpr(expr.right);
    }
    if (expr.type === "SequenceExpression" && Array.isArray(expr.expressions)) {
      return expr.expressions.some((sub) => isShipmentTableExpr(sub));
    }
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return shipmentTableAliases.has(expr.name);
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      if (prop === "shipment") return true;
      if (Boolean(expr.computed) && isSchemaNamespaceExpr(expr.object)) {
        if (prop === null) return true;
      }
      if (
        Boolean(expr.computed) &&
        isShipmentTypedIdentifier(unwrapExpression(expr.property))
      ) {
        return true;
      }
      const obj = unwrapExpression(expr.object);
      if (
        prop !== null &&
        obj?.type === "Identifier" &&
        typeof obj.name === "string" &&
        objectPropertyShipmentTableAliases.get(obj.name)?.has(prop)
      ) {
        return true;
      }
    }
    return false;
  };

  const resolveDrizzleMethodBindings = (
    raw: unknown,
    seen = new WeakMap<Scope, Set<string>>(),
  ): DrizzleMethodBinding[] => {
    const expr = unwrapExpression(raw);
    if (!expr) return [];
    if (expr.type === "ConditionalExpression") {
      return [
        ...resolveDrizzleMethodBindings(expr.consequent, seen),
        ...resolveDrizzleMethodBindings(expr.alternate, seen),
      ];
    }
    if (expr.type === "LogicalExpression") {
      return [
        ...resolveDrizzleMethodBindings(expr.left, seen),
        ...resolveDrizzleMethodBindings(expr.right, seen),
      ];
    }
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      const scope =
        findDeclaringScope(nodeScope.get(expr), expr.name) ??
        nodeScope.get(expr);
      if (!scope) return [];
      let visited = seen.get(scope);
      if (!visited) {
        visited = new Set();
        seen.set(scope, visited);
      }
      if (visited.has(expr.name)) return [];
      visited.add(expr.name);
      return drizzleMethodAliases.get(scope)?.get(expr.name) ?? [];
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      if (prop === "insert" || prop === "update" || prop === "delete") {
        return [{ method: prop }];
      }
    }
    if (expr.type === "CallExpression") {
      const callee = unwrapExpression(expr.callee);
      if (
        callee?.type === "MemberExpression" &&
        staticPropertyName(callee.property, Boolean(callee.computed)) === "bind"
      ) {
        const innerBindings = resolveDrizzleMethodBindings(callee.object, seen);
        if (innerBindings.length === 0) return [];
        const bindArgs = Array.isArray(expr.arguments) ? expr.arguments : [];
        return innerBindings.map((inner) =>
          inner.boundTableArg !== undefined
            ? inner
            : bindArgs.length >= 2
              ? { method: inner.method, boundTableArg: bindArgs[1] }
              : inner,
        );
      }
    }
    return [];
  };

  const resolveApplyFirstArgs = (
    raw: unknown,
    seen = new WeakMap<Scope, Set<string>>(),
  ): unknown[] => {
    const expr = unwrapExpression(raw);
    if (!expr) return [];
    if (expr.type === "ConditionalExpression") {
      return [
        ...resolveApplyFirstArgs(expr.consequent, seen),
        ...resolveApplyFirstArgs(expr.alternate, seen),
      ];
    }
    if (expr.type === "LogicalExpression") {
      return [
        ...resolveApplyFirstArgs(expr.left, seen),
        ...resolveApplyFirstArgs(expr.right, seen),
      ];
    }
    if (expr.type === "ArrayExpression" && Array.isArray(expr.elements)) {
      if (expr.elements.length === 0) return [];
      const first = expr.elements[0];
      if (isAstNode(first) && first.type === "SpreadElement") {
        return resolveApplyFirstArgs(first.argument, seen);
      }
      return [first];
    }
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      const declaring =
        findDeclaringScope(nodeScope.get(expr), expr.name) ??
        nodeScope.get(expr);
      if (!declaring) return [raw];
      let visited = seen.get(declaring);
      if (!visited) {
        visited = new Set();
        seen.set(declaring, visited);
      }
      if (visited.has(expr.name)) return [];
      visited.add(expr.name);

      const results: unknown[] = [];
      const constArr = !declaring.mutated.has(expr.name)
        ? declaring.constArrays.get(expr.name)
        : undefined;
      if (constArr) {
        results.push(...resolveApplyFirstArgs(constArr, seen));
      }
      for (const aliasedExpr of arrayExprAliases
        .get(declaring)
        ?.get(expr.name) ?? []) {
        if (aliasedExpr === constArr) continue;
        results.push(...resolveApplyFirstArgs(aliasedExpr, seen));
      }
      return results.length > 0 ? results : [raw];
    }
    return [raw];
  };

  const resolveTargetTable = (
    raw: unknown,
  ): "shipment" | "shipmentObservation" | null => {
    if (isObservationTableExpr(raw)) return "shipmentObservation";
    if (isShipmentTableExpr(raw)) return "shipment";
    return null;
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

  const containsTargetTableArg = (
    raw: unknown,
  ): "shipment" | "shipmentObservation" | null => {
    const direct = resolveTargetTable(raw);
    if (direct) return direct;
    const expr = unwrapExpression(raw);
    if (expr?.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      for (const prop of expr.properties) {
        if (!isAstNode(prop) || prop.type !== "Property") continue;
        const key = staticPropertyName(prop.key, Boolean(prop.computed));
        if (key === "table") {
          const found = resolveTargetTable(prop.value);
          if (found) return found;
        }
      }
    }
    return null;
  };

  const isShipmentEntityArg = (raw: unknown): boolean =>
    staticStringValue(raw) === "shipment" ||
    isShipmentTypedIdentifier(unwrapExpression(raw));

  const isObservationSqlTokenExpr = (raw: unknown): boolean => {
    if (isObservationTableExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "ConditionalExpression") {
      return (
        isObservationSqlTokenExpr(expr.consequent) ||
        isObservationSqlTokenExpr(expr.alternate)
      );
    }
    if (expr.type === "LogicalExpression") {
      return (
        isObservationSqlTokenExpr(expr.left) ||
        isObservationSqlTokenExpr(expr.right)
      );
    }
    if (
      expr.type === "Identifier" &&
      typeof expr.name === "string" &&
      observationSqlTokenAliases.has(expr.name)
    ) {
      return true;
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      const obj = unwrapExpression(expr.object);
      if (
        prop !== null &&
        obj?.type === "Identifier" &&
        typeof obj.name === "string" &&
        objectPropertyObservationSqlTokenAliases.get(obj.name)?.has(prop)
      ) {
        return true;
      }
    }
    const text = staticStringValue(expr);
    if (text !== null && isObservationSqlIdentifierText(text)) return true;
    if (expr.type === "CallExpression") {
      const args = Array.isArray(expr.arguments) ? expr.arguments : [];
      return args.some((arg) => isObservationSqlTokenExpr(arg));
    }
    if (expr.type === "TaggedTemplateExpression") {
      return isObservationSqlTokenExpr(expr.quasi);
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
        return isObservationSqlIdentifierText(val?.cooked ?? val?.raw ?? "");
      });
      return (
        hasRawName ||
        expressions.some((subExpr) => isObservationSqlTokenExpr(subExpr))
      );
    }
    return false;
  };

  const isShipmentSqlTokenExpr = (raw: unknown): boolean => {
    if (isShipmentTableExpr(raw)) return true;
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "ConditionalExpression") {
      return (
        isShipmentSqlTokenExpr(expr.consequent) ||
        isShipmentSqlTokenExpr(expr.alternate)
      );
    }
    if (expr.type === "LogicalExpression") {
      return (
        isShipmentSqlTokenExpr(expr.left) || isShipmentSqlTokenExpr(expr.right)
      );
    }
    if (
      expr.type === "Identifier" &&
      typeof expr.name === "string" &&
      shipmentSqlTokenAliases.has(expr.name)
    ) {
      return true;
    }
    if (expr.type === "MemberExpression") {
      const prop = staticPropertyName(expr.property, Boolean(expr.computed));
      const obj = unwrapExpression(expr.object);
      if (
        prop !== null &&
        obj?.type === "Identifier" &&
        typeof obj.name === "string" &&
        objectPropertyShipmentSqlTokenAliases.get(obj.name)?.has(prop)
      ) {
        return true;
      }
    }
    const text = staticStringValue(expr);
    if (text !== null && isShipmentSqlIdentifierText(text)) return true;
    if (expr.type === "CallExpression") {
      const args = Array.isArray(expr.arguments) ? expr.arguments : [];
      return args.some((arg) => isShipmentSqlTokenExpr(arg));
    }
    if (expr.type === "TaggedTemplateExpression") {
      return isShipmentSqlTokenExpr(expr.quasi);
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
        return isShipmentSqlIdentifierText(val?.cooked ?? val?.raw ?? "");
      });
      return (
        hasRawName ||
        expressions.some((subExpr) => isShipmentSqlTokenExpr(subExpr))
      );
    }
    return false;
  };

  const renderSqlIdentifierCall = (expr: AstNode): string | null => {
    const callee = unwrapExpression(expr.callee);
    const args = Array.isArray(expr.arguments) ? expr.arguments : [];
    if (
      callee?.type !== "MemberExpression" ||
      staticPropertyName(callee.property, Boolean(callee.computed)) !==
        "identifier" ||
      args.length !== 1
    ) {
      return null;
    }
    const argExpr = unwrapExpression(args[0]);
    const staticIdent = staticStringValue(argExpr);
    if (staticIdent !== null) return `"${staticIdent}"`;
    if (argExpr?.type === "Identifier" && typeof argExpr.name === "string") {
      const declaring = findDeclaringScope(
        nodeScope.get(argExpr),
        argExpr.name,
      );
      if (
        declaring &&
        !declaring.mutated.has(argExpr.name) &&
        declaring.recordEmojiFieldBindings.has(argExpr.name)
      ) {
        return '"emoji"';
      }
    }
    return "__EXPR__";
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
          const alreadyQuoted =
            rendered.endsWith('"') && nextPart.startsWith('"');
          if (isObservationSqlTokenExpr(sub)) {
            rendered += alreadyQuoted
              ? "ShipmentObservation"
              : '"ShipmentObservation"';
          } else if (isShipmentSqlTokenExpr(sub)) {
            rendered += alreadyQuoted ? "Shipment" : '"Shipment"';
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
      const renderedParts = parts.map((part) => {
        if (isObservationSqlTokenExpr(part)) {
          return {
            token: "ShipmentObservation" as const,
            text: '"ShipmentObservation"',
          };
        }
        if (isShipmentSqlTokenExpr(part)) {
          return { token: "Shipment" as const, text: '"Shipment"' };
        }
        return { token: null, text: renderSqlExpr(part) };
      });
      let rendered = "";
      for (let i = 0; i < renderedParts.length; i += 1) {
        const current = renderedParts[i]!;
        if (current.token) {
          const nextText = renderedParts[i + 1]?.text ?? "";
          const alreadyQuoted =
            rendered.endsWith('"') && nextText.startsWith('"');
          rendered += alreadyQuoted ? current.token : `"${current.token}"`;
        } else {
          rendered += current.text;
        }
      }
      return rendered;
    }
    if (isObservationSqlTokenExpr(expr)) return '"ShipmentObservation"';
    if (isShipmentSqlTokenExpr(expr)) return '"Shipment"';
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      return staticStringValue(expr) ?? "__EXPR__";
    }
    if (expr.type === "CallExpression") {
      const renderedIdent = renderSqlIdentifierCall(expr);
      if (renderedIdent !== null) return renderedIdent;
      const args = Array.isArray(expr.arguments) ? expr.arguments : [];
      if (args.length === 1) return renderSqlExpr(args[0]);
    }
    return "__EXPR__";
  };

  /**
   * Returns `true` ONLY when `raw` resolves (in its lexical scope) to an
   * unmutated object literal that never escapes to any call other than
   * `owningCallNode`, with NO spreads and NO keys in
   * `carrierId | trackingNumber | extraTrackingNumbers | deletedAt`.
   */
  const isStaticallyNonIdentityShipmentPatch = (
    raw: unknown,
    owningCallNode: AstNode | null,
  ): boolean => {
    let expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      const declaring = findDeclaringScope(nodeScope.get(expr), expr.name);
      if (!declaring || declaring.mutated.has(expr.name)) return false;
      if (
        bindingEscapedToOtherCall(
          declaring,
          expr.name,
          owningCallNode,
          objectCallUses,
        )
      ) {
        return false;
      }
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
      if (SHIPMENT_IDENTITY_COLUMNS.has(keyName)) return false;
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
          /(?:\/db\/schema|\/db\/tables\/|\/db\/retained-tables|drizzle-schema|\/schema(?:\.ts)?$|\/shipments(?:\.ts)?$)/u.test(
            importSource,
          )
        ) {
          schemaNamespaceAliases.add(local);
          continue;
        }
        if (spec.type !== "ImportSpecifier") continue;
        const imported = importedSpecifierName(spec);
        if (!imported) continue;
        if (imported === "shipment") shipmentTableAliases.add(local);
        if (imported === "shipmentObservation") {
          observationTableAliases.add(local);
        }
        if (imported === "SHORTCODE_TABLE") tableMapAliases.add(local);
        if (ALL_TRACKED_HELPER_NAMES.has(imported)) {
          helperAliases.set(local, imported);
        }
      }
    }
  };
  collectImportAliases();

  const exprContainsTargetTable = (raw: unknown): boolean => {
    if (resolveTargetTable(raw) !== null) return true;
    const expr = unwrapExpression(raw);
    if (!expr) return false;
    if (expr.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      return expr.properties.some(
        (prop) =>
          isAstNode(prop) &&
          prop.type === "Property" &&
          exprContainsTargetTable(prop.value),
      );
    }
    if (expr.type === "ArrayExpression" && Array.isArray(expr.elements)) {
      return expr.elements.some(
        (el) => isAstNode(el) && exprContainsTargetTable(el),
      );
    }
    return false;
  };

  const propagateObjectLiteralProps = (
    name: string,
    expr: AstNode,
  ): boolean => {
    let updated = false;
    if (expr.type === "ObjectExpression" && Array.isArray(expr.properties)) {
      for (const prop of expr.properties) {
        if (!isAstNode(prop) || prop.type !== "Property") continue;
        const propName = staticPropertyName(prop.key, Boolean(prop.computed));
        if (!propName) continue;
        if (isObservationTableExpr(prop.value)) {
          updated ||= addObjectPropAlias(
            objectPropertyObservationTableAliases,
            name,
            propName,
          );
        } else if (isShipmentTableExpr(prop.value)) {
          updated ||= addObjectPropAlias(
            objectPropertyShipmentTableAliases,
            name,
            propName,
          );
        }
        if (isObservationSqlTokenExpr(prop.value)) {
          updated ||= addObjectPropAlias(
            objectPropertyObservationSqlTokenAliases,
            name,
            propName,
          );
        } else if (isShipmentSqlTokenExpr(prop.value)) {
          updated ||= addObjectPropAlias(
            objectPropertyShipmentSqlTokenAliases,
            name,
            propName,
          );
        }
      }
      return updated;
    }
    if (expr.type === "Identifier" && typeof expr.name === "string") {
      for (const map of [
        objectPropertyShipmentTableAliases,
        objectPropertyObservationTableAliases,
        objectPropertyShipmentSqlTokenAliases,
        objectPropertyObservationSqlTokenAliases,
      ]) {
        for (const propName of map.get(expr.name) ?? []) {
          updated ||= addObjectPropAlias(map, name, propName);
        }
      }
    }
    return updated;
  };

  const propagateIdentifierAlias = (
    declNode: AstNode,
    name: string,
    rhs: unknown,
  ): boolean => {
    let updated = false;
    if (isObservationTableExpr(rhs)) {
      updated ||= addAlias(observationTableAliases, name);
    }
    if (isShipmentTableExpr(rhs)) {
      if (isShipmentTableEntryExpr(rhs)) {
        updated ||= addScopedTableEntryAlias(declNode, name);
      } else {
        updated ||= addAlias(shipmentTableAliases, name);
      }
    }
    if (isSchemaNamespaceExpr(rhs)) {
      updated ||= addAlias(schemaNamespaceAliases, name);
    }
    if (isTableMapExpr(rhs)) updated ||= addAlias(tableMapAliases, name);
    if (isShipmentTableEntryExpr(rhs)) {
      updated ||= addScopedTableEntryAlias(declNode, name);
    }
    const helperKind = resolveHelperKind(rhs);
    if (helperKind && !helperAliases.has(name)) {
      helperAliases.set(name, helperKind);
      updated = true;
    }
    for (const drizzleBinding of resolveDrizzleMethodBindings(rhs)) {
      updated ||= addScopedDrizzleMethodBinding(declNode, name, drizzleBinding);
    }
    if (isObservationSqlTokenExpr(rhs)) {
      updated ||= addAlias(observationSqlTokenAliases, name);
    } else if (isShipmentSqlTokenExpr(rhs)) {
      updated ||= addAlias(shipmentSqlTokenAliases, name);
    }
    const expr = unwrapExpression(rhs);
    if (expr?.type === "ArrayExpression") {
      updated ||= addScopedArrayExprAlias(declNode, name, expr);
    } else if (expr?.type === "Identifier" && typeof expr.name === "string") {
      const rhsScope =
        findDeclaringScope(nodeScope.get(expr), expr.name) ??
        nodeScope.get(expr);
      if (
        rhsScope &&
        (rhsScope.constArrays.has(expr.name) ||
          arrayExprAliases.get(rhsScope)?.has(expr.name))
      ) {
        updated ||= addScopedArrayExprAlias(declNode, name, expr);
      }
    }
    if (
      (expr?.type === "ObjectExpression" || expr?.type === "ArrayExpression") &&
      exprContainsTargetTable(expr)
    ) {
      updated ||= addAlias(tableMapAliases, name);
    }
    if (expr) {
      updated ||= propagateObjectLiteralProps(name, expr);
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
    if (isShipmentTableEntryExpr(init)) {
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
      if (keyName === "shipment" && isTableMapExpr(init)) {
        updated ||= taintScopedTableEntryPattern(declNode, prop.value);
        continue;
      }
      const localName = patternLocalName(
        isAstNode(prop.value) ? prop.value : null,
      );
      if (!keyName || !localName) continue;
      if (
        keyName === "shipmentObservation" ||
        (initObjName !== null &&
          objectPropertyObservationTableAliases.get(initObjName)?.has(keyName))
      ) {
        updated ||= addAlias(observationTableAliases, localName);
      } else if (
        keyName === "shipment" ||
        (initObjName !== null &&
          objectPropertyShipmentTableAliases.get(initObjName)?.has(keyName))
      ) {
        updated ||= addAlias(shipmentTableAliases, localName);
      } else if (keyName === "SHORTCODE_TABLE") {
        updated ||= addAlias(tableMapAliases, localName);
      } else if (ALL_TRACKED_HELPER_NAMES.has(keyName)) {
        if (!helperAliases.has(localName)) {
          helperAliases.set(localName, keyName);
          updated = true;
        }
      } else if (
        keyName === "insert" ||
        keyName === "update" ||
        keyName === "delete"
      ) {
        updated ||= addScopedDrizzleMethodBinding(declNode, localName, {
          method: keyName,
        });
      }
      if (
        initObjName !== null &&
        objectPropertyObservationSqlTokenAliases.get(initObjName)?.has(keyName)
      ) {
        updated ||= addAlias(observationSqlTokenAliases, localName);
      } else if (
        initObjName !== null &&
        objectPropertyShipmentSqlTokenAliases.get(initObjName)?.has(keyName)
      ) {
        updated ||= addAlias(shipmentSqlTokenAliases, localName);
      }
    }
    return updated;
  };

  // Pass 2: propagate aliases to a fixed point.
  const propagateLocalAliases = (): void => {
    let aliasChanged = true;
    while (aliasChanged) {
      aliasChanged = false;
      for (const node of nodes) {
        if (node.type === "VariableDeclarator") {
          const id = isAstNode(node.id) ? node.id : null;
          if (!id || !node.init) continue;
          if (id.type === "Identifier" && typeof id.name === "string") {
            aliasChanged ||= propagateIdentifierAlias(node, id.name, node.init);
          } else if (id.type === "ObjectPattern") {
            aliasChanged ||= propagateObjectPatternAliases(node, id, node.init);
          }
        } else if (node.type === "AssignmentExpression") {
          const left = isAstNode(node.left) ? node.left : null;
          if (left?.type === "Identifier" && typeof left.name === "string") {
            aliasChanged ||= propagateIdentifierAlias(
              left,
              left.name,
              node.right,
            );
          } else if (left?.type === "ObjectPattern") {
            aliasChanged ||= propagateObjectPatternAliases(
              left,
              left,
              node.right,
            );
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
              if (isObservationTableExpr(node.right)) {
                aliasChanged ||= addObjectPropAlias(
                  objectPropertyObservationTableAliases,
                  obj.name,
                  propName,
                );
              } else if (isShipmentTableExpr(node.right)) {
                aliasChanged ||= addObjectPropAlias(
                  objectPropertyShipmentTableAliases,
                  obj.name,
                  propName,
                );
              }
              if (isObservationSqlTokenExpr(node.right)) {
                aliasChanged ||= addObjectPropAlias(
                  objectPropertyObservationSqlTokenAliases,
                  obj.name,
                  propName,
                );
              } else if (isShipmentSqlTokenExpr(node.right)) {
                aliasChanged ||= addObjectPropAlias(
                  objectPropertyShipmentSqlTokenAliases,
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

  const chainedSetCallForUpdate = (
    updateCall: AstNode,
  ): { setArg: unknown; setCall: AstNode } | null => {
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
        return { setArg: setArgs[0], setCall: grand };
      }
    }
    return null;
  };

  // Pass 3: detect direct Drizzle mutations, table helpers, and raw/interpolated/concatenated SQL DML.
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
    return enclosingFunctionNameOf(
      parent ? enclosingFunctionNodeOf(parent) : null,
    );
  };

  const owningNamedFunctionNode = (fnNode: AstNode | null): AstNode | null => {
    if (!fnNode) return null;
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
    return target;
  };

  const functionCallsShipmentInsertGuard = (
    fnNode: AstNode | null,
  ): boolean => {
    const owner = owningNamedFunctionNode(fnNode);
    return (
      astSubtreeCallsVerifiedGuard(
        owner,
        nodeScope,
        guardBindings.insertPrepares,
        guardBindings.guardObjects,
        SHIPMENT_INSERT_PREPARE_EXPORTS,
      ) &&
      astSubtreeCallsVerifiedGuard(
        owner,
        nodeScope,
        guardBindings.rowFinalizes,
        guardBindings.guardObjects,
        SHIPMENT_ROW_FINALIZE_EXPORTS,
      )
    );
  };

  const functionCallsShipmentRowGuard = (fnNode: AstNode | null): boolean => {
    const owner = owningNamedFunctionNode(fnNode);
    return (
      astSubtreeCallsVerifiedGuard(
        owner,
        nodeScope,
        guardBindings.rowPrepares,
        guardBindings.guardObjects,
        SHIPMENT_ROW_PREPARE_EXPORTS,
      ) &&
      astSubtreeCallsVerifiedGuard(
        owner,
        nodeScope,
        guardBindings.rowFinalizes,
        guardBindings.guardObjects,
        SHIPMENT_ROW_FINALIZE_EXPORTS,
      )
    );
  };

  const pushViolation = (
    node: AstNode,
    kind: BoundaryViolation["kind"],
    target: BoundaryViolation["target"],
    excerpt: string,
    rawSqlTouchesIdentityColumn = false,
    rawSqlSetClause: string | null = null,
  ): void => {
    const fnNode = enclosingFunctionNodeOf(node);
    violations.push({
      file: relPath,
      line: lineNumberAt(source, node.start ?? 0),
      kind,
      target,
      enclosingFunction: enclosingFunctionNameOf(fnNode),
      callsShipmentInsertGuard: functionCallsShipmentInsertGuard(fnNode),
      callsShipmentRowGuard: functionCallsShipmentRowGuard(fnNode),
      rawSqlTouchesIdentityColumn,
      rawSqlSetClause,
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
    const matchedTarget =
      args.map((arg) => containsTargetTableArg(arg)).find(Boolean) ?? null;

    if (INSERT_HELPER_NAMES.has(helperKind) && matchedTarget) {
      pushViolation(
        node,
        "table_helper_mutation",
        matchedTarget,
        excerptFor(node),
      );
      return;
    }
    if (
      SHORTCODE_INSERT_HELPER_NAMES.has(helperKind) &&
      args.length >= 2 &&
      isShipmentEntityArg(args[1])
    ) {
      pushViolation(
        node,
        "table_helper_mutation",
        "shipment",
        excerptFor(node),
      );
      return;
    }
    if (SINGLE_UPDATE_HELPER_NAMES.has(helperKind) && args.length >= 2) {
      const target = containsTargetTableArg(args[1]);
      if (
        target === "shipmentObservation" ||
        (target === "shipment" &&
          (args[2] === undefined ||
            !isStaticallyNonIdentityShipmentPatch(args[2], node)))
      ) {
        pushViolation(node, "table_helper_mutation", target, excerptFor(node));
        return;
      }
    }
    if (OPAQUE_TABLE_MUTATING_HELPER_NAMES.has(helperKind) && matchedTarget) {
      pushViolation(
        node,
        "table_helper_mutation",
        matchedTarget,
        excerptFor(node),
      );
      return;
    }
    if (ENTITY_PATCH_HELPER_NAMES.has(helperKind) && args.length >= 3) {
      const target = containsTargetTableArg(args[2]);
      if (
        target === "shipmentObservation" ||
        (target === "shipment" &&
          (args[4] === undefined ||
            !isStaticallyNonIdentityShipmentPatch(args[4], node)))
      ) {
        pushViolation(node, "table_helper_mutation", target, excerptFor(node));
        return;
      }
    }
    if (REPOINT_HELPER_NAMES.has(helperKind) && args.length >= 3) {
      const edgeKey = staticStringValue(args[2]);
      if (
        edgeKey === "Shipment.carrierId" ||
        edgeKey?.startsWith("ShipmentObservation.")
      ) {
        pushViolation(
          node,
          "table_helper_mutation",
          edgeKey.startsWith("ShipmentObservation.")
            ? "shipmentObservation"
            : "shipment",
          excerptFor(node),
        );
      }
    }
  };

  const inspectDrizzleMutationCall = (
    node: AstNode,
    method: "insert" | "update" | "delete",
    tableArg: unknown,
  ): void => {
    const target = resolveTargetTable(tableArg);
    if (!target) return;
    const argExcerpt = isAstNode(tableArg) ? excerptFor(tableArg) : "";
    if (method === "insert" || method === "delete") {
      pushViolation(
        node,
        "drizzle_mutation",
        target,
        `.${method}(${argExcerpt})`,
      );
      return;
    }
    if (target === "shipmentObservation") {
      pushViolation(node, "drizzle_mutation", target, `.update(${argExcerpt})`);
      return;
    }
    const chainedSet = chainedSetCallForUpdate(node);
    if (
      !chainedSet ||
      chainedSet.setArg === undefined ||
      !isStaticallyNonIdentityShipmentPatch(
        chainedSet.setArg,
        chainedSet.setCall,
      )
    ) {
      pushViolation(node, "drizzle_mutation", target, `.update(${argExcerpt})`);
    }
  };

  const inspectCallExpression = (node: AstNode): void => {
    const callee = unwrapExpression(node.callee);
    const args = Array.isArray(node.arguments) ? node.arguments : [];
    const directBindings = resolveDrizzleMethodBindings(callee);
    if (directBindings.length > 0) {
      for (const directBinding of directBindings) {
        const tableArg =
          directBinding.boundTableArg !== undefined
            ? directBinding.boundTableArg
            : args[0];
        if (tableArg !== undefined) {
          inspectDrizzleMutationCall(node, directBinding.method, tableArg);
        }
      }
    } else if (callee?.type === "MemberExpression") {
      const invokeProp = staticPropertyName(
        callee.property,
        Boolean(callee.computed),
      );
      const receiverBindings = resolveDrizzleMethodBindings(callee.object);
      if (receiverBindings.length > 0 && invokeProp === "call") {
        for (const receiverBinding of receiverBindings) {
          const tableArg =
            receiverBinding.boundTableArg !== undefined
              ? receiverBinding.boundTableArg
              : args[1];
          if (tableArg !== undefined) {
            inspectDrizzleMutationCall(node, receiverBinding.method, tableArg);
          }
        }
      } else if (receiverBindings.length > 0 && invokeProp === "apply") {
        for (const receiverBinding of receiverBindings) {
          const tableArgs =
            receiverBinding.boundTableArg !== undefined
              ? [receiverBinding.boundTableArg]
              : args.length >= 2
                ? resolveApplyFirstArgs(args[1])
                : [];
          for (const tableArg of tableArgs) {
            if (tableArg !== undefined) {
              inspectDrizzleMutationCall(
                node,
                receiverBinding.method,
                tableArg,
              );
            }
          }
        }
      }
    }
    inspectTableHelperCall(node, callee, args);
  };

  const recordSqlMatch = (node: AstNode, rendered: string): void => {
    const cleaned = stripSqlComments(rendered);
    const obsMatch = RAW_SQL_OBSERVATION_MUTATION_RE.exec(cleaned);
    if (obsMatch) {
      pushViolation(
        node,
        "raw_sql_mutation",
        "shipmentObservation",
        obsMatch[0].replaceAll(/\s+/gu, " ").trim(),
        true,
        null,
      );
    }
    const shipMatch = RAW_SQL_SHIPMENT_MUTATION_RE.exec(cleaned);
    if (shipMatch) {
      const isUpdate = /^UPDATE\b/iu.test(shipMatch[0]);
      const tailAfterSet = isUpdate
        ? cleaned.slice(shipMatch.index + shipMatch[0].length)
        : "";
      const setClause = isUpdate
        ? (tailAfterSet.split(/\b(?:FROM|WHERE|RETURNING)\b/iu)[0] ?? "")
        : null;
      const touchesIdentity =
        !isUpdate ||
        setClause === null ||
        RAW_SQL_SHIPMENT_IDENTITY_COL_RE.test(setClause);
      pushViolation(
        node,
        "raw_sql_mutation",
        "shipment",
        shipMatch[0].replaceAll(/\s+/gu, " ").trim(),
        touchesIdentity,
        setClause,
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

describe('Shipment ("Shipment" / "ShipmentObservation") identity write boundary', () => {
  it('forbids direct "Shipment" inserts/deletes/identity-column updates, ALL "ShipmentObservation" DML, and legacy shipment_* SQL calls across apps/, packages/, and tools/', () => {
    // Guarantee `entity-emoji.ts` cannot target any Shipment identity column via `recordEmojiField`.
    const shipmentEmojiField = entityKernelFacts.shipment.recordEmojiField;
    expect(shipmentEmojiField === null || shipmentEmojiField === "emoji").toBe(
      true,
    );
    expect(
      shipmentEmojiField !== null &&
        SHIPMENT_IDENTITY_COLUMNS.has(shipmentEmojiField),
    ).toBe(false);

    const files = globSync("{src,tooling}/**/*.{ts,tsx}", { cwd: WEB_ROOT })
      .map((file) => file.replaceAll("\\", "/"))
      .filter(
        (file) =>
          !/\.(?:test|spec|fixtures|live-eval)\.tsx?$/u.test(file) &&
          !file.endsWith(".d.ts") &&
          !file.startsWith("src/server/testing/") &&
          !file.startsWith("tooling/test/") &&
          !file.startsWith("tooling/db-ddl/"),
      )
      .sort();

    expect(files).toContain(OWNING_SHIPMENT_IDENTITY_WRITER);
    expect(files).toContain("tooling/scenarios/performance.ts");
    for (const site of AUDITED_GENERIC_CALL_SITES) {
      expect(files).toContain(site.file);
    }

    // Verify each required delegated generic write helper individually invokes
    // lexically-verified shipment identity prepare + finalize guard bindings.
    for (const spec of DELEGATED_SHIPMENT_GUARD_FUNCTIONS) {
      expect(
        functionHasVerifiedShipmentGuardCalls(
          spec.file,
          readFileSync(join(WEB_ROOT, spec.file), "utf8"),
          spec,
        ),
        `Expected lexically-verified AST shipment identity guard calls in ${spec.file}#${spec.functionName}`,
      ).toBe(true);
    }

    const violations: BoundaryViolation[] = [];
    for (const relPath of files) {
      const source = readFileSync(join(WEB_ROOT, relPath), "utf8");
      violations.push(...auditShipmentIdentityFile(relPath, source));
    }

    // Verify zero runtime calls to legacy shipment_* SQL functions across
    // apps/, packages/, and tools/ (excluding migrations & shipment-identity-ddl.ts).
    const repoSqlScanFiles = globSync(
      "{apps,packages,tools}/**/*.{ts,tsx,mts,cts,js,mjs,cjs,sql}",
      {
        cwd: REPO_ROOT,
        exclude: [
          "**/node_modules/**",
          "**/.next/**",
          "**/dist/**",
          "**/build/**",
          "**/.build/**",
          "**/coverage/**",
          "**/target/**",
          "apps/web/drizzle/**",
        ],
      },
    )
      .map((file) => file.replaceAll("\\", "/"))
      .filter(
        (file) =>
          file !== "apps/web/tooling/db-ddl/shipment-identity-ddl.ts" &&
          !/\.(?:test|spec|fixtures|live-eval)\.[cm]?[jt]sx?$/u.test(file) &&
          !file.endsWith(".d.ts") &&
          !file.startsWith("apps/web/src/server/testing/") &&
          !file.startsWith("apps/web/tooling/test/"),
      )
      .sort();
    expect(repoSqlScanFiles.length).toBeGreaterThan(files.length);

    const legacySqlFunctionCalls: string[] = [];
    for (const relPath of repoSqlScanFiles) {
      const source = readFileSync(join(REPO_ROOT, relPath), "utf8");
      if (!LEGACY_SHIPMENT_SQL_FUNCTION_RE.test(source)) continue;
      if (relPath.endsWith(".sql")) {
        const cleaned = stripSqlComments(source);
        if (LEGACY_SHIPMENT_SQL_FUNCTION_RE.test(cleaned)) {
          legacySqlFunctionCalls.push(`${relPath}:1`);
        }
        continue;
      }
      const { program } = parseSync(relPath, source);
      const { nodes } = buildScopeTree(program);
      for (const node of nodes) {
        if (node.type === "TemplateElement") {
          const val = node.value as
            | { cooked?: string; raw?: string }
            | undefined;
          const text = val?.cooked ?? val?.raw ?? "";
          if (LEGACY_SHIPMENT_SQL_FUNCTION_RE.test(stripSqlComments(text))) {
            legacySqlFunctionCalls.push(
              `${relPath}:${lineNumberAt(source, node.start ?? 0)}`,
            );
          }
        } else if (node.type === "Literal" && typeof node.value === "string") {
          if (
            LEGACY_SHIPMENT_SQL_FUNCTION_RE.test(stripSqlComments(node.value))
          ) {
            legacySqlFunctionCalls.push(
              `${relPath}:${lineNumberAt(source, node.start ?? 0)}`,
            );
          }
        }
      }
    }

    expect(
      violations.map(
        (v) =>
          `${v.file}:${v.line} (${v.enclosingFunction}) [${v.kind}/${v.target}] ${v.excerpt}`,
      ),
    ).toEqual([]);
    expect(legacySqlFunctionCalls).toEqual([]);
  }, 15_000);

  it("rejects commented-out, removed, or shadowed guards at pinned generic and audited call sites", () => {
    const shortcodeFile =
      "src/server/generic/shortcode/repo/shortcode-utils.ts";
    const guardedShortcodeSource = `
      import { loadShipmentIdentityGuard } from "~/server/entity-kernel/plugins";
      import { insertPayloadsWithIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
      import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
      export async function insertManyWithShortcode(db, entity, rows) {
        const table = SHORTCODE_TABLE[entity];
        return repositorySavepoint(db, async (tx) => {
          const shipmentGuard = entity === "shipment" ? await loadShipmentIdentityGuard() : null;
          if (shipmentGuard) await shipmentGuard.prepareShipmentInsertGuard(tx, rows);
          const inserted = await insertPayloadsWithIdentities(tx, table, entity, rows);
          if (shipmentGuard) await shipmentGuard.finalizeShipmentRowsWriteGuard(tx, { changedIds: [], syncTrackingKeys: true, validate: true });
          return inserted;
        });
      }
    `;
    expect(
      auditShipmentIdentityFile(shortcodeFile, guardedShortcodeSource),
    ).toEqual([]);

    // Commenting out finalizeShipmentRowsWriteGuard must FAIL.
    const missingFinalize = guardedShortcodeSource.replace(
      "if (shipmentGuard) await shipmentGuard.finalizeShipmentRowsWriteGuard(tx, { changedIds: [], syncTrackingKeys: true, validate: true });",
      "// removed finalize",
    );
    expect(auditShipmentIdentityFile(shortcodeFile, missingFinalize)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: shortcodeFile,
          enclosingFunction: "insertManyWithShortcode",
          excerpt: expect.stringContaining(
            "missing verified AST prepareShipmentInsertGuard + finalizeShipmentRowsWriteGuard",
          ),
        }),
      ]),
    );

    // Shadowing loadShipmentIdentityGuard / local stub inside one function while sibling uses genuine binding must FAIL.
    const siblingPlusShadowStub = `
      import { loadShipmentIdentityGuard } from "~/server/entity-kernel/plugins";
      import { insertPayloadsWithIdentities } from "~/server/entity-kernel/repo/entity-identity-writer";
      import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
      export async function insertManyWithShortcode(db, entity, rows) {
        const table = SHORTCODE_TABLE[entity];
        const prepareShipmentInsertGuard = async () => {};
        const finalizeShipmentRowsWriteGuard = async () => {};
        await prepareShipmentInsertGuard(db, rows);
        const inserted = await insertPayloadsWithIdentities(db, table, entity, rows);
        await finalizeShipmentRowsWriteGuard(db, inserted);
        return inserted;
      }
      export class EntityInsertLayer {
        async insert(entity, rows) {
          const table = SHORTCODE_TABLE[entity];
          const shipmentGuard = await loadShipmentIdentityGuard();
          await shipmentGuard.prepareShipmentInsertGuard(this.tx, rows);
          const stored = await tx.insert(table).values(rows).returning();
          await shipmentGuard.finalizeShipmentRowsWriteGuard(this.tx, { changedIds: [], syncTrackingKeys: true, validate: true });
          return stored;
        }
      }
    `;
    expect(
      auditShipmentIdentityFile(shortcodeFile, siblingPlusShadowStub),
    ).toEqual([
      expect.objectContaining({
        file: shortcodeFile,
        enclosingFunction: "insertManyWithShortcode",
        excerpt: expect.stringContaining(
          "missing verified AST prepareShipmentInsertGuard + finalizeShipmentRowsWriteGuard",
        ),
      }),
    ]);

    // Audited non-identity raw SQL site (shipment-vendor.ts) MUST fail if someone adds an identity column to SET.
    const vendorFile = "src/domains/shipment/server/repo/shipment-vendor.ts";
    const safeVendorSql = `
      export async function refreshShipmentSellers(tx) {
        await tx.execute(sql\`UPDATE "Shipment" target SET "resolvedSellerVendorId" = c.seller_id FROM computed c WHERE target.id = c.id\`);
      }
    `;
    expect(auditShipmentIdentityFile(vendorFile, safeVendorSql)).toEqual([]);

    const unsafeVendorSql = `
      export async function refreshShipmentSellers(tx) {
        await tx.execute(sql\`UPDATE "Shipment" target SET "resolvedSellerVendorId" = c.seller_id, "carrierId" = c.carrier_id FROM computed c WHERE target.id = c.id\`);
      }
    `;
    expect(auditShipmentIdentityFile(vendorFile, unsafeVendorSql)).toEqual([
      expect.objectContaining({
        file: vendorFile,
        enclosingFunction: "refreshShipmentSellers",
        excerpt: expect.stringContaining(
          "audited non-identity raw SQL site mutated disallowed column(s)",
        ),
      }),
    ]);

    // PostgreSQL tuple-assignment SET on shipment-vendor.ts MUST also fail.
    const tupleVendorSql = `
      export async function refreshShipmentSellers(tx) {
        await tx.execute(sql\`UPDATE "Shipment" target SET ("trackingNumber", "deletedAt") = (NULL, NULL) FROM computed c WHERE target.id = c.id\`);
      }
    `;
    expect(auditShipmentIdentityFile(vendorFile, tupleVendorSql)).toEqual([
      expect.objectContaining({
        file: vendorFile,
        enclosingFunction: "refreshShipmentSellers",
        excerpt: expect.stringContaining(
          "audited non-identity raw SQL site mutated disallowed column(s)",
        ),
      }),
    ]);

    // Audited entity-emoji.ts site allows ONLY `SET ${sql.identifier(field)} = ${value}` (from `entityKernelFacts[...].recordEmojiField`).
    const emojiFile = "src/server/entity-kernel/repo/entity-emoji.ts";
    const safeEmojiSql = `
      export async function writeRecordEmoji(db, actor, entity, id, value) {
        const field = entityKernelFacts[entity].recordEmojiField;
        const table = SHORTCODE_TABLE[entity];
        await db.execute(sql\`UPDATE \${table} SET \${sql.identifier(field)} = \${value} WHERE \${table.id} = \${id}\`);
      }
    `;
    expect(auditShipmentIdentityFile(emojiFile, safeEmojiSql)).toEqual([]);

    for (const unsafeEmojiSql of [
      `export async function writeRecordEmoji(db, actor, entity, id, value) {
        const table = SHORTCODE_TABLE[entity];
        await db.execute(sql\`UPDATE \${table} SET "trackingNumber" = \${value} WHERE \${table.id} = \${id}\`);
      }`,
      `export async function writeRecordEmoji(db, actor, entity, id, value) {
        const table = SHORTCODE_TABLE[entity];
        await db.execute(sql\`UPDATE \${table} SET \${sql.identifier("trackingNumber")} = \${value} WHERE \${table.id} = \${id}\`);
      }`,
      `export async function writeRecordEmoji(db, actor, entity, id, value) {
        let field = entityKernelFacts[entity].recordEmojiField;
        field = "trackingNumber";
        const table = SHORTCODE_TABLE[entity];
        await db.execute(sql\`UPDATE \${table} SET \${sql.identifier(field)} = \${value} WHERE \${table.id} = \${id}\`);
      }`,
    ]) {
      expect(auditShipmentIdentityFile(emojiFile, unsafeEmojiSql)).toEqual([
        expect.objectContaining({
          file: emojiFile,
          enclosingFunction: "writeRecordEmoji",
          excerpt: expect.stringContaining(
            "audited non-identity raw SQL site mutated disallowed column(s)",
          ),
        }),
      ]);
    }

    // Delegated per-function guard verification catches removing prepare OR finalize in removeRows / finalizeMerge.
    expect(
      functionHasVerifiedShipmentGuardCalls(
        "src/server/generic/merge/repo/core.ts",
        `import { loadShipmentIdentityGuard } from "~/server/entity-kernel/plugins";
         export const finalizeMerge = async (tx) => {
           const shipmentGuard = await loadShipmentIdentityGuard();
           // await shipmentGuard.prepareShipmentRowsWriteGuard(tx, {});
           await shipmentGuard.finalizeShipmentRowsWriteGuard(tx, { changedIds: [], syncTrackingKeys: true, validate: true });
         };`,
        {
          file: "src/server/generic/merge/repo/core.ts",
          functionName: "finalizeMerge",
          requireShipmentRowGuard: true,
        },
      ),
    ).toBe(false);

    expect(
      functionHasVerifiedShipmentGuardCalls(
        "src/server/generic/removal/repo/entity.ts",
        `import { loadShipmentIdentityGuard } from "~/server/entity-kernel/plugins";
         const removeRows = async (tx) => {
           const shipmentGuard = await loadShipmentIdentityGuard();
           await shipmentGuard.prepareShipmentRowsWriteGuard(tx, {});
           await shipmentGuard.finalizeShipmentRowsWriteGuard(tx, { changedIds: [], syncTrackingKeys: true, validate: true });
           // missing observation guard!
         };`,
        {
          file: "src/server/generic/removal/repo/entity.ts",
          functionName: "removeRows",
          requireShipmentRowGuard: true,
          requireObservationRowGuard: true,
        },
      ),
    ).toBe(false);
  });

  it("catches direct, aliased, cross-scope, mutated-patch, computed-schema, concatenated-SQL, and nested-comment bypasses on Shipment and ShipmentObservation", () => {
    const bypassSamples = [
      // Direct Shipment inserts, deletes, and identity-column updates
      `await tx.insert(shipment).values({ shortcode: "SHIP-1", name: "Pkg", trackingNumber: "1Z999" });`,
      `await tx.delete(shipment).where(eq(shipment.id, id));`,
      `await tx.update(shipment).set({ carrierId: nextCarrierId }).where(eq(shipment.id, id));`,
      `await tx.update(shipment).set({ trackingNumber: "1Z999" }).where(eq(shipment.id, id));`,
      `await tx.update(shipment).set({ extraTrackingNumbers: [] }).where(eq(shipment.id, id));`,
      `await tx.update(shipment).set({ deletedAt: null }).where(eq(shipment.id, id));`,
      `await tx.update(shipment).set({ deletedAt: new Date() }).where(eq(shipment.id, id));`,
      // Dynamic / spread / unchained Shipment updates (fail closed)
      `await tx.update(shipment).set({ ...dynamicPatch }).where(eq(shipment.id, id));`,
      `const patch = { trackingNumber: "1Z1" };\nawait tx.update(shipment).set(patch);`,
      `const key = "carrierId";\nawait tx.update(shipment).set({ [key]: id });`,
      `const q = tx.update(shipment);\nawait q.set({ deletedAt: null });`,
      // Cross-scope shadowing bypasses
      `function a() { const patch = { notes: "ok" }; return patch; }\nfunction b() { const patch = { trackingNumber: "1Z1" }; return tx.update(shipment).set(patch); }`,
      `const patch = { notes: "ok" };\nfunction b(patch: Record<string, unknown>) { return tx.update(shipment).set(patch); }`,
      `function a() { const key = "notes"; return key; }\nfunction b() { const key = "carrierId"; return tx.update(shipment).set({ [key]: id }); }`,
      // Mutated patch, aliased patch mutation chains, and external/local helper mutation
      `const patch: Record<string, unknown> = { notes: "ok" };\npatch.trackingNumber = "1Z1";\nawait tx.update(shipment).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\nObject.assign(patch, { deletedAt: null });\nawait tx.update(shipment).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\nReflect.set(patch, "carrierId", id);\nawait tx.update(shipment).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\nconst alias = patch;\nalias.extraTrackingNumbers = [];\nawait tx.update(shipment).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\nconst wrap = { inner: patch };\nwrap.inner.deletedAt = null;\nawait tx.update(shipment).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\nmutatePatch(patch);\nawait tx.update(shipment).set(patch);`,
      `const patch: Record<string, unknown> = { notes: "ok" };\nmutatePatch({ box: patch });\nawait tx.update(shipment).set(patch);`,
      // Aliased imports, conditional table aliases, and computed namespace / SHORTCODE_TABLE lookups
      `import { shipment as sh } from "~/server/db/schema";\nawait tx.insert(sh).values({ shortcode: "SHIP-1", name: "Pkg" });`,
      `const sh = shipment;\nawait tx.update(sh).set({ trackingNumber: "1Z2" });`,
      `const { shipment: sh } = schema;\nawait tx.update(sh).set({ carrierId });`,
      `const target = cond ? shipment : vendor;\nawait tx.update(target).set({ trackingNumber: "1Z2" });`,
      `await tx.update(cond ? shipment : vendor).set({ deletedAt: null });`,
      `await tx.insert(cond ? shipmentObservation : vendor).values({});`,
      `const key = "shipment" as const;\nawait tx.update(schema[key]).set({ deletedAt: null });`,
      `function writeAny(k: string) { return tx.update(schema[k]).set({ notes: "x" }); }`,
      `import * as dbTables from "~/server/db/schema";\nexport function writeNs(k: string) { return tx.update(dbTables[k]).set({ notes: "x" }); }`,
      `import * as dbTables from "~/server/db/schema";\nexport function insertNs(k: string) { return tx.insert(dbTables[k]).values({}); }`,
      `function writeSc(entity: "shipment" | "vendor") { return tx.insert(SHORTCODE_TABLE[entity]).values({}); }`,
      // Bound / partially-bound / detached / .call / .apply Drizzle methods (including cross-scope shadowing & aliased spreads)
      `const upd = tx.update.bind(tx);\nawait upd(shipment).set({ trackingNumber: "1Z9" });`,
      `const upd = tx.update.bind(tx, shipment);\nawait upd().set({ trackingNumber: "X" });`,
      `function one() { const upd = tx.update.bind(tx, vendor); return upd().set({ name: "ok" }); }\nfunction two() { const upd = tx.update.bind(tx); return upd(shipment).set({ trackingNumber: "X" }); }`,
      `let upd = tx.update.bind(tx, vendor);\nupd = tx.update.bind(tx);\nawait upd(shipment).set({ trackingNumber: "X" });`,
      `const ins = tx.insert.bind(tx);\nawait ins(shipment).values({ shortcode: "SHIP-1", name: "Pkg" });`,
      `const del = tx.delete.bind(tx);\nawait del(shipmentObservation).where(eq(shipmentObservation.id, id));`,
      `const del = tx.delete.bind(tx, shipmentObservation);\nawait del();`,
      `const { update: upd } = tx;\nawait upd(shipment).set({ deletedAt: null });`,
      `await tx.update.call(tx, shipment).set({ carrierId: nextCarrierId });`,
      `await tx.update.apply(tx, [shipment]).set({ deletedAt: null });`,
      `const args = [shipment];\nawait tx.update.apply(tx, args).set({ trackingNumber: "X" });`,
      `function one() { const args = [vendor]; return tx.update.apply(tx, args).set({ name: "ok" }); }\nfunction two() { const args = [shipment]; return tx.update.apply(tx, args).set({ trackingNumber: "X" }); }`,
      `function one() { const inner = [vendor]; const args = [...inner]; return tx.update.apply(tx, args).set({ name: "ok" }); }\nfunction two() { const inner = [shipment]; const args = [...inner]; return tx.update.apply(tx, args).set({ trackingNumber: "X" }); }`,
      // ALL ShipmentObservation DML (insert, update, delete, aliased)
      `await tx.insert(shipmentObservation).values({ shipmentId, sourceCaptureId, sourceKey: "k", sourcePackageId, occurrenceKey: "o", fingerprint: "f", event: {}, firstSeenAt: new Date(), lastSeenAt: new Date() });`,
      `await tx.update(shipmentObservation).set({ event: {} }).where(eq(shipmentObservation.id, id));`,
      `await tx.update(shipmentObservation).set({ shipmentId: nextId }).where(eq(shipmentObservation.id, id));`,
      `await tx.update(shipmentObservation).set({ supersededById: nextId }).where(eq(shipmentObservation.id, id));`,
      `await tx.update(shipmentObservation).set({ sourceCaptureId: nextId }).where(eq(shipmentObservation.id, id));`,
      `await tx.update(shipmentObservation).set({ lastSeenAt: new Date() }).where(eq(shipmentObservation.id, id));`,
      `await tx.delete(shipmentObservation).where(eq(shipmentObservation.id, id));`,
      `import { shipmentObservation as obs } from "~/server/db/schema";\nawait tx.update(obs).set({ shipmentId: nextId });`,
      // Table-helper bypasses
      `await insertPayloadWithIdentity(tx, shipment, "shipment", values);`,
      `await insertWithShortcode(tx, "shipment", values);`,
      `await updateAndReturn(tx, shipment, { trackingNumber: "1Z1" }, eq(shipment.id, id));`,
      `await repointEdge(tx, "vendor", "Shipment.carrierId", { from: [a], to: b, liveOnly: true });`,
      // Raw, interpolated, concatenated, schema-qualified, MERGE INTO, and nested-comment SQL bypasses
      `await tx.execute(sql\`INSERT INTO "Shipment" (id, shortcode, name) VALUES (gen_random_uuid(), 'SHIP-1', 'x')\`);`,
      `await tx.execute(sql\`UPDATE "Shipment" SET "trackingNumber" = '1Z1' WHERE id = $1\`);`,
      `await tx.execute(sql\`UPDATE "Shipment" SET ("trackingNumber", "deletedAt") = (NULL, NULL) WHERE id = $1\`);`,
      `await tx.execute(sql\`DELETE FROM "Shipment" WHERE id = $1\`);`,
      `await tx.execute(sql\`MERGE INTO "Shipment" s USING (SELECT 1) src ON false WHEN NOT MATCHED THEN INSERT (id) VALUES (gen_random_uuid())\`);`,
      `await tx.execute(sql\`MERGE INTO /* nested /* comment */ */ public."ShipmentObservation" o USING (SELECT 1) src ON false WHEN MATCHED THEN DELETE\`);`,
      `await tx.execute(sql\`INSERT INTO "ShipmentObservation" ("shipmentId") VALUES ($1)\`);`,
      `await tx.execute(sql\`UPDATE "ShipmentObservation" SET "shipmentId" = $1\`);`,
      `await tx.execute(sql\`DELETE FROM "ShipmentObservation" WHERE id = $1\`);`,
      `await tx.execute(sql.raw("UPDATE " + '"Shipment"' + " SET " + '"carrierId"' + " = NULL"));`,
      `await tx.execute(sql.raw("UPDATE /* outer /* nested */ still comment */ public.\\"Shipment\\" AS s SET \\"deletedAt\\" = NULL"));`,
      `await tx.execute(sql.raw("DELETE -- line comment\\n FROM /* a /* b */ c */ \\"ShipmentObservation\\" WHERE id = $1"));`,
      `const tbl = '"Shipment"';\nawait tx.execute(sql.raw("UPDATE " + tbl + " SET \\"trackingNumber\\" = 'X'"));`,
    ];

    for (const sample of bypassSamples) {
      const violations = findDirectShipmentIdentityMutationViolations(
        "src/domains/shipment/server/repo/fake-bypass.ts",
        sample,
      );
      expect(
        violations.length,
        `Expected bypass sample to be rejected:\n${sample}`,
      ).toBeGreaterThan(0);
    }

    // Positive (allowed) cases: pure non-identity Shipment updates and SELECT reads.
    const allowedSamples = [
      `await tx.update(shipment).set({ notes: "hello", updatedAt: new Date() }).where(eq(shipment.id, id));`,
      `const patch = { resolvedSellerVendorId: sellerId, purpose: "incoming" as const };\nawait tx.update(shipment).set(patch).where(eq(shipment.id, id));`,
      `await tx.select().from(shipment).where(eq(shipment.id, id));`,
      `await tx.select().from(shipmentObservation).where(eq(shipmentObservation.shipmentId, id));`,
      `await tx.execute(sql\`SELECT id FROM "Shipment" WHERE "deletedAt" IS NULL\`);`,
    ];

    for (const sample of allowedSamples) {
      const violations = findDirectShipmentIdentityMutationViolations(
        "src/domains/shipment/server/repo/fake-allowed.ts",
        sample,
      );
      expect(violations, `Expected allowed sample to pass:\n${sample}`).toEqual(
        [],
      );
    }
  });

  it("emits PG-compatible errors matching legacy trigger shapes for evidence.ts and db-errors.ts", () => {
    const lockErr = createShipmentLockSetIncompleteError(["A-KEY", "Z-KEY"]);
    const lockPg = findPgError(lockErr);
    expect(lockPg).toMatchObject({
      code: "P0001",
      constraint: SHIPMENT_LOCK_SET_INCOMPLETE_CONSTRAINT,
      detail: "A-KEY\nZ-KEY",
    });

    const periodErr = createShipmentTrackingPeriodCheckError();
    expect(findPgError(periodErr)).toMatchObject({
      code: "23514",
      constraint: SHIPMENT_TRACKING_PERIOD_CHECK_CONSTRAINT,
    });
    expect(isIntegrityViolation(periodErr)).toBe(true);
    expect(translateDatabaseError(periodErr)).toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining("within 60 days"),
    });

    const uniqueErr = createShipmentTrackingPeriodUniqueError("SHIP-TEST01");
    expect(findPgError(uniqueErr)).toMatchObject({
      code: "23505",
      constraint: SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT,
    });
    expect(
      isUniqueViolation(uniqueErr, SHIPMENT_TRACKING_PERIOD_UNIQUE_CONSTRAINT),
    ).toBe(true);
    expect(isIntegrityViolation(uniqueErr)).toBe(true);
    expect(translateDatabaseError(uniqueErr)).toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining("SHIP-TEST01"),
    });

    expect(shipmentPatchTouchesIdentity({ notes: "only notes" })).toBe(false);
    expect(shipmentPatchTouchesIdentity({ resolvedSellerVendorId: null })).toBe(
      false,
    );
    expect(shipmentPatchTouchesIdentity({ carrierId: "v1" })).toBe(true);
    expect(shipmentPatchTouchesIdentity({ trackingNumber: "1Z1" })).toBe(true);
    expect(shipmentPatchTouchesIdentity({ extraTrackingNumbers: [] })).toBe(
      true,
    );
    expect(shipmentPatchTouchesIdentity({ deletedAt: null })).toBe(true);
    expect(shipmentPatchTouchesTrackingKeys({ carrierId: "v1" })).toBe(false);
    expect(shipmentPatchTouchesTrackingKeys({ deletedAt: new Date() })).toBe(
      true,
    );

    expect(
      shipmentObservationPatchTouchesIdentity({
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
      }),
    ).toBe(false);
    expect(shipmentObservationPatchTouchesIdentity({ event: {} })).toBe(true);
    expect(shipmentObservationPatchTouchesIdentity({ shipmentId: "s1" })).toBe(
      true,
    );
    expect(
      shipmentObservationPatchTouchesIdentity({ supersededById: "o2" }),
    ).toBe(true);
    expect(
      shipmentObservationPatchTouchesIdentity({ sourceCaptureId: "c1" }),
    ).toBe(true);
  });
});
