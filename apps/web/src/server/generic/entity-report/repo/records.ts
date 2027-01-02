import type { Amount } from "@cubby/schemas/codec";
import type { CollectionActionId } from "@cubby/schemas/entity-definitions/collection-actions";
import {
  labelNutritionSource,
  type ReportBlock,
  type ReportCommand,
  reportSlotActions,
} from "@cubby/schemas/entity-report";
import {
  type EntityRef,
  type ProductId,
  type LocationId,
  type ImageId,
  type IngredientId,
  type LedgerPartyId,
  type RunId,
  parseEntityId,
  parseShortcodeFor,
  recipeShortcode,
} from "@cubby/schemas/identifiers";
import {
  describeImageIdentificationCoverage,
  type ImageIdentificationResult,
} from "@cubby/schemas/image-identification";
import type { RunSummary } from "@cubby/schemas/run";
import { runPurpose } from "@cubby/schemas/run-fields";
import { and, asc, eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { operationCommandRequest } from "~/contracts/define";
import { recipeContract } from "~/domains/recipe/recipe.contract";
import {
  computeParseDrift,
  driftAxes,
  trackedItemName,
} from "~/lib/parse-drift";
import { wasm } from "~/lib/wasm";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { mapImages } from "~/server/db/helpers/transform";
import { getRelationalDb } from "~/server/db/relational";
import {
  cookbook,
  entityAttachment,
  image,
  ingredient,
  product,
} from "~/server/db/schema";
import { loadEntityReportDomainHooks } from "~/server/entity-kernel/plugins";
import {
  aiDescriptionItems,
  cookbookItems,
  imageAssociationItems,
  labelImageItems,
  recipeUsageItems,
  runHistoryItems,
  phaseLabel,
  type UsageForItems,
} from "~/server/generic/entity-report/repo/record-items";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Who is asking, for the reads that are scoped to a member's own ledger party. */
export type ReportViewer = () => Promise<{ id: LedgerPartyId } | null>;

/** The `records` block the slots below share. */
const records = (
  rows: Extract<ReportBlock, { kind: "records" }>["rows"],
  empty: string,
  actions: readonly CollectionActionId[] = [],
  thumbnail: Extract<ReportBlock, { kind: "records" }>["thumbnail"] = "small",
): ReportBlock[] => [
  { kind: "records", rows, empty, actions: [...actions], thumbnail },
];

/** Format an ingredient amount using the shared WASM formatter. */
export const formatAmount = (amount: Amount) => {
  const request: Parameters<typeof wasm.format_amount_labeled>[0] = {
    value: amount.value,
    unit: amount.unit,
  };
  if (amount.upperValue != null) request.upper_value = amount.upperValue;
  return wasm.format_amount_labeled(request);
};

/**
 * A label's detected nutrition is worth reviewing when its preferred analysis read some, and the
 * product has not already saved that very reading (same rule web used to hide its button).
 */
const reviewableLabels = async (
  db: Database,
  labels: readonly { imageId: ImageId; code: string }[],
  saved: { source?: string | null } | null,
) => {
  const reviewable = new Set<string>();
  const { getPreferredImageDescriptions } = await loadEntityReportDomainHooks();
  const analyses = await getPreferredImageDescriptions(
    db,
    labels.map((label) => label.imageId),
  );
  for (const label of labels) {
    const analysis = analyses.get(label.imageId);
    if (
      analysis?.result.nutritionFacts &&
      saved?.source !==
        labelNutritionSource(label.code, String(analysis.createdAt))
    )
      reviewable.add(label.code);
  }
  return reviewable;
};

export const productLabelsReport = async (
  db: Database,
  productId: ProductId,
) => {
  const [saved] = await getDb(db)
    .select({ labelNutrition: product.labelNutrition })
    .from(product)
    .where(and(eq(product.id, productId), notDeleted(product)));
  const rows = await getDb(db)
    .select({ image })
    .from(entityAttachment)
    .innerJoin(image, eq(entityAttachment.imageId, image.id))
    .where(
      and(
        eq(entityAttachment.entityId, productId),
        notDeleted(entityAttachment),
        eq(entityAttachment.purpose, "label"),
        notDeleted(image),
      ),
    )
    .orderBy(asc(entityAttachment.sortOrder), asc(entityAttachment.createdAt));
  const labels = mapImages(rows.map((entry) => entry.image));
  const reviewable = await reviewableLabels(
    db,
    rows.map((entry) => ({
      imageId: parseEntityId("image", entry.image.id),
      code: parseShortcodeFor("image", entry.image.shortcode),
    })),
    saved?.labelNutrition ?? null,
  );
  return records(
    labelImageItems(labels, reviewable),
    "No labels on file.",
    [],
    "large",
  );
};

export const productCookbooksReport = async (
  db: Database,
  productId: ProductId,
) => {
  const row = await getRelationalDb(db).query.product.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(eq(product.id, productId), notDeleted(product)),
        ),
    },
    columns: { id: true },
    with: {
      cookbooks: {
        orderBy: (table: PgTable) => [relationalSql(table, asc(cookbook.name))],
        with: {
          recipes: {
            columns: { id: true },
          },
        },
      },
    },
  });
  return records(
    cookbookItems(
      (row?.cookbooks ?? []).map((entry) => ({
        id: parseShortcodeFor("cookbook", entry.shortcode),
        name: entry.name,
        recipeCount: entry.recipes.length,
      })),
    ),
    "Not a cookbook copy.",
  );
};

/**
 * Lines a fresh parse would change, named by axis, with the one command that applies it; parsed
 * once for the whole report. The command carries only the line's ids: the server re-parses and
 * decides what to write (`reparseRecipeLine`), so no client composes a patch.
 */
const driftExtras = (
  usages: readonly UsageForItems[],
  knownNames: readonly string[],
) => {
  const fresh = wasm.parse_ingredient_lines(
    usages.map((usage) => usage.rawLine ?? ""),
  );
  const byUsage = new Map<UsageForItems, readonly string[]>();
  usages.forEach((usage, index) => {
    const parsed = fresh[index];
    if (!usage.rawLine || !parsed) return;
    const axes = driftAxes(
      computeParseDrift(
        {
          knownNames,
          amounts: usage.amounts,
          modifier: usage.modifier ?? null,
        },
        {
          name: trackedItemName(parsed, knownNames),
          amounts: parsed.effective_amounts,
          modifier: parsed.modifier,
        },
      ),
    );
    if (axes.length > 0) byUsage.set(usage, axes);
  });
  return {
    badgesOf: (usage: UsageForItems) => {
      const axes = byUsage.get(usage);
      return axes
        ? [
            {
              label: `Re-parse changes ${axes.join(", ")}`,
              tone: "warning" as const,
            },
          ]
        : [];
    },
    commandsOf: (usage: UsageForItems): ReportCommand[] =>
      byUsage.has(usage)
        ? [
            {
              id: `reparse:${usage.id}`,
              label: "Re-parse",
              prominent: false,
              confirm: `Re-parse this line in ${usage.recipe.name} with the current parser and apply the result to the recipe?`,
              request: operationCommandRequest(recipeContract, "reparseLine", {
                recipeId: recipeShortcode.parse(usage.recipe.id),
                lineId: usage.id,
              }),
            },
          ]
        : [],
  };
};

/** Every recipe line an ingredient is used in, each drifted one with its re-parse. */
const recipeUsagesReport = async (
  db: Database,
  ingredient: { id: IngredientId; name: string; aliases: readonly string[] },
  getUsages?: (
    db: Database,
    ingredientId: IngredientId,
  ) => Promise<UsageForItems[]>,
) => {
  const loadUsages =
    getUsages ??
    (await loadEntityReportDomainHooks()).getRecipeUsagesForIngredient;
  const usages = await loadUsages(db, ingredient.id);
  if (usages.length === 0) return records([], "Not used in any recipes yet.");
  const { badgesOf, commandsOf } = driftExtras(usages, [
    ingredient.name,
    ...ingredient.aliases,
  ]);
  return records(
    recipeUsageItems(usages, formatAmount, badgesOf, commandsOf),
    "Not used in any recipes yet.",
  );
};

interface ProductRecipeAppearancesPorts {
  readonly loadLinkedIngredient?: (
    db: Database,
    productId: ProductId,
  ) => Promise<{
    id: IngredientId;
    name: string;
    aliases: readonly string[];
  } | null>;
  readonly getRecipeUsagesForIngredient?: (
    db: Database,
    ingredientId: IngredientId,
  ) => Promise<UsageForItems[]>;
}

const defaultLoadProductLinkedIngredient = async (
  db: Database,
  productId: ProductId,
) => {
  const row = await getRelationalDb(db).query.product.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(eq(product.id, productId), notDeleted(product)),
        ),
    },
    columns: { id: true },
    with: {
      ingredient: {
        columns: { id: true, name: true, aliases: true, deletedAt: true },
      },
    },
  });
  return row?.ingredient?.deletedAt === null ? row.ingredient : null;
};

export const productRecipeAppearancesReport = async (
  db: Database,
  productId: ProductId,
  ports?: ProductRecipeAppearancesPorts,
): Promise<ReportBlock[]> => {
  const loadLinked =
    ports?.loadLinkedIngredient ?? defaultLoadProductLinkedIngredient;
  const linked = await loadLinked(db, productId);
  if (!linked) return records([], "Not used in any recipes yet.");
  const blocks = await recipeUsagesReport(
    db,
    linked,
    ports?.getRecipeUsagesForIngredient,
  );
  const hasRows = blocks.some(
    (block) => block.kind === "records" && block.rows.length > 0,
  );
  if (!hasRows) return blocks;
  return [
    {
      kind: "note",
      tone: "muted",
      text: `Recipes using ${linked.name}. The exact product may vary.`,
    },
    ...blocks,
  ];
};

export const ingredientRecipeUsagesReport = async (
  db: Database,
  code: string,
) => {
  const id = await resolveOrThrow(db, "ingredient", code);
  const [row] = await getDb(db)
    .select({
      id: ingredient.id,
      name: ingredient.name,
      aliases: ingredient.aliases,
    })
    .from(ingredient)
    .where(and(eq(ingredient.id, id), notDeleted(ingredient)))
    .limit(1);
  if (!row) return records([], "Not used in any recipes yet.");
  return recipeUsagesReport(db, row);
};

/** Suggestions remain separate from attachments and never offer a write. */
export const imageIdentificationBlocks = (
  identification: ImageIdentificationResult | null,
): ReportBlock[] => {
  if (!identification) return [];
  const candidates =
    (identification.identityScope === "single_identity" ||
      (identification.identityScope === "unclear" &&
        identification.subject === "single_object")) &&
    identification.outcome === "suggestions"
      ? identification.candidates
      : [];
  const coverage = describeImageIdentificationCoverage(identification);
  const abstentionNotes = {
    suggestions: "No live Product suggestions remain from this identification.",
    no_candidates:
      "Identification abstained: no eligible Product candidates were available.",
    no_match:
      "Identification abstained: no Product match was sufficiently supported.",
    not_single_identity:
      "Identification abstained: this image does not support one catalog identity.",
  };
  const blocks: ReportBlock[] = candidates.length
    ? [
        {
          kind: "records",
          title: "Unconfirmed Product suggestions",
          rows: candidates.map((candidate) => ({
            entity: "product",
            id: candidate.productId,
            title: candidate.name,
            trailing: `${Math.round(candidate.probability * 100)}%`,
            badges: [{ label: "Unconfirmed", tone: "warning" }],
          })),
          empty: "No Product suggestions.",
        },
      ]
    : [
        {
          kind: "note",
          text:
            identification.identityScope !== "single_identity" &&
            identification.subject !== "single_object"
              ? abstentionNotes.not_single_identity
              : coverage.reason
                ? `Identification abstained. ${coverage.reason}`
                : abstentionNotes[identification.outcome],
          tone: "muted",
        },
      ];
  if (coverage.facts) {
    blocks.push({ kind: "note", text: coverage.facts, tone: "muted" });
  }
  if (candidates.length) {
    blocks.push({
      kind: "note",
      text: "These suggestions are unconfirmed. Confirm identity before attaching this image or changing inventory.",
      tone: "warning",
    });
  }
  if (identification.truncated) {
    blocks.push({
      kind: "note",
      text: `Identification search was limited to ${identification.considered} Product candidates; other Products were not considered.`,
      tone: "warning",
    });
  }
  return blocks;
};

export const imageAssociationsReport = async (db: Database, code: string) => {
  const [id, { readImageById, readImageIdentification }] = await Promise.all([
    resolveOrThrow(db, "image", code),
    loadEntityReportDomainHooks(),
  ]);
  const [record, identification] = await Promise.all([
    readImageById(db, id),
    readImageIdentification(db, id),
  ]);
  return [
    ...records(
      imageAssociationItems(record.associations),
      "This image is not attached to a record.",
      reportSlotActions["image.associations"],
    ),
    ...imageIdentificationBlocks(identification?.result ?? null),
  ];
};

export const locationAiDescriptionReport = async (
  db: Database,
  id: LocationId,
) => {
  const { readLocationAiDescription } = await loadEntityReportDomainHooks();
  return records(
    aiDescriptionItems(await readLocationAiDescription(db, id)),
    "No photos analyzed yet.",
    reportSlotActions["location.ai-description"],
  );
};

type RecordRunHistoryRow = Omit<
  RunSummary,
  "publicId" | "purpose" | "startedAt" | "endedAt"
> & {
  id: RunId;
  publicId: string;
  purpose: string;
  startedAt: Date;
};

/**
 * One record's run history. The owning domain reads its Runs and words the rows:
 * `fallbackTitle` replaces the run summary title when no vendor names the run, and
 * `summaryLines` caps the run summary lines kept ahead of target warnings.
 */
export const recordRunsReport = async (
  db: Database,
  subject: EntityRef,
  runs: readonly RecordRunHistoryRow[],
  wording: { fallbackTitle?: string; summaryLines?: number } = {},
) => {
  const { listRunTargetOutcomes } = await loadEntityReportDomainHooks();
  const targets = await listRunTargetOutcomes(
    db,
    runs.map((item) => item.id),
    subject,
  );
  return records(
    runHistoryItems(
      runs.map((run) => ({
        ...run,
        purpose: runPurpose.parse(run.purpose),
        startedAt: run.startedAt.toISOString(),
      })),
    ).map((row, index) => {
      const scoped = targets.filter(
        (target) => target.runId === runs[index]?.id,
      );
      const completed = scoped
        .flatMap((target) => (target.completedAt ? [target.completedAt] : []))
        .sort()
        .at(-1);
      return {
        ...row,
        title:
          runs[index]?.vendorName ??
          runs[index]?.vendorAccountLabel ??
          wording.fallbackTitle ??
          row.title,
        lines: [
          ...(row.lines ?? []).slice(0, wording.summaryLines),
          ...scoped.flatMap((target) =>
            target.warning
              ? [{ text: target.warning, tone: "warning" as const }]
              : [],
          ),
        ],
        at: completed ?? row.at,
        badges: [
          ...(row.badges ?? []),
          ...Array.from(
            new Set(scoped.map((target) => target.outcome ?? target.state)),
          ).map((outcome) => ({
            label: phaseLabel(outcome),
            tone:
              outcome === "verified"
                ? ("positive" as const)
                : [
                      "partially_verified",
                      "ambiguous",
                      "temporarily_blocked",
                      "researched_with_gaps",
                    ].includes(outcome)
                  ? ("warning" as const)
                  : undefined,
          })),
        ],
      };
    }),
    `No research run has been recorded for this ${subject.entity}.`,
  );
};
