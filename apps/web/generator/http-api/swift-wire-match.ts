import type { z } from "zod";

type Schema = z.core.JSONSchema.JSONSchema;
export const swiftStringLiteral = (value: string): string => {
  const body = Array.from(value)
    .map((character) => {
      if (character === '"' || character === "\\") return `\\${character}`;
      const scalar = character.codePointAt(0)!;
      if (scalar >= 0xd800 && scalar <= 0xdfff)
        throw new Error("A native string cannot contain an unpaired surrogate");
      if (scalar === 10) return "\\n";
      if (scalar === 13) return "\\r";
      if (scalar === 9) return "\\t";
      return scalar < 32 ||
        scalar === 127 ||
        scalar === 0x2028 ||
        scalar === 0x2029
        ? `\\u{${scalar.toString(16)}}`
        : character;
    })
    .join("");
  return `"${body}"`;
};
const jsonLiteral = (value: unknown): string => {
  if (value === null) return ".null";
  if (typeof value === "string") return `.string(${swiftStringLiteral(value)})`;
  if (typeof value === "boolean") return `.bool(${value})`;
  if (typeof value === "number") return `.number(${value})`;
  throw new Error("A native literal must be a JSON scalar");
};

const emitNumericGuards = (
  schema: Schema,
  lines: string[],
  addGuard: (expression: string) => void,
) => {
  const checks: string[] = [];
  if (schema.type === "integer") checks.push("number.rounded() == number");
  for (const [key, comparison] of [
    ["minimum", ">="],
    ["maximum", "<="],
    ["exclusiveMinimum", ">"],
    ["exclusiveMaximum", "<"],
  ] as const) {
    const bound = schema[key];
    if (typeof bound === "number") checks.push(`number ${comparison} ${bound}`);
  }
  if (checks.length === 0) {
    addGuard("value.doubleValue != nil");
  } else {
    lines.push(
      "        guard let number = value.doubleValue else { return false }",
    );
    for (const check of checks) addGuard(check);
  }
};

const emitArrayGuards = (
  schema: Schema,
  lines: string[],
  addGuard: (expression: string) => void,
  call: (child: Schema | boolean, value?: string) => string,
) => {
  const checks: string[] = [];
  if (schema.minItems !== undefined)
    checks.push(`array.count >= ${schema.minItems}`);
  if (schema.maxItems !== undefined)
    checks.push(`array.count <= ${schema.maxItems}`);
  for (const [index, child] of (schema.prefixItems ?? []).entries())
    checks.push(`array.count <= ${index} || ${call(child, `array[${index}]`)}`);
  if (schema.items === false)
    checks.push(`array.count <= ${schema.prefixItems?.length ?? 0}`);
  else if (schema.items !== undefined && !Array.isArray(schema.items))
    checks.push(
      `array.dropFirst(${schema.prefixItems?.length ?? 0}).allSatisfy { ${call(schema.items, "$0")} }`,
    );
  if (checks.length === 0) {
    addGuard("value.arrayValue != nil");
  } else {
    lines.push(
      "        guard let array = value.arrayValue else { return false }",
    );
    for (const check of checks) addGuard(check);
  }
};

const emitObjectGuards = (
  schema: Schema,
  addGuard: (expression: string) => void,
  call: (child: Schema | boolean, value?: string) => string,
) => {
  addGuard("value.objectValue != nil");
  const required = new Set(schema.required ?? []);
  const properties = Object.entries(schema.properties ?? {});
  for (const [key, child] of properties)
    addGuard(
      `value[${swiftStringLiteral(key)}].map { ${call(child, "$0")} } ?? ${required.has(key) ? "false" : "true"}`,
    );
  for (const key of required)
    if (!Object.hasOwn(schema.properties ?? {}, key))
      addGuard(`value[${swiftStringLiteral(key)}] != nil`);
  const additional = schema.additionalProperties;
  const strict =
    additional === false && schema["x-native-strip-unknown"] !== true;
  if (strict || typeof additional === "object") {
    const knownKeys = properties.map(([key]) => swiftStringLiteral(key));
    const tests = [
      ...(knownKeys.length
        ? [`[${knownKeys.join(", ")}].contains($0.key)`]
        : []),
      ...(typeof additional === "object" ? [call(additional, "$0.value")] : []),
    ];
    addGuard(
      tests.length
        ? `value.objectValue!.allSatisfy { ${tests.join(" || ")} }`
        : "value.objectValue!.isEmpty",
    );
  }
};

/** Branch membership is stricter than forward-compatible model decoding. */
export function swiftWireMatcher(
  resolve: (schema: Schema | boolean) => Schema,
) {
  const names = new Map<Schema | boolean, string>();
  const functions = new Map<string, string>();
  const reference = (raw: Schema | boolean): string => {
    const schema = typeof raw === "object" ? resolve(raw) : raw;
    const existing = names.get(schema);
    if (existing) return existing;
    const name = `matches${names.size}`;
    names.set(schema, name);
    const call = (child: Schema | boolean, value = "value") =>
      `${reference(child)}(${value})`;
    const lines: string[] = [];
    const addGuard = (expression: string) =>
      lines.push(`        guard (${expression}) else { return false }`);
    if (schema === false) addGuard("false");
    else if (schema !== true) {
      if (schema.const !== undefined)
        addGuard(`value == ${jsonLiteral(schema.const)}`);
      else if (schema.enum)
        addGuard(
          `[${schema.enum.map(jsonLiteral).join(", ")}].contains(value)`,
        );
      else if (schema.oneOf)
        addGuard(
          schema.oneOf.length > 0
            ? `[${schema.oneOf.map((child) => call(child)).join(", ")}].filter { $0 }.count == 1`
            : "false",
        );
      else if (schema.anyOf)
        addGuard(
          schema.anyOf.map((child) => call(child)).join(" || ") || "false",
        );
      else if (Array.isArray(schema.type))
        addGuard(
          schema.type.map((type) => call({ ...schema, type })).join(" || "),
        );
      else if (schema.type === "null") addGuard("value == .null");
      else if (schema.type === "boolean") addGuard("value.boolValue != nil");
      else if (schema.type === "number" || schema.type === "integer")
        emitNumericGuards(schema, lines, addGuard);
      else if (schema.type === "string")
        addGuard(
          `NativeWireMatch.string(value, format: ${schema.format ? swiftStringLiteral(schema.format) : "nil"}, pattern: ${schema.pattern ? swiftStringLiteral(schema.pattern) : "nil"}, minimum: ${schema.minLength ?? "nil"}, maximum: ${schema.maxLength ?? "nil"})`,
        );
      else if (schema.type === "array")
        emitArrayGuards(schema, lines, addGuard, call);
      else if (schema.type === "object" || schema.properties)
        emitObjectGuards(schema, addGuard, call);
    }
    functions.set(
      name,
      `    package static func ${name}(_ value: JSONValue) -> Bool {\n${lines.join("\n")}\n        return true\n    }`,
    );
    return name;
  };
  return {
    reference: (schema: Schema | boolean) =>
      `NativeWireShapes.${reference(schema)}`,
    /** The matchers these declarations call, with the matchers those call. */
    source: (declarations: Iterable<string>) => {
      const kept = new Set<string>();
      const visit = (source: string) => {
        for (const [, name] of source.matchAll(/\b(matches\d+)\(/gu)) {
          if (kept.has(name!)) continue;
          kept.add(name!);
          visit(functions.get(name!) ?? "");
        }
      };
      for (const declaration of declarations) visit(declaration);
      const emitted = [...functions]
        .filter(([name]) => kept.has(name))
        .map(([, source]) => source);
      return `package enum NativeWireShapes {\n${emitted.join("\n\n")}\n}`;
    },
  };
}
