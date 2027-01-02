import { auditLogListOut } from "@cubby/schemas/audit";
import { entityGraphRootSchema } from "@cubby/schemas/entity-graph";
import { publicImpactItemSchema } from "@cubby/schemas/entity-integrity";
import { PUBLIC_SHORTCODE_PREFIXES } from "@cubby/schemas/values/shortcode";
import { Ajv } from "@modelcontextprotocol/client/validators/ajv";
import { McpServer } from "@modelcontextprotocol/server";
import { fromAny } from "@total-typescript/shoehorn";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { type JSONType, z } from "zod";

import { createBlockedError } from "~/server/errors/app-error";
import { withErrorReporting } from "~/server/errors/report-error";
import { encodeAuditCursor } from "~/server/generic/audit-log/repo/audit-log";
import {
  MCP_TOOL_BINDINGS,
  MCP_TOOL_DECLARATIONS,
} from "~/server/mcp/tool-bindings";

import {
  callMcpTool,
  observedMcpRuntime,
  registerTestTool,
} from "../testing/mcp-test-utils";
import { listMcpToolCatalog } from "./server";
import { describeMcpActions } from "./tools/progressive-disclosure";
import { safeToJsonSchema } from "./tools/tool-json-schema";
import { compiledMcpTools } from "./tools/tool-registration";

type JsonObject = Extract<JSONType, { [key: string]: JSONType }>;

interface IdField {
  path: string;
  node: JSONType;
}

function isJsonObject(value: JSONType): value is JsonObject {
  return value !== null && !Array.isArray(value) && typeof value === "object";
}

function isString(value: JSONType): value is string {
  return typeof value === "string";
}

function parseJson<T>(value: T): JSONType {
  return z.json().parse(value);
}

function parseJsonObject<T>(value: T): JsonObject {
  const parsed = parseJson(value);
  if (!isJsonObject(parsed)) throw new Error("Expected a JSON object");
  return parsed;
}

function jsonHasMock(value: JSONType): boolean {
  if (Array.isArray(value)) return value.some(jsonHasMock);
  if (!isJsonObject(value)) return false;
  return (
    "mock" in value ||
    "mockValue" in value ||
    Object.values(value).some(jsonHasMock)
  );
}

function schemaHasMock<T>(value: T): boolean {
  const parsed = z.json().safeParse(value);
  return parsed.success && jsonHasMock(parsed.data);
}

function stringSchemas(
  node: JSONType,
  definitions: JsonObject,
  seen = new Set<string>(),
): JsonObject[] {
  if (Array.isArray(node))
    return node.flatMap((entry) => stringSchemas(entry, definitions, seen));
  if (!isJsonObject(node)) return [];
  if (node.$ref !== undefined && isString(node.$ref)) {
    const name = node.$ref.split("/").at(-1);
    if (!name || definitions[name] === undefined)
      throw new Error(`Dangling input schema reference: ${node.$ref}`);
    if (seen.has(name)) return [];
    return stringSchemas(
      definitions[name],
      definitions,
      new Set([...seen, name]),
    );
  }
  // zod 4.5 emits nullable strings as `type: ["string", "null"]` rather than
  // an `anyOf` branch; both spellings must stay visible to the id-field guard.
  if (
    node.type === "string" ||
    (Array.isArray(node.type) && node.type.includes("string"))
  ) {
    return [node];
  }
  if (node.type === "array" && node.items !== undefined) {
    return stringSchemas(node.items, definitions, seen);
  }
  return [node.anyOf, node.oneOf, node.allOf].flatMap((branches) =>
    branches === undefined ? [] : stringSchemas(branches, definitions, seen),
  );
}

function collectIdFields(
  schema: JSONType,
  path: string,
  out: IdField[],
  definitions: JsonObject,
  stack = new Set<string>(),
): void {
  if (!isJsonObject(schema)) return;
  if (schema.$ref !== undefined && isString(schema.$ref)) {
    const name = schema.$ref.split("/").at(-1);
    if (!name || stack.has(name) || !definitions[name]) return;
    collectIdFields(
      definitions[name],
      path,
      out,
      definitions,
      new Set([...stack, name]),
    );
    return;
  }
  if (schema.properties && isJsonObject(schema.properties)) {
    // Purchase-agent execution ids address the run ledger itself; they are
    // opaque idempotency keys, not Cubby entity references/shortcodes.
    const entityProperties = Object.entries(schema.properties).filter(
      ([key]) => key !== "_runExecution",
    );
    for (const [key, value] of entityProperties) {
      const next = path ? `${path}.${key}` : key;
      const strings = stringSchemas(value, definitions);
      if (
        (key === "id" || key === "ids" || /Ids?$/u.test(key)) &&
        strings.length > 0
      ) {
        out.push({ path: next, node: value });
      }
      collectIdFields(value, next, out, definitions, stack);
    }
  }
  if (schema.items)
    collectIdFields(schema.items, `${path}[]`, out, definitions, stack);
  for (const branches of [schema.anyOf, schema.oneOf, schema.allOf]) {
    if (Array.isArray(branches)) {
      for (const branch of branches)
        collectIdFields(branch, path, out, definitions, stack);
    }
  }
}

function schemaProperties<T>(value: T): JsonObject | undefined {
  const parsed = z.json().safeParse(value);
  if (!parsed.success || !isJsonObject(parsed.data)) return undefined;
  return parsed.data.properties && isJsonObject(parsed.data.properties)
    ? parsed.data.properties
    : undefined;
}

function concreteOutputSchema(value: JSONType): boolean {
  if (!isJsonObject(value)) return false;
  const definitions = value.$defs ?? value.definitions ?? {};
  if (!isJsonObject(definitions)) return false;
  const visit = (node: JSONType, seen = new Set<string>()): boolean => {
    if (!isJsonObject(node)) return false;
    if (node.$ref !== undefined && isString(node.$ref)) {
      const name = node.$ref.split("/").at(-1);
      if (!name || seen.has(name) || !definitions[name]) return false;
      return visit(definitions[name], new Set([...seen, name]));
    }
    if (node.properties && isJsonObject(node.properties))
      return Object.keys(node.properties).length > 0;
    if (Array.isArray(node.allOf))
      return node.allOf.some((branch) => visit(branch, seen));
    const alternatives = node.anyOf ?? node.oneOf;
    return (
      Array.isArray(alternatives) &&
      alternatives.length > 0 &&
      alternatives.every((branch) => visit(branch, seen))
    );
  };
  return visit(value);
}

let catalog: Awaited<ReturnType<typeof listMcpToolCatalog>>;
beforeAll(async () => {
  catalog = await listMcpToolCatalog();
});

describe("MCP catalog schemas", () => {
  // Physical QR labels must remain valid while the catalog advertises canonical IDs.
  it("accepts legacy graph labels without accepting another entity's label", () => {
    expect(
      entityGraphRootSchema.safeParse({
        entityKind: "product",
        entityId: "P-4K7M",
      }).success,
    ).toBe(true);
    expect(
      entityGraphRootSchema.safeParse({
        entityKind: "location",
        entityId: "L-4K7M",
      }).success,
    ).toBe(true);
    expect(
      entityGraphRootSchema.safeParse({
        entityKind: "location",
        entityId: "P-4K7M",
      }).success,
    ).toBe(false);
  });
  it("accepts returned audit cursors, research notes and attachments in the published catalog", async () => {
    const tools = catalog.tools;
    const validator = new Ajv({ strict: false, validateFormats: true });
    const accepts = (name: string, input: JsonObject) => {
      const tool = tools.find((tool) => tool.name === name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      const validate = validator.compile(tool.inputSchema);
      expect(validate(input)).toBe(true);
    };
    accepts("activity_read", {
      action: "list",
      input: {
        cursor: encodeAuditCursor({
          createdAt: new Date("2026-07-20T12:00:00Z"),
          id: "00000000-0000-4000-8000-000000000001",
        }),
      },
    });
    accepts("entity", {
      action: "update",
      input: {
        entity: "product",
        id: "PRD-4K7M",
        data: {
          brandId: "VEN-4K7M",
          notes:
            "EXP-4K7M: Original order line; observed 2026-07-20; Blue, single",
        },
      },
    });
    accepts("entity", {
      action: "update",
      input: {
        entity: "product",
        id: "PRD-4K7M",
        data: {
          pendingImagePurposes: { "IMG-4K7M": "packaging" },
        },
      },
    });
    accepts("image", {
      action: "attach_file",
      input: {
        items: [{ entityId: "PRD-4K7M", url: "https://example.com/item.jpg" }],
      },
    });
  });

  it("validates Activity receipts for Runs, Emails and image jobs against the published tool", () => {
    const tool = catalog.tools.find(
      (candidate) => candidate.name === "activity_read",
    );
    if (!tool?.outputSchema) throw new Error("Missing activity_read output");
    const entries = [
      { entityKind: "run", entityId: "RUN-4K7M" },
      { entityKind: "email", entityId: "EML-4K7M" },
      { entityKind: "imageJob", entityId: "IPR-4K7MN" },
    ].map((subject, position) => ({
      ...subject,
      entryKey: String(position),
      canonicalEntityId: null,
      entityName: null,
      displayImage: null,
      action: "update",
      changes: null,
      references: {},
      userId: "synthetic-user",
      channel: "system",
      source: { icon: "automation", label: "Cubby" },
      oauthClient: null,
      device: null,
      runId: "RUN-4K7MN",
      createdAt: new Date("2026-01-01T10:00:00Z"),
      user: null,
    }));
    const parsed = auditLogListOut.parse({ entries });
    const wire = parseJson({
      ...parsed,
      pageSize: 25,
      nextCursor: null,
      entries: parsed.entries.map((entry) => ({
        ...entry,
        createdAt: entry.createdAt.toISOString(),
      })),
    });
    const validate = new Ajv({
      strict: false,
      validateFormats: true,
      allErrors: true,
    }).compile(tool.outputSchema);
    expect(validate(wire)).toBe(true);
    expect(validate.errors ?? []).toEqual([]);
  });

  it("keeps non-object output validation while making it SDK-safe", async () => {
    const output = z.union([
      z.object({ total: z.number() }),
      z.object({ items: z.array(z.string()) }),
    ]);
    let invalid = false;
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerTestTool(server, {
      name: "union_out",
      kind: "query",
      input: z.object({}),
      output,
      run: async () =>
        (invalid ? { total: "not-a-number" } : { total: 3 }) as never,
    });

    const result = await callMcpTool(
      server,
      "union_out",
      { action: "run" },
      {},
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ total: 3 });

    invalid = true;
    const rejected = await callMcpTool(
      server,
      "union_out",
      { action: "run" },
      {},
    );
    expect(rejected.isError).toBe(true);
  });

  it("keeps legacy refusal codes in error metadata outside success-only structured content", async () => {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    const capture = vi.fn(() => "unexpected-capture");
    registerTestTool(server, {
      name: "legacy_refusal",
      kind: "query",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      run: async () => {
        throw Object.assign(
          new Error("Invalid identifier", {
            cause: { reason: "INVALID_INPUT" },
          }),
          { code: "BAD_REQUEST" },
        );
      },
    });
    const result = await withErrorReporting(
      () => callMcpTool(server, "legacy_refusal", { action: "run" }, {}),
      undefined,
      capture,
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(result._meta).toMatchObject({
      "cubby/error": {
        code: "BAD_REQUEST",
        reason: "INVALID_INPUT",
        message: expect.stringContaining("Invalid identifier"),
      },
    });
    expect(capture).not.toHaveBeenCalled();
  });

  it("marks calendar state dirty only after a successful mutating tool", async () => {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    const markCalendarDirty = vi.fn();
    registerTestTool(
      server,
      {
        name: "calendar_affecting_write",
        kind: "mutation",
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        run: async () => ({ ok: true }),
      },
      observedMcpRuntime({ markCalendarDirty }),
    );
    await callMcpTool(
      server,
      "calendar_affecting_write",
      { action: "run" },
      {},
    );
    expect(markCalendarDirty).toHaveBeenCalledWith(
      "mcp.calendar_affecting_write.run",
    );

    const readServer = new McpServer({ name: "test", version: "1.0.0" });
    registerTestTool(
      readServer,
      {
        name: "calendar_probe_read",
        kind: "query",
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        run: async () => ({ ok: true }),
      },
      observedMcpRuntime({ markCalendarDirty }),
    );
    await callMcpTool(readServer, "calendar_probe_read", { action: "run" }, {});
    expect(markCalendarDirty).toHaveBeenCalledTimes(1);

    const failingServer = new McpServer({ name: "test", version: "1.0.0" });
    registerTestTool(
      failingServer,
      {
        name: "calendar_failed_write",
        kind: "mutation",
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        run: async () => {
          throw new Error("write failed");
        },
      },
      observedMcpRuntime({ markCalendarDirty }),
    );
    await callMcpTool(
      failingServer,
      "calendar_failed_write",
      { action: "run" },
      {},
    );
    expect(markCalendarDirty).toHaveBeenCalledTimes(1);
  });

  it("returns an error when output validation fails after the handler", async () => {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerTestTool(
      server,
      {
        name: "write_with_invalid_output",
        kind: "mutation",
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        run: async () =>
          fromAny<{ ok: boolean }, { ok: string }>({ ok: "invalid" }),
      },
      observedMcpRuntime({}),
    );

    const result = await callMcpTool(
      server,
      "write_with_invalid_output",
      { action: "run" },
      {},
    );

    expect(result.isError).toBe(true);
  });

  it("publishes concrete, mock-free input and output schemas for the live catalog", async () => {
    const { tools } = catalog;
    const looseOutputs = new Set(["ai_read", "maintenance_read"]);
    const emptyProperties = <TSchema>(schema: TSchema) => {
      const properties = schemaProperties(schema);
      return properties !== undefined && Object.keys(properties).length === 0;
    };

    expect(
      tools.filter((tool) => !tool.outputSchema).map((tool) => tool.name),
    ).toEqual([]);
    expect(
      tools
        .filter(
          (tool) =>
            schemaHasMock(tool.inputSchema) || schemaHasMock(tool.outputSchema),
        )
        .map((tool) => tool.name),
    ).toEqual([]);
    expect(
      tools
        .filter(
          (tool) =>
            emptyProperties(tool.inputSchema) ||
            tool.inputSchema === undefined ||
            schemaProperties(tool.inputSchema) === undefined,
        )
        .map((tool) => tool.name),
    ).toEqual([]);
    expect(
      tools
        .filter(
          (tool) =>
            !looseOutputs.has(tool.name) &&
            !concreteOutputSchema(parseJson(tool.outputSchema)),
        )
        .map((tool) => tool.name),
    ).toEqual([]);
  });

  // Regression: #2741 added compact-read fields (preheader, images,
  // structured data, paging) and every member session's Email read failed
  // client-side output validation with "must NOT have additional properties".
  it("accepts a compact Email read in the published purchase_import_read output schema", async () => {
    const tool = catalog.tools.find(
      (candidate) => candidate.name === "purchase_import_read",
    );
    if (!tool?.outputSchema)
      throw new Error("Missing purchase_import_read output");
    const validate = new Ajv({ strict: false, validateFormats: true }).compile(
      tool.outputSchema,
    );
    const read = {
      mailboxId: "member@example.com",
      messageId: "synthetic-message",
      id: "EML-4K7M",
      threadId: null,
      checksum: "a".repeat(64),
      sender: "orders@vendor.example",
      subject: "Your order SYN-1001",
      receivedAt: "2026-02-01T12:00:00.000Z",
      content: {
        snippet: null,
        preheader: "Your synthetic order is confirmed",
        bodyText: "Synthetic shoe $104.00",
        textBytes: 22,
        bodyHtml: null,
        nextByteOffset: null,
        headers: { from: "orders@vendor.example" },
        htmlBytes: 2048,
        compacted: true,
        truncated: false,
        links: [{ href: "https://vendor.example/p/1", text: "Shoe" }],
        linksOmitted: 0,
        images: [{ src: "https://img.vendor.example/1.jpg", alt: "Shoe" }],
        imagesOmitted: 0,
        structuredData: ['{"@type":"Order"}'],
        structuredDataOmitted: 0,
        headersOmitted: false,
        bodyShortened: false,
      },
      attachments: [],
      boundToRun: false,
      heldBy: null,
      purchaseIds: [],
      purchaseAssociations: [],
      acceptedSourceOrders: [],
      financialAssociations: [],
    };
    const valid = validate(read);
    expect(validate.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
    // A client holding this schema keeps working when a later release adds
    // an output field: published outputs are open objects.
    expect(
      validate({
        ...read,
        addedLater: true,
        content: { ...read.content, addedLater: 1 },
      }),
    ).toBe(true);
  });

  it("keeps public entity-id fields self-describing in the published schemas", async () => {
    const uuidExceptions = new Set([
      // delete/bulkUpdate take one kind's ids; the kernel checks each against
      // that kind's shortcode, since one `ids` field serves every kind.
      "entity.delete.ids",
      "entity.bulkUpdate.ids",
      // Batched entity_read.get validates each item's id against its declared
      // entity shortcode per item so one malformed id never fails its neighbors.
      "entity_read.get.items[].id",
      // Trace also accepts a member-owned provider message ID or an entity UUID.
      "entity_graph_read.trace.id",
      // The dimension selects the expected kind, or a Run purpose vocabulary.
      "plot.sparklines.ids",
      // Formula keys are local to the current request, checked against its series keys.
      "plot.query.formulas[].id",
      "plot.query.formulas[].expression.nodes[].requestId",
      "entity.create.data.externalIds[].id",
      "entity.create.data.sections[].id",
      "entity.create.data.sections[].ingredients[].id",
      "entity.create.data.sections[].ingredients[].options[].id",
      "entity.create.data.sections[].instructions[].id",
      "entity.create.data.unitMappings[].id",
      "entity.update.data.externalIds[].id",
      "entity.update.data.sections[].id",
      "entity.update.data.sections[].ingredients[].id",
      "entity.update.data.sections[].ingredients[].options[].id",
      "entity.update.data.sections[].instructions[].id",
      "entity.update.data.unitMappings[].id",
      // Bulk patches retain the ordinary child-row shape; these optional ids
      // identify collection children, never shortcode entities.
      "entity.bulkUpdate.data.unitMappings[].value.id",
      "entity.bulkUpdate.data.sections[].key.id",
      "entity.bulkUpdate.data.sections[].key.ingredients[].id",
      "entity.bulkUpdate.data.sections[].key.ingredients[].options[].id",
      "entity.bulkUpdate.data.sections[].key.instructions[].id",
      // entity.commands items are the same create/update commands, so they
      // carry the same child-row ids (the ones an update edits in place).
      "entity.commands.commands[].data.externalIds[].id",
      "entity.commands.commands[].data.sections[].id",
      "entity.commands.commands[].data.sections[].ingredients[].id",
      "entity.commands.commands[].data.sections[].ingredients[].options[].id",
      "entity.commands.commands[].data.sections[].instructions[].id",
      "entity.commands.commands[].data.unitMappings[].id",
      // Product resolve lines carry retailer/catalog identifiers (ASIN, SKU),
      // not Cubby entity ids.
      "entity_read.resolve.lines[].externalIds[].id",
      "entity_read.list.filters.mailboxId",
      // An Image job joins image-processing submissions by their `IPS-` public
      // id; a submission is a child row, not a shortcode entity.
      "entity_read.list.filters.submissionId",
      // Jobs have no shortcode: a Job set filter names execution rows by id.
      // A tree list's children scope names a parent of the listed entity's own
      // kind, so no single prefix pattern fits.
      "entity_read.list.nesting.parentId",
      // Agent-facing operation inputs preserve opaque row, idempotency and
      // source-evidence handles; entity references remain self-describing where
      // the operation has a single entity kind. Polymorphic references use a
      // separate discriminator, so no one shortcode prefix can describe them.
      // Email feedback names retained observations and uses replay-safe operation IDs.
      "purchase_import.review_email_evidence.id",
      "purchase_import.review_email_evidence.operationId",
      "purchase_import.undo_sender_attribution.questionId",
      "purchase_import.undo_sender_attribution.operationId",
      "purchase_import.review_import_evidence.id",
      "ai.apply_finance_category_suggestion.entityId",
      "ai_read.suggest_fields.entityId",
      "field_explanation.explain.id",
      "field_explanation.explain.scope.id",
      "field_explanation.provenance_graph.id",
      "maintenance.classify_image_provenance.afterId",
      // Background Work returns an opaque handle for each work row.
      "machinery_read.background_work.itemId",
      // A Needs you question has no shortcode; decide takes its row id and
      // one of its offered action ids, both read from machinery_read.needs_you.
      "machinery_read.needs_you.questionId",
      "machinery.decide.questionId",
      "machinery.decide.actionId",
      "machinery.decide_cluster.actionId",
      "machinery.decide_cluster.questionIds",
      // A duplicate fold is a Decision receipt from finance_read.duplicate_fold_receipt.
      "finance.undo_duplicate_fold.reconcileId",
      // The preview also accepts a Purchase merge receipt from the audit log.
      "finance_read.preview_purchase_separation.reconcileId",
      "finance_read.preview_purchase_separation.receiptId",
      // A split has no shortcode; the split returns the id its undo takes.
      "finance.undo_split.splitId",
      // run_now takes the same Background Work md5 handle.
      "machinery.run_now.itemId",
      // A Color is a lookup table, not a kernel entity; its public `CLR-…`
      // code is validated by `colorShortcode`.
      "machinery.delete_color.id",
      "machinery.undo_color_change.id",
      "machinery.undo_color_fill.colorIds",
      // An Ask row has no public shortcode; activity_read.diagnostics returns
      // this opaque handle for activity.retry.
      "activity.retry.id",
      // Diary rows have no shortcode; these name one food entry or batch.
      "nutrition.apply_entry_change.change.entries[].id",
      "nutrition.apply_entry_change.change.keep.id",
      "nutrition.apply_entry_change.change.keep.mealRecipeId",
      "nutrition.apply_entry_change.change.remove[].id",
      "nutrition.apply_entry_change.change.remove[].mealRecipeId",
      "nutrition_read.preview_entry_change.change.entries[].id",
      "nutrition_read.preview_entry_change.change.keep.id",
      "nutrition_read.preview_entry_change.change.keep.mealRecipeId",
      "nutrition_read.preview_entry_change.change.remove[].id",
      "nutrition_read.preview_entry_change.change.remove[].mealRecipeId",
      "nutrition.log_meal.preparations[].mealRecipeId",
      "nutrition.remove_food.id",
      "nutrition.remove_recipe.id",
      "nutrition.save_food.id",
      "nutrition.save_preparation.mealRecipeId",
      "nutrition.set_intake_intent.id",
      "nutrition.set_intake_intent.mealRecipeId",
      "nutrition.update_recipe.id",
      // Photo review carries shared Suggestion child handles for provenance.
      "run.commit_group.review.fieldSuggestions[].id",
      "run.propose_groups.groups[].review.fieldSuggestions[].id",
      "run.save_groups.groups[].review.fieldSuggestions[].id",
      "run.reject_candidate.operationId",
      // Caller-generated UUIDs identify upload batches across retries.
      "run.create_run.clientBatchId",
      "run.admit_batch.clientBatchId",
      "run.stage_upload.clientBatchId",
      "run.finalize_upload.clientBatchId",
      "run.seal_batch.clientBatchId",
      // These identify records in the upstream Shop account/catalog.
      "shop_read.get_live_order.id",
      "product_enrichment_read.lookup_shopify_variant.variantId",
      "image.retry.operationId",
      "image.confirm_description.operationId",
      "image.confirm_description.expectedEffectId",
      "purchase_import.commit.prepareOperationId",
      "purchase_import.commit.resolutions[].stableOrderId",
      "purchase_import.commit.resolutions[].stableLineId",
      "purchase_import.commit_accepted_reconciliation.sourceOrderId",
      "purchase_import.commit_accepted_reconciliation.reviewedPreparation.stableOrderId",
      "purchase_import_read.mail_import_outcomes.mailboxId",
      "purchase_import_read.mail_import_outcomes.messageId",
      "purchase_import_read.mail_read.mailboxId",
      "purchase_import_read.mail_read.messageId",
      "purchase_import_read.mail_read.attachmentId",
      "purchase_import.mail_resolve.mailboxId",
      "purchase_import.mail_resolve.messageId",
      "purchase_import.mail_resolve.disposition.via[].mailboxId",
      "purchase_import.mail_resolve.disposition.via[].messageId",
      "purchase_import.mail_search.mailboxId",
      "purchase_import_read.mail_triage_preview.mailboxId",
      "purchase_import_read.mail_triage_preview.messageId",
      "purchase_import.prepare.orders[].stableOrderId",
      "purchase_import.prepare.orders[].itemOperationId",
      "purchase_import.prepare.orders[].via[].mailboxId",
      "purchase_import.prepare.orders[].via[].messageId",
      "purchase_import.prepare.orders[].lineIds",
      "nutrition.patch_line.lineId",
      "nutrition.patch_line.patch.options[].id",
      "nutrition.reparse_line.lineId",
      // Cookbook source-tree recipe item ids inside Cookbook.rawJson, never Cubby RCP- shortcodes.
      "nutrition.import_cookbook_recipes_once.recipeIds",
      "run.commit_prepared.prepareOperationId",
      "run.commit_prepared.resolutions[].stableOrderId",
      "run.commit_prepared.resolutions[].stableLineId",
      "run.commit_prepared.operationId",
      "purchase_import.discover_mail.mailboxId",
      "purchase_import.advance_mail_backfill.mailboxId",
      "purchase_import.crawl_mail_history.mailboxId",
      "purchase_import.controlled_mail_import.mailboxId",
      "purchase_import_read.mail_coverage.mailboxId",
      "purchase_import_read.mail_match_preview.mailboxId",
      "purchase_import_read.mail_source_pause_review.mailboxId",
      "purchase_import.set_household_receipt_lookup.mailboxId",
      "purchase_import.set_mail_import.mailboxId",
      "shipments.edit_observation.observationId",
      "shipments.reassign.sourcePackageId",
      // A Changes by Cubby row names the field's opaque Answer handle.
      "field_authority.apply.suggestionId",
      // Likely duplicates rows reuse `NeedsYouQuestion.id` handles (no shortcode).
      "duplicates.keep_separate.questionIds",
      "duplicates.merge.rows[].questionId",
      // OutingSet, RankingComparison and ProductExperience rows have no
      // shortcodes; these mutations and matchmaking selectors take their row
      // UUIDs (or the Recipe or Product shortcode for those rankings).
      "outing.delete_set.setId",
      "outing.upsert_set.set.id",
      "outing.upsert_set_attendance.setAttendance.outingSetId",
      "ranking.move_experiences.experienceIds",
      "ranking.record_comparison.targetAId",
      "ranking.record_comparison.targetBId",
      "ranking.undo_comparison.comparisonId",
      "ranking.update_experience.experienceId",
      "ranking_read.experiences.experienceId",
      "ranking_read.next_match.focusTargetIds",
      // A WriteReceipt has no shortcode; entity.undo_merge and nutrition.undo_food_edit
      // take the receipt UUID returned by their latest-undoable inspection or audit entry.
      "entity.undo_merge.receiptId",
      "nutrition.undo_food_edit.receiptId",
      // Research handoff actions take the connected Chrome device UUID returned
      // by workQueue.research for existing native and web callers.
      "activity.research_action.deviceId",
    ]);
    const freeTextIds = new Set([
      "orderId",
      "externalId",
      "expectedExternalId",
      "externalAccountId",
      "providerId",
      // Spotify's external catalog identifier for an Artist (never a Cubby shortcode).
      "spotifyArtistId",
      // Opaque upstream account/transaction keys are source evidence, never
      // Cubby FinancialAccount/FinancialTransaction ids or shortcodes.
      "providerTransactionId",
      "providerAccountId",
      // Device.installationId (and the photo-import commit's top-level
      // `deviceId`, which is the same installation id, not a `DEV-`
      // shortcode) is the native app's own local identifier — never a
      // public Cubby entity reference.
      "installationId",
      // Usage analytics records the authenticated account and browser client;
      // neither value addresses a Cubby entity.
      "userId",
      "clientId",
    ]);
    const violations: string[] = [];
    // Every published Ledger Party filter must accept `@me` (ADR 0018): the
    // clients offer "Me" on each one, so a shortcode-only schema rejects it.
    const partyFiltersWithoutMe: string[] = [];
    const stillExceptional = new Set<string>();
    const compiled = compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS);
    for (const tool of catalog.tools) {
      const binding = compiled.find(
        (candidate) => candidate.name === tool.name,
      );
      if (!binding) throw new Error(`${tool.name} has no compiled MCP tool`);
      const fullInputs = describeMcpActions(binding, [
        ...binding.actions.keys(),
      ]).actions.map(({ action, inputSchema }) => ({
        prefix: `${tool.name}.${action}`,
        schema: parseJsonObject(inputSchema),
      }));
      for (const { prefix, schema } of fullInputs) {
        const definitionsCandidate = schema.$defs ?? schema.definitions;
        const definitions =
          definitionsCandidate && isJsonObject(definitionsCandidate)
            ? definitionsCandidate
            : {};
        const fields: IdField[] = [];
        collectIdFields(schema, "", fields, definitions);
        for (const { path, node } of fields) {
          const key = `${prefix}.${path}`;
          const leaf = path.split(".").at(-1)?.replaceAll("[]", "") ?? "";
          if (freeTextIds.has(leaf)) continue;
          const missingPattern = stringSchemas(node, definitions).some(
            (stringSchema) => {
              const pattern = stringSchema.pattern;
              return (
                pattern === undefined ||
                !isString(pattern) ||
                !PUBLIC_SHORTCODE_PREFIXES.some((prefix) =>
                  pattern.includes(prefix),
                )
              );
            },
          );
          // `ids` selects the listed kind's own records, not a person filter.
          if (
            path.startsWith("filters.") &&
            leaf !== "ids" &&
            stringSchemas(node, definitions).some(
              ({ pattern }) =>
                pattern !== undefined &&
                isString(pattern) &&
                pattern.includes("LPY-") &&
                !pattern.includes("@me"),
            )
          )
            partyFiltersWithoutMe.push(key);
          if (uuidExceptions.has(key)) {
            if (missingPattern) stillExceptional.add(key);
          } else if (missingPattern) {
            violations.push(key);
          }
        }
      }
    }
    expect(violations).toEqual([]);
    expect(partyFiltersWithoutMe).toEqual([]);
    expect(
      [...uuidExceptions].filter((key) => !stillExceptional.has(key)).sort(),
    ).toEqual([]);
  });

  it("publishes chart dimensions and package timing without accepting event payloads", () => {
    const plot = compiledMcpTools(
      MCP_TOOL_BINDINGS,
      MCP_TOOL_DECLARATIONS,
    ).find((tool) => tool.name === "plot");
    if (!plot) throw new Error("Missing plot tool");
    const actions = describeMcpActions(plot, ["query", "events"]).actions;
    const query = JSON.stringify(
      actions.find((entry) => entry.action === "query")?.inputSchema,
    );
    expect(query).toContain("dimensions");
    expect(query).toContain("shipment.order_to_delivery_p50_days");
    const events = JSON.stringify(
      actions.find((entry) => entry.action === "events")?.inputSchema,
    );
    expect(events).toContain("dateFrom");
    expect(events).toContain("member");
    expect(events).not.toContain("attendedSetDates");
  });

  it("advertises all eight plot actions and their shapes in tools/list", () => {
    const expectedActions = [
      "catalog",
      "events",
      "expense_rows",
      "outings",
      "query",
      "rankings",
      "shipment_rows",
      "sparklines",
    ] as const;

    const listed = catalog.tools.find((tool) => tool.name === "plot");
    if (!listed) throw new Error("Missing plot tool in tools/list");

    expect(listed.annotations?.readOnlyHint).toBe(true);
    expect(listed.description).toContain("Start with plot.catalog");
    for (const action of expectedActions) {
      expect(listed.description).toContain(`- ${action}:`);
    }

    expect(listed.inputSchema).toMatchObject({
      properties: {
        action: { enum: [...expectedActions, "describe"] },
        input: {
          properties: { actions: { items: { enum: expectedActions } } },
        },
      },
    });
    expect(listed.outputSchema?.anyOf).toHaveLength(expectedActions.length + 1);

    const plot = compiledMcpTools(
      MCP_TOOL_BINDINGS,
      MCP_TOOL_DECLARATIONS,
    ).find((tool) => tool.name === "plot");
    if (!plot) throw new Error("Missing compiled plot tool");

    const described = describeMcpActions(plot, expectedActions).actions;
    expect(described.map((entry) => entry.action)).toEqual([
      ...expectedActions,
    ]);

    const shapeOf = (name: (typeof expectedActions)[number]) => {
      const entry = described.find((item) => item.action === name);
      if (!entry) throw new Error(`Missing described action ${name}`);
      return Object.keys(schemaProperties(entry.inputSchema) ?? {});
    };

    for (const [action, field] of [
      ["shipment_rows", "basis"],
      ["expense_rows", "metric"],
    ] as const) {
      const keys = shapeOf(action);
      expect(keys).toEqual(
        expect.arrayContaining([
          "dateFrom",
          "dateTo",
          field,
          "cursor",
          "pageSize",
        ]),
      );
      expect(keys).not.toContain("page");
    }
    expect(shapeOf("outings")).toEqual(
      expect.arrayContaining(["dateFrom", "dateTo", "report"]),
    );
    expect(shapeOf("events")).toEqual(
      expect.arrayContaining(["dateFrom", "dateTo", "member"]),
    );
    expect(shapeOf("rankings")).toEqual(
      expect.arrayContaining(["dateFrom", "dateTo", "scope"]),
    );
  });

  it("publishes Purchase fold discovery and one separation preview with exclusive receipt handles", () => {
    const read = catalog.tools.find((tool) => tool.name === "finance_read");
    expect(read?.description).toContain("duplicate_fold_receipt");
    expect(read?.description).toContain("preview_purchase_separation");
    expect(read?.annotations?.readOnlyHint).toBe(true);

    const tools = compiledMcpTools(MCP_TOOL_BINDINGS, MCP_TOOL_DECLARATIONS);
    const actions = tools.find((tool) => tool.name === "finance_read")?.actions;
    const discovery = actions?.get("duplicate_fold_receipt");
    if (!discovery) throw new Error("Missing Purchase fold receipt discovery");
    const preview = actions?.get("preview_purchase_separation");
    if (!preview) throw new Error("Missing Purchase separation preview");
    const receipt = "00000000-0000-4000-8000-000000000001";
    const purchaseId = "PUR-4K7M";
    const acceptsDiscovery = new Ajv({
      strict: false,
      validateFormats: true,
    }).compile(
      safeToJsonSchema(discovery.publishedInput ?? discovery.input, "input"),
    );
    expect(acceptsDiscovery({ purchaseId })).toBe(true);
    expect(acceptsDiscovery({ purchaseId: receipt })).toBe(false);
    expect(acceptsDiscovery({ purchaseId, reconcileId: receipt })).toBe(false);
    expect(discovery.spec.description).toContain("preview_purchase_separation");
    expect(preview.spec.description).toContain("duplicate_fold_receipt");
    const schema = safeToJsonSchema(
      preview.publishedInput ?? preview.input,
      "input",
    );
    const accepts = new Ajv({ strict: false, validateFormats: true }).compile(
      schema,
    );
    expect(accepts({ purchaseId, receiptId: receipt })).toBe(true);
    expect(accepts({ purchaseId, reconcileId: receipt })).toBe(true);
    expect(accepts({ purchaseId })).toBe(false);
    expect(
      accepts({ purchaseId, receiptId: receipt, reconcileId: receipt }),
    ).toBe(false);
    expect(accepts({ purchaseId: receipt, receiptId: receipt })).toBe(false);

    for (const [toolName, actionName] of [
      ["entity", "undo_merge"],
      ["finance", "undo_duplicate_fold"],
    ] as const) {
      const action = tools
        .find((tool) => tool.name === toolName)
        ?.actions.get(actionName);
      if (!action) throw new Error(`Missing ${toolName}.${actionName}`);
      const input = safeToJsonSchema(
        action.publishedInput ?? action.input,
        "input",
      );
      expect(schemaProperties(input)?.expectedState).toMatchObject({
        type: "string",
        description: expect.stringContaining("preview_purchase_separation"),
      });
    }
  });

  it("returns validated public refusal details in the MCP error envelope", async () => {
    const blocker = publicImpactItemSchema.parse({
      code: "column_changed",
      effect: "block",
      label: "Expense",
      description: "Edited after this merge",
      total: 1,
      byTargetId: { "EXP-4K7M": 1 },
    });
    const rawId = "00000000-0000-4000-8000-000000000001";
    const rawBlocker = publicImpactItemSchema.parse({
      ...blocker,
      label: `DatabaseRow ${rawId}`,
      byTargetId: { [rawId]: 1 },
    });
    const server = new McpServer({ name: "test", version: "1.0.0" });
    registerTestTool(server, {
      name: "blocked_preview",
      kind: "query",
      input: z.object({ includeInvalid: z.boolean() }),
      output: z.object({ ok: z.boolean() }),
      run: (_context, { includeInvalid }) => {
        throw createBlockedError(
          "RECORD_WORK_STALE",
          "The purchase changed.",
          includeInvalid ? [blocker, rawBlocker] : [blocker],
          { incomplete: !includeInvalid },
        );
      },
    });
    for (const includeInvalid of [false, true]) {
      const result = await callMcpTool(server, "blocked_preview", {
        action: "run",
        input: { includeInvalid },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result._meta?.["cubby/error"]).toMatchObject({
        reason: "RECORD_WORK_STALE",
        blockers: [blocker],
        blockersIncomplete: true,
      });
      expect(JSON.stringify(result)).not.toContain(rawId);
    }
  });

  it("documents defaultSubstituteIngredientId override semantics on recipe create and update MCP schemas", () => {
    const entityTool = compiledMcpTools(
      MCP_TOOL_BINDINGS,
      MCP_TOOL_DECLARATIONS,
    ).find((tool) => tool.name === "entity");
    expect(entityTool).toBeDefined();
    for (const actionName of ["create", "update"] as const) {
      const action = entityTool?.actions.get(actionName);
      expect(action).toBeDefined();
      const serialized = JSON.stringify(
        safeToJsonSchema(action!.publishedInput ?? action!.input, "input"),
      );
      expect(serialized).toContain("defaultSubstituteIngredientId");
      expect(serialized).toContain("overrides homemade");
      expect(serialized).toContain("optionIndex: 0");
    }
  });
});

describe("MCP catalog publication without services", () => {
  it("pages every paged read by cursor and refuses unknown keys", () => {
    const legacy = new Set(["pageIndex", "offset", "limit", "page"]);
    const published: string[] = [];
    const loose: string[] = [];
    const paged = new Set<string>();
    for (const tool of compiledMcpTools(
      MCP_TOOL_BINDINGS,
      MCP_TOOL_DECLARATIONS,
    ))
      for (const [name, action] of tool.actions) {
        const label = `${tool.name}.${name}`;
        const schema = parseJsonObject(
          safeToJsonSchema(action.publishedInput ?? action.input, "input"),
        );
        const definitions = schema.$defs ?? schema.definitions ?? {};
        if (!isJsonObject(definitions)) throw new Error("Bad definitions");
        // Every declared object refuses unknown keys, at any depth.
        const seen = new Set<string>();
        const open = (node: JSONType, path: string): string[] => {
          if (Array.isArray(node))
            return node.flatMap((item) => open(item, path));
          if (!isJsonObject(node)) return [];
          if (isString(node.$ref ?? null)) {
            const key = String(node.$ref).split("/").at(-1)!;
            if (seen.has(key)) return [];
            seen.add(key);
            return open(definitions[key]!, path);
          }
          return [
            ...(isJsonObject(node.properties ?? null) &&
            node.additionalProperties === undefined
              ? [`${label}${path}`]
              : []),
            ...Object.entries(node).flatMap(([key, value]) =>
              key === "properties" && isJsonObject(value)
                ? Object.entries(value).flatMap(([field, child]) =>
                    open(child, `${path}.${field}`),
                  )
                : key === "$defs" || key === "definitions"
                  ? []
                  : open(value, path),
            ),
          ];
        };
        loose.push(...open(schema, ""));
        const roots = (node: JSONType): JsonObject[] => {
          if (!isJsonObject(node)) return [];
          if (isString(node.$ref ?? null))
            return roots(definitions[String(node.$ref).split("/").at(-1)!]!);
          const branches = node.anyOf ?? node.oneOf ?? node.allOf;
          return Array.isArray(branches) ? branches.flatMap(roots) : [node];
        };
        for (const root of roots(schema)) {
          const keys = Object.keys(schemaProperties(root) ?? {});
          for (const key of keys)
            if (legacy.has(key)) published.push(`${label}.${key}`);
          const pagination = schemaProperties(root)?.pagination;
          if (pagination !== undefined)
            for (const key of Object.keys(schemaProperties(pagination) ?? {}))
              published.push(`${label}.pagination.${key}`);
          if (keys.includes("cursor") && keys.includes("pageSize"))
            paged.add(label);
        }
      }
    expect(published).toEqual([]);
    expect([...new Set(loose)]).toEqual([]);
    expect([...paged]).toEqual(
      expect.arrayContaining([
        "activity_read.list",
        "machinery_read.needs_you",
        "activity_read.report",
        "ai_read.usage_recent",
        "entity_graph_read.graph",
        "entity_graph_read.relation",
        "entity_read.list",
        "entity_read.search",
        "finance_read.drift",
        "maintenance_read.usage_activity",
        "product_enrichment_read.search",
        "purchase_import_read.mail_coverage",
        "purchase_import_read.mail_import_outcomes",
        "run_read.ai_usage",
        "run_read.run_context",
        "run_read.transcript",
        "search_read.global",
      ]),
    );
  });

  it("reads a member's offset page through one cursor, compact and under the size cap", async () => {
    const server = new McpServer({ name: "test", version: "1.0.0" });
    const calls: unknown[] = [];
    const rows = Array.from({ length: 30 }, (_, index) => ({
      id: `SYN-${index}`,
      note: "n".repeat(30_000),
      lines: [{ amount: index }],
    }));
    registerTestTool(server, {
      name: "paged_rows",
      kind: "query",
      input: z.object({
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      output: z.object({
        items: z.array(
          z.object({
            id: z.string(),
            note: z.string(),
            lines: z.array(z.object({ amount: z.number() })),
          }),
        ),
        nextOffset: z.number().int().nullable(),
      }),
      run: async (_context, input) => {
        calls.push(input);
        const end = input.offset + input.limit;
        return {
          items: rows.slice(input.offset, end),
          nextOffset: end < rows.length ? end : null,
        };
      },
    });
    const page = async (input: JsonObject) =>
      z
        .object({
          items: z.array(z.looseObject({ id: z.string() })),
          pageSize: z.number(),
          nextCursor: z.string().nullable(),
          truncated: z.boolean().optional(),
        })
        .strict()
        .parse(
          (await callMcpTool(server, "paged_rows", { action: "run", input }))
            .structuredContent,
        );

    const first = await page({ pageSize: 10 });
    expect(calls).toEqual([{ offset: 0, limit: 10 }]);
    expect(first.items.map((row) => row.id)).toEqual([
      "SYN-0",
      "SYN-1",
      "SYN-2",
    ]);
    expect(first.items[0]).not.toHaveProperty("lines");
    expect(first).toMatchObject({ pageSize: 10, truncated: true });

    const second = await page({
      pageSize: 10,
      cursor: first.nextCursor ?? "",
      fields: ["lines.amount"],
    });
    expect(calls.at(-1)).toEqual({ offset: 3, limit: 10 });
    expect(second.items).toHaveLength(10);
    expect(second.items[0]).toEqual({ id: "SYN-3", lines: [{ amount: 3 }] });
    expect(second.truncated).toBeUndefined();

    const refused = await callMcpTool(server, "paged_rows", {
      action: "run",
      input: { offset: 3 },
    });
    expect(refused.isError).toBe(true);
  });

  it("marks a tool read-only only when every generated action is a query", async () => {
    const { tools } = catalog;
    for (const tool of tools) {
      const binding = Object.entries(MCP_TOOL_BINDINGS).find(
        ([name]) => name === tool.name,
      )?.[1];
      if (!binding) throw new Error(`${tool.name} has no generated binding`);
      const kinds = new Set(
        Object.values(binding.actions).map((action) => action.kind),
      );
      expect(tool.annotations?.readOnlyHint).toBe(
        [...kinds].every((kind) => kind === "query"),
      );
    }
  });
});
