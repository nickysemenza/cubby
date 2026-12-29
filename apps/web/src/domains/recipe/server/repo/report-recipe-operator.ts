import { entitySchema } from "@cubby/schemas/entity";
import type {
  EntityReportOut,
  OperatorHealth,
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { worseOperatorHealth } from "@cubby/schemas/entity-report";
import { NUTRITION_TOTALS_CALCULATION_VERSION } from "@cubby/schemas/nutrition";
import {
  parseConfidenceSchema,
  storedIngredientQuantitySchema,
} from "@cubby/schemas/recipe-shared";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  httpLink,
  isoText,
  operatorRows,
} from "~/server/generic/entity-report/repo/operator-baseline";

const recipeRow = z.object({
  id: z.uuid(),
  sourceType: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  sourceLabel: z.string().nullable(),
  cookbook: z.string().nullable(),
  cookbookSourceRecipeId: z.string().nullable(),
  cookbookExtractionRevision: z.string().nullable(),
  forkedFrom: z.string().nullable(),
  hasTotals: z.boolean(),
  totalsComputedAt: z.string().nullable(),
  totalsPublishedAt: z.string().nullable(),
  linesChangedAt: z.string().nullable(),
  totalsStale: z.boolean(),
});

const parseStats = z.object({
  lines: z.number(),
  high: z.number(),
  medium: z.number(),
  low: z.number(),
  unscored: z.number(),
  fellBack: z.number(),
  unparsedDigit: z.number(),
  ambiguousUnit: z.number(),
  noQuantity: z.number(),
  parsers: z.array(z.string()).nullable(),
});

const weakLine = z.object({
  id: z.uuid(),
  rawLine: z.string().nullable(),
  targetKind: z.enum(["ingredient", "recipe"]),
  target: z.string().nullable(),
  targetName: z.string().nullable(),
  confidence: z.string().nullable(),
  fellBack: z.boolean(),
  unparsedDigit: z.boolean(),
});

/**
 * `recipe.operator`: how a Recipe came to be and how sound its derived numbers are — the
 * import source (website, cookbook extraction revision, fork), the ingredient-line parse
 * trace with its low-confidence and fallback lines, and whether nutrition totals are fresh
 * against the latest line edit. Costing coverage keeps its own slot.
 */
export async function recipeOperatorReport(
  db: Database,
  code: string,
): Promise<EntityReportOut> {
  const [recipe] = await operatorRows(
    db,
    recipeRow,
    sql`SELECT r.id::text AS id, r."sourceType", r."sourceUrl", r."sourceLabel", c.shortcode AS cookbook,
      r."cookbookSourceRecipeId", r."cookbookExtractionRevision"::text AS "cookbookExtractionRevision", f.shortcode AS "forkedFrom",
      r.totals IS NOT NULL AS "hasTotals", ${isoText(sql`r."totalsComputedAt"`)} AS "totalsComputedAt",
      ${isoText(sql`r."totalsPublishedAt"`)} AS "totalsPublishedAt", ${isoText(sql`lines.changed`)} AS "linesChangedAt",
      (r."totalsComputedAt" IS NULL OR (r.totals->>'calculationVersion') IS DISTINCT FROM ${String(NUTRITION_TOTALS_CALCULATION_VERSION)}) AS "totalsStale"
    FROM "Recipe" r
    LEFT JOIN "Cookbook" c ON c.id = r."cookbookId"
    LEFT JOIN "Recipe" f ON f.id = r."forkedFromRecipeId"
    LEFT JOIN LATERAL (
      SELECT max(greatest(l."updatedAt", s."updatedAt")) AS changed FROM "RecipeSection" s
      JOIN "RecipeSectionIngredient" l ON l."recipeSectionId" = s.id AND ${notDeleted("l")}
      WHERE s."recipeId" = r.id AND ${notDeleted("s")}
    ) lines ON true
    WHERE r.shortcode = ${code} AND ${notDeleted("r")} LIMIT 1`,
  );
  if (!recipe)
    return {
      blocks: [
        { kind: "note", text: "This recipe is deleted.", tone: "muted" },
      ],
    };
  const lineScope = sql`FROM "RecipeSection" s JOIN "RecipeSectionIngredient" l ON l."recipeSectionId" = s.id AND ${notDeleted("l")}
    WHERE s."recipeId" = ${recipe.id}::uuid AND ${notDeleted("s")}`;
  const [[stats], weak] = await Promise.all([
    operatorRows(
      db,
      parseStats,
      sql`SELECT count(*)::int AS lines,
        count(*) FILTER (WHERE l."parseQuality"->>'confidence' = ${parseConfidenceSchema.enum.high})::int AS high,
        count(*) FILTER (WHERE l."parseQuality"->>'confidence' = ${parseConfidenceSchema.enum.medium})::int AS medium,
        count(*) FILTER (WHERE l."parseQuality"->>'confidence' = ${parseConfidenceSchema.enum.low})::int AS low,
        count(*) FILTER (WHERE l."parseQuality" IS NULL)::int AS unscored,
        count(*) FILTER (WHERE (l."parseQuality"->>'fell_back')::boolean)::int AS "fellBack",
        count(*) FILTER (WHERE (l."parseQuality"->>'unparsed_digit')::boolean)::int AS "unparsedDigit",
        count(*) FILTER (WHERE (l."parseQuality"->>'ambiguous_unit')::boolean)::int AS "ambiguousUnit",
        count(*) FILTER (WHERE (l.quantity IS NULL OR l.quantity->>'kind' = ${storedIngredientQuantitySchema.options[0].shape.kind.value}) AND l.amounts = '[]'::jsonb AND NOT l.optional)::int AS "noQuantity",
        array_remove(array_agg(DISTINCT l."parserVersion"), NULL) AS parsers
      ${lineScope}`,
    ),
    operatorRows(
      db,
      weakLine,
      sql`SELECT l.id::text AS id, l."rawLine",
        CASE WHEN l."subRecipeId" IS NULL THEN ${entitySchema.enum.ingredient} ELSE ${entitySchema.enum.recipe} END AS "targetKind",
        coalesce(g.shortcode, sub.shortcode) AS target, coalesce(g.name, sub.name) AS "targetName",
        l."parseQuality"->>'confidence' AS confidence,
        coalesce((l."parseQuality"->>'fell_back')::boolean, false) AS "fellBack",
        coalesce((l."parseQuality"->>'unparsed_digit')::boolean, false) AS "unparsedDigit"
      FROM "RecipeSection" s JOIN "RecipeSectionIngredient" l ON l."recipeSectionId" = s.id AND ${notDeleted("l")}
      LEFT JOIN "Ingredient" g ON g.id = l."ingredientId"
      LEFT JOIN "Recipe" sub ON sub.id = l."subRecipeId"
      WHERE s."recipeId" = ${recipe.id}::uuid AND ${notDeleted("s")}
        AND (l."parseQuality"->>'confidence' = ${parseConfidenceSchema.enum.low} OR (l."parseQuality"->>'fell_back')::boolean OR (l."parseQuality"->>'unparsed_digit')::boolean)
      ORDER BY s."sortOrder" NULLS LAST, l."sortOrder" NULLS LAST LIMIT 15`,
    ),
  ]);

  let health: OperatorHealth = "ok";
  const notes: string[] = [];
  const raise = (to: OperatorHealth, note: string) => {
    health = worseOperatorHealth(health, to);
    notes.push(note);
  };
  const lines = stats?.lines ?? 0;
  if (stats && (stats.low || stats.fellBack || stats.unparsedDigit))
    raise(
      "warning",
      `${weak.length === 15 ? "15+ lines" : countLabel(weak.length, "line")} parsed weakly`,
    );
  if (recipe.hasTotals && recipe.totalsStale)
    raise("warning", "Nutrition totals need recalculation");
  if (lines && !recipe.hasTotals) raise("warning", "No nutrition totals");
  if (!lines) notes.push("No ingredient lines");

  const sourceLink = httpLink("Open source", recipe.sourceUrl);
  const sourceRows: ReportRecordRow[] = [
    {
      entity: recipe.cookbook ? "cookbook" : null,
      id: recipe.cookbook,
      key: "source",
      title: recipe.sourceLabel ?? recipe.sourceType ?? "Entered by hand",
      trailing: recipe.sourceType,
      lines: [
        ...(recipe.cookbookSourceRecipeId
          ? [
              {
                text: `Cookbook recipe ${recipe.cookbookSourceRecipeId}`,
                tone: "muted" as const,
              },
            ]
          : []),
        ...(recipe.cookbookExtractionRevision
          ? [
              {
                text: `Extraction revision ${recipe.cookbookExtractionRevision}`,
                tone: "muted" as const,
              },
            ]
          : []),
        ...(recipe.sourceUrl && !sourceLink
          ? [{ text: recipe.sourceUrl, tone: "muted" as const }]
          : []),
      ],
      externalLink: sourceLink,
    },
    ...(recipe.forkedFrom
      ? [
          {
            entity: "recipe" as const,
            id: recipe.forkedFrom,
            key: "fork",
            title: `Forked from ${recipe.forkedFrom}`,
            trailing: null,
          },
        ]
      : []),
  ];

  const blocks: ReportBlock[] = [
    {
      kind: "records",
      key: "operator:source",
      title: "Import source",
      empty: "",
      rows: sourceRows,
    },
    {
      kind: "stats",
      title: "Ingredient line parse",
      figures: [
        { label: "Lines", icon: "list", value: lines, format: "count" },
        {
          label: "High confidence",
          icon: "verified",
          value: stats?.high ?? 0,
          format: "count",
        },
        {
          label: "Low confidence",
          icon: "warning",
          value: stats?.low ?? 0,
          format: "count",
          tone: stats?.low ? "warning" : undefined,
        },
        {
          label: "Fell back",
          icon: "risk",
          value: stats?.fellBack ?? 0,
          format: "count",
          tone: stats?.fellBack ? "warning" : undefined,
        },
        {
          label: "No quantity",
          icon: "number",
          value: stats?.noQuantity ?? 0,
          format: "count",
        },
        {
          label: "Parser",
          icon: "code",
          value: null,
          format: "text",
          text: stats?.parsers?.join(", ") || "—",
        },
      ],
    },
    {
      kind: "records",
      key: "operator:weak-lines",
      title: "Lines to check",
      empty: "Every line parsed with confidence.",
      rows: weak.map((line): ReportRecordRow => ({
        entity: line.target ? line.targetKind : null,
        id: line.target,
        key: `line:${line.id}`,
        title: line.rawLine ?? line.targetName ?? "Line",
        trailing: line.confidence,
        state: {
          kind: "warning",
          label: line.fellBack
            ? "Fell back"
            : line.unparsedDigit
              ? "Unparsed number"
              : "Low confidence",
        },
        lines: line.targetName
          ? [{ text: `Resolved to ${line.targetName}`, tone: "muted" }]
          : undefined,
      })),
    },
    {
      kind: "records",
      key: "operator:totals",
      title: "Nutrition totals",
      empty: "",
      rows: [
        {
          entity: null,
          id: null,
          key: "totals",
          title: recipe.hasTotals ? "Computed" : "Not computed",
          trailing: recipe.totalsComputedAt,
          state: !recipe.hasTotals
            ? { kind: lines ? "warning" : "skipped", label: "None" }
            : recipe.totalsStale
              ? { kind: "warning", label: "Stale" }
              : { kind: "done", label: "Fresh" },
          lines: [
            ...(recipe.linesChangedAt
              ? [
                  {
                    text: `Lines last edited ${recipe.linesChangedAt}`,
                    tone: "muted" as const,
                  },
                ]
              : []),
            ...(recipe.totalsPublishedAt
              ? [
                  {
                    text: `Published ${recipe.totalsPublishedAt}`,
                    tone: "muted" as const,
                  },
                ]
              : []),
          ],
        },
      ],
    },
  ];
  return {
    blocks,
    operator: {
      health,
      summary: notes.length
        ? notes.join(" · ")
        : `${lines} lines parsed; totals fresh`,
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: null,
      runId: null,
    },
  };
}
