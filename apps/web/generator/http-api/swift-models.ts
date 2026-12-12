import { createHash } from "node:crypto";
import { generatedHeader } from "../artifacts.ts";
import type { EntityArtifacts } from "../entities/declarations.ts";
import type { NativeContract, NativeJsonSchema } from "./native-ir.ts";
import { swiftWireMatcher } from "./swift-wire-match.ts";

type Schema = NativeJsonSchema;
const pascal = (name: string): string =>
  name
    .replace(/Schema$/u, "")
    .split(/[^A-Za-z0-9]+/u)
    .map((part) => (part ? `${part[0]!.toUpperCase()}${part.slice(1)}` : ""))
    .join("");
const isAnonymousName = (name: string): boolean =>
  /^Schema[0-9a-f]{8}/u.test(name);
const isAnonymousRef = (ref: string): boolean =>
  /^native:\/\/(?:input|output)\/__shared#\/\$defs\/(?:__)?schema\d+$/u.test(
    ref,
  );
interface NullableSchema {
  schema: Schema;
  nullable: boolean;
}
export type SwiftModelBucket = "Shared" | "Domains1" | "Domains2" | "Domains3";

export const SWIFT_MODEL_BUCKETS: readonly SwiftModelBucket[] = [
  "Shared",
  "Domains1",
  "Domains2",
  "Domains3",
];

// Stable, LOC-balanced assignment of single-domain model groups across three
// parallel SwiftPM targets so edits to one domain never shuffle other buckets
// or invalidate their CAS entries. Unknown future domains hash deterministically.
const DOMAIN_BUCKETS: Readonly<Record<string, SwiftModelBucket>> = {
  photoImport: "Domains1",
  calendar: "Domains1",
  machinery: "Domains1",
  inventory: "Domains1",
  observability: "Domains1",
  dataQuality: "Domains1",
  "usda-food": "Domains1",
  imports: "Domains1",
  device: "Domains1",
  chatgpt: "Domains1",
  entityMedia: "Domains1",
  run: "Domains2",
  imageProcessing: "Domains2",
  entityReport: "Domains2",
  image: "Domains2",
  ai: "Domains2",
  auditLog: "Domains2",
  product: "Domains2",
  relatedness: "Domains2",
  location: "Domains2",
  upc: "Domains2",
  fieldAuthority: "Domains2",
  entity: "Domains3",
  fieldExplanation: "Domains3",
  recipe: "Domains3",
  meal: "Domains3",
  search: "Domains3",
  standingRules: "Domains3",
  purchaseImport: "Domains3",
  dashboard: "Domains3",
  task: "Domains3",
  financialTransaction: "Domains3",
  devicePush: "Domains3",
};

const bucketForDomain = (domain: string): SwiftModelBucket => {
  if (domain === "shared") return "Shared";
  const assigned = DOMAIN_BUCKETS[domain];
  if (assigned) return assigned;
  let hash = 2166136261;
  for (let i = 0; i < domain.length; i += 1) {
    hash ^= domain.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (["Domains1", "Domains2", "Domains3"] as const)[(hash >>> 0) % 3]!;
};

export interface SwiftModels {
  artifacts: EntityArtifacts[];
  types: ReadonlyMap<string, string>;
  names: readonly string[];
  /** The declaration a deduplicated alias names; any other name is its own. */
  canonical: (name: string) => string;
  /** The SwiftPM sub-target bucket that defines this model declaration. */
  bucketOf: (name: string) => SwiftModelBucket;
  /** The same models, limited to these roots and every model they name. */
  prune: (roots: Iterable<string>) => SwiftModels;
}
const literal = (value: string) => JSON.stringify(value);
const caseName = (value: string) => {
  const words = /^[A-Z0-9_]+$/u.test(value) ? value.toLowerCase() : value;
  return words
    .replace(/[^A-Za-z0-9]+([A-Za-z0-9])/gu, (_, letter: string) =>
      letter.toUpperCase(),
    )
    .replace(/^[A-Z]/u, (letter) => letter.toLowerCase());
};
const identifier = (value: string) =>
  `\`${value.replace(/[^A-Za-z0-9_]/gu, "_")}\``;

// One model file per domain until it outgrows this, so the Swift driver can
// spread a large domain across several frontend jobs.
const MAX_MODEL_FILE_LINES = 2000;
const chunkSources = (sources: readonly string[]): string[][] => {
  const sizes = sources.map((source) => source.split("\n").length + 1);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const count = Math.ceil(total / MAX_MODEL_FILE_LINES);
  const target = total / count;
  const chunks: string[][] = [];
  let lines = 0;
  for (const [index, source] of sources.entries()) {
    // A declaration joins the chunk holding most of it, so chunks stay even.
    if (
      chunks.length === 0 ||
      (chunks.length < count && lines + sizes[index]! / 2 > target)
    ) {
      chunks.push([]);
      lines = 0;
    }
    chunks.at(-1)!.push(source);
    lines += sizes[index]!;
  }
  return chunks;
};

// String literals and backticked names are data, never type references.
const SWIFT_TOKEN = /"(?:[^"\\]|\\.)*"|`[^`]*`|[A-Za-z_][A-Za-z0-9_]*/gu;
const TYPEALIAS = /^public typealias [A-Za-z_][A-Za-z0-9_]* = (.+)$/su;

/**
 * Collapses declarations whose source differs only in their own name, and in
 * names already collapsed, into one declaration plus `public typealias`es, and
 * returns each alias's canonical name. Names in `pinned` (handwritten Swift)
 * stay nominal types: an extension or overload there may tell them apart.
 */
function deduplicateDeclarations(
  declarations: Map<string, string>,
  dependencies: Map<string, Set<string>>,
  pinned: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const aliases = new Map<string, string>();
  for (const [name, source] of declarations) {
    const target = TYPEALIAS.exec(source)?.[1];
    if (target !== undefined) aliases.set(name, target);
  }
  const merged = new Map<string, string>();
  const canonicalOf = (name: string): string => {
    let current = name;
    for (let next = merged.get(current); next; next = merged.get(current))
      current = next;
    return current;
  };
  // An existing alias stands for its target, so two declarations that spell
  // the same type through different aliases still match.
  const shape = (text: string, self: string, depth = 0): string => {
    if (depth > 32) throw new Error(`${self}: typealias chain too deep`);
    return text.replace(SWIFT_TOKEN, (token) => {
      if (token.startsWith('"') || token.startsWith("`")) return token;
      const alias = aliases.get(token);
      if (alias !== undefined) return `(${shape(alias, self, depth + 1)})`;
      if (!declarations.has(token)) return token;
      const target = canonicalOf(token);
      return target === self ? "Self" : target;
    });
  };
  const candidates = [...declarations.keys()]
    .filter((name) => !aliases.has(name))
    .sort(
      (left, right) =>
        Number(isAnonymousName(left)) - Number(isAnonymousName(right)) ||
        left.localeCompare(right),
    );
  // Children collapse before the parents that name them, one level per pass.
  for (let changed = true; changed;) {
    changed = false;
    const shapes = new Map<string, string[]>();
    for (const name of candidates) {
      if (merged.has(name)) continue;
      const key = shape(declarations.get(name)!, name);
      shapes.set(key, [...(shapes.get(key) ?? []), name]);
    }
    for (const names of shapes.values()) {
      const primary = names.find((name) => pinned.has(name)) ?? names[0]!;
      for (const name of names) {
        if (name === primary || pinned.has(name)) continue;
        merged.set(name, primary);
        changed = true;
      }
    }
  }
  const canonical = new Map<string, string>();
  for (const name of merged.keys()) {
    const target = canonicalOf(name);
    canonical.set(name, target);
    declarations.set(name, `public typealias ${name} = ${target}`);
    dependencies.set(name, new Set([target]));
  }
  // A kept declaration that now names an alias of itself would gain a stored
  // cycle that `@NativeIndirect` never saw.
  for (const name of candidates) {
    if (merged.has(name)) continue;
    for (const [token] of declarations.get(name)!.matchAll(SWIFT_TOKEN))
      if (canonical.get(token) === name)
        throw new Error(
          `${name}: deduplication made ${token} self-referential`,
        );
  }
  return canonical;
}

/** A constrained Swift model emitter: unsupported wire shapes fail generation. */
export function renderSwiftModels(
  contract: NativeContract,
  pinnedNames: ReadonlySet<string> = new Set(),
): SwiftModels {
  type RenderMode = {
    readonly decode: boolean;
    readonly encode: boolean;
    readonly init: boolean;
  };
  const declarations = new Map<string, string>();
  const declarationRenderers = new Map<string, (mode: RenderMode) => string>();
  const codablePinned = new Set<string>();
  const constructiblePinned = new Set<string>();
  const declarationSchemas = new Map<string, string>();
  const nominalPinned = new Set<string>(pinnedNames);
  const singleConstScalar = (
    schema: Schema,
  ): { swiftType: string; swiftLiteral: string } | undefined => {
    const value =
      schema.const !== undefined
        ? schema.const
        : schema.enum?.length === 1
          ? schema.enum[0]
          : undefined;
    if (value === undefined || value === null) return undefined;
    if (typeof value === "string")
      return { swiftType: "String", swiftLiteral: literal(value) };
    if (typeof value === "number")
      return { swiftType: "Double", swiftLiteral: JSON.stringify(value) };
    if (typeof value === "boolean")
      return { swiftType: "Bool", swiftLiteral: JSON.stringify(value) };
    return undefined;
  };
  const lookupRef = (ref: string): Schema | boolean | undefined => {
    const [key, pointer] = ref.replace(/^native:\/\//u, "").split("#");
    let target: Schema | boolean | undefined = contract.models[key!];
    if (pointer) {
      const [empty, definitions, definition, ...rest] = pointer.split("/");
      if (
        empty !== "" ||
        definitions !== "$defs" ||
        !definition ||
        rest.length > 0
      )
        throw new Error(`Unsupported native reference ${ref}`);
      target =
        typeof target === "object" ? target?.$defs?.[definition] : undefined;
    }
    return target;
  };
  const canonicalize = (
    value: unknown,
    visiting: Set<string> = new Set(),
  ): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value))
      return value.map((item) => canonicalize(item, visiting));
    const entries = Object.entries(value);
    const refEntry = entries.find(([key]) => key === "$ref");
    if (
      refEntry &&
      typeof refEntry[1] === "string" &&
      isAnonymousRef(refEntry[1])
    ) {
      if (visiting.has(refEntry[1])) return { $cycle: visiting.size };
      const target = lookupRef(refEntry[1]);
      if (target !== undefined) {
        const next = new Set(visiting);
        next.add(refEntry[1]);
        return canonicalize(target, next);
      }
    }
    const sorted: Record<string, unknown> = {};
    for (const [key, entryValue] of entries.sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (key === "$id" || key === "$schema" || entryValue === undefined)
        continue;
      sorted[key] = canonicalize(entryValue, visiting);
    }
    return sorted;
  };
  const canonicalJson = (schema: Schema): string =>
    JSON.stringify(canonicalize(schema));
  const anonymousName = (schema: Schema): string =>
    `Schema${createHash("sha256").update(canonicalJson(schema)).digest("hex").slice(0, 8)}`;
  const claimDeclaration = (name: string, schema: Schema) => {
    const fingerprint = canonicalJson(schema);
    const claimed = declarationSchemas.get(name);
    if (claimed !== undefined && claimed !== fingerprint)
      throw new Error(
        `${name}: incompatible structural model name collision (${claimed.slice(0, 180)} != ${fingerprint.slice(0, 180)})`,
      );
    declarationSchemas.set(name, fingerprint);
    return declarations.has(name);
  };
  const references = new Map<string, string>();
  const owners = new Map<string, string>();
  const stack: string[] = [];
  const dependencies = new Map<string, Set<string>>();
  const depend = (name: string) => {
    const parent = stack.at(-1);
    if (parent === undefined || parent === name) return;
    const children = dependencies.get(parent) ?? new Set<string>();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
      children.add(name);
    } else {
      for (const [token] of name.matchAll(/[A-Za-z_][A-Za-z0-9_]*/gu)) {
        if (token !== parent) children.add(token);
      }
    }
    dependencies.set(parent, children);
  };
  const resolve = (raw: Schema | boolean): Schema => {
    if (typeof raw !== "object")
      throw new Error("Expected a native model schema");
    let schema = raw;
    const visited = new Set<string>();
    while (schema.$ref) {
      const ref = schema.$ref;
      if (visited.has(ref))
        throw new Error(`Native reference alias cycle: ${ref}`);
      visited.add(ref);
      const [key, pointer] = ref.replace(/^native:\/\//u, "").split("#");
      let target: Schema | boolean | undefined = contract.models[key!];
      if (pointer) {
        const [empty, definitions, definition, ...rest] = pointer.split("/");
        if (
          empty !== "" ||
          definitions !== "$defs" ||
          !definition ||
          rest.length > 0
        )
          throw new Error(`Unsupported native reference ${ref}`);
        target = target?.$defs?.[definition];
      }
      if (typeof target !== "object")
        throw new Error(`Missing native model ${ref}`);
      schema = target;
    }
    return schema;
  };
  const matcher = swiftWireMatcher(resolve);
  const modelName = (key: string) => {
    const [io, ...parts] = key.split("/");
    const base = parts.map(pascal).join("");
    const name = base;
    const existing = owners.get(name);
    if (existing !== undefined && existing !== key) {
      const clean = (schema: Schema | undefined) =>
        schema === undefined
          ? undefined
          : JSON.stringify({ ...schema, $id: undefined, $schema: undefined });
      const left = clean(contract.models[existing]);
      if (left !== undefined && left === clean(contract.models[key]))
        return name;
    }
    const resolved =
      existing === undefined || existing === key
        ? name
        : `${pascal(io!)}${name}`;
    if (owners.has(resolved) && owners.get(resolved) !== key)
      throw new Error(`Native model name collision: ${key}`);
    owners.set(resolved, key);
    return resolved;
  };
  const refType = (ref: string): string => {
    const cached = references.get(ref);
    if (cached !== undefined) {
      depend(cached);
      return cached;
    }
    const [key, pointer] = ref.replace(/^native:\/\//u, "").split("#");
    const schema = lookupRef(ref);
    if (schema === undefined || typeof schema !== "object")
      throw new Error(`Missing native model ${ref}`);
    const swiftType = schema["x-swift-type"];
    if (typeof swiftType === "string") {
      references.set(ref, swiftType);
      return swiftType;
    }
    if (isAnonymousRef(ref)) {
      const inline = inlineAnonymous(schema);
      if (inline !== undefined) {
        references.set(ref, inline);
        return inline;
      }
      const name = anonymousName(schema);
      references.set(ref, name);
      depend(name);
      if (schema["x-swift-nominal"] === true) nominalPinned.add(name);
      if (schema["x-native-codable"] === true) codablePinned.add(name);
      if (schema["x-native-constructible"] === true)
        constructiblePinned.add(name);
      const result = emit(schema, name);
      if (result !== name) {
        if (schema["x-native-codable"] === true) codablePinned.add(result);
        if (schema["x-native-constructible"] === true)
          constructiblePinned.add(result);
        references.set(ref, result);
        return result;
      }
      return name;
    }
    const name = modelName(
      `${key}${pointer ? pointer.replaceAll("/$defs/", "/") : ""}`,
    );
    references.set(ref, name);
    depend(name);
    if (schema["x-swift-nominal"] === true) nominalPinned.add(name);
    if (schema["x-native-codable"] === true) codablePinned.add(name);
    if (schema["x-native-constructible"] === true)
      constructiblePinned.add(name);
    const result = emit(schema, name);
    if (result !== name) {
      if (schema["x-native-codable"] === true) codablePinned.add(result);
      if (schema["x-native-constructible"] === true)
        constructiblePinned.add(result);
      claimDeclaration(name, schema);
      declarations.set(name, `public typealias ${name} = ${result}`);
    }
    return name;
  };
  const withoutNull = (schema: Schema): NullableSchema => {
    if (Array.isArray(schema.type) && schema.type.includes("null")) {
      const types = schema.type.filter((type) => type !== "null");
      if (types.length === 0)
        return { schema: { ...schema, type: "null" }, nullable: false };
      if (types.length === 1)
        return { schema: { ...schema, type: types[0] }, nullable: true };
      return {
        schema: {
          ...schema,
          type: undefined,
          anyOf: types.map((type) => ({ type })),
        },
        nullable: true,
      };
    }
    const arms = schema.anyOf ?? schema.oneOf;
    if (arms?.some((arm) => typeof arm === "object" && arm.type === "null")) {
      const remaining = arms.filter(
        (arm) => !(typeof arm === "object" && arm.type === "null"),
      );
      if (remaining.length === 1 && typeof remaining[0] === "object")
        return { schema: remaining[0], nullable: true };
      return {
        schema: { ...schema, anyOf: remaining, oneOf: undefined },
        nullable: true,
      };
    }
    return { schema, nullable: false };
  };
  const emit = (raw: Schema | boolean, name: string): string => {
    depend(name);
    stack.push(name);
    try {
      return emitNode(raw, name);
    } finally {
      stack.pop();
    }
  };
  const isJSONValue = (schema: Schema): boolean => {
    const jsonArms = schema.anyOf;
    if (
      jsonArms?.length === 6 &&
      jsonArms.every((arm) => typeof arm === "object") &&
      ["string", "number", "boolean", "null", "array", "object"].every((type) =>
        jsonArms.some((arm) => typeof arm === "object" && arm.type === type),
      )
    ) {
      const array = jsonArms.find(
        (arm) => typeof arm === "object" && arm.type === "array",
      );
      const object = jsonArms.find(
        (arm) => typeof arm === "object" && arm.type === "object",
      );
      if (
        typeof array === "object" &&
        typeof array.items === "object" &&
        !Array.isArray(array.items) &&
        typeof object === "object" &&
        typeof object.additionalProperties === "object" &&
        array.items.$ref !== undefined &&
        array.items.$ref === object.additionalProperties.$ref
      )
        return true;
    }
    return false;
  };
  const emitEnum = (schema: Schema, name: string): string => {
    if (claimDeclaration(name, schema)) return name;
    const values = schema.const !== undefined ? [schema.const] : schema.enum!;
    const scalar = typeof values[0];
    if (
      !["string", "number", "boolean"].includes(scalar) ||
      !values.every((value) => typeof value === scalar)
    )
      throw new Error(`${name}: mixed scalar enum requires a projection`);
    const rawType =
      scalar === "number" ? "Double" : scalar === "boolean" ? "Bool" : "String";
    const raw = (value: unknown) =>
      scalar === "string" ? literal(String(value)) : JSON.stringify(value);
    const enumCase = (value: unknown) =>
      scalar === "number"
        ? `_${String(value).replaceAll("-", "negative").replaceAll(".", "_")}`
        : scalar === "boolean"
          ? `${String(value)}Value`
          : caseName(String(value));
    if (
      values.some((value) => enumCase(value) === "unrecognized") ||
      new Set(values.map((value) => enumCase(value))).size !== values.length
    )
      throw new Error(`${name}: native enum case collision`);
    const cases = values
      .map((value) => `    case ${identifier(enumCase(value))}`)
      .join("\n");
    // `OpenEnum` (CubbyAPISupport) supplies the codec and `init(rawValue:)`.
    declarations.set(
      name,
      `public enum ${name}: OpenEnum {\n${cases}\n    case unrecognized(${rawType})\n    public static let allCases: [Self] = [${values.map((value) => `.${identifier(enumCase(value))}`).join(", ")}]\n    public var rawValue: ${rawType} {\n        switch self {\n${values.map((value) => `        case .${identifier(enumCase(value))}: ${raw(value)}`).join("\n")}\n        case .unrecognized(let value): value\n        }\n    }\n}`,
    );
    return name;
  };
  const emitArray = (schema: Schema, name: string): string => {
    if (schema.maxItems === 0) return "NativeEmptyArray";
    if (!Array.isArray(schema.prefixItems)) {
      if (!schema.items || Array.isArray(schema.items))
        throw new Error(
          `${name}: tuple requires an explicit native projection`,
        );
      return `[${emit(schema.items, `${name}Item`)}]`;
    }
    if (
      schema.items !== false &&
      (typeof schema.items !== "object" || Array.isArray(schema.items))
    )
      throw new Error(`${name}: unsupported tuple item schema`);
    const fixed = schema.prefixItems.map((item, index) => ({
      key: `element${index + 1}`,
      type: emit(item, `${name}Element${index + 1}`),
    }));
    const rest =
      schema.items === false
        ? undefined
        : emit(schema.items, `${name}RestItem`);
    if (fixed.length === 0 && rest !== undefined) return `[${rest}]`;
    if (claimDeclaration(name, schema)) return name;
    const fields = [
      ...fixed,
      ...(rest === undefined ? [] : [{ key: "rest", type: `[${rest}]` }]),
    ];
    const decodeFixed = fixed.map(
      ({ key, type }) =>
        `        self.${identifier(key)} = try container.decode(${type}.self)`,
    );
    const encodeFixed = fixed.map(
      ({ key }) => `        try container.encode(self.${identifier(key)})`,
    );
    const renderTuple = ({ decode, encode, init }: RenderMode) => {
      const conformances =
        decode && encode
          ? "Codable, Hashable, Sendable"
          : decode
            ? "Decodable, Hashable, Sendable"
            : "Encodable, Equatable, Sendable";
      const members = [
        fields
          .map(({ key, type }) => `    public var ${identifier(key)}: ${type}`)
          .join("\n"),
      ];
      if (init) {
        members.push(
          `    public init(${fields.map(({ key, type }) => `${identifier(key)}: ${type}`).join(", ")}) {\n${fields.map(({ key }) => `        self.${identifier(key)} = ${identifier(key)}`).join("\n")}\n    }`,
        );
      }
      if (decode) {
        members.push(
          `    public init(from decoder: any Decoder) throws {\n        var container = try decoder.unkeyedContainer()\n${decodeFixed.join("\n")}\n${rest === undefined ? `        guard container.isAtEnd else { throw DecodingError.dataCorrupted(.init(codingPath: container.codingPath, debugDescription: ${literal(`Expected exactly ${fixed.length} tuple elements`)})) }\n` : `        var values: [${rest}] = []\n        while !container.isAtEnd { values.append(try container.decode(${rest}.self)) }\n        self.rest = values\n`}    }`,
        );
      }
      if (encode) {
        members.push(
          `    public func encode(to encoder: any Encoder) throws {\n        var container = encoder.unkeyedContainer()\n${encodeFixed.join("\n")}\n${rest === undefined ? "" : "        for value in self.rest { try container.encode(value) }\n"}    }`,
        );
      }
      return `public struct ${name}: ${conformances} {\n${members.join("\n")}\n}`;
    };
    declarationRenderers.set(name, renderTuple);
    declarations.set(
      name,
      renderTuple({ decode: true, encode: true, init: true }),
    );
    return name;
  };
  // Editors interpret the shared field envelope dynamically. Keep the entire
  // subtree as JSON so stored/effective value schemas do not multiply models.
  const isFieldEnvelope = (schema: Schema): boolean =>
    Boolean(
      schema.type === "object" &&
      schema.properties?.current &&
      schema.properties.result &&
      Object.keys(schema.properties).length === 2 &&
      schema.required?.includes("current") &&
      schema.required.includes("result") &&
      resolve(schema.properties.current).properties?.assignment &&
      resolve(schema.properties.current).properties?.controls,
    );

  const inlineAnonymous = (schema: Schema): string | undefined => {
    if (isJSONValue(schema)) return "JSONValue";
    const { schema: inner, nullable } = withoutNull(schema);
    if (nullable) return `${emit(inner, anonymousName(inner))}?`;
    if (schema.$ref) return refType(schema.$ref);
    if (isFieldEnvelope(schema)) return "JSONValue";
    if (schema.const === null || schema.type === "null") return "JSONNull";
    const singleConst = singleConstScalar(schema);
    if (singleConst !== undefined) return singleConst.swiftType;
    if (schema.enum || schema.const !== undefined) return undefined;
    if (schema.type === "string")
      return schema.format === "date-time" ? "Date" : "String";
    if (schema.type === "integer") return "Int";
    if (schema.type === "number") return "Double";
    if (schema.type === "boolean") return "Bool";
    if (schema.type === "array" && !Array.isArray(schema.prefixItems))
      return emitArray(schema, anonymousName(schema));
    if (
      (schema.type === "object" || schema.properties) &&
      Object.keys(schema.properties ?? {}).length === 0
    ) {
      if (typeof schema.additionalProperties === "object")
        return `[String: ${emit(schema.additionalProperties, `${anonymousName(schema)}Value`)}]`;
      return "JSONValue";
    }
    return undefined;
  };

  const pinMeta = (target: string, raw: Schema, schema: Schema) => {
    if (
      raw["x-native-codable"] === true ||
      schema["x-native-codable"] === true
    ) {
      codablePinned.add(target);
    }
    if (
      raw["x-native-constructible"] === true ||
      schema["x-native-constructible"] === true
    ) {
      constructiblePinned.add(target);
    }
  };

  const emitNode = (raw: Schema | boolean, name: string): string => {
    if (raw === true) return "JSONValue";
    if (raw === false) throw new Error(`${name}: impossible schema`);
    if (isJSONValue(raw)) return "JSONValue";
    const { schema, nullable } = withoutNull(raw);
    if (nullable) {
      const emitted = emit(schema, `${name}Value`);
      pinMeta(emitted, raw, schema);
      return `${emitted}?`;
    }
    pinMeta(name, raw, schema);
    if (typeof schema["x-swift-type"] === "string")
      return schema["x-swift-type"];
    if (schema.$ref) {
      const target = refType(schema.$ref);
      pinMeta(target, raw, schema);
      return target;
    }
    if (isFieldEnvelope(schema)) return "JSONValue";
    if (Array.isArray(schema.type))
      return emit(
        {
          ...schema,
          type: undefined,
          anyOf: schema.type.map((type) => ({ type })),
        },
        name,
      );
    if (schema.const === null) return "JSONNull";
    const literalArms = schema.oneOf ?? schema.anyOf;
    if (literalArms) {
      const values = literalArms.map((arm) => resolve(arm).const);
      const scalar = typeof values[0];
      if (
        values.every((value) => value !== undefined) &&
        ["string", "number", "boolean"].includes(scalar) &&
        values.every((value) => typeof value === scalar)
      ) {
        return emit({ enum: values }, name);
      }
    }
    const singleConst = singleConstScalar(schema);
    if (singleConst !== undefined) return singleConst.swiftType;
    if (schema.enum || schema.const !== undefined)
      return emitEnum(schema, name);
    if (schema.type === "string")
      return schema.format === "date-time" ? "Date" : "String";
    if (schema.type === "integer") return "Int";
    if (schema.type === "number") return "Double";
    if (schema.type === "boolean") return "Bool";
    if (schema.type === "null") return "JSONNull";
    if (schema.type === "array") return emitArray(schema, name);
    const variants = schema.oneOf ?? schema.anyOf;
    if (variants) {
      if (claimDeclaration(name, schema)) return name;
      const types = variants.map((variant, index) =>
        emit(variant, `${name}Variant${index + 1}`),
      );
      const tagFor = (
        variant: Schema | boolean,
        key: string,
      ): readonly unknown[] | undefined => {
        const model = resolve(variant);
        const members = model.oneOf ?? model.anyOf;
        if (members) {
          const tags = members.map((member) => tagFor(member, key));
          return tags.every((tag) => tag !== undefined)
            ? [...new Set(tags.flatMap((tag) => tag))]
            : undefined;
        }
        if (!model.required?.includes(key)) return undefined;
        const property = model.properties?.[key];
        if (typeof property !== "object") return undefined;
        const tag = resolve(property);
        return tag.const !== undefined ? [tag.const] : tag.enum;
      };
      const keysFor = (variant: Schema | boolean): string[] => {
        const model = resolve(variant);
        const members = model.oneOf ?? model.anyOf;
        if (!members) return Object.keys(model.properties ?? {});
        const keys = members.map(keysFor);
        return (
          keys[0]?.filter((key) =>
            keys.every((member) => member.includes(key)),
          ) ?? []
        );
      };
      const disjointTags = (key: string) => {
        const tags = variants.map((variant) => tagFor(variant, key));
        if (tags.some((tag) => tag === undefined)) return false;
        const owners = new Map<string, number>();
        return tags.every((tag, index) =>
          tag!.every((value) => {
            const encoded = JSON.stringify(value);
            const owner = owners.get(encoded);
            owners.set(encoded, index);
            return owner === undefined || owner === index;
          }),
        );
      };
      const explicit = schema["x-native-discriminator"];
      const discriminator =
        typeof explicit === "string" && disjointTags(explicit)
          ? explicit
          : keysFor(variants[0]!).find(disjointTags);
      const values = variants.map((variant) =>
        typeof discriminator === "string"
          ? tagFor(variant, discriminator)
          : undefined,
      );
      const discriminated =
        typeof discriminator === "string" &&
        values.every((value) => value !== undefined);
      const semanticCases =
        discriminated &&
        values.every(
          (value) => value?.length === 1 && typeof value[0] === "string",
        );
      const pattern = (value: unknown) => {
        if (typeof value === "string")
          return `.some(.string(${literal(value)}))`;
        if (typeof value === "boolean") return `.some(.bool(${value}))`;
        if (typeof value === "number") return `.some(.number(${value}))`;
        if (value === null) return ".some(.null)";
        throw new Error(`${name}: unsupported discriminator literal`);
      };
      const cases = types.map((_, index) =>
        semanticCases
          ? caseName(String(values[index]![0]))
          : `value${index + 1}`,
      );
      if (
        cases.includes("unrecognized") ||
        new Set(cases).size !== cases.length
      )
        throw new Error(`${name}: native union case collision`);
      const renderUnion = ({ decode, encode }: RenderMode) => {
        const conformances =
          decode && encode
            ? "Codable, Hashable, Sendable"
            : decode
              ? "Decodable, Hashable, Sendable"
              : "Encodable, Equatable, Sendable";
        const caseLines = types
          .map(
            (type, index) => `    case ${identifier(cases[index]!)}(${type})`,
          )
          .join("\n");
        const members = [
          decode ? `${caseLines}\n    case unrecognized(JSONValue)` : caseLines,
        ];
        if (decode) {
          members.push(
            `    public init(from decoder: any Decoder) throws {\n${discriminated ? `        let raw = try JSONValue(from: decoder)\n        switch raw[${literal(discriminator)}] {\n${types.map((type, index) => `        case ${values[index]!.map(pattern).join(", ")}: self = .${identifier(cases[index]!)}(try decoder.singleValueContainer().decode(${type}.self))`).join("\n")}\n        default: self = .unrecognized(raw)\n        }` : `        let raw = try JSONValue(from: decoder)\n        let matches = [${variants.map((variant) => `${matcher.reference(variant)}(raw)`).join(", ")}]\n        guard matches.filter({ $0 }).count == 1 else { self = .unrecognized(raw); return }\n${types.map((type, index) => `        if matches[${index}] { self = .${identifier(cases[index]!)}(try decoder.singleValueContainer().decode(${type}.self)); return }`).join("\n")}\n        self = .unrecognized(raw)`}\n    }`,
          );
        }
        if (encode) {
          members.push(
            `    public func encode(to encoder: any Encoder) throws {\n        var container = encoder.singleValueContainer()\n        switch self {\n${types.map((_, index) => `        case .${identifier(cases[index]!)}(let value): try container.encode(value)`).join("\n")}${decode ? "\n        case .unrecognized(let value): try container.encode(value)" : ""}\n        }\n    }`,
          );
        }
        return `public indirect enum ${name}: ${conformances} {\n${members.join("\n")}\n}`;
      };
      declarationRenderers.set(name, renderUnion);
      declarations.set(
        name,
        renderUnion({ decode: true, encode: true, init: true }),
      );
      return name;
    }
    if (schema.allOf)
      throw new Error(
        `${name}: intersection requires an explicit native projection`,
      );
    if (schema.type === "object" || schema.properties) {
      const entries = Object.entries(schema.properties ?? {});
      if (entries.length === 0) {
        if (typeof schema.additionalProperties === "object")
          return `[String: ${emit(schema.additionalProperties, `${name}Value`)}]`;
        return "JSONValue";
      }
      if (claimDeclaration(name, schema)) return name;
      const required = new Set(schema.required ?? []);
      const fields = entries.map(([key, child]) => {
        if (typeof child !== "object")
          throw new Error(`${name}.${key}: boolean property schema`);
        const { schema: concrete, nullable } = withoutNull(child);
        const nullableAlias = !nullable && withoutNull(resolve(child)).nullable;
        const allowsNull = nullable || nullableAlias;
        const value = emit(concrete, `${name}${pascal(key)}`);
        const optional = !required.has(key);
        const wireType = `${value}${nullable ? "?" : ""}`;
        const type =
          optional && allowsNull
            ? `NativeField<${wireType}>`
            : `${wireType}${optional ? "?" : ""}`;
        const constDefault =
          !optional && !nullable
            ? singleConstScalar(resolve(concrete))?.swiftLiteral
            : undefined;
        return {
          key,
          value,
          wireType,
          type,
          optional,
          allowsNull,
          constDefault,
          // A named alias may hide the same stored-value cycle as a direct self reference.
          recursive: value === name || resolve(concrete) === schema,
        };
      });
      const initParams = fields
        .map(({ key, type, optional, allowsNull, constDefault }) => {
          const fallback = optional
            ? allowsNull
              ? " = .absent"
              : " = nil"
            : constDefault !== undefined
              ? ` = ${constDefault}`
              : "";
          return `${identifier(key)}: ${type}${fallback}`;
        })
        .join(", ");
      const props = fields
        .map(
          ({ key, type, recursive }) =>
            `    ${recursive ? "@NativeIndirect " : ""}public var ${identifier(key)}: ${type}`,
        )
        .join("\n");
      const initAssign = fields
        .map(
          ({ key, recursive }) =>
            `        self.${identifier(recursive ? `_${key}` : key)} = ${recursive ? `.init(wrappedValue: ${identifier(key)})` : identifier(key)}`,
        )
        .join("\n");
      const decodeLines = fields
        .map(({ key, wireType, optional, allowsNull, recursive }) => {
          const target = `self.${identifier(recursive ? `_${key}` : key)}`;
          const expr = optional
            ? allowsNull
              ? `try container.decodeField(${wireType}.self, forKey: ${literal(key)})`
              : `try container.decodeOptional(${wireType}.self, forKey: ${literal(key)})`
            : `try container.decode(${wireType}.self, forKey: ${literal(key)})`;
          return `        ${target} = ${recursive ? `.init(wrappedValue: ${expr})` : expr}`;
        })
        .join("\n");
      const encodeLines = fields
        .map(({ key, optional, allowsNull }) =>
          optional
            ? allowsNull
              ? `        try container.encodeField(self.${identifier(key)}, forKey: ${literal(key)})`
              : `        try container.encodeOptional(self.${identifier(key)}, forKey: ${literal(key)})`
            : `        try container.encode(self.${identifier(key)}, forKey: ${literal(key)})`,
        )
        .join("\n");
      const renderStruct = ({ decode, encode, init }: RenderMode) => {
        const conformances =
          decode && encode
            ? "Codable, Hashable, Sendable"
            : decode
              ? "Decodable, Hashable, Sendable"
              : "Encodable, Equatable, Sendable";
        const members = [props];
        if (init) {
          members.push(
            `    public init(${initParams}) {\n${initAssign}\n    }`,
          );
        }
        if (decode) {
          members.push(
            `    public init(from decoder: any Decoder) throws {\n        let container = try decoder.container(keyedBy: WireKey.self)\n${decodeLines}\n    }`,
          );
        }
        if (encode) {
          members.push(
            `    public func encode(to encoder: any Encoder) throws {\n        var container = encoder.container(keyedBy: WireKey.self)\n${encodeLines}\n    }`,
          );
        }
        return `public struct ${name}: ${conformances} {\n${members.join("\n")}\n}`;
      };
      declarationRenderers.set(name, renderStruct);
      declarations.set(
        name,
        renderStruct({ decode: true, encode: true, init: true }),
      );
      return name;
    }
    if (
      Object.keys(schema).every((key) =>
        [
          "$id",
          "$schema",
          "description",
          "title",
          "default",
          "mock",
          "mockValue",
          "opaque",
          "createOnly",
          "notice",
          "x-swift-nominal",
          "x-native-codable",
          "x-native-constructible",
        ].includes(key),
      )
    )
      return "JSONValue";
    throw new Error(
      `${name}: unsupported native schema ${JSON.stringify(schema)}`,
    );
  };
  for (const operation of contract.operations) {
    for (const key of [operation.body, operation.output])
      if (key) refType(`native://${key}`);
  }
  for (const key of contract.records) refType(`native://${key}`);
  const canonical = deduplicateDeclarations(
    declarations,
    dependencies,
    nominalPinned,
  );
  // Tailor each nominal declaration to its wire role:
  // - Strictly input-only types drop Decodable, `.unrecognized`, and input-only NativeWireShapes.
  // - Strictly output-only types (not reachable from inputs or `x-native-codable`) drop `encode(to:)`
  //   and memberwise `public init(...)` (unless marked `x-native-constructible`).
  const reachDeclarations = (roots: Iterable<string>) => {
    const visited = new Set<string>();
    const visit = (name: string) => {
      if (visited.has(name)) return;
      visited.add(name);
      for (const child of dependencies.get(name) ?? []) visit(child);
      const source = declarations.get(name);
      if (source === undefined) return;
      for (const [token] of source.matchAll(SWIFT_TOKEN)) {
        if (
          !token.startsWith('"') &&
          !token.startsWith("`") &&
          declarations.has(token)
        )
          visit(token);
      }
    };
    for (const root of roots) {
      for (const [token] of root.matchAll(/[A-Za-z_][A-Za-z0-9_]*/gu)) {
        if (declarations.has(token)) visit(token);
      }
    }
    return visited;
  };
  const resolveAliasTarget = (name: string): string => {
    let current = canonical.get(name) ?? name;
    for (let depth = 0; depth < 32; depth += 1) {
      const source = declarations.get(current);
      const target = source ? TYPEALIAS.exec(source)?.[1]?.trim() : undefined;
      if (!target || !declarations.has(target)) return current;
      current = canonical.get(target) ?? target;
    }
    return current;
  };
  const inputRoots = contract.operations
    .map((operation) => operation.body)
    .filter((key): key is string => Boolean(key))
    .map((key) => refType(`native://${key}`));
  const outputRoots = [
    ...contract.operations
      .map((operation) => operation.output)
      .filter((key): key is string => Boolean(key)),
    ...contract.records,
  ].map((key) => refType(`native://${key}`));
  const inputReach = reachDeclarations(inputRoots);
  const decodeReach = reachDeclarations([...outputRoots, ...codablePinned]);
  const encodeReach = reachDeclarations([...inputRoots, ...codablePinned]);
  const constructible = new Set<string>(inputReach);
  for (const entry of constructiblePinned) {
    for (const [token] of entry.matchAll(/[A-Za-z_][A-Za-z0-9_]*/gu)) {
      if (declarations.has(token)) {
        constructible.add(resolveAliasTarget(token));
      }
    }
  }
  for (const [name, render] of declarationRenderers) {
    if (canonical.has(name)) continue;
    const decode = decodeReach.has(name);
    const encode = encodeReach.has(name);
    if (!decode && !encode) continue;
    declarations.set(
      name,
      render({ decode, encode, init: constructible.has(name) }),
    );
  }
  const domains = new Map<string, Set<string>>();
  const mark = (name: string, domain: string) => {
    const used = domains.get(name) ?? new Set<string>();
    if (used.has(domain)) return;
    used.add(domain);
    domains.set(name, used);
    for (const child of dependencies.get(name) ?? []) mark(child, domain);
  };
  for (const operation of contract.operations) {
    for (const key of [operation.body, operation.output]) {
      if (key) mark(refType(`native://${key}`), operation.id.split(".")[0]!);
    }
  }
  for (const key of contract.records)
    mark(refType(`native://${key}`), "shared");
  // Any declaration with 0 or >1 domain uses lands in `shared`; propagate
  // `shared` to every declaration its source text names so `CubbyAPIShared`
  // is self-contained and never references a type in a domain sub-target.
  const markSharedClosure = (name: string) => {
    const used = domains.get(name) ?? new Set<string>();
    const wasVisited = sharedVisited.has(name);
    if (wasVisited) return;
    sharedVisited.add(name);
    used.add("shared");
    domains.set(name, used);
    const source = declarations.get(name);
    if (source === undefined) return;
    for (const [token] of source.matchAll(/[A-Za-z_][A-Za-z0-9_]*/gu)) {
      if (declarations.has(token)) markSharedClosure(token);
    }
  };
  const sharedVisited = new Set<string>();
  for (const name of declarations.keys()) {
    const uses = domains.get(name);
    if (!uses || uses.size !== 1 || uses.has("shared")) markSharedClosure(name);
  }
  const groups = new Map<string, [string, string][]>();
  const modelBucket = new Map<string, SwiftModelBucket>();
  for (const [name, source] of [...declarations].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    const uses = domains.get(name);
    const domain = uses?.size === 1 ? [...uses][0]! : "shared";
    modelBucket.set(name, bucketForDomain(domain));
    const group = groups.get(domain) ?? [];
    group.push([name, source]);
    groups.set(domain, group);
  }
  const emitModels = (kept: ReadonlySet<string>): SwiftModels => {
    const artifacts = [...groups].flatMap(([domain, entries]) => {
      const bucket = bucketForDomain(domain);
      const chunks = chunkSources(
        entries.filter(([name]) => kept.has(name)).map(([, source]) => source),
      );
      const imports =
        bucket === "Shared"
          ? "import Foundation\nimport CubbyAPISupport"
          : "import Foundation\nimport CubbyAPISupport\nimport CubbyAPIShared";
      return chunks.map((sources, index) => ({
        relativePath: `apps/apple/CubbyKit/Sources/CubbyAPI/Models/${bucket}/${domain}${chunks.length === 1 ? "" : `-${String(index + 1).padStart(2, "0")}`}.gen.swift`,
        source: `${generatedHeader}// swift-format-ignore-file\n${imports}\n\n${sources.join("\n\n")}\n`,
      }));
    });
    artifacts.push({
      relativePath:
        "apps/apple/CubbyKit/Sources/CubbyAPI/Models/Shared/native-wire.gen.swift",
      source: `${generatedHeader}// swift-format-ignore-file\nimport Foundation\nimport CubbyAPISupport\n\n${matcher.source(
        [...declarations]
          .filter(([name]) => kept.has(name))
          .map(([, source]) => source),
      )}\n`,
    });
    return {
      artifacts,
      types: references,
      names: [...kept].sort(),
      canonical: (name) => canonical.get(name) ?? name,
      bucketOf: (name) =>
        modelBucket.get(canonical.get(name) ?? name) ?? "Shared",
      // Declaration text is the authority: anything a kept model names must exist.
      prune: (roots) => {
        const reached = new Set<string>();
        const visit = (name: string) => {
          if (reached.has(name)) return;
          const source = declarations.get(name);
          if (source === undefined) return;
          reached.add(name);
          for (const [token] of source.matchAll(/[A-Za-z_][A-Za-z0-9_]*/gu))
            visit(token);
        };
        for (const root of roots) visit(root);
        return emitModels(reached);
      },
    };
  };
  return emitModels(new Set(declarations.keys()));
}
