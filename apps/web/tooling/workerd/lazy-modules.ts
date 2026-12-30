/**
 * Loads each Worker module when a request first uses one of its bindings.
 *
 * A static import compiles and evaluates its whole graph before any of it
 * runs, so a cold request paid for every entity because one module names them
 * all. This pass rewrites the built chunks: an import becomes a memoised
 * `require` of the same chunk, and each use of a binding goes through it
 * (React Native calls this inline requires). workerd's module registry
 * evaluates a required ES module synchronously, inside a request too.
 *
 *     import { n as x, r as init_x } from "./x.js";   // before
 *     init_x(); … x.list(db)
 *
 *     function __lz0() { … require("./x.js") … }      // after
 *     … __lz0().n.list(db)
 *
 * An object property that is only an imported binding becomes a getter, so
 * `{ product: productFields, vendor: vendorFields }` loads the entity read.
 *
 * Evaluation order changes, so a module may not rely on another having run.
 * The pass keeps what does rely on it: the entry's own static closure, bare
 * side-effect imports, and REGISTRATIONS below. A build fails on a new
 * registration, or on a module that assigns to another module's binding.
 */

import { parse } from "@babel/parser";
import traverseModule, { type NodePath } from "@babel/traverse";
import { decode, encode } from "@jridgewell/sourcemap-codec";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { walkFiles } from "cubby/tooling/tree-digest";

const RUNTIME_CHUNK = "assets/rolldown-runtime.js";
const PREFIX = "__lz";
const DYNAMIC_IMPORT =
  /import\(\s*["'`](\.[^"'`]+)["'`]\s*\)(?:\.then\(\(?([\w$]+)\)?\s*=>\s*(\((?:\2\.[\w$]+\(\),\s*)*\2\.[\w$]+\)|\2\.[\w$]+)\))?/gu;

/**
 * Functions a module calls while it evaluates to change another module's
 * state. "own" is state that only the registering module needs. Otherwise the
 * registering module loads together with the chunk that reads the state.
 */
const REGISTRATIONS: Readonly<Record<string, string>> = {
  installFeatures: "own",
  registerAttributeIcons: "own",
  registerFeaturePluginLoader: "assets/entity/plugin-loader-core.js",
  registerMediaBlobStorage: "own",
  registerRetainedProductReconsiderationCommit:
    "assets/domains/product/server/repo/crud.js",
  registerSessionResourceCleanup: "own",
  registerWasmModuleTelemetry: "own",
  setWasmMemorySnapshotProvider: "own",
  setWasmTrapReporter: "own",
};

type Edit = { start: number; end: number; text: string };
type Reference = {
  start: number;
  end: number;
  /** Source around the binding access. */
  wrap: readonly [before: string, after: string];
};
type ChunkImport = {
  start: number;
  end: number;
  specifier: string;
  target: string;
  names: {
    imported: string;
    local: string;
    references: Reference[];
    /** Every use is a plain call, as Rolldown emits for `init_*`. */
    onlyCalled: boolean;
  }[];
};
type Chunk = {
  file: string;
  code: string;
  imports: ChunkImport[];
  /** Exported name to local name. */
  exports: Map<string, string>;
  /** Rolldown's `init_*` functions, which evaluate the chunk's modules. */
  inits: string[];
  /** Chunks whose bindings this chunk assigns to while it evaluates. */
  patches: Set<string>;
  /** Imported functions this chunk calls for effect while it evaluates. */
  calls: { target: string; imported: string }[];
  importsEnd: number;
  /** Schemas whose binding was tree-shaken but whose construction was not. */
  unused: { start: number; end: number }[];
  /** Module constants to evaluate on first use, by local name. */
  constants: Map<string, Constant>;
};
/** `X = value` in a module initializer, with every other use of `X`. */
type Constant = {
  start: number;
  valueStart: number;
  end: number;
  references: Reference[];
};

function parseChunk(file: string, code: string) {
  return parse(code, { sourceType: "module", sourceFilename: file });
}

function exportedNames(ast: ReturnType<typeof parseChunk>) {
  const names = new Map<string, string>();
  for (const node of ast.program.body) {
    if (node.type !== "ExportNamedDeclaration") continue;
    for (const specifier of node.specifiers) {
      if (specifier.type !== "ExportSpecifier") continue;
      const { exported, local } = specifier;
      names.set(
        exported.type === "Identifier" ? exported.name : exported.value,
        local.type === "Identifier" ? local.name : local.value,
      );
    }
  }
  return names;
}

/** Chunks whose module constants are declarations, so their order is free. */
const DEFERRED_CONSTANTS = /^assets\/(?!vendor\/|rolldown)/u;
/** Values that cost nothing to evaluate, and functions. */
const SIMPLE_VALUE =
  /^(?:ArrowFunctionExpression|FunctionExpression|(?:BigInt|Boolean|Null|Numeric|RegExp|String)Literal|UnaryExpression)$/u;

/** `__esmMin`, the runtime helper that makes an `init_*` function run once. */
function findInitHelper(runtime: string): string {
  const exports = exportedNames(parseChunk(RUNTIME_CHUNK, runtime));
  for (const [exported, local] of exports)
    if (/^__esm(?:Min)?$/u.test(local)) return exported;
  throw new Error(`${RUNTIME_CHUNK} no longer exports Rolldown's __esmMin`);
}

function analyzeChunk(
  file: string,
  code: string,
  initHelper: string,
  isChunk: (target: string) => boolean,
): Chunk {
  if (code.includes(PREFIX))
    throw new Error(`${file} already uses the ${PREFIX} prefix`);
  const ast = parseChunk(file, code);
  const chunk: Chunk = {
    file,
    code,
    imports: [],
    exports: exportedNames(ast),
    inits: [],
    patches: new Set(),
    calls: [],
    importsEnd: 0,
    unused: [],
    constants: new Map(),
  };
  let program: NodePath<typeof ast.program> | undefined;
  traverseModule(ast, {
    Program(at) {
      program = at;
      at.stop();
    },
  });
  if (!program) throw new Error(`Cannot analyze ${file}`);
  const { scope } = program;

  /** Imported binding to the chunk it comes from. */
  const origin = new Map<string, string>();
  const importedName = new Map<string, string>();
  let initLocal: string | undefined;
  for (const node of ast.program.body) {
    if (node.type !== "ImportDeclaration") continue;
    chunk.importsEnd = node.end!;
    const specifier = node.source.value;
    if (!specifier.startsWith(".")) continue;
    const target = path.posix.join(path.posix.dirname(file), specifier);
    if (!isChunk(target)) continue;
    for (const item of node.specifiers) {
      if (item.type !== "ImportSpecifier")
        throw new Error(`Unexpected ${item.type} of ${target} in ${file}`);
      const imported =
        item.imported.type === "Identifier"
          ? item.imported.name
          : item.imported.value;
      origin.set(item.local.name, target);
      importedName.set(item.local.name, imported);
      if (target === RUNTIME_CHUNK && imported === initHelper)
        initLocal = item.local.name;
    }
    chunk.imports.push({
      start: node.start!,
      end: node.end!,
      specifier,
      target,
      names: node.specifiers.map((item) => ({
        imported:
          item.type === "ImportSpecifier" && item.imported.type === "Identifier"
            ? item.imported.name
            : "",
        local: item.local.name,
        references: [],
        onlyCalled: true,
      })),
    });
  }

  const isInitBody = (fn: NodePath): boolean =>
    !!fn.parentPath?.isCallExpression() &&
    fn.parentPath.node.callee.type === "Identifier" &&
    fn.parentPath.node.callee.name === initLocal;
  const runsOnEvaluation = (at: NodePath): boolean => {
    const fn = at.getFunctionParent();
    return fn === null || isInitBody(fn);
  };
  const reference = (at: NodePath): Reference => {
    const { node, parent, parentPath } = at;
    const start = node.start!;
    const end = node.end!;
    if (parent.type === "ObjectProperty" && at.key === "value") {
      const key = parent.shorthand
        ? code.slice(start, end)
        : code.slice(parent.key.start!, parent.key.end!);
      const span = { start: parent.start!, end: parent.end! };
      const literal = parentPath.parentPath;
      if (
        literal.isObjectExpression() &&
        // V8 can move a key when a getter and a spread both define it.
        literal.node.properties.every(({ type }) => type !== "SpreadElement") &&
        !parent.computed &&
        !/^["'`]?__proto__["'`]?$/u.test(key) &&
        runsOnEvaluation(at)
      )
        return { ...span, wrap: [`get ${key}(){return `, "}"] };
      if (parent.shorthand) return { ...span, wrap: [`${key}:`, ""] };
    }
    const called =
      ((parent.type === "CallExpression" ||
        parent.type === "OptionalCallExpression") &&
        parent.callee === node) ||
      parent.type === "TaggedTemplateExpression";
    // `(0, module.binding)(…)` keeps `this` undefined, as for the import.
    return { start, end, wrap: [called ? "(0," : "(", ")"] };
  };
  for (const imported of chunk.imports) {
    if (imported.target === RUNTIME_CHUNK) continue;
    for (const name of imported.names) {
      const binding = scope.getBinding(name.local);
      if (!binding) throw new Error(`Unbound import ${name.local} in ${file}`);
      for (const at of binding.referencePaths) {
        name.references.push(reference(at));
        if (at.parent.type !== "CallExpression" || at.key !== "callee")
          name.onlyCalled = false;
      }
    }
  }

  /** The import whose binding an expression such as `X.prototype.as` starts at. */
  const originOf = (node: { type: string } | null | undefined) => {
    let at = node as { type: string; object?: unknown; name?: string } | null;
    while (at?.type === "MemberExpression")
      at = at.object as { type: string } | null;
    return at?.type === "Identifier" ? origin.get(at.name!) : undefined;
  };
  const noteChanges = (node: { type: string }): void => {
    const expression = node as typeof node & {
      expressions?: { type: string }[];
      left?: { type: string };
      callee?: { type: string };
      arguments?: { type: string }[];
    };
    if (node.type === "SequenceExpression")
      return expression.expressions!.forEach(noteChanges);
    if (
      node.type === "AssignmentExpression" &&
      expression.left!.type === "MemberExpression"
    ) {
      const target = originOf(expression.left);
      if (target) chunk.patches.add(target);
    }
    if (node.type === "CallExpression") {
      const target = originOf(expression.callee);
      if (target && expression.callee!.type === "Identifier")
        chunk.calls.push({
          target,
          imported: importedName.get(
            (expression.callee as { type: string; name: string }).name,
          )!,
        });
      const method = expression.callee as { property?: { name?: string } };
      // Zod's global registry only ever describes the schema passed to it.
      if (
        target &&
        !target.startsWith("assets/vendor/zod/") &&
        /^(?:add|push|set)$/u.test(method.property?.name ?? "")
      )
        chunk.patches.add(target);
    }
  };
  const assigned: {
    name: string;
    start: number;
    value: { type: string; start?: number | null; end?: number | null };
  }[] = [];
  const noteAssignments = (node: { type: string }): void => {
    const expression = node as typeof node & {
      start: number;
      operator?: string;
      expressions?: { type: string }[];
      left?: { type: string; name?: string };
      right?: { type: string };
    };
    if (node.type === "SequenceExpression")
      return expression.expressions!.forEach(noteAssignments);
    if (
      node.type === "AssignmentExpression" &&
      expression.operator === "=" &&
      expression.left!.type === "Identifier"
    )
      assigned.push({
        name: expression.left!.name!,
        start: expression.start,
        value: expression.right!,
      });
  };
  /** `z.object({…}).strict()`: building a schema only makes that schema. */
  const isSchema = (node: { type: string }): boolean => {
    const expression = node as typeof node & {
      callee?: { type: string; name?: string };
      object?: { type: string };
    };
    if (node.type === "MemberExpression") return isSchema(expression.object!);
    if (node.type !== "CallExpression") return false;
    const callee = expression.callee!;
    return callee.type === "Identifier"
      ? origin.get(callee.name!)?.startsWith("assets/vendor/zod/") === true
      : isSchema(callee);
  };
  const noteUnused = (node: { type: string }): void => {
    const expression = node as typeof node & {
      start: number;
      end: number;
      expressions?: { type: string }[];
    };
    if (node.type === "SequenceExpression")
      return expression.expressions!.forEach(noteUnused);
    if (isSchema(node))
      chunk.unused.push({ start: expression.start, end: expression.end });
  };
  const noteStatements = (statements: readonly { type: string }[]) => {
    for (const statement of statements)
      if (statement.type === "ExpressionStatement") {
        const { expression } = statement as typeof statement & {
          expression: { type: string };
        };
        noteChanges(expression);
        noteAssignments(expression);
        noteUnused(expression);
      }
  };
  noteStatements(ast.program.body);
  if (initLocal) {
    for (const at of scope.getBinding(initLocal)!.referencePaths) {
      const call = at.parentPath;
      if (!call?.isCallExpression()) continue;
      const body = call.node.arguments[0];
      if (body?.type !== "ArrowFunctionExpression")
        throw new Error(`Unexpected module initializer in ${file}`);
      if (body.async)
        throw new Error(
          `${file} awaits at top level, so it cannot be required`,
        );
      if (body.body.type === "BlockStatement") noteStatements(body.body.body);
      else {
        noteChanges(body.body);
        noteAssignments(body.body);
        noteUnused(body.body);
      }
      const holder = call.parent;
      const name =
        holder.type === "AssignmentExpression"
          ? holder.left
          : holder.type === "VariableDeclarator"
            ? holder.id
            : undefined;
      if (name?.type !== "Identifier" || !scope.hasOwnBinding(name.name))
        throw new Error(`Unnamed module initializer in ${file}`);
      chunk.inits.push(name.name);
    }
  }

  if (DEFERRED_CONSTANTS.test(file)) {
    const bindings = Object.entries(scope.bindings);
    const writes = bindings.flatMap(([name, binding]) =>
      binding.constantViolations.map(({ node }) => ({ name, at: node.start! })),
    );
    const mutableReads = bindings.flatMap(([, binding]) =>
      binding.constantViolations.length > 1
        ? binding.referencePaths
            .filter(runsOnEvaluation)
            .map(({ node }) => node.start!)
        : [],
    );
    for (const { name, start, value } of assigned) {
      const binding = scope.getOwnBinding(name);
      if (
        binding?.constantViolations.length !== 1 ||
        binding.path.isFunctionDeclaration() ||
        SIMPLE_VALUE.test(value.type)
      )
        continue;
      const valueStart = value.start!;
      const end = value.end!;
      const inside = (at: number) => at >= valueStart && at < end;
      if (writes.some(({ at }) => inside(at)) || mutableReads.some(inside))
        continue;
      chunk.constants.set(name, {
        start,
        valueStart,
        end,
        references: binding.referencePaths
          .filter(({ parent }) => parent.type !== "ExportSpecifier")
          .map(reference),
      });
    }
  }
  return chunk;
}

function applyEdits(code: string, edits: readonly Edit[]): string {
  let result = "";
  let at = 0;
  for (const edit of edits) {
    if (edit.start < at) throw new Error("Overlapping module edits");
    result += code.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return result + code.slice(at);
}

/** Moves each mapped position by the edits before it on its line. */
function shiftMappings(
  mappings: string,
  code: string,
  edits: readonly Edit[],
): string {
  const lineStarts = [0];
  for (let at = code.indexOf("\n"); at !== -1; at = code.indexOf("\n", at + 1))
    lineStarts.push(at + 1);
  const lines = decode(mappings);
  let next = 0;
  for (const [line, segments] of lines.entries()) {
    const start = lineStarts[line];
    if (start === undefined) break;
    const lineEnd = lineStarts[line + 1] ?? Infinity;
    let delta = 0;
    for (const segment of segments) {
      const offset = start + segment[0];
      while (next < edits.length && edits[next]!.end <= offset) {
        const edit = edits[next++]!;
        delta += edit.text.length - (edit.end - edit.start);
      }
      const inside = edits[next];
      segment[0] =
        inside && inside.start < offset
          ? inside.start - start + delta
          : segment[0] + delta;
    }
    while (next < edits.length && edits[next]!.end < lineEnd) next++;
  }
  return encode(lines);
}

/** Chunks to load after another chunk, because they register with it. */
function findRegistrations(
  chunks: ReadonlyMap<string, Chunk>,
  entry: ReadonlySet<string>,
) {
  const loadsAfter = new Map<string, Set<string>>();
  for (const { file, patches, calls } of chunks.values()) {
    if (entry.has(file)) continue;
    if (patches.size > 0)
      throw new Error(
        `${file} assigns to a binding of ${[...patches].join(", ")}; make that module own the change`,
      );
    for (const { target, imported } of calls) {
      const name = chunks.get(target)!.exports.get(imported)!;
      if (!/^(?:add|configure|install|register|set)[A-Z]/u.test(name)) continue;
      const reader = REGISTRATIONS[name];
      if (reader === undefined)
        throw new Error(
          `${file} calls ${name}() while it evaluates; add it to REGISTRATIONS in lazy-modules.ts`,
        );
      if (reader === "own") continue;
      if (!chunks.has(reader) || entry.has(reader))
        throw new Error(
          `${reader}, which reads ${name}(), is not a lazy chunk`,
        );
      const loads = loadsAfter.get(reader) ?? new Set();
      loadsAfter.set(reader, loads.add(file));
    }
  }
  return loadsAfter;
}

/**
 * Exports read straight off a chunk, which must hold values. An `import()`
 * hands out the chunk's own exports.
 */
function findExposedExports(
  chunks: ReadonlyMap<string, Chunk>,
  planned: readonly { chunk: Chunk; lazy: readonly ChunkImport[] }[],
) {
  const exposed = new Map<string, Set<string> | "all">();
  const expose = (file: string, names: Iterable<string> | "all") => {
    const known = exposed.get(file) ?? new Set<string>();
    if (names === "all" || known === "all") exposed.set(file, "all");
    else exposed.set(file, new Set([...known, ...names]));
  };
  for (const { chunk, lazy } of planned) {
    for (const [, target, parameter, body] of chunk.code.matchAll(
      DYNAMIC_IMPORT,
    )) {
      const imported = path.posix.join(path.posix.dirname(chunk.file), target!);
      if (!chunks.has(imported)) continue;
      expose(
        imported,
        parameter
          ? [...body!.matchAll(/([\w$]+)\.([\w$]+)/gu)].map(
              ([, , name]) => name!,
            )
          : "all",
      );
    }
    for (const imported of chunk.imports)
      if (!lazy.includes(imported))
        expose(
          imported.target,
          imported.names.map((name) => name.imported),
        );
  }
  return exposed;
}

/** Rewrites a built Worker bundle in place. */
export function loadModulesOnFirstUse(bundleDir: string): void {
  const startedAt = performance.now();
  const files = walkFiles(bundleDir)
    .filter((file) => file.endsWith(".js"))
    .map((file) => path.relative(bundleDir, file).split(path.sep).join("/"));
  const known = new Set(files);
  const read = (file: string) =>
    readFileSync(path.join(bundleDir, file), "utf8");
  const initHelper = findInitHelper(read(RUNTIME_CHUNK));
  const chunks = new Map(
    files.map((file) => [
      file,
      analyzeChunk(file, read(file), initHelper, (target) => known.has(target)),
    ]),
  );

  // Every isolate evaluates these before it answers, so they stay as they are.
  const entry = new Set(["index.js", RUNTIME_CHUNK]);
  for (const file of entry)
    for (const { target } of chunks.get(file)!.imports) entry.add(target);

  const loadsAfter = findRegistrations(chunks, entry);
  const lazyTargets = new Set<string>();
  const staticTargets = new Set<string>();
  const planned = [...chunks.values()].map((chunk) => {
    const reexported = new Set(chunk.exports.values());
    const lazy = chunk.imports.filter(({ target, names }) => {
      const isLazy =
        !entry.has(target) &&
        names.length > 0 &&
        !names.some(({ local }) => reexported.has(local));
      (isLazy ? lazyTargets : staticTargets).add(target);
      return isLazy;
    });
    return { chunk, lazy };
  });
  for (const target of loadsAfter.keys())
    if (staticTargets.has(target))
      throw new Error(
        `${target} is imported statically, so ${[...loadsAfter.get(target)!].join(", ")} cannot load after it`,
      );

  const exposed = findExposedExports(chunks, planned);
  let deferred = 0;
  for (const chunk of chunks.values()) {
    if (entry.has(chunk.file)) chunk.constants.clear();
    const names = exposed.get(chunk.file);
    for (const [exported, local] of chunk.exports)
      if (names === "all" || names?.has(exported))
        chunk.constants.delete(local);
    deferred += chunk.constants.size;
  }

  let rewritten = 0;
  for (const { chunk, lazy } of planned) {
    const edits: Edit[] = [];
    const loaders: string[] = [];
    let dropsInit = false;
    for (const imported of lazy) {
      edits.push({ start: imported.start, end: imported.end, text: "" });
      const { inits, exports, constants } = chunks.get(imported.target)!;
      const loader = `${PREFIX}${loaders.length}`;
      let used = false;
      for (const name of imported.names) {
        const isInit = inits.includes(exports.get(name.imported) ?? "");
        if (isInit && !name.onlyCalled)
          throw new Error(
            `${chunk.file} holds the initializer of ${imported.target}`,
          );
        for (const { start, end, wrap } of name.references) {
          if (isInit) {
            // The first use evaluates the module, so its importer need not.
            edits.push({ start, end, text: `${PREFIX}n` });
            dropsInit = true;
            continue;
          }
          used = true;
          edits.push({
            start,
            end,
            text: wrap.join(
              constants.has(exports.get(name.imported)!)
                ? `${loader}().${PREFIX}g${name.imported}()`
                : `${loader}().${name.imported}`,
            ),
          });
        }
      }
      if (used)
        loaders.push(
          `var ${loader}m;function ${loader}(){return ${loader}m||(${loader}m=${PREFIX}r(${JSON.stringify(imported.specifier)}),${loader}m.${PREFIX}i?.(),${loader}m)}`,
        );
    }
    if (!entry.has(chunk.file))
      for (const { start, end } of chunk.unused)
        edits.push(
          { start, end: start, text: "0&&(" },
          { start: end, end, text: ")" },
        );
    const accessors: string[] = [];
    for (const [name, constant] of chunk.constants) {
      const pending = `${PREFIX}f${name}`;
      const access = `${PREFIX}g${name}`;
      edits.push(
        { start: constant.valueStart, end: constant.valueStart, text: `()=>(` },
        { start: constant.end, end: constant.end, text: ")" },
        {
          start: constant.start,
          end: constant.start + name.length,
          text: pending,
        },
      );
      for (const { start, end, wrap } of constant.references)
        edits.push({ start, end, text: wrap.join(`${access}()`) });
      accessors.push(
        `var ${pending};function ${access}(){if(${pending}){let e=${pending};${pending}=void 0;try{${name}=e()}catch(t){throw ${pending}=e,t}}return ${name}}`,
      );
    }
    const deferredExports = [...chunk.exports].filter(([, local]) =>
      chunk.constants.has(local),
    );
    if (deferredExports.length > 0)
      accessors.push(
        `export{${deferredExports.map(([exported, local]) => `${PREFIX}g${local} as ${PREFIX}g${exported}`).join(",")}};`,
      );
    const after = [...(loadsAfter.get(chunk.file) ?? [])];
    const isTarget = lazyTargets.has(chunk.file) || after.length > 0;
    if (edits.length === 0 && !(isTarget && chunk.inits.length > 0)) continue;
    const usesRequire = loaders.length > 0 || after.length > 0;
    edits.push({
      start: chunk.importsEnd,
      end: chunk.importsEnd,
      text: [
        chunk.importsEnd > 0 ? ";" : "",
        usesRequire
          ? `import{createRequire as ${PREFIX}c}from"node:module";var ${PREFIX}r=${PREFIX}c(import.meta.url);`
          : "",
        dropsInit ? `function ${PREFIX}n(){}` : "",
        ...loaders,
        ...accessors,
        isTarget
          ? `export function ${PREFIX}i(){${[
              ...chunk.inits.map((name) => `${name}()`),
              ...after.map((file) => {
                const relative = path.posix.relative(
                  path.posix.dirname(chunk.file),
                  file,
                );
                return `${PREFIX}r(${JSON.stringify(relative.startsWith(".") ? relative : `./${relative}`)}).${PREFIX}i?.()`;
              }),
            ].join(";")}}`
          : "",
      ].join(""),
    });
    edits.sort(
      (a, b) =>
        a.start - b.start ||
        a.end - b.end ||
        (a.text === ")" ? -1 : b.text === ")" ? 1 : 0),
    );
    const file = path.join(bundleDir, chunk.file);
    writeFileSync(file, applyEdits(chunk.code, edits));
    rewritten++;
    if (!existsSync(`${file}.map`)) continue;
    const map = JSON.parse(readFileSync(`${file}.map`, "utf8")) as {
      mappings: string;
    };
    map.mappings = shiftMappings(map.mappings, chunk.code, edits);
    writeFileSync(`${file}.map`, JSON.stringify(map));
  }
  console.log(
    `[build-cf] ${rewritten} Worker modules and ${deferred} constants evaluate on first use (${Math.round(performance.now() - startedAt)}ms)`,
  );
}
