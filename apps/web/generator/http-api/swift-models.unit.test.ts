import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import type { ContractMember, LoadedContract } from "../operations/collect.ts";
import { collectNativeContract } from "./native-contract.ts";
import { renderSwiftModels } from "./swift-models.ts";
import { registerDiscriminatedMembers } from "./schema-names.ts";

const render = (
  output: z.ZodType,
  named: ReadonlyMap<string, z.ZodType> = new Map(),
) => {
  const contract: LoadedContract[] = [
    {
      exportName: "exampleContract",
      module: "~/contracts/example",
      contract: {
        domain: "example",
        ops: {
          read: {
            kind: "query",
            native: true,
            input: z.undefined(),
            output,
          } satisfies ContractMember,
        },
      },
    },
  ];
  return renderSwiftModels(collectNativeContract(contract, new Map(), named));
};

describe("native model generation guards", () => {
  it("keeps alias-hidden recursive parents indirect while leaving child arrays unwrapped", () => {
    const source = renderSwiftModels({
      operations: [],
      records: ["output/Root"],
      models: {
        "output/Root": {
          type: "object",
          properties: { node: { $ref: "native://output/Node" } },
          required: ["node"],
        },
        "output/Node": {
          type: "object",
          properties: {
            name: { type: "string" },
            parent: { $ref: "native://output/Alias" },
            children: {
              type: "array",
              items: { $ref: "native://output/Node" },
            },
          },
          required: ["name", "children"],
        },
        "output/Alias": { $ref: "native://output/Node" },
      },
    })
      .artifacts.map((artifact) => artifact.source)
      .join("\n");
    expect(source).toContain("@NativeIndirect public var `parent`: Alias?");
    expect(source).toContain("public var `children`: [Node]");
    expect(source).not.toContain("@NativeIndirect public var `children`");
    expect(source).toContain("self.`_parent` = .init(wrappedValue:");
  });
  it("keeps nested value-union members distinct from their anonymous object container", () => {
    const assignment = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("inherit") }),
      z.object({
        kind: z.literal("value"),
        value: z.number(),
        ownership: z.object({ kind: z.literal("record") }),
      }),
    ]);
    const outcome = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("empty") }),
      z.object({
        kind: z.literal("value"),
        value: z.object({
          id: z.string(),
          fields: z.object({
            price: z.object({ current: z.object({ assignment }) }),
          }),
        }),
      }),
    ]);
    const output = z
      .object({ result: z.object({ outcome }) })
      .meta({ id: "SyntheticNestedEnvelope" });
    const named = new Map<string, z.ZodType>([
      ["SyntheticNestedEnvelope", output],
    ]);
    registerDiscriminatedMembers(named);
    const source = render(output, named)
      .artifacts.map((artifact) => artifact.source)
      .join("\n");
    expect(source).toContain("public var `id`: String");
    expect(source).toContain("public var `value`: Double");
    expect(source).not.toContain("public var `fields`: JSONValue");
    expect([...named.keys()]).toContain(
      "SyntheticNestedEnvelopeResultOutcomeValueValueFieldsPriceCurrentAssignmentValue",
    );
  });
  it("rejects enum values whose Swift case names would collide", () => {
    expect(() => render(z.enum(["future-state", "future_state"]))).toThrow(
      /enum case collision/u,
    );
  });

  it("refuses incompatible structural names instead of reusing the first codec", () => {
    expect(() =>
      render(
        z.object({
          foo: z.object({ bar: z.object({ a: z.string() }) }),
          fooBar: z.object({ b: z.number() }),
        }),
      ),
    ).toThrow(/structural model name collision/u);
  });

  it("keeps a shared nested discriminator value as one semantic case", () => {
    const completed = z.union([
      z.object({ status: z.literal("completed"), kind: z.literal("first") }),
      z.object({ status: z.literal("completed"), kind: z.literal("second") }),
    ]);
    const source = render(
      z.union([completed, z.object({ status: z.literal("failed") })]),
    )
      .artifacts.map((artifact) => artifact.source)
      .join("\n");
    expect(source).toContain("case `completed`(");
    expect(source).toContain("case `failed`(");
  });

  it("preserves presence when a nullable field refers to a named alias", () => {
    const source = renderSwiftModels({
      operations: [],
      records: ["output/Example"],
      models: {
        "output/MaybeText": { anyOf: [{ type: "string" }, { type: "null" }] },
        "output/Example": {
          type: "object",
          properties: { value: { $ref: "native://output/MaybeText" } },
        },
      },
    })
      .artifacts.map((artifact) => artifact.source)
      .join("\n");
    expect(source).toContain("public var `value`: NativeField<MaybeText>");
    expect(source).toContain("container.decodeField(MaybeText.self");
    expect(source).not.toContain("encode(to encoder:");
  });

  it("generates fixed tuple models that preserve the array wire shape", () => {
    const source = render(z.tuple([z.string(), z.number()]))
      .artifacts.map((artifact) => artifact.source)
      .join("\n");

    expect(source).toContain("public struct ExampleReadOutput");
    expect(source).toContain("public var `element1`: String");
    expect(source).toContain("public var `element2`: Double");
    expect(source).toContain("unkeyedContainer()");
    expect(source).toContain("Expected exactly 2 tuple elements");
  });

  it("collapses structurally identical models into aliases of the handwritten name", () => {
    const pair: z.core.JSONSchema.JSONSchema = {
      type: "object",
      properties: {
        kind: { enum: ["a", "b"] },
        child: { type: "object", properties: { label: { type: "string" } } },
      },
      required: ["kind"],
    };
    const models = renderSwiftModels(
      {
        operations: [],
        records: ["output/First", "output/Second", "output/Third"],
        models: {
          "output/First": pair,
          "output/Second": pair,
          "output/Third": pair,
        },
      },
      new Set(["Third"]),
    );
    const source = models.artifacts
      .map((artifact) => artifact.source)
      .join("\n");
    // `Third` is named in handwritten Swift, so it stays the nominal type.
    expect(source).toContain("public struct Third:");
    expect(source).toContain("public typealias First = Third");
    expect(source).toContain("public typealias Second = Third");
    expect(source).toContain("public typealias SecondChild = FirstChild");
    expect(source).toContain("public typealias ThirdKind = FirstKind");
    expect(source).toContain("public enum FirstKind: OpenEnum");
    expect(source).toContain('forKey: "kind"');
    expect(source).not.toContain("CodingKeys");
    expect(models.canonical("Second")).toBe("Third");
    expect(models.canonical("Third")).toBe("Third");
  });

  it("generates tuple rest values as trailing array elements", () => {
    const source = render(z.tuple([z.string()]).rest(z.number()))
      .artifacts.map((artifact) => artifact.source)
      .join("\n");

    expect(source).toContain("public var `element1`: String");
    expect(source).toContain("public var `rest`: [Double]");
    expect(source).toContain("while !container.isAtEnd");
  });

  it("emits input-only structs and unions as Encodable without NativeWireShapes", () => {
    const source = renderSwiftModels({
      operations: [
        {
          id: "example.submit",
          kind: "mutation",
          input: "body",
          body: "input/ExampleSubmitInput",
          output: "output/ExampleSubmitOutput",
        },
      ],
      records: [],
      models: {
        "input/ExampleSubmitInput": {
          type: "object",
          properties: {
            kind: { const: "submit" },
            choice: {
              anyOf: [
                { type: "string" },
                { type: "array", items: { type: "string" } },
              ],
            },
            note: { type: "string" },
          },
          required: ["kind", "choice"],
        },
        "output/ExampleSubmitOutput": {
          type: "object",
          properties: { ok: { const: true } },
          required: ["ok"],
        },
      },
    })
      .artifacts.map((artifact) => artifact.source)
      .join("\n");

    // Input-only struct and union skip Decodable, Hashable, `.unrecognized`, and NativeWireShapes.
    expect(source).toContain(
      "public struct ExampleSubmitInput: Encodable, Equatable, Sendable",
    );
    expect(source).toContain(
      "public indirect enum ExampleSubmitInputChoice: Encodable, Equatable, Sendable",
    );
    expect(source).not.toContain("NativeWireShapes.matches");
    expect(source).not.toContain("container.contains(");
    // Output-only struct is Decodable-only with no encode(to:) or memberwise init.
    expect(source).toContain(
      "public struct ExampleSubmitOutput: Decodable, Hashable, Sendable",
    );
    expect(source).toContain("public var `ok`: Bool");
    // Single-case const fields inline to scalar types with default init literals on inputs.
    expect(source).toContain('`kind`: String = "submit"');
    expect(source).not.toContain(": OpenEnum");
  });

  it("keeps x-native-codable input schemas Codable and Hashable", () => {
    const source = renderSwiftModels({
      operations: [
        {
          id: "example.save",
          kind: "mutation",
          input: "body",
          body: "input/PersistedInput",
          output: "output/SaveOut",
        },
      ],
      records: [],
      models: {
        "input/PersistedInput": {
          type: "object",
          "x-native-codable": true,
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        "output/SaveOut": {
          type: "object",
          properties: { saved: { type: "boolean" } },
          required: ["saved"],
        },
      },
    })
      .artifacts.map((artifact) => artifact.source)
      .join("\n");

    expect(source).toContain(
      "public struct PersistedInput: Codable, Hashable, Sendable",
    );
  });
});
