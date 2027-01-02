import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  searchHitSchema,
  searchMatchFieldSchema,
  searchQueryInputSchema,
  searchableEntityIdSchema,
} from "@cubby/schemas/search";
import { describe, expect, it } from "vite-plus/test";

import { lexicalSearchContract } from "~/domains/search/lexical-search.contract";
import { browserOperationPath } from "~/lib/browser-operation-path";
import { operationResultSchema } from "~/lib/operation-result";

const PLUGIN_PATH = join(
  import.meta.dirname,
  "../../../../../../../apps/switchblade/plugin.blood",
);

const source = readFileSync(PLUGIN_PATH, "utf8");

function readStrConst(name: string): string {
  const match = source.match(new RegExp(`priv const ${name}: str = "([^"]+)"`));
  if (!match?.[1]) {
    throw new Error(`Missing str const ${name} in plugin.blood`);
  }
  return match[1];
}

function readU64Const(name: string): number {
  const match = source.match(new RegExp(`priv const ${name}: u64 = (\\d+)`));
  if (!match?.[1]) {
    throw new Error(`Missing u64 const ${name} in plugin.blood`);
  }
  return Number(match[1]);
}

function readFunctionBody(name: string): string {
  const start = source.indexOf(`priv fn ${name}(`);
  if (start === -1) {
    throw new Error(`Missing function ${name} in plugin.blood`);
  }
  const closeParen = source.indexOf(")", start);
  let cursor = closeParen + 1;
  while (cursor < source.length) {
    const openBrace = source.indexOf("{", cursor);
    if (openBrace === -1) break;
    const prefix = source.slice(cursor, openBrace);
    let depth = 0;
    let closeBrace = -1;
    for (let i = openBrace; i < source.length; i += 1) {
      if (source[i] === "{") depth += 1;
      else if (source[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          closeBrace = i;
          break;
        }
      }
    }
    if (closeBrace === -1) break;
    // Skip effect/error clauses (`needs { ... }`, `fails { ... }`).
    if (/\b(?:needs|fails)\s*$/.test(prefix)) {
      cursor = closeBrace + 1;
      continue;
    }
    return source.slice(openBrace + 1, closeBrace);
  }
  throw new Error(`Unterminated function ${name} in plugin.blood`);
}

describe("Switchblade plugin search.find wire contract", () => {
  const operationId = `${lexicalSearchContract.domain}.find`;
  const findOperation = lexicalSearchContract.ops.find;

  it("targets the canonical /api/operations/search.find route with POST and x-api-key", () => {
    const findUrl = readStrConst("FIND_URL");
    const origin = readStrConst("ORIGIN");
    const parsedUrl = new URL(findUrl);

    expect(parsedUrl.origin).toBe(origin);
    expect(parsedUrl.pathname).toBe(browserOperationPath(operationId));

    const sendFindBody = readFunctionBody("send_find");
    expect(sendFindBody).toContain('method: "POST"');
    expect(sendFindBody).toContain('secret_header: "x-api-key"');
    expect(sendFindBody).toContain(
      'name: "Content-Type", value: "application/json"',
    );
  });

  it("sends request payloads and limits accepted by lexicalSearchContract.ops.find.input", () => {
    const probeCode = readStrConst("PROBE_CODE");
    const searchLimit = readU64Const("SEARCH_LIMIT");
    const maxQueryBytes = readU64Const("MAX_QUERY_BYTES");

    expect(searchableEntityIdSchema.safeParse(probeCode).success).toBe(true);
    expect(maxQueryBytes).toBe(searchQueryInputSchema.shape.query.maxLength);

    const sendFindBody = readFunctionBody("send_find");
    const templateMatch = sendFindBody.match(/let body = "((?:\\.|[^"\\])*)"/);
    expect(templateMatch?.[1]).toBeTruthy();

    const rawTemplate = templateMatch![1]!.replaceAll('\\"', '"');
    const rendered = rawTemplate
      .replace("$safe", probeCode)
      .replace("$limit", String(searchLimit));
    const payload = JSON.parse(rendered) as {
      operation: string;
      input: unknown;
    };

    expect(payload.operation).toBe(operationId);
    expect(findOperation.input.safeParse(payload.input).success).toBe(true);

    const callLimits = [
      ...source.matchAll(/\bsend_find\([^,]+,\s*([A-Z_]+|\d+)\)/g),
    ].map((match) =>
      /^\d+$/.test(match[1]!) ? Number(match[1]) : readU64Const(match[1]!),
    );
    expect(callLimits.length).toBeGreaterThanOrEqual(3);
    for (const limit of callLimits) {
      expect(
        findOperation.input.safeParse({ query: probeCode, limit }).success,
      ).toBe(true);
    }
  });

  it("reads only response envelope and hit fields present on search.find output", () => {
    const probeCode = readStrConst("PROBE_CODE");
    const parseHitsBody = readFunctionBody("parse_hits");
    expect(parseHitsBody).toContain('json_get(root, "data")');

    const hitFields = new Set(
      [...source.matchAll(/\bjson_(?:str|get)\(hit,\s*"([^"]+)"\)/g)].map(
        (match) => match[1]!,
      ),
    );
    expect(hitFields).toEqual(
      new Set([
        "id",
        "entityKind",
        "title",
        "subtitle",
        "emoji",
        "imageUrl",
        "facts",
        "matchField",
      ]),
    );

    const schemaKeys = new Set(Object.keys(searchHitSchema.shape));
    for (const field of hitFields) {
      expect(schemaKeys.has(field)).toBe(true);
    }

    const matchFieldMatch = readFunctionBody("fill_record").match(
      /json_str\(hit,\s*"matchField"\)\s*==\s*"([^"]+)"/,
    );
    expect(matchFieldMatch?.[1]).toBe("shortcode");
    expect(searchMatchFieldSchema.safeParse(matchFieldMatch![1]).success).toBe(
      true,
    );

    const sampleHit = {
      id: probeCode,
      entityKind: "product",
      title: "Sample item",
      subtitle: "Synthetic detail",
      emoji: null,
      typeHint: null,
      imageUrl: null,
      facts: ["Synthetic fact"],
      matchKind: "exact",
      matchField: "shortcode",
      matchReason: "Exact shortcode match",
      matchTerms: [probeCode],
    };

    const parsedOutput = findOperation.output.parse([sampleHit]);
    expect(
      operationResultSchema.safeParse({ ok: true, data: parsedOutput }).success,
    ).toBe(true);
  });

  it("escapes quotes, backslashes, short escapes, and control bytes in json_escape", () => {
    const escapeBody = readFunctionBody("json_escape");
    expect(escapeBody).not.toContain("raw.push(' ')");
    expect(escapeBody).toContain("b == '\"' || b == '\\\\'");
    for (const [code, letter] of [
      ["8", "b"],
      ["9", "t"],
      ["10", "n"],
      ["12", "f"],
      ["13", "r"],
    ] as const) {
      expect(escapeBody).toMatch(
        new RegExp(`b == ${code}[\\s\\S]*?raw\\.push\\('${letter}'\\)`),
      );
    }
    expect(escapeBody).toContain("b < 32");
    expect(escapeBody).toContain("raw.push('u')");
    expect(escapeBody).toContain("hex_digit(");
  });
});
