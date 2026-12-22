import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Parsing and scope helpers for the `*-write-boundary` tests, which prove that
 * only one module writes a guarded table. Each test keeps its own rule; what a
 * node, a binding or a helper name means is decided here once.
 */

export const WEB_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

export const readWebFile = (path: string) =>
  readFileSync(join(WEB_ROOT, path), "utf8");

/**
 * Runtime sources under `src/` and `tooling/`. Test harness helpers and DDL
 * definitions are outside the runtime write boundary.
 */
export const runtimeWebFiles = () =>
  globSync("{src,tooling}/**/*.{ts,tsx}", { cwd: WEB_ROOT })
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

export type AstNode = Record<string, unknown> & {
  type?: string;
  start?: number;
  end?: number;
};

export function lineNumberAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

export function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AstNode).type === "string"
  );
}

export function walkAst(
  root: unknown,
  visit: (node: AstNode, parent: AstNode | null) => void,
): void {
  const stack: Array<{ value: unknown; parent: AstNode | null }> = [
    { value: root, parent: null },
  ];
  while (stack.length > 0) {
    const entry = stack.pop()!;
    const current = entry.value;
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i -= 1) {
        stack.push({ value: current[i], parent: entry.parent });
      }
      continue;
    }
    if (isAstNode(current)) {
      visit(current, entry.parent);
      const keys = Object.keys(current);
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i]!;
        if (key === "type" || key === "start" || key === "end") continue;
        const child = current[key];
        if (child && typeof child === "object") {
          stack.push({ value: child, parent: current });
        }
      }
    }
  }
}

export function unwrapExpression(node: unknown): AstNode | null {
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

export function staticPropertyName(
  node: unknown,
  computed: boolean,
): string | null {
  const expr = unwrapExpression(node);
  if (!expr) return null;
  if (
    !computed &&
    expr.type === "Identifier" &&
    typeof expr.name === "string"
  ) {
    return expr.name;
  }
  if (expr.type === "Literal" && typeof expr.value === "string") {
    return expr.value;
  }
  return null;
}

export function staticStringValue(node: unknown): string | null {
  const expr = unwrapExpression(node);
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
    const value = quasi?.value as { cooked?: string; raw?: string } | undefined;
    return value?.cooked ?? value?.raw ?? null;
  }
  return null;
}

export const DRIZZLE_MUTATION_METHODS = new Set(["insert", "update", "delete"]);

export const INSERT_HELPER_NAMES = new Set([
  "insertAndReturn",
  "insertPayloadWithIdentity",
  "insertPayloadsWithIdentities",
]);

export const SHORTCODE_INSERT_HELPER_NAMES = new Set([
  "insertWithShortcode",
  "insertManyWithShortcode",
  "findOrCreateWithShortcode",
]);

export const SINGLE_UPDATE_HELPER_NAMES = new Set([
  "updateAndReturn",
  "updateLiveAndReturn",
]);

export const OPAQUE_TABLE_MUTATING_HELPER_NAMES = new Set([
  "moneyPatchSql",
  "updateManyAndReturn",
  "batchUpdateWithCaseWhen",
  "removeRows",
]);

export const ENTITY_PATCH_HELPER_NAMES = new Set([
  "patchEntityRows",
  "bulkPatchEntities",
]);

export const REPOINT_HELPER_NAMES = new Set(["repointEdge"]);

export const ALL_TRACKED_HELPER_NAMES = new Set([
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

export const SCHEMA_PREFIX = `(?:(?:${QUOTED_IDENT}|${UNQUOTED_IDENT})\\s*\\.\\s*)?`;

export const ALIAS_CLAUSE = `(?:\\s+(?:AS\\s+)?(?:${QUOTED_IDENT}|${UNQUOTED_IDENT}))?`;

// Strip PostgreSQL line comments (`-- ...\n`) and arbitrarily nested block
// comments (`/* ... /* ... */ ... */`) while preserving single-quoted strings
// (`'...'` with `''` escapes) and double-quoted identifiers (`"..."` with `""`
// escapes) verbatim.
export function stripSqlComments(sqlText: string): string {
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

export type Scope = {
  parent: Scope | null;
  declared: Set<string>;
  mutated: Set<string>;
  aliases: Map<string, Set<{ scope: Scope; name: string }>>;
  constStrings: Map<string, string>;
  constObjects: Map<string, AstNode>;
  constArrays: Map<string, AstNode>;
  /** Names annotated with the guarded entity's literal type. */
  entityTypedBindings: Set<string>;
  /** Names a test marks for its own rule. */
  marked: Set<string>;
  tableEntryAliases: Set<string>;
};

function createScope(parent: Scope | null): Scope {
  return {
    parent,
    declared: new Set(),
    mutated: new Set(),
    aliases: new Map(),
    constStrings: new Map(),
    constObjects: new Map(),
    constArrays: new Map(),
    entityTypedBindings: new Set(),
    marked: new Set(),
    tableEntryAliases: new Set(),
  };
}

export function findDeclaringScope(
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

export function collectBoundPatternNames(node: unknown, out: string[]): void {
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

export function addAlias(set: Set<string>, name: string): boolean {
  if (set.has(name)) return false;
  set.add(name);
  return true;
}

function recordScopeDeclarations(
  node: AstNode,
  scope: Scope,
  parentScope: Scope | null,
  entity: string,
): void {
  if (node.type === "VariableDeclarator") {
    const names: string[] = [];
    collectBoundPatternNames(node.id, names);
    for (const name of names) scope.declared.add(name);
    const id = isAstNode(node.id) ? node.id : null;
    if (
      id?.type === "Identifier" &&
      typeof id.name === "string" &&
      typeAnnotationIncludesStringLiteral(id.typeAnnotation, entity)
    ) {
      scope.entityTypedBindings.add(id.name);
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
        typeAnnotationIncludesStringLiteral(ident.typeAnnotation, entity)
      ) {
        scope.entityTypedBindings.add(ident.name);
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

/** Every node with its parent and lexical scope; `entity` is the guarded entity key. */
export function buildScopeTree(
  program: unknown,
  entity: string,
): {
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
    recordScopeDeclarations(value, activeScope, enclosingScope, entity);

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

export function collectAliasedIdentifiers(raw: unknown, out: AstNode[]): void {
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

export function markMutatedBindings(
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

export function addScopedBinding(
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

export function hasVerifiedScopedBinding(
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

export function isEntityKernelPluginsSource(importSource: string): boolean {
  return /(?:^|\/)entity-kernel\/plugins(?:\.ts)?$/u.test(importSource);
}

export function importedSpecifierName(spec: AstNode): string | null {
  if (!isAstNode(spec.imported)) return null;
  if (typeof spec.imported.name === "string") return spec.imported.name;
  if (typeof spec.imported.value === "string") return spec.imported.value;
  return null;
}

export function walkAstSubtree(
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

export function astSubtreeCallsVerifiedGuard(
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

export function findNamedFunctionNode(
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
