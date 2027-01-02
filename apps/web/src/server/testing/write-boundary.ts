import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseSync,
  visitorKeys,
  type Argument,
  type CallExpression,
  type Expression,
  type Node,
} from "oxc-parser";

/**
 * Finds writes to the tables one module owns. It follows ordinary code: import
 * aliases, local and destructured names, `cond ? a : b`, table registries, and
 * SQL built from templates or `+`. Code written to hide a write (`.bind`,
 * `.apply`, `tx[method]`, a local stub named like a guard) is out of scope.
 */
export type GuardedTable = {
  symbol: string;
  sqlName: string;
  owner: string;
  /** Columns only the owner updates. Omit to protect every column. */
  columns?: readonly string[];
  /** Helpers that write this table when passed its entity key. */
  entityWrites?: { entity: string; helper: RegExp };
};

const WITH_SHORTCODE = /^(?:insert|insertMany|findOrCreate)WithShortcode$/u;

export const GUARDED_TABLES: readonly GuardedTable[] = [
  {
    symbol: "entityIdentity",
    sqlName: "Entity",
    owner: "src/server/entity-kernel/repo/entity-identity-writer.ts",
  },
  {
    symbol: "financialTransactionAllocation",
    sqlName: "FinancialTransactionAllocation",
    owner:
      "src/domains/financial-transaction/server/repo/financial-transaction-allocations.ts",
    entityWrites: {
      entity: "FinancialTransactionAllocation",
      helper: /^(?:create|update|delete|reject|restore|insert)PurchaseEvent/u,
    },
  },
  {
    symbol: "purchase",
    sqlName: "Purchase",
    owner: "src/domains/purchase/server/repo/purchase-order-identity.ts",
    columns: ["vendorId", "orderId", "deletedAt"],
    entityWrites: { entity: "purchase", helper: WITH_SHORTCODE },
  },
  {
    symbol: "shipment",
    sqlName: "Shipment",
    owner: "src/domains/shipment/server/repo/shipment-identity-writer.ts",
    columns: [
      "carrierId",
      "trackingNumber",
      "extraTrackingNumbers",
      "deletedAt",
    ],
    entityWrites: { entity: "shipment", helper: WITH_SHORTCODE },
  },
  {
    symbol: "shipmentObservation",
    sqlName: "ShipmentObservation",
    owner: "src/domains/shipment/server/repo/shipment-identity-writer.ts",
  },
  {
    symbol: "transactionImportRecord",
    sqlName: "TransactionImportRecord",
    owner:
      "src/domains/transaction-import/server/repo/transaction-import-record-writer.ts",
  },
];

/** Objects that map an entity key to its table; an unknown key means any. */
const REGISTRIES: Record<string, Record<string, string>> = {
  SHORTCODE_TABLE: { purchase: "purchase", shipment: "shipment" },
  purchaseEventTables: {
    purchase: "purchase",
    FinancialTransactionAllocation: "financialTransactionAllocation",
  },
};

/** Helpers that write the table they are passed, any column. */
const TABLE_WRITERS = new Set([
  "batchUpdateWithCaseWhen",
  "insertAndReturn",
  "insertPayloadWithIdentity",
  "insertPayloadsWithIdentities",
  "moneyPatchSql",
  "removeRows",
  "updateManyAndReturn",
]);

/** Helpers that patch the table they are passed, with the patch's position. */
const TABLE_PATCHERS: Record<string, number> = {
  bulkPatchEntities: 4,
  patchEntityRows: 4,
  updateAndReturn: 2,
  updateLiveAndReturn: 2,
};

/** Calls that turn a table or a string into SQL text. */
const SQL_NAME_CALLS = new Set(["getTableName", "identifier", "raw"]);

const SQL_WRITE =
  /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?(?:(?:"[^"]+"|\w+)\s*\.\s*)?"*([\w|]+)"*(?![\w.])/giu;
const SQL_SET = /^\s*(?:(?:AS\s+)?(?:"(?:[^"]|"")+"|\w+)\s+)?SET\b/iu;
const SQL_COMMENT = /\/\*[^]*?\*\/|--[^\n]*/gu;

const guarded = new Map(GUARDED_TABLES.map((table) => [table.symbol, table]));
const names = GUARDED_TABLES.flatMap((table) => [table.symbol, table.sqlName]);
/** Parsing only files that name a guarded table and a write keeps this quick. */
const NAMES_TABLE = new RegExp(
  `\\b(?:${[...names, ...Object.keys(REGISTRIES)].join("|")})\\b|(?<![\\w/-])schema(?![\\w"'])|\\* as `,
  "u",
);
const NAMES_WRITE = new RegExp(
  [
    "insert|update|delete|merge|truncate|repointEdge|PurchaseEvent|WithShortcode",
    ...TABLE_WRITERS,
    ...Object.keys(TABLE_PATCHERS),
  ].join("|"),
  "iu",
);

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export const readWebFile = (path: string) =>
  readFileSync(join(WEB_ROOT, path), "utf8");

/** Runtime sources; test harness helpers and DDL definitions are exempt. */
export const runtimeWebFiles = () =>
  globSync("{src,tooling}/**/*.{ts,tsx}", { cwd: WEB_ROOT })
    .map((file) => file.replaceAll("\\", "/"))
    .filter(
      (file) =>
        !/\.(?:test|spec|fixtures|live-eval|d)\.tsx?$/u.test(file) &&
        !/^(?:src\/server\/testing|tooling\/test|tooling\/db-ddl)\//u.test(
          file,
        ),
    )
    .sort();

/** A property path into a value; `null` is a key known only at run time. */
type Path = readonly (string | null)[];
type Binding = {
  scope: Node;
  value: Expression | null;
  path: Path;
  imported?: { name: string; source: string };
};
type Fn = { name: string; node: Node };
type Site = {
  node: Node;
  fn: string;
  /** Tests whose `else` branch holds the write. */
  otherwise: readonly string[];
};

export type Write = {
  file: string;
  fn: string;
  write: string;
  tables: readonly string[];
  /** `entity === "purchase"` when that branch is handled before this write. */
  unless?: string;
};

type WalkState = {
  program: Node;
  bindings: Map<string, Binding[]>;
  assignments: { name: string; at: Node; value: Expression }[];
  references: Map<string, number>;
  functions: Fn[];
  calls: (Site & { node: CallExpression })[];
  strings: (Site & { node: Expression })[];
  operands: Set<Node>;
  setCalls: Map<Node, Array<Argument | undefined>>;
  text: (node: Node) => string;
  bind: (name: string, binding: Binding) => void;
  bindPattern: (
    target: Node | null,
    scope: Node,
    value: Expression | null,
    path?: Path,
  ) => void;
};

function isFunctionNode(node: Node): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

function recordImportDeclaration(node: Node, state: WalkState): void {
  if (node.type !== "ImportDeclaration") return;
  for (const spec of node.specifiers) {
    const importedName =
      spec.type !== "ImportSpecifier"
        ? "*"
        : spec.imported.type === "Identifier"
          ? spec.imported.name
          : spec.imported.value;
    state.bind(spec.local.name, {
      scope: state.program,
      value: null,
      path: [],
      imported: { name: importedName, source: node.source.value },
    });
  }
}

function recordAssignmentNode(
  node: Node,
  site: Omit<Site, "node">,
  state: WalkState,
): void {
  if (node.type !== "AssignmentExpression" || node.left.type !== "Identifier") {
    return;
  }
  const { left, right, start, end } = node;
  let value: Expression = right;
  if (node.operator === "+=") {
    // `q += x` builds the string `q + x`.
    value = {
      type: "BinaryExpression",
      operator: "+",
      left,
      right,
      start,
      end,
    };
    state.strings.push({ node: value, ...site });
    state.operands.add(right);
  }
  state.assignments.push({ name: left.name, at: node, value });
}

function recordCallNode(
  node: Node,
  site: Omit<Site, "node">,
  state: WalkState,
): void {
  if (node.type !== "CallExpression") return;
  state.calls.push({ node, ...site });
  if (calleeKey(node) !== "set" || node.callee.type !== "MemberExpression") {
    return;
  }
  let target: Node = bare(node.callee.object);
  while (
    target.type === "CallExpression" &&
    calleeKey(target) === "set" &&
    target.callee.type === "MemberExpression"
  ) {
    target = bare(target.callee.object);
  }
  state.setCalls.set(target, [
    ...(state.setCalls.get(target) ?? []),
    node.arguments[0],
  ]);
}

function recordStringExpression(
  node: Node,
  site: Omit<Site, "node">,
  state: WalkState,
): void {
  const isString =
    node.type === "TemplateLiteral" ||
    (node.type === "Literal" && typeof node.value === "string") ||
    (node.type === "BinaryExpression" && node.operator === "+");
  if (!isString) return;
  // A concatenation is one string; its operands are not separate ones.
  if (node.type === "BinaryExpression") {
    state.operands.add(node.left).add(node.right);
  }
  if (!state.operands.has(node)) state.strings.push({ node, ...site });
}

function recordNodeBindings(
  node: Node,
  scope: Node,
  site: Omit<Site, "node">,
  state: WalkState,
): void {
  if (node.type === "Identifier") {
    state.references.set(node.name, (state.references.get(node.name) ?? 0) + 1);
  }
  recordImportDeclaration(node, state);
  if (
    (node.type === "ForOfStatement" || node.type === "ForInStatement") &&
    node.left.type === "VariableDeclaration"
  ) {
    state.bindPattern(node.left.declarations[0]!.id, node, node.right, [null]);
  }
  if (node.type === "VariableDeclarator") {
    state.bindPattern(node.id, scope, node.init);
  }
  recordAssignmentNode(node, site, state);
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    for (const param of node.params) state.bindPattern(param, node, null);
  }
  recordCallNode(node, site, state);
  recordStringExpression(node, site, state);
}

function walkAst(
  node: Node,
  scope: Node,
  site: Omit<Site, "node">,
  state: WalkState,
): void {
  recordNodeBindings(node, scope, site, state);
  const inner =
    isFunctionNode(node) || node.type === "BlockStatement" ? node : scope;
  for (const key of visitorKeys[node.type] ?? []) {
    // SAFETY: visitorKeys lists exactly the fields that hold child nodes.
    const child = (node as unknown as Record<string, Node | Node[] | null>)[
      key
    ];
    for (const item of Array.isArray(child) ? child : [child]) {
      if (!item) continue;
      const name = functionName(node, item);
      if (name) state.functions.push({ name, node: item });
      const otherwise =
        node.type === "IfStatement" && key === "alternate"
          ? [...site.otherwise, state.text(node.test)]
          : site.otherwise;
      walkAst(item, inner, { fn: name ?? site.fn, otherwise }, state);
    }
  }
}

/** One parsed file: its bindings, its calls, and what a name refers to. */
function readModule(file: string, source: string) {
  const { program, errors } = parseSync(file, source, {
    preserveParens: false,
  });
  if (errors[0]) throw new Error(`Cannot parse ${file}: ${errors[0].message}`);
  const bindings = new Map<string, Binding[]>();
  const assignments: { name: string; at: Node; value: Expression }[] = [];
  const references = new Map<string, number>();
  const functions: Fn[] = [];
  const calls: (Site & { node: CallExpression })[] = [];
  const strings: (Site & { node: Expression })[] = [];
  const operands = new Set<Node>();
  const setCalls = new Map<Node, Array<Argument | undefined>>();
  const text = (node: Node) =>
    source.slice(node.start, node.end).replaceAll(/\s+/gu, " ");

  const bind = (name: string, binding: Binding) =>
    bindings.set(name, [...(bindings.get(name) ?? []), binding]);
  const bindPattern = (
    target: Node | null,
    scope: Node,
    value: Expression | null,
    path: Path = [],
  ): void => {
    if (target?.type === "Identifier")
      bind(target.name, { scope, value, path });
    else if (target?.type === "AssignmentPattern")
      bindPattern(target.left, scope, value, path);
    else if (target?.type === "ArrayPattern")
      for (const element of target.elements)
        bindPattern(element, scope, value, [...path, null]);
    else if (target?.type === "ObjectPattern")
      for (const property of target.properties)
        if (property.type === "Property")
          bindPattern(property.value, scope, value, [
            ...path,
            property.computed || property.key.type !== "Identifier"
              ? null
              : property.key.name,
          ]);
  };

  walkAst(
    program,
    program,
    { fn: "<top level>", otherwise: [] },
    {
      program,
      bindings,
      assignments,
      references,
      functions,
      calls,
      strings,
      operands,
      setCalls,
      text,
      bind,
      bindPattern,
    },
  );

  /** Every value a name can hold where `at` uses it; null if undeclared. */
  const lookup = (name: string, at: Node): Binding[] | null => {
    const visible = (bindings.get(name) ?? []).filter(
      ({ scope }) => scope.start <= at.start && at.end <= scope.end,
    );
    if (visible.length === 0) return null;
    const size = ({ scope }: Binding) => scope.end - scope.start;
    const innermost = Math.min(...visible.map(size));
    return visible.filter((binding) => size(binding) === innermost);
  };
  for (const { name, at, value } of assignments)
    bind(name, {
      scope: lookup(name, at)?.[0]?.scope ?? program,
      value,
      path: [],
    });

  const only = (node: Node): Binding | null => {
    if (node.type !== "Identifier") return null;
    const found = lookup(node.name, node);
    return found?.length === 1 ? found[0]! : null;
  };

  /** What a name was given: each initial value, assignment or import. */
  const given = (node: Node): Binding[] =>
    node.type === "Identifier"
      ? (lookup(node.name, node) ?? []).filter(
          ({ value, imported }) => value ?? imported,
        )
      : [];

  /** `given`, less what this search has already followed. */
  const unfollowed = (node: Node, followed: Set<Binding>): Binding[] => {
    const next = given(node).filter((binding) => !followed.has(binding));
    for (const binding of next) followed.add(binding);
    return next;
  };

  const ownText = (expr: Node): string | null => {
    if (expr.type === "Literal")
      return typeof expr.value === "string" ? expr.value : null;
    return expr.type === "TemplateLiteral" && expr.expressions.length === 0
      ? expr.quasis[0]!.value.cooked
      : null;
  };

  /** Both sides of a choice such as `a ? b : c` or `a ?? b`; else null. */
  const choices = (expr: Node): [Node, Node] | null => {
    if (expr.type === "ConditionalExpression")
      return [expr.consequent, expr.alternate];
    return expr.type === "LogicalExpression" ? [expr.left, expr.right] : null;
  };

  /** Every string an expression could be. Use it to find writes. */
  const literals = (node: Node, followed = new Set<Binding>()): string[] => {
    const expr = bare(node);
    const own = ownText(expr);
    if (own !== null) return [own];
    const either = choices(expr);
    if (either) return either.flatMap((side) => literals(side, followed));
    return unfollowed(expr, followed).flatMap(({ value, path }) =>
      value && path.length === 0 ? literals(value, followed) : [],
    );
  };

  /** The one string an expression must be, or null. Use it to allow writes. */
  const literal = (node: Node): string | null => {
    const expr = bare(node);
    const binding = only(expr);
    return binding?.value && binding.path.length === 0
      ? literal(binding.value)
      : ownText(expr);
  };

  const memberKey = (node: Node): string | null => {
    if (node.type !== "MemberExpression") return null;
    return !node.computed && node.property.type === "Identifier"
      ? node.property.name
      : literal(node.property);
  };

  /** The guarded tables `name`, followed along `path`, can be. */
  const named = (name: string, path: Path): string[] => {
    const [key, ...rest] = path;
    const isEntry = path.every((part) => part === "table" || part === "target");
    if (guarded.has(name) && isEntry) return [name];
    const registry = REGISTRIES[name];
    if (registry && key !== undefined)
      return (
        key === null ? Object.values(registry) : [registry[key] ?? ""]
      ).flatMap((symbol) => named(symbol, rest));
    if (key === null && name === "schema") return [...guarded.keys()];
    return key ? named(key, rest) : [];
  };

  /** The guarded tables an expression can be. */
  const tablesOf = (
    node: Node,
    path: Path = [],
    followed = new Map<Binding, Set<string>>(),
    active = new Set<Binding>(),
  ): string[] => {
    const expr = bare(node);
    const go = (next: Node, nextPath = path) =>
      tablesOf(next, nextPath, followed, active);
    const either = choices(expr);
    if (either) return either.flatMap((side) => go(side));
    if (expr.type === "MemberExpression")
      return go(expr.object, [memberKey(expr), ...path]);
    if (expr.type === "ArrayExpression" && path.length > 0)
      return expr.elements.flatMap((item) =>
        item ? go(item, path.slice(1)) : [],
      );
    if (expr.type === "ObjectExpression" && path.length > 0)
      return expr.properties.flatMap((property) =>
        property.type === "SpreadElement"
          ? go(property.argument)
          : path[0] === null || propertyKey(property) === path[0]
            ? go(property.value, path.slice(1))
            : [],
      );
    if (expr.type === "CallExpression" && expr.arguments[0]) {
      if (calleeNames(expr.callee).some((name) => SQL_NAME_CALLS.has(name))) {
        const keys = literals(expr.arguments[0]).map((key) =>
          key.replace(/^.*\./u, "").replaceAll('"', ""),
        );
        const tables = GUARDED_TABLES.filter(({ sqlName }) =>
          keys.includes(sqlName),
        );
        return [
          ...tables.map(({ symbol }) => symbol),
          ...go(expr.arguments[0]),
        ];
      }
    }
    if (expr.type !== "Identifier") return named("", path);
    const found = lookup(expr.name, expr);
    if (!found) return named(expr.name, path);
    return found.flatMap((binding) => {
      const { value, path: inner, imported } = binding;
      const paths = followed.get(binding) ?? new Set();
      const key = JSON.stringify(path);
      // Each `x = x.next` applies once per chain, and a name is followed along
      // at most 64 paths, so many such lines cannot multiply without end.
      if (active.has(binding) || paths.has(key) || paths.size >= 64) return [];
      followed.set(binding, paths.add(key));
      if (value) {
        active.add(binding);
        const found = go(value, [...inner, ...path]);
        active.delete(binding);
        return found;
      }
      if (!imported) return named("", [...inner, ...path]);
      const isSchema = /schema|tables/u.test(imported.source);
      return named(
        imported.name === "*" && isSchema ? "schema" : imported.name,
        path,
      );
    });
  };

  const propertyKey = (property: { key: Node; computed: boolean }) =>
    !property.computed && property.key.type === "Identifier"
      ? property.key.name
      : literal(property.key);

  /** Every exported name a call could run. Use it to find writes. */
  function calleeNames(node: Node, followed = new Set<Binding>()): string[] {
    const expr = bare(node);
    if (expr.type !== "Identifier") {
      const key = memberKey(expr);
      return key ? [key] : [];
    }
    const names = unfollowed(expr, followed).flatMap(
      ({ value, path, imported }) => {
        const name = imported?.name ?? path.at(-1);
        if (name) return [name];
        return value ? calleeNames(value, followed) : [];
      },
    );
    return names.length > 0 ? names : [expr.name];
  }

  /** The exported name a call must run, if one. Use it to prove a guard ran. */
  function calleeName(node: Node): string | null {
    const expr = bare(node);
    if (expr.type !== "Identifier") return memberKey(expr);
    const binding = only(expr);
    if (binding?.imported) return binding.imported.name;
    if (!binding?.value) return expr.name;
    return binding.path.at(-1) ?? calleeName(binding.value) ?? expr.name;
  }

  const texts = new Map<Binding, string[]>();
  /** The texts one assignment can give a name; one that refers back adds none. */
  const textsOf = (binding: Binding): string[] => {
    const known = texts.get(binding);
    if (known) return known;
    texts.set(binding, []);
    const { value, path } = binding;
    if (!value || path.length > 0) return [];
    const isMember = bare(value).type === "MemberExpression";
    const found = render(value).filter(
      (each) => isMember || !each.startsWith("${"),
    );
    texts.set(binding, found);
    return found;
  };

  /**
   * Each SQL text an expression can be, up to 64, with table references named
   * and other values as `${source}`.
   */
  function render(node: Node): string[] {
    const expr = bare(node);
    const tables = tablesOf(expr);
    if (tables.length > 0)
      return [
        `"${[...new Set(tables)].map((symbol) => guarded.get(symbol)!.sqlName).join("|")}"`,
      ];
    const join = (parts: readonly string[][]) =>
      parts.reduce(
        (starts, ends) =>
          starts
            .flatMap((start) => ends.map((end) => start + end))
            .slice(0, 64),
        [""],
      );
    if (expr.type === "Literal" && typeof expr.value === "string")
      return [expr.value];
    if (expr.type === "TemplateLiteral")
      return join(
        expr.quasis.flatMap(({ value }, index) => {
          const hole = expr.expressions[index];
          return [[value.cooked ?? value.raw], ...(hole ? [render(hole)] : [])];
        }),
      );
    const either = choices(expr);
    if (either) return either.flatMap(render).slice(0, 64);
    if (expr.type === "TaggedTemplateExpression") return render(expr.quasi);
    if (expr.type === "BinaryExpression" && expr.operator === "+")
      return join([render(expr.left), render(expr.right)]);
    const [arg] = expr.type === "CallExpression" ? expr.arguments : [];
    if (expr.type === "CallExpression" && arg) {
      const called = calleeNames(expr.callee);
      if (called.includes("identifier"))
        return render(arg).map((name) => `"${name}"`);
      if (called.some((name) => SQL_NAME_CALLS.has(name))) return render(arg);
    }
    const values = [...new Set(given(expr).flatMap(textsOf))].slice(0, 64);
    return values.length > 0 ? values : [`\${${text(expr)}}`];
  }

  /**
   * True when a patch is an object literal naming none of `columns`. A patch
   * held in a variable must have no other use, so nothing can add to it.
   */
  const leaves = (
    columns: readonly string[] | undefined,
    patch: Node | undefined,
  ): boolean => {
    if (!columns || !patch) return false;
    const expr = bare(patch);
    if (expr.type === "Identifier") {
      const binding = only(expr);
      return (
        references.get(expr.name) === 2 &&
        binding?.value != null &&
        binding.path.length === 0 &&
        bare(binding.value).type === "ObjectExpression" &&
        leaves(columns, binding.value)
      );
    }
    return (
      expr.type === "ObjectExpression" &&
      expr.properties.every((property) => {
        const key =
          property.type === "SpreadElement" ? null : propertyKey(property);
        return key !== null && !columns.includes(key);
      })
    );
  };

  return {
    calls,
    calleeName,
    calleeNames,
    imported: (node: Node) => only(bare(node))?.imported,
    functions,
    leaves,
    literals,
    render,
    setCalls,
    strings,
    tablesOf,
    text,
  };
}

/** An expression without type assertions or optional-chain wrappers. */
function bare(node: Node): Node {
  return node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "ChainExpression"
    ? bare(node.expression)
    : node;
}

function calleeKey({ callee }: CallExpression): string | null {
  return callee.type === "MemberExpression" &&
    callee.property.type === "Identifier"
    ? callee.property.name
    : null;
}

/** The name `parent` gives a function it holds, if `child` is that function. */
function functionName(parent: Node, child: Node): string | null {
  if (child.type === "FunctionDeclaration") return child.id?.name ?? null;
  if (!/^(?:Arrow)?FunctionExpression$/u.test(child.type)) return null;
  const label =
    parent.type === "VariableDeclarator"
      ? parent.id
      : parent.type === "Property" || parent.type === "MethodDefinition"
        ? parent.key
        : null;
  return label?.type === "Identifier" ? label.name : null;
}

/** The names a function calls, in source order. */
export function callOrder(file: string, source: string, fn: string): string[] {
  const { calls, calleeName, functions } = readModule(file, source);
  const owner = functions.find(({ name }) => name === fn)?.node;
  return calls
    .filter(({ node }) => owner && within(node, owner))
    .toSorted((a, b) => calleeEnd(a.node) - calleeEnd(b.node))
    .flatMap(({ node }) => calleeName(node.callee) ?? []);
}

/**
 * The UPDATEs and DELETEs in a function that skip the shared guarded write.
 * One counts as guarded inside a `writeRowsWithIdentityGuard` call that loads
 * the shipment guards, when its own `.where()` keeps the supplied predicate.
 */
export function unguardedRowWrites(
  file: string,
  source: string,
  fn: string,
): string[] {
  const { calls, calleeName, functions, imported, text } = readModule(
    file,
    source,
  );
  const owner = functions.find(({ name }) => name === fn)?.node;
  const own = calls.filter(({ node }) => owner && within(node, owner));
  const shared = own.flatMap(({ node }) => {
    const options = node.arguments[1];
    if (
      calleeName(node.callee) !== "writeRowsWithIdentityGuard" ||
      options?.type !== "ObjectExpression"
    )
      return [];
    const option = (name: string) =>
      options.properties.flatMap((property) =>
        property.type === "Property" &&
        property.key.type === "Identifier" &&
        property.key.name === name
          ? [property.value]
          : [],
      )[0];
    const load = option("loadGuards");
    const write = option("write");
    const param = write?.type === "ArrowFunctionExpression" && write.params[0];
    return load &&
      calleeName(load) === "loadShipmentIdentityGuard" &&
      param &&
      param.type === "Identifier"
      ? [{ write, where: param.name }]
      : [];
  });
  const guardedStatements = new Set<Node>();
  for (const { node } of own) {
    const inside = shared.find(({ write }) => within(node, write));
    const [filter] = node.arguments;
    if (!inside || calleeKey(node) !== "where" || !filter) continue;
    const supplied = (arg: Argument) =>
      arg.type === "Identifier" && arg.name === inside.where;
    const conjunction =
      filter.type === "CallExpression" && imported(filter.callee);
    if (
      !supplied(filter) &&
      !(
        filter.type === "CallExpression" &&
        conjunction &&
        conjunction.source === "drizzle-orm" &&
        conjunction.name === "and" &&
        filter.arguments.some(supplied)
      )
    )
      continue;
    // Walk back along the chain to the call that began the statement.
    let link: Node = node;
    while (link.type === "CallExpression" || link.type === "MemberExpression") {
      guardedStatements.add(link);
      link = link.type === "CallExpression" ? link.callee : link.object;
    }
  }
  return own.flatMap(({ node }) =>
    /^(?:update|delete)$/u.test(calleeKey(node) ?? "") &&
    !guardedStatements.has(node)
      ? [text(node)]
      : [],
  );
}

const within = (node: Node, owner: Node) =>
  owner.start <= node.start && node.end <= owner.end;

/** A chained call starts where its chain does, so order by the callee's end. */
const calleeEnd = (node: CallExpression) => node.callee.end;

/** Every write in one file to a guarded table the file does not own. */
export function guardedWrites(file: string, source: string): Write[] {
  if (!NAMES_TABLE.test(source) || !NAMES_WRITE.test(source)) return [];
  const module = readModule(file, source);
  const { calleeNames, leaves, literals, setCalls, tablesOf, text } = module;
  const writes: Write[] = [];
  const report = (
    site: Site,
    write: string,
    symbols: readonly string[],
    isAllowed: (table: GuardedTable) => boolean = () => false,
  ) => {
    const tables = GUARDED_TABLES.filter(
      (table) =>
        symbols.includes(table.symbol) &&
        table.owner !== file &&
        !isAllowed(table),
    );
    if (tables.length === 0) return;
    const unless = site.otherwise.find((test) =>
      tables.some(
        ({ entityWrites }) => test === `entity === "${entityWrites?.entity}"`,
      ),
    );
    writes.push({
      file,
      fn: site.fn,
      write,
      tables: tables.map((table) => table.sqlName),
      ...(unless ? { unless } : {}),
    });
  };

  const callsByName = module.calls.flatMap((site) =>
    [...new Set(calleeNames(site.node.callee))].map((name) => ({ site, name })),
  );
  for (const { site, name } of callsByName) {
    const { arguments: args } = site.node;
    if (args[0] && /^(?:insert|update|delete)$/u.test(name))
      report(site, `.${name}(${text(args[0])})`, tablesOf(args[0]), (table) => {
        if (name !== "update") return false;
        const patches = setCalls.get(site.node);
        return (
          patches !== undefined &&
          patches.length > 0 &&
          patches.every((patch) => leaves(table.columns, patch))
        );
      });
    const patchAt = TABLE_PATCHERS[name];
    if (
      TABLE_WRITERS.has(name) ||
      patchAt !== undefined ||
      name === "touchUpdatedAt"
    )
      for (const arg of args)
        report(
          site,
          `${name}(…)`,
          [...tablesOf(arg), ...tablesOf(arg, ["table"])],
          ({ columns }) =>
            name === "touchUpdatedAt"
              ? columns !== undefined
              : patchAt !== undefined && leaves(columns, args[patchAt]),
        );
    for (const { symbol, sqlName, columns, entityWrites } of GUARDED_TABLES) {
      const writesKey = (key: string) =>
        name === "repointEdge"
          ? key.startsWith(`${sqlName}.`) &&
            (!columns || columns.includes(key.slice(sqlName.length + 1)))
          : key === entityWrites?.entity && entityWrites.helper.test(name);
      const key = args.flatMap((arg) => literals(arg)).find(writesKey);
      if (key) report(site, `${name}("${key}")`, [symbol]);
    }
  }

  for (const site of module.strings) {
    const matches = module.render(site.node).flatMap((rendered) => {
      const sql = rendered.replaceAll(SQL_COMMENT, " ");
      return [...sql.matchAll(SQL_WRITE)].map((match) => ({
        match,
        tail: sql.slice(match.index + match[0].length),
      }));
    });
    for (const { match, tail } of matches) {
      if (/^UPDATE/iu.test(match[0]) && !SQL_SET.test(tail)) continue;
      const tables = match[1]!.split("|");
      report(
        site,
        (match[0] + tail.split(/\b(?:FROM|WHERE|RETURNING)\b/iu)[0]!)
          .replaceAll(/\s+/gu, " ")
          .trim()
          .slice(0, 120),
        GUARDED_TABLES.filter(({ sqlName }) => tables.includes(sqlName)).map(
          ({ symbol }) => symbol,
        ),
      );
    }
  }
  return writes;
}
