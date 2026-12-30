import { cookbookRunReportSchema } from "@cubby/schemas/cookbook";
import type { ReportBlock, ReportCommand } from "@cubby/schemas/entity-report";
import { cookbookShortcode, type CookbookId } from "@cubby/schemas/identifiers";
import { COOKBOOK_COMMAND_CHUNK } from "@cubby/schemas/import-recipe";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, eq, sql } from "drizzle-orm";

import { getCookbookSourceCoverage } from "~/domains/cookbook/server/repo/cookbook";
import { formatAiCost } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { cookbook } from "~/server/db/schema";
import { parseInput } from "~/server/errors/parse-input";

const RETIRED_FORMAT_NOTE: ReportBlock = {
  kind: "note",
  strong: true,
  tone: "warning",
  text: "Extracted with a retired format — re-extract from the EPUB to restore the source, its run report, and sub-recipe links.",
};

// Rows from before the book-tree format hold a flat array and no readable source or report.
const retiredFormat = sql<boolean>`jsonb_typeof(${cookbook.rawJson}) = 'array'`;

function formatReportCost({
  cost,
  count,
  complete,
  unpricedCount,
}: {
  cost: number;
  count: number;
  complete: boolean | undefined;
  unpricedCount: number;
}): string {
  if (cost === 0 && count > 0 && unpricedCount === count) {
    return `Unpriced (${countLabel(count, "call")})`;
  }
  const formatted = formatAiCost(cost);
  if (complete === false) return `${formatted} · coverage unknown`;
  return unpricedCount > 0 ? `${formatted}+` : formatted;
}

/**
 * What one extraction of a book cost and how complete it was: the handful of facts worth reading
 * months later. A book can look finished in the recipes list while the run that produced it dropped
 * chunks, and the only record of that is the stored run report, so `incomplete` is the reason this
 * report exists. Only the report column is read: the stored tree is the whole book.
 */
export async function cookbookExtractionReport(
  db: Database,
  id: CookbookId,
): Promise<ReportBlock[]> {
  const [row] = await getDb(db)
    .select({
      report: cookbook.report,
      retired: retiredFormat,
    })
    .from(cookbook)
    .where(and(eq(cookbook.id, id), notDeleted(cookbook)));
  if (row?.retired) return [RETIRED_FORMAT_NOTE];
  const report = row?.report ? cookbookRunReportSchema.parse(row.report) : null;
  if (!report)
    return [
      {
        kind: "note",
        text: "No run report is stored for this cookbook — it was imported before runs were recorded, or from a JSON export.",
      },
    ];

  const seconds = report.wall_ms / 1000;
  const recall = report.crosscheck.recall ?? null;
  return [
    {
      kind: "stats",
      figures: [
        {
          label: "Charged cost",
          icon: "money",
          value: report.chargedCost,
          format: "text",
          text: formatReportCost({
            cost: report.chargedCost,
            count: report.count,
            complete: report.chargedComplete,
            unpricedCount: report.chargedUnpricedCount,
          }),
        },
        {
          label: "Standard cost",
          icon: "money",
          value: report.standardCost,
          format: "text",
          text: formatReportCost({
            cost: report.standardCost,
            count: report.count,
            complete: report.standardComplete,
            unpricedCount: report.standardUnpricedCount,
          }),
        },
        {
          label: "Wall time",
          icon: "time",
          value: seconds,
          format: "text",
          text: `${Math.round(seconds)}s`,
        },
        {
          label: "Contents titles matched",
          icon: "cookbook",
          value: report.crosscheck.matched,
          format: "text",
          text: `${report.crosscheck.matched}/${report.crosscheck.nav_titles}`,
        },
        ...(recall === null
          ? []
          : [
              {
                label: "Recall",
                icon: "target",
                value: recall,
                format: "text" as const,
                text: `${Math.round(recall * 100)}%`,
              },
            ]),
      ],
    },
    ...(report.usage_by_model.length > 0
      ? [
          {
            kind: "note" as const,
            text: `Models: ${report.usage_by_model
              .map((usage) => `${usage.model} (${usage.calls})`)
              .join(", ")}`,
          },
        ]
      : []),
    ...(report.chargedComplete !== false && report.chargedUnpricedCount === 0
      ? []
      : [
          {
            kind: "note" as const,
            text:
              report.chargedUnpricedCount > 0
                ? `Charged pricing is missing for ${countLabel(report.chargedUnpricedCount, "call")}.`
                : "The stored report does not establish complete charged pricing coverage.",
          },
        ]),
    ...(report.incomplete || report.cancelled
      ? [
          {
            kind: "note" as const,
            strong: true,
            tone: "warning" as const,
            text: report.cancelled
              ? "This run was cancelled — the book was only partly read."
              : "This run finished incomplete — some chunks failed every model, so recipes in them are missing. Re-extract from the EPUB to recover them.",
          },
        ]
      : []),
  ];
}

/** Source recipes listed at once; "Add all" still imports every one. */
const MAX_LISTED = 100;

/**
 * How much of the book's source has become recipes, and what can be done about the rest: import a
 * source recipe the book does not hold yet, or re-derive the imported ones from the stored
 * extraction (neither uses AI). Reads the stored tree, so a client asks for it only when the person
 * opens the section.
 */
export async function cookbookImportProgressReport(
  db: Database,
  code: string,
  id: CookbookId,
): Promise<ReportBlock[]> {
  const cookbookId = parseInput(cookbookShortcode, code);
  const [row] = await getDb(db)
    .select({ retired: retiredFormat })
    .from(cookbook)
    .where(and(eq(cookbook.id, id), notDeleted(cookbook)));
  if (row?.retired) return [RETIRED_FORMAT_NOTE];
  const { total, missing } = await getCookbookSourceCoverage(db, id);
  const importedCount = total - missing.length;
  const importCommand = (
    recipeIds: string[],
    label: string,
    prominent: boolean,
    confirm: string | null = null,
  ): ReportCommand => ({
    id: `import:${recipeIds.length === 1 ? recipeIds[0] : "all"}`,
    label,
    prominent,
    confirm,
    request: {
      kind: "import-cookbook-recipes",
      cookbookId,
      recipeIds,
      chunkSize: COOKBOOK_COMMAND_CHUNK,
    },
  });
  const listing: Extract<ReportBlock, { kind: "records" }> = {
    kind: "records",
    title: "Not yet imported",
    rows: missing.slice(0, MAX_LISTED).map((entry) => ({
      entity: null,
      id: null,
      title: entry.recipe.name,
      lines: entry.chapter ? [{ text: entry.chapter, tone: "muted" }] : [],
      trailing: null,
      key: entry.recipe.id,
      commands: [importCommand([entry.recipe.id], "Add", false)],
    })),
    empty: "Every recipe in the source is in this book.",
    commands: [
      ...(missing.length > 1
        ? [
            importCommand(
              missing.map((entry) => entry.recipe.id),
              `Add all ${missing.length}`,
              true,
              `Import all ${missing.length} source recipes (no AI)? It runs ${COOKBOOK_COMMAND_CHUNK} at a time and stops at the first error.`,
            ),
          ]
        : []),
      {
        id: "reprocess",
        label: "Reprocess",
        prominent: false,
        confirm: `Re-derive the ${countLabel(importedCount, "imported recipe")} from the stored extraction (no AI)? This rewrites those recipes.`,
        request: { kind: "reprocess-cookbook", cookbookId },
      },
    ],
  };
  if (missing.length > MAX_LISTED)
    listing.footer = `${missing.length - MAX_LISTED} more not listed.`;
  return [
    {
      kind: "stats",
      figures: [
        {
          label: "Imported",
          icon: "recipe",
          value: importedCount,
          format: "text",
          text: `${importedCount} of ${total} source recipes imported`,
        },
      ],
    },
    listing,
  ];
}
