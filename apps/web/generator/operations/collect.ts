import { globSync, readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { z } from "zod";
import {
  type Expression,
  parseSync,
  type Program,
  type PropertyKey,
  type StringLiteral,
} from "oxc-parser";
import { isServerModule } from "../../tooling/web-paths.ts";

const ROOT = new URL("../../../..", import.meta.url).pathname;
export const SOURCE_ROOT = join(ROOT, "apps/web/src");

export type Kind = "query" | "mutation" | "subscription";
const KINDS = new Set<string>(["query", "mutation", "subscription"]);
export type OperationObservability = {
  entities: readonly string[];
  productPhases: readonly string[];
};
type HandlerDefinition = {
  module: string;
  exportName: string;
  /**
   * The handler is `<exportName>.<table>[<member>]`, already
   * `OperationHandler` / `WorkflowStreamHandler`-shaped, so the emitted
   * loader needs no cast.
   */
  member: string;
};

/** The runtime shape of a `defineContract(...)` value, as the generator reads it. */
export type ContractMember = {
  kind: Kind;
  exposure?: "capability" | "view" | "internal";
  note?: string;
  description?: string;
  destructive?: true;
  openWorld?: true;
  modelBacked?: true;
  command?: import("../../src/contracts/define").MutationContract["command"];
  input?: z.ZodType;
  output?: z.ZodType;
  event?: z.ZodType;
  operationWire?: { input: z.ZodType; output: z.ZodType; nullable?: true };
  nativeModels?: { input?: "json"; output?: "json" };
  native?: true | { readonly method?: string; readonly doc?: string };
  observability?: {
    entities?: readonly string[];
    productPhases?: readonly string[];
  };
  /** Browser cache tags / profile of a query (see contracts/cache-policy.ts). */
  cache?: {
    tags?: readonly (readonly string[])[];
    profile?: string;
  };
  /** Ripple keys a mutation invalidates (see contracts/cache-policy.ts). */
  invalidates?: readonly string[];
};
type Contract = {
  domain: string;
  ops: Record<string, ContractMember>;
  exposure?: "capability" | "view" | "internal";
  mcpToolGroup?: string;
};
export type LoadedContract = {
  exportName: string;
  /** Direct contract module declaring this export. */
  module: string;
  contract: Contract;
};
type DeclaredOperation = {
  kind: Kind;
  exposure?: "capability" | "view" | "internal";
  observability: OperationObservability;
  exportName: string;
  member: string;
};

const CONTRACT_GLOBS = ["contracts/*.contract.ts", "domains/*/*.contract.ts"];
const OVERRIDE_GLOB =
  "integrations/tanstack-query/operation-overrides/**/*.{ts,tsx,js,jsx}";
const HANDLER_LOADER_REL =
  "server/operation-runtime/operation-handlers.server.ts";
const DISCOVERY_EXCLUDES = [
  "**/*.{test,spec}.*",
  "**/.lint-fixture-*",
  "**/.lint-fixture-*/**",
];

const globFiles = (
  patterns: string | readonly string[],
  exclude: readonly string[] = [],
): string[] =>
  [
    ...new Set(
      globSync(patterns, {
        cwd: SOURCE_ROOT,
        exclude: [...DISCOVERY_EXCLUDES, ...exclude],
      }),
    ),
  ]
    .sort()
    .map((file) => join(SOURCE_ROOT, file));

const isStringLiteral = (
  expression: Expression | PropertyKey,
): expression is StringLiteral =>
  expression.type === "Literal" && typeof expression.value === "string";

const propertyName = (key: PropertyKey): string | undefined => {
  if (key.type === "Identifier") return key.name;
  return isStringLiteral(key) ? key.value : undefined;
};

const calledName = (expression: Expression): string | undefined => {
  if (expression.type === "Identifier") return expression.name;
  if (expression.type !== "MemberExpression") return undefined;
  return propertyName(expression.property);
};

const moduleSpecifier = (path: string): string =>
  `~/${relative(SOURCE_ROOT, path)
    .replaceAll("\\", "/")
    .replace(/\.[cm]?[jt]sx?$/u, "")}`;

const sourceCache = new Map<string, string>();
const readSource = (path: string): string => {
  const cached = sourceCache.get(path);
  if (cached !== undefined) return cached;
  const source = readFileSync(path, "utf8");
  sourceCache.set(path, source);
  return source;
};

const programCache = new Map<string, Program>();
const parseFile = (path: string): Program => {
  const cached = programCache.get(path);
  if (cached) return cached;
  const program = parseSync(path, readSource(path), {
    lang: path.endsWith("x") ? "tsx" : "ts",
  }).program;
  programCache.set(path, program);
  return program;
};

const topLevelVariableDeclarators = (
  program: Program,
): { exportName: string; init: Expression }[] => {
  const declarators: { exportName: string; init: Expression }[] = [];
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement.type === "VariableDeclaration"
          ? statement
          : undefined;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const variable of declaration.declarations) {
      if (variable.id.type === "Identifier" && variable.init) {
        declarators.push({ exportName: variable.id.name, init: variable.init });
      }
    }
  }
  return declarators;
};

const hasTopLevelCall = (
  path: string,
  names: readonly string[],
): string | undefined => {
  const source = readSource(path);
  if (!names.some((name) => source.includes(name))) return undefined;
  for (const { init } of topLevelVariableDeclarators(parseFile(path))) {
    if (init.type !== "CallExpression") continue;
    const name = calledName(init.callee);
    if (name && names.includes(name)) return name;
  }
  return undefined;
};

/**
 * The runtime handler loader's `import.meta.glob([...])` literal array is the
 * single source of truth for handler discovery.
 */
const readHandlerGlobs = (): { include: string[]; exclude: string[] } => {
  const loaderPath = join(SOURCE_ROOT, HANDLER_LOADER_REL);
  const init = topLevelVariableDeclarators(parseFile(loaderPath)).find(
    ({ exportName }) => exportName === "modules",
  )?.init;
  const arg =
    init?.type === "CallExpression" &&
    init.callee.type === "MemberExpression" &&
    !init.callee.computed &&
    init.callee.object.type === "MetaProperty" &&
    init.callee.object.meta.name === "import" &&
    init.callee.object.property.name === "meta" &&
    init.callee.property.type === "Identifier" &&
    init.callee.property.name === "glob" &&
    init.arguments.length === 1
      ? init.arguments[0]
      : undefined;
  if (arg?.type !== "ArrayExpression") {
    throw new Error(
      `${relative(ROOT, loaderPath)} must define \`modules = import.meta.glob([...])\` with a literal string array.`,
    );
  }
  const loaderDir = posix.dirname(HANDLER_LOADER_REL);
  const include: string[] = [];
  const exclude: string[] = [];
  for (const element of arg.elements) {
    if (
      !element ||
      element.type === "SpreadElement" ||
      !isStringLiteral(element)
    ) {
      throw new Error(
        `${relative(ROOT, loaderPath)} \`modules\` glob entries must be string literals.`,
      );
    }
    const negated = element.value.startsWith("!");
    const raw = negated ? element.value.slice(1) : element.value;
    if (!raw.startsWith("./") && !raw.startsWith("../")) {
      throw new Error(
        `${relative(ROOT, loaderPath)} glob pattern ${JSON.stringify(element.value)} must be relative.`,
      );
    }
    const resolved = posix.normalize(posix.join(loaderDir, raw));
    if (resolved === "." || resolved === ".." || resolved.startsWith("../")) {
      throw new Error(
        `${relative(ROOT, loaderPath)} glob pattern ${JSON.stringify(element.value)} escapes apps/web/src.`,
      );
    }
    (negated ? exclude : include).push(resolved);
  }
  if (include.length === 0) {
    throw new Error(
      `${relative(ROOT, loaderPath)} \`modules\` glob must include at least one pattern.`,
    );
  }
  return { include, exclude };
};

/** Named-import bindings of a module: local name -> imported name + source. */
const importBindings = (
  body: Program["body"],
): Map<string, { source: string; imported: string }> => {
  const bindings = new Map<string, { source: string; imported: string }>();
  for (const statement of body) {
    if (statement.type !== "ImportDeclaration") continue;
    const source = statement.source.value;
    for (const specifier of statement.specifiers) {
      if (specifier.type !== "ImportSpecifier") continue;
      const imported = propertyName(specifier.imported);
      if (imported) bindings.set(specifier.local.name, { source, imported });
    }
  }
  return bindings;
};

const runtimeImportSources = (body: Program["body"]): string[] =>
  body.flatMap((statement) =>
    statement.type === "ImportDeclaration" && statement.importKind !== "type"
      ? [statement.source.value]
      : [],
  );

/**
 * Contract modules are imported by the browser catalog, the server
 * implementers, and this generator, so they may depend
 * only on schema code. A runtime import outside this list would either drag
 * server code into the client bundle or make the generator's import fail.
 */
const CONTRACT_IMPORT_ALLOWLIST = [
  // The hand-written read contracts generated artifacts used to re-export.
  /^~\/entity\/model\/(?:list|detail|mutation)-contracts$/u,
  /^zod$/u,
  /^@cubby\//u,
  /^~\/contracts\//u,
  /^~\/entity\/generated\//u,
  /^~\/domains\/[^/]+\/[^/]+\.contract$/u,
];

export const assertContractPurity = (path: string): void => {
  for (const source of runtimeImportSources(parseFile(path).body)) {
    if (CONTRACT_IMPORT_ALLOWLIST.some((pattern) => pattern.test(source)))
      continue;
    throw new Error(
      `${relative(ROOT, path)} has a runtime import of ${JSON.stringify(source)}. Contract modules may import only zod, @cubby/* packages, other contracts, and generated entity artifacts; use \`import type\` for anything else.`,
    );
  }
};

/**
 * `defineOperationDomain` modules (the typed browser catalog) and the
 * operation overrides they import are loaded by the browser bundle, so a
 * runtime dependency on server-only code (or node builtins) would either crash
 * the client build or silently pull server modules into it. Type-only imports
 * are erased and stay legal. `import { type X } from "~/server/…"` is still
 * rejected: under verbatimModuleSyntax it emits a runtime `import {}` for its
 * side effects.
 */
const assertClientSafeImports = (path: string, isOverride = false): void => {
  if (!isOverride && !hasTopLevelCall(path, ["defineOperationDomain"])) return;
  for (const source of runtimeImportSources(parseFile(path).body)) {
    if (isServerModule(source) || source.startsWith("node:")) {
      throw new Error(
        `${relative(ROOT, path)} is loaded by the browser bundle but has a runtime import of ${JSON.stringify(source)}. The client operation catalog and its overrides must stay free of server code; use \`import type\`, or move the runtime dependency into the domain's implementOperationDomain module.`,
      );
    }
  }
};

const isContractMember = (value: unknown): value is ContractMember =>
  typeof value === "object" &&
  value !== null &&
  "kind" in value &&
  typeof value.kind === "string" &&
  KINDS.has(value.kind);

const isContract = (value: unknown): value is Contract =>
  typeof value === "object" &&
  value !== null &&
  "domain" in value &&
  typeof value.domain === "string" &&
  "ops" in value &&
  typeof value.ops === "object" &&
  value.ops !== null &&
  Object.values(value.ops).every(isContractMember);

let cachedContracts: Promise<LoadedContract[]> | undefined;

/**
 * Contracts are the single authority for which operations exist. They are
 * imported at build time rather than parsed: the schemas are real values, so
 * the HTTP contract can reference them by name instead of copying source.
 * Helper schemas may be exported alongside the contract values.
 */
export const loadContracts = (): Promise<LoadedContract[]> => {
  cachedContracts ??= (async () => {
    const loaded = new Map<string, LoadedContract>();
    for (const path of globFiles(CONTRACT_GLOBS)) {
      const module = moduleSpecifier(path);
      assertContractPurity(path);
      const declarations: object = await import(pathToFileURL(path).href);
      const before = loaded.size;
      for (const [exportName, value] of Object.entries(declarations)) {
        if (!isContract(value)) continue;
        const previous = loaded.get(exportName);
        if (previous)
          throw new Error(
            `Duplicate contract export ${exportName} in ${previous.module} and ${module}.`,
          );
        loaded.set(exportName, { exportName, module, contract: value });
      }
      if (loaded.size === before)
        throw new Error(`${module} exports no operation contracts.`);
    }
    return [...loaded.values()].sort((a, b) =>
      a.exportName.localeCompare(b.exportName),
    );
  })();
  return cachedContracts;
};

let cachedOperations: Promise<Map<string, DeclaredOperation>> | undefined;

/**
 * Every declared operation id with its kind. A second declaration of the same
 * id is a fail-fast error: whichever schema the single handler used would win
 * silently otherwise.
 */
const collectDeclaredOperations = (): Promise<
  Map<string, DeclaredOperation>
> => {
  cachedOperations ??= (async () => {
    const byOperation = new Map<string, DeclaredOperation>();
    for (const { exportName, contract } of await loadContracts()) {
      for (const [member, definition] of Object.entries(contract.ops)) {
        const operation = `${contract.domain}.${member}`;
        const exposure = definition.exposure ?? contract.exposure;
        const existing = byOperation.get(operation);
        if (existing)
          throw new Error(
            `${operation} is declared more than once: ${existing.exportName} and ${exportName}. Each operation id may have exactly one contract member.`,
          );
        byOperation.set(operation, {
          kind: definition.kind,
          ...(exposure === undefined ? {} : { exposure }),
          observability: {
            entities: [...(definition.observability?.entities ?? [])],
            productPhases: [...(definition.observability?.productPhases ?? [])],
          },
          exportName,
          member,
        });
      }
    }
    return byOperation;
  })();
  return cachedOperations;
};

/** Resolve an `implement*Domain` argument to its contract. */
const resolveContractBinding = async (
  path: string,
  implementer: string,
  bindings: Map<string, { source: string; imported: string }>,
  identifier: string,
): Promise<LoadedContract> => {
  const binding = bindings.get(identifier);
  if (!binding)
    throw new Error(
      `${relative(ROOT, path)} must pass a named contract import to ${implementer}.`,
    );
  const loaded = (await loadContracts()).find(
    (candidate) =>
      candidate.exportName === binding.imported &&
      candidate.module === binding.source,
  );
  if (!loaded)
    throw new Error(
      `${relative(ROOT, path)} implements ${identifier}, but ${binding.source} does not export a contract named ${binding.imported}.`,
    );
  return loaded;
};

/**
 * The two implementer tables, and the descriptor table each one reads from.
 * A member's declared kind decides which implementer owns it, so implementing
 * a subscription with `implementOperationDomain` (or the reverse) fails here
 * rather than at whichever runtime first notices the shape mismatch.
 */
const IMPLEMENTERS = {
  implementOperationDomain: {
    table: "operations",
  },
  implementSubscriptionDomain: { table: "streams" },
} as const satisfies Record<string, { table: string }>;
type ImplementerName = keyof typeof IMPLEMENTERS;

const implementerForKind = (kind: Kind): ImplementerName =>
  kind === "subscription"
    ? "implementSubscriptionDomain"
    : "implementOperationDomain";

const isImplementer = (name: string | undefined): name is ImplementerName =>
  name !== undefined && Object.hasOwn(IMPLEMENTERS, name);

export type CollectedHandlers = {
  /** `query` | `mutation` members, dispatched by `dispatchOperation`. */
  operations: Map<string, HandlerDefinition>;
  /** `subscription` members, dispatched by `dispatchWorkflowStream`. */
  subscriptions: Map<string, HandlerDefinition>;
};

let cachedHandlers: Promise<CollectedHandlers> | undefined;

/**
 * Handlers are exported `implementOperationDomain` / `implementSubscriptionDomain`
 * tables in server modules — a typed bijection with the contracts,
 * so discovery needs no filename convention and no string heuristics: compile
 * the tables into lazy adapters rather than maintaining a second handwritten
 * dispatcher registry.
 */
export const collectOperationHandlers = (): Promise<CollectedHandlers> => {
  cachedHandlers ??= (async () => {
    const collected: CollectedHandlers = {
      operations: new Map(),
      subscriptions: new Map(),
    };
    const { include, exclude } = readHandlerGlobs();
    for (const path of globFiles(include, exclude)) {
      if (!isServerModule(moduleSpecifier(path))) continue;
      const source = readSource(path);
      if (
        !source.includes("implementOperationDomain") &&
        !source.includes("implementSubscriptionDomain")
      )
        continue;
      const program = parseFile(path);
      const bindings = importBindings(program.body);
      for (const statement of program.body) {
        const declaration =
          statement.type === "ExportNamedDeclaration"
            ? statement.declaration
            : undefined;
        if (declaration?.type !== "VariableDeclaration") continue;
        for (const variable of declaration.declarations)
          await collectHandlerVariable(path, variable, bindings, collected);
      }
    }
    return collected;
  })();
  return cachedHandlers;
};

function registerHandler(
  collected: CollectedHandlers,
  kind: Kind,
  operation: string,
  definition: HandlerDefinition,
): void {
  const handlers =
    kind === "subscription" ? collected.subscriptions : collected.operations;
  const existing =
    collected.operations.get(operation) ??
    collected.subscriptions.get(operation);
  if (existing)
    throw new Error(
      `Duplicate browser operation ${operation}: ${existing.module}.${existing.exportName} and ${definition.module}.${definition.exportName}`,
    );
  handlers.set(operation, definition);
}

async function collectHandlerVariable(
  path: string,
  variable: Extract<
    Program["body"][number],
    { type: "VariableDeclaration" }
  >["declarations"][number],
  bindings: Map<string, { source: string; imported: string }>,
  collected: CollectedHandlers,
): Promise<void> {
  const id = variable.id;
  const implementation = variable.init;
  if (id.type !== "Identifier" || implementation?.type !== "CallExpression")
    return;
  const implementer = calledName(implementation.callee);
  if (!isImplementer(implementer)) return;
  const [contractArg, tableArg] = implementation.arguments;
  if (
    contractArg?.type !== "Identifier" ||
    tableArg?.type !== "ObjectExpression"
  )
    throw new Error(
      `Unable to compile ${relative(ROOT, path)}:${id.name} — ${implementer} takes an imported contract identifier and an inline handler table.`,
    );
  const { contract } = await resolveContractBinding(
    path,
    implementer,
    bindings,
    contractArg.name,
  );
  for (const property of tableArg.properties) {
    if (property.type !== "Property") continue;
    const memberName = propertyName(property.key);
    if (memberName === undefined) continue;
    const member = contract.ops[memberName];
    if (!member)
      throw new Error(
        `${relative(ROOT, path)}:${id.name} implements ${contract.domain}.${memberName}, which ${contractArg.name} does not declare.`,
      );
    if (implementerForKind(member.kind) !== implementer)
      throw new Error(
        `${relative(ROOT, path)}:${id.name} implements ${contract.domain}.${memberName} with ${implementer}, but its contract declares it as a ${member.kind}.`,
      );
    registerHandler(
      collected,
      member.kind,
      `${contract.domain}.${memberName}`,
      {
        module: moduleSpecifier(path),
        exportName: id.name,
        member: memberName,
      },
    );
  }
}

/**
 * The registry: every declared operation, with the kind its contract gave it.
 * A declared operation nobody implements is a broken client call, not a type
 * puzzle, so it fails here, earlier and more clearly than the generated
 * loader's `satisfies` exhaustiveness failure (which stays as belt-and-braces).
 */
export const collectOperations = async (): Promise<
  Map<
    string,
    {
      kind: Kind;
      exposure?: "capability" | "view" | "internal";
      observability: OperationObservability;
    }
  >
> => {
  const declarations = await collectDeclaredOperations();
  const handlers = await collectOperationHandlers();
  for (const [operation, declared] of declarations) {
    const implementer = implementerForKind(declared.kind);
    const table =
      declared.kind === "subscription"
        ? handlers.subscriptions
        : handlers.operations;
    if (!table.has(operation)) {
      throw new Error(
        `${operation} is declared by ${declared.exportName} but has no ${implementer} handler in a server module. Implement the member or delete the declaration.`,
      );
    }
  }
  for (const path of globFiles(OVERRIDE_GLOB))
    assertClientSafeImports(path, true);
  return new Map(
    [...declarations].map(([operation, declared]) => [
      operation,
      {
        kind: declared.kind,
        ...(declared.exposure === undefined
          ? {}
          : { exposure: declared.exposure }),
        observability: declared.observability,
      },
    ]),
  );
};

/**
 * Full-tree invariant invoked by repo-invariants: generation scans bounded
 * globs so unrelated edits keep the cached snapshot, while this pass rejects
 * misplaced contracts/handlers and unsafe browser imports anywhere in src.
 */
export const assertOperationDiscoveryInvariants = (): void => {
  const contractPaths = new Set(globFiles(CONTRACT_GLOBS));
  const overridePaths = new Set(globFiles(OVERRIDE_GLOB));
  const { include, exclude } = readHandlerGlobs();
  const handlerPaths = new Set(
    globFiles(include, exclude).filter((path) =>
      isServerModule(moduleSpecifier(path)),
    ),
  );
  for (const path of globFiles("**/*.{ts,tsx,js,jsx}")) {
    if (!contractPaths.has(path) && hasTopLevelCall(path, ["defineContract"])) {
      throw new Error(
        `${moduleSpecifier(path)} must declare operations in a *.contract.ts module under contracts/ or domains/<name>/.`,
      );
    }
    const misplacedImplementer = !handlerPaths.has(path)
      ? hasTopLevelCall(path, Object.keys(IMPLEMENTERS))
      : undefined;
    if (misplacedImplementer) {
      throw new Error(
        `${moduleSpecifier(path)} calls ${misplacedImplementer} outside a server handler module matched by ${HANDLER_LOADER_REL}.`,
      );
    }
    assertClientSafeImports(path, overridePaths.has(path));
  }
};

/** Every capability and view operation is reachable through shared HTTP. */
export const collectOperationIds = async (): Promise<string[]> => {
  const ids: string[] = [];
  for (const [operation, declared] of await collectDeclaredOperations()) {
    if (declared.kind === "subscription") continue;
    if (declared.exposure === undefined)
      throw new Error(`${operation} must declare an exposure kind.`);
    if (declared.exposure !== "internal") ids.push(operation);
  }
  return ids;
};
