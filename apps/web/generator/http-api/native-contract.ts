import { nativeSchemaRegistry } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";

import type { LoadedContract } from "../operations/collect.ts";
import {
  childSchemas,
  discriminatorOf,
  toWire,
  wireProjection,
  wireRegistry,
} from "../../src/lib/operation-wire.ts";
import type {
  NativeCatalogEntry,
  NativeContract,
  NativeOperation,
  NativeWorkflowCommand,
} from "./native-ir.ts";

export type { NativeContract } from "./native-ir.ts";

const hasNoInput = (schema: z.ZodType): boolean => {
  let current = schema;
  while (
    [
      "optional",
      "default",
      "prefault",
      "catch",
      "readonly",
      "nonoptional",
    ].includes(current._zod.def.type)
  ) {
    // SAFETY: the wrapper kinds accepted here all expose their child schema as innerType.
    const inner = (current._zod.def as { innerType?: z.ZodType }).innerType;
    if (!inner) return false;
    current = inner;
  }
  return current._zod.def.type === "undefined";
};

const isNullInput = (schema: z.ZodType): boolean =>
  schema._zod.def.type === "null";

const createRegistries = () => ({
  input: z.registry<{ id: string }>(),
  output: z.registry<{ id: string }>(),
});

type NativeRegistries = ReturnType<typeof createRegistries>;

const collectReachable = (roots: Iterable<z.ZodType>): Set<z.ZodType> => {
  const seen = new Set<z.ZodType>();
  const visit = (schema: z.ZodType) => {
    if (seen.has(schema)) return;
    seen.add(schema);
    for (const [, child] of childSchemas(schema)) visit(child);
  };
  for (const root of roots) visit(root);
  return seen;
};

const projectContractSchemas = (
  contracts: readonly LoadedContract[],
  operationIds?: ReadonlySet<string>,
) => {
  for (const { contract } of contracts) {
    for (const [member, definition] of Object.entries(contract.ops)) {
      if (definition.kind === "subscription") continue;
      const id = `${contract.domain}.${member}`;
      if (operationIds && !operationIds.has(id)) continue;
      const sourceInput = definition.operationWire?.input ?? definition.input;
      const sourceOutput =
        definition.operationWire?.output ?? definition.output;
      if (
        !(sourceInput instanceof z.ZodType) ||
        !(sourceOutput instanceof z.ZodType)
      )
        throw new Error(
          `${id}: operation input and output must be Zod schemas`,
        );
      const input =
        definition.nativeModels?.input === "json" ? z.json() : sourceInput;
      if (!hasNoInput(input)) {
        try {
          toWire(input, "input");
        } catch (error) {
          throw new Error(`${id}: unsupported input wire shape`, {
            cause: error,
          });
        }
      }
      let output =
        definition.nativeModels?.output === "json" ? z.json() : sourceOutput;
      if (definition.operationWire?.nullable) output = output.nullable();
      try {
        toWire(output, "output");
      } catch (error) {
        throw new Error(`${id}: unsupported output wire shape`, {
          cause: error,
        });
      }
    }
  }
};

const registerNamedSchemas = (
  named: ReadonlyMap<string, z.ZodType>,
  registries: NativeRegistries,
  reachable: {
    readonly input: ReadonlySet<z.ZodType>;
    readonly output: ReadonlySet<z.ZodType>;
  },
) => {
  for (const [name, schema] of named) {
    // This row's `missing` child and a nested union's missing arm both claim
    // RowDiagnosticMissing; leave the row's child names operation-scoped.
    if (name === "RowDiagnostic") continue;
    const input = wireProjection(schema, "input");
    const output = wireProjection(schema, "output");
    for (const io of ["input", "output"] as const) {
      const projected = io === "input" ? input : output;
      if (
        projected === undefined ||
        !reachable[io].has(projected) ||
        registries[io].has(projected)
      )
        continue;
      const id =
        io === "input" && output !== undefined && input !== output
          ? `${name}${name.endsWith("Input") ? "Request" : "Input"}`
          : name;
      registries[io].add(projected, { id });
    }
  }
};

const registerRecordSchemas = (
  records: ReadonlyMap<string, z.ZodType>,
  registry: NativeRegistries["output"],
): z.ZodType[] => {
  const projectedRecords: z.ZodType[] = [];
  for (const [id, schema] of records) {
    const projected = toWire(schema, "output");
    projectedRecords.push(projected);
    if (!registry.has(projected)) registry.add(projected, { id });
  }
  return projectedRecords;
};

export interface CollectNativeContractOptions {
  /**
   * When true (default), only operations declaring `native` on their contract
   * are projected into `operations` and `models`; all HTTP operations remain in
   * `catalog`. Pass `false` in isolated synthetic unit tests that omit `native`.
   */
  readonly onlyNative?: boolean;
}

/**
 * Collect the native Apple contract IR from operation contracts. Every HTTP
 * query and mutation is validated with `toWire` and listed in `catalog`; only
 * native-declared operations and standalone `records` are serialized through
 * `z.toJSONSchema` into `operations` and `models`.
 */
export function collectNativeContract(
  contracts: readonly LoadedContract[],
  records: ReadonlyMap<string, z.ZodType> = new Map(),
  named: ReadonlyMap<string, z.ZodType> = new Map(),
  operationIds?: readonly string[],
  options: CollectNativeContractOptions = {},
): NativeContract {
  const onlyNative = options.onlyNative ?? true;
  const registries = createRegistries();
  const allowedOperations =
    operationIds === undefined ? undefined : new Set(operationIds);

  projectContractSchemas(contracts, allowedOperations);

  const catalog: NativeCatalogEntry[] = [];
  const commands: NativeWorkflowCommand[] = [];
  interface PendingNativeOperation {
    id: string;
    kind: "query" | "mutation";
    name: string;
    input: "none" | "null" | "body";
    bodySchema?: z.ZodType;
    outputSchema: z.ZodType;
    method?: string;
    doc?: string;
  }
  const pendingOperations: PendingNativeOperation[] = [];

  for (const { contract } of contracts) {
    for (const [member, definition] of Object.entries(contract.ops)) {
      if (definition.kind === "subscription") continue;
      const id = `${contract.domain}.${member}`;
      if (allowedOperations && !allowedOperations.has(id)) continue;
      const sourceInput = definition.operationWire?.input ?? definition.input;
      const sourceOutput =
        definition.operationWire?.output ?? definition.output;
      if (
        !(sourceInput instanceof z.ZodType) ||
        !(sourceOutput instanceof z.ZodType)
      )
        throw new Error(
          `${id}: operation input and output must be Zod schemas`,
        );

      const inputSchema =
        definition.nativeModels?.input === "json" ? z.json() : sourceInput;
      const inputKind: NativeCatalogEntry["input"] = hasNoInput(inputSchema)
        ? "none"
        : isNullInput(inputSchema)
          ? "null"
          : "body";
      catalog.push({ id, kind: definition.kind, input: inputKind });

      if (definition.kind === "mutation" && definition.command) {
        if (inputKind !== "body")
          throw new Error(`${id}: native commands require a JSON body`);
        const c = definition.command;
        commands.push({
          id,
          label: c.label,
          confirmation: c.confirmation,
          booleanInputs: c.booleanInputs ?? [],
          runIdsPath: c.runIdsPath ?? null,
          navigateRunPath: c.navigateRunPath ?? null,
          success: c.success ?? null,
          changed: c.affectedEntities ?? definition.invalidates ?? [],
          resultFields: c.resultFields ?? [],
        });
      }

      const nativeDecl = definition.native;
      if (onlyNative && nativeDecl === undefined) continue;

      const name = id
        .split(".")
        .map((part) => part[0]!.toUpperCase() + part.slice(1))
        .join("");
      let bodySchema: z.ZodType | undefined;
      if (inputKind === "body") {
        try {
          bodySchema = toWire(inputSchema, "input");
        } catch (error) {
          throw new Error(`${id}: unsupported input wire shape`, {
            cause: error,
          });
        }
      }
      let outputSource =
        definition.nativeModels?.output === "json" ? z.json() : sourceOutput;
      if (definition.operationWire?.nullable)
        outputSource = outputSource.nullable();
      let outputSchema: z.ZodType;
      try {
        outputSchema = toWire(outputSource, "output");
      } catch (error) {
        throw new Error(`${id}: unsupported output wire shape`, {
          cause: error,
        });
      }

      const method =
        typeof nativeDecl === "object" ? nativeDecl.method : undefined;
      const doc = typeof nativeDecl === "object" ? nativeDecl.doc : undefined;
      pendingOperations.push({
        id,
        kind: definition.kind,
        name,
        input: inputKind,
        ...(bodySchema ? { bodySchema } : {}),
        outputSchema,
        ...(method ? { method } : {}),
        ...(doc ? { doc } : {}),
      });
    }
  }

  catalog.sort((left, right) => left.id.localeCompare(right.id));
  if (new Set(catalog.map(({ id }) => id)).size !== catalog.length)
    throw new Error("Operation identities must be unique");
  commands.sort((left, right) => left.id.localeCompare(right.id));
  pendingOperations.sort((left, right) => left.id.localeCompare(right.id));

  // Pre-prune BEFORE registering named schemas and calling z.toJSONSchema so
  // non-native operations never inflate the IR or shift anonymous schema nodes.
  const projectedRecords = registerRecordSchemas(records, registries.output);
  const reachable = {
    input: collectReachable(
      pendingOperations.flatMap(({ bodySchema }) =>
        bodySchema ? [bodySchema] : [],
      ),
    ),
    output: collectReachable([
      ...pendingOperations.map(({ outputSchema }) => outputSchema),
      ...projectedRecords,
    ]),
  };
  registerNamedSchemas(named, registries, reachable);

  const register = (
    schema: z.ZodType,
    io: "input" | "output",
    fallback: string,
  ): string => {
    const registry = registries[io];
    const id =
      registry.get(schema)?.id ??
      wireRegistry.get(schema)?.id ??
      z.globalRegistry.get(schema)?.id ??
      fallback;
    if (!registry.has(schema)) registry.add(schema, { id });
    return `${io}/${id}`;
  };

  const operations: NativeOperation[] = pendingOperations.map((op) => {
    const body = op.bodySchema
      ? register(op.bodySchema, "input", `${op.name}Input`)
      : undefined;
    const output = register(op.outputSchema, "output", `${op.name}Output`);
    return {
      id: op.id,
      kind: op.kind,
      input: op.input,
      ...(body ? { body } : {}),
      output,
      ...(op.method ? { method: op.method } : {}),
      ...(op.doc ? { doc: op.doc } : {}),
    };
  });

  const models: Record<string, z.core.JSONSchema.JSONSchema> = {};
  for (const io of ["input", "output"] as const) {
    const emitted = z.toJSONSchema(registries[io], {
      target: "draft-2020-12",
      io,
      reused: "ref",
      uri: (id) => `native://${io}/${id}`,
      override: ({ zodSchema, jsonSchema }) => {
        // Zod's output JSON Schema also marks stripping objects closed. A
        // native branch may still decode future keys for those objects.
        const definition = zodSchema._zod.def;
        if (
          jsonSchema.additionalProperties === false &&
          definition.type === "object" &&
          !("catchall" in definition && definition.catchall)
        )
          jsonSchema["x-native-strip-unknown"] = true;
        const discriminator = discriminatorOf(zodSchema);
        if (discriminator !== undefined)
          jsonSchema["x-native-discriminator"] = discriminator;
        const nativeMeta = nativeSchemaRegistry.get(zodSchema);
        if (nativeMeta?.swiftType !== undefined)
          jsonSchema["x-swift-type"] = nativeMeta.swiftType;
        if (nativeMeta?.swiftNominal) jsonSchema["x-swift-nominal"] = true;
        if (nativeMeta?.nativeCodable) jsonSchema["x-native-codable"] = true;
        if (nativeMeta?.nativeConstructible)
          jsonSchema["x-native-constructible"] = true;
      },
    });
    for (const [id, schema] of Object.entries(emitted.schemas))
      models[`${io}/${id}`] = schema;
  }

  return {
    catalog,
    operations,
    models,
    records: [...records]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, schema]) => {
        const projected = toWire(schema, "output");
        return `output/${registries.output.get(projected)?.id ?? id}`;
      }),
    commands,
  };
}
