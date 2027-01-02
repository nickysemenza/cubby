import { shoppingListOut } from "@cubby/schemas/meal";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";
import { type JSONType, z } from "zod";

import { listMcpToolCatalog } from "./server";
import { mcpToolSource } from "./tool-binding";

// Schema walk: no OUTPUT schema exposes a uuid-shaped id outside the declared
// exceptions, driven off the live tool catalog.
//
// Unit tier, not integration: `listMcpToolCatalog()` builds the catalog from
// registered zod schemas without running a handler, so nothing here needs a
// database. This lived in mcp-shortcode-boundary.integration.test.ts until the
// test-tier audit; the assertion is unchanged.

type JsonSchemaNode = Extract<JSONType, { [key: string]: JSONType }>;

interface UuidFinding {
  tool: string;
  path: string;
  field: string;
  siblings: string[];
}

/** Exact permanent UUID exceptions. A newly exposed UUID must be named here
 * deliberately; field-name heuristics are intentionally not accepted. */
const DECLARED_UUID_OUTPUT_PATHS = new Set([
  // Source HealthKit UUIDs identify the exact record for health.detail.
  // These are external identifiers, never internal Cubby member keys.
  "health.samples[].uuid",
  // Product unit-mapping rows keep their uuid: it is the only handle
  // `syncProductUnitMappings` accepts to update a row in place (a mapping
  // resent without it is deleted and reinserted). Declared on product get/list
  // and on embedded/enrichment Products — same row, same
  // write handle. See `productUnitMappingMcpEntityOut` in @cubby/schemas.
  "entity_read.item.product[].unitMappings[].id",
  "entity_read.item.unitMappings[].id",
  "entity_read.results[].item.item.product[].unitMappings[].id",
  "entity_read.results[].item.item.unitMappings[].id",
  "product_enrichment.results[].item.unitMappings[].id",
  "entity_read.items[].product[].unitMappings[].id",
  "entity_read.items[].productSummaries[].unitMappings[].id",
  "entity_read.items[].unitMappings[].id",
  // A split has no shortcode; finance.undo_split takes this exact handle.
  "finance.splitId",
  // A fold has no shortcode. Preview and finance.undo_duplicate_fold take
  // this receipt handle alongside the surviving Purchase's public shortcode.
  "finance_read.reconcileId",
  // A WriteReceipt has no shortcode; entity.undo_merge and nutrition.undo_food_edit
  // take `receiptId` directly (and `blockingReceiptId` names the later live receipt blocking it).
  "entity.receiptId",
  "entity.changedRecords[].blockingReceiptId",
  "entity_read.receiptId",
  "entity_read.changedRecords[].blockingReceiptId",
  "nutrition.receiptId",
  "nutrition.conflicts[].blockingReceiptId",
  "nutrition_read.receiptId",
  "nutrition_read.conflicts[].blockingReceiptId",
  // Image processing jobs are internal queue handles, not Image entity links.
  "image.jobIds[]",
  // A recipe line and its option child rows have no shortcode; nutrition.patch_line
  // and in-place section updates take these child-row ids.
  "nutrition_read.recipes[].usages[].lineId",
  "entity_read.item.sections[].ingredients[].options[].id",
  "entity_read.results[].item.item.sections[].ingredients[].options[].id",
  // MealRecipe and MealFoodEntry have no shortcodes. nutrition.plan_recipe and
  // nutrition.save_food expose the child-row handles that update/remove take.
  "nutrition.recipes[].id",
  "nutrition.foodEntries[].id",
  "nutrition.mealRecipeId",
  "nutrition_read.preparations[].mealRecipeId",
  "nutrition_read.items[].mealRecipeId",
  "nutrition_read.items[].perMeal[].mealRecipeId",
  "nutrition_read.decisionNodes[].mealRecipeId",
  // Meal reads return the same handles, only on the meal's own rows.
  "entity_read.item.recipes[].id",
  "entity_read.item.foodEntries[].id",
  "entity_read.results[].item.item.recipes[].id",
  "entity_read.results[].item.item.foodEntries[].id",
  "entity_read.items[].recipes[].id",
  "entity_read.items[].foodEntries[].id",
  // One diary row: a food entry's id, or a portion's recipe occurrence.
  "nutrition_read.meals[].foods[].entry.id",
  "nutrition_read.meals[].foods[].entry.mealRecipeId",
  "nutrition_read.items[].entry.id",
  "nutrition_read.items[].entry.mealRecipeId",
  "nutrition_read.rows[].entry.id",
  "nutrition_read.rows[].entry.mealRecipeId",
  "nutrition.rows[].entry.id",
  "nutrition.rows[].entry.mealRecipeId",
  // nutrition.log_meal receipts name the rows it created.
  "nutrition.foods[].id",
  "nutrition.preparations[].mealRecipeId",
  // A Needs you question has no shortcode; machinery.decide,
  // duplicates.keepSeparate, and duplicates.merge take these exact question row ids,
  // and duplicates.merge returns the WriteReceipt handle for entity.undo_merge.
  "machinery_read.items[].id",
  "machinery_read.groups[].sample.id",
  "machinery.questionId",
  "duplicates_read.groups[].rows[].id",
  "duplicates_read.groups[].rows[].cause.questionId",
  "duplicates_read.groups[].possibleRows[].id",
  "duplicates_read.groups[].possibleRows[].cause.questionId",
  "duplicates.appliedIds[]",
  "duplicates.merged[].questionId",
  "duplicates.merged[].receiptId",
  "duplicates.skipped[].questionId",
  // An Ask row has no public shortcode; activity.retry takes this exact handle.
  "activity_read.failures[].target.id",
  // A forwarded-text intake receipt has no shortcode; imports.retryMessageIntake
  // takes this exact handle. The records it produced are shortcode entityRefs.
  "imports.receiptId",
  "observability_read.data.messageIntakeTimeline.recent[].receiptId",
  // Import findings, sender attribution undo operations, and accepted source orders use opaque handles.
  "purchase_import.id",
  "purchase_import.findingId",
  "purchase_import.operationId",
  "run.run.reportedWork[].proposedFix.retainedPreparation.sourceOrderId",
  "run.run.reportedWork[].proposedFix.otherPreparations[].sourceOrderId",
  // Shipment evidence child rows have no shortcodes. These handles preserve
  // capture membership, timeline provenance and explicit source reassignment;
  // Shipment, Purchase, Email and Vendor entity references remain shortcodes.
  "shipments_read.timeline[].observationIds[]",
  // Newly exposed capabilities retain opaque workflow, audit and child-row
  // handles consumed by their matching follow-up actions. Entity references
  // in these outputs remain shortcodes.
  "image.deletedIds[]",
  "entity.items[].product.externalIds[].id",
  "entity.items[].product.unitMappings[].id",
  "entity.item.product.externalIds[].id",
  "entity.item.product.unitMappings[].id",
  "maintenance.nextCursor",
  "maintenance_read.items[].targetId",
  "maintenance_read.items[].sourceId",
  "maintenance_read.entries[].id",
  "nutrition.id",
  // Echo the caller’s upload retry key. It identifies no Cubby entity.
  "run.clientBatchId",
  // Photo approval retains shared Suggestion child handles for review provenance.
  // These are not Product/Vendor/Image identities or entity lookup selectors.
  "run.proposals[].review.fieldSuggestions[].id",
  "run.fieldSuggestions[].id",
  "run_read.proposals[].review.fieldSuggestions[].id",
  "run_read.boundaryGroup.review.fieldSuggestions[].id",
  "run_read.candidates[].purchaseLines[].acceptedSourceLines[].sourceOrderId",
  "product_enrichment.product.externalIds[].id",
  // Email judgments and feedback cite retained evidence and review receipts.
  "purchase_import_read.items[].id",
  "purchase_import.feedbackId",
  "purchase_import_read.items[].producer.evaluationId",
  "purchase_import_read.acceptedSourceOrders[].sourceOrderId",
  "run_read.entries[].commandId",
  // Browser repair proposal handle is an internal Run child record, not a shortcode entity.
  "run_read.browserState.latestProposal.proposalId",
  "run.run.reportedWork[].proposedFix.purchaseId",
  // OutingSet, RankingComparison and ProductExperience rows have no public shortcodes;
  // outing.upsert_set/delete_set/upsert_set_attendance and ranking.record_comparison/undo_comparison
  // and ranking.update_experience/move_experiences take these exact row UUID handles.
  "entity_read.item.sets[].id",
  "entity_read.items[].sets[].id",
  "entity_read.results[].item.item.sets[].id",
  "outing.outing.sets[].id",
  "outing.setId",
  "outing_read.sets[].setId",
  "ranking.experiences[].id",
  "ranking.id",
  "ranking_read.items[].id",
  "ranking_read.recentComparisons[].id",
  "run.run.reportedWork[].proposedFix.observationId",
  "shipments_read.observations[].observationId",
  "shipments_read.observations[].sourceCaptureId",
  "shipments_read.observations[].sourcePackageId",
  "shipments_read.observations[].captureIds[]",
  // Supporting captures and revision successors refer to the same internal
  // evidence rows above; they are readback lineage, not entity identifiers.
  "shipments_read.observations[].captureSources[].captureId",
  "shipments_read.observations[].supersededByObservationId",
  // Correction provenance names immutable Feedback/Suggestion children and effect
  // receipts; these are audit handles, not externally addressable entity IDs.
  // Image description confirmation returns the same correction audit handles.
  "image.owner.effectId",
  "image.owner.commandFeedbackId",
  "image.owner.sourceFeedbackId",
  "image.owner.sourceApplicationFeedbackId",
  "image.owner.targetSuggestionId",
  "image.owner.originalApplicationFeedbackId",
  "image.owner.priorCorrectionApplicationFeedbackId",
  "image_read.correction.owner.effectId",
  "image_read.correction.owner.commandFeedbackId",
  "image_read.correction.owner.sourceFeedbackId",
  "image_read.correction.owner.sourceApplicationFeedbackId",
  "image_read.correction.owner.targetSuggestionId",
  "image_read.correction.owner.originalApplicationFeedbackId",
  "image_read.correction.owner.priorCorrectionApplicationFeedbackId",
]);

/** Recursively walk a JSON Schema (draft-7, as advertised by `tools/list`),
 * resolving `$ref`/`$defs` and `anyOf`/`oneOf`/`allOf` branches, collecting
 * every leaf typed `{format: "uuid"}` — the signature `z.uuid()` (and every
 * branded id built on it, see `identifiers.ts`'s `brandedId`) leaves in the
 * advertised schema. */
function collectUuidFindings(
  node: JsonSchemaNode,
  defs: Record<string, JsonSchemaNode>,
  toolName: string,
  path: string,
  visited: Set<unknown>,
  out: UuidFinding[],
  fieldContext?: Pick<UuidFinding, "field" | "siblings">,
) {
  if (visited.has(node)) return;
  const ancestry = new Set([...visited, node]);
  if (node["format"] === "uuid" && fieldContext) {
    out.push({ tool: toolName, path, ...fieldContext });
  }

  const ref = node["$ref"];
  if (isJsonString(ref)) {
    const refName = ref.split("/").pop();
    const target = refName ? defs[refName] : undefined;
    if (target) {
      collectUuidFindings(
        target,
        defs,
        toolName,
        path,
        ancestry,
        out,
        fieldContext,
      );
    }
    return;
  }

  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = node[key];
    if (isJsonArray(branches)) {
      for (const branch of branches) {
        if (isJsonSchemaNode(branch)) {
          collectUuidFindings(
            branch,
            defs,
            toolName,
            path,
            ancestry,
            out,
            fieldContext,
          );
        }
      }
    }
  }

  const items = node["items"];
  if (node["type"] === "array" && isJsonSchemaNode(items)) {
    collectUuidFindings(
      items,
      defs,
      toolName,
      `${path}[]`,
      ancestry,
      out,
      fieldContext,
    );
  }

  const properties = node["properties"];
  if (isJsonSchemaMap(properties)) {
    const siblings = Object.keys(properties);
    for (const [field, value] of Object.entries(properties)) {
      collectUuidFindings(
        value,
        defs,
        toolName,
        `${path}.${field}`,
        ancestry,
        out,
        { field, siblings },
      );
    }
  }
}

function isJsonString(value: JSONType | undefined): value is string {
  return typeof value === "string";
}

function isJsonArray(value: JSONType | undefined): value is JSONType[] {
  return Array.isArray(value);
}

function isJsonSchemaNode(
  value: JSONType | undefined,
): value is JsonSchemaNode {
  return value !== null && !Array.isArray(value) && typeof value === "object";
}

function isJsonSchemaMap(
  value: JSONType | undefined,
): value is Record<string, JsonSchemaNode> {
  return (
    isJsonSchemaNode(value) &&
    Object.values(value).every((entry) => isJsonSchemaNode(entry))
  );
}

describe("MCP output schemas expose shortcodes, not uuids, outside declared exceptions", () => {
  it("checks every path through shared references while stopping cycles", () => {
    const nullableIdentifier: JsonSchemaNode = {
      anyOf: [{ $ref: "#/definitions/identifier" }, { type: "null" }],
    };
    const defs = {
      identifier: { type: "string", format: "uuid" },
      row: {
        type: "object",
        properties: {
          id: nullableIdentifier,
          ids: { type: "array", items: { $ref: "#/definitions/identifier" } },
          next: { $ref: "#/definitions/row" },
        },
      },
    } satisfies Record<string, JsonSchemaNode>;
    const findings: UuidFinding[] = [];
    collectUuidFindings(
      {
        type: "object",
        properties: {
          left: { $ref: "#/definitions/row" },
          right: { $ref: "#/definitions/row" },
        },
      },
      defs,
      "probe",
      "probe",
      new Set(),
      findings,
    );
    expect(findings.map((finding) => finding.path)).toEqual([
      "probe.left.id",
      "probe.left.ids[]",
      "probe.right.id",
      "probe.right.ids[]",
    ]);
  });
  it("keeps blocked recipe occurrences in the meal tree and omits their IDs from MCP", async () => {
    const date = "2026-06-15";
    const mealRecipeId = "00000000-0000-4000-8000-000000000001";
    const gap = {
      recipeId: testShortcode("recipe", "RCP-2"),
      name: "Stock",
      reason: "missingYield",
      amount: null,
      via: [],
      mealId: testShortcode("meal", "MEL-1"),
      mealName: "Dinner",
      date,
      parentRecipeId: testShortcode("recipe", "RCP-1"),
      parentRecipeName: "Soup",
      lineIndex: 0,
    };
    const input = { from: date, to: date };
    const list = shoppingListOut.parse({
      ...input,
      meals: [{ id: gap.mealId, displayName: gap.mealName, date }],
      items: [],
      estimatedTotal: 0,
      checkoutTotal: 0,
      pricedItems: 0,
      unexpanded: [{ ...gap, mealRecipeId }],
      decisionNodes: [],
      omittedMeals: [],
    });
    const tool = await mcpToolSource(
      "nutrition_read",
      new Set(["get_shopping_list"]),
    ).load();
    const result = tool.actions.get_shopping_list?.spec.project?.(list, input);
    expect(result).toEqual({ ...list, unexpanded: [gap] });
    expect(list.unexpanded[0]?.mealRecipeId).toBe(mealRecipeId);
  });
  it("walks every registered tool's OUTPUT schema off the live catalog", async () => {
    const { tools } = await listMcpToolCatalog();

    const violations: UuidFinding[] = [];
    const matchedDeclarations = new Set<string>();
    for (const tool of tools) {
      const parsedOutputSchema = z.json().safeParse(tool.outputSchema);
      if (!parsedOutputSchema.success) continue;
      const outputSchema = parsedOutputSchema.data;
      if (!isJsonSchemaNode(outputSchema)) continue;
      const defs =
        (isJsonSchemaMap(outputSchema["$defs"]) && outputSchema["$defs"]) ||
        (isJsonSchemaMap(outputSchema["definitions"]) &&
          outputSchema["definitions"]) ||
        {};
      const found: UuidFinding[] = [];
      collectUuidFindings(
        outputSchema,
        defs,
        tool.name,
        tool.name,
        new Set(),
        found,
      );
      violations.push(
        ...found.filter((f) => !DECLARED_UUID_OUTPUT_PATHS.has(f.path)),
      );
      for (const f of found) matchedDeclarations.add(f.path);
    }

    // Asserted as an EXACT set, not a subset: a new leak fails here, and so
    // does fixing one without striking it off the backlog. That keeps the list
    // shrinking rather than quietly becoming a permanent allowlist.
    expect(
      violations.map((v) => v.path).sort(),
      `uuid-shaped output fields changed.\nAdded (fix or declare):\n${violations
        .map(
          (v) => `  ${v.tool}: ${v.path} (siblings: ${v.siblings.join(", ")})`,
        )
        .join("\n")}`,
    ).toEqual([]);

    // The other half of "keeps the list shrinking", which the assertion above
    // cannot see: a declared path whose field is no longer uuid-shaped never
    // appears in `found`, so it never shows up as a violation and the entry
    // survives forever. That is exactly how a dozen image paths outlived the
    // `IMG-` shortcode migration here. Fixing a leak must now also mean
    // striking it off, or this fails.
    const dead = [...DECLARED_UUID_OUTPUT_PATHS]
      .filter((path) => !matchedDeclarations.has(path))
      .sort();
    expect(
      dead,
      `declared uuid exceptions that no longer match anything.\nThese are cut over — delete them from DECLARED_UUID_OUTPUT_PATHS:\n${dead
        .map((p) => `  ${p}`)
        .join("\n")}`,
    ).toEqual([]);
  });
});
