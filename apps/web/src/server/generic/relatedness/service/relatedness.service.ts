import { entityRefKey } from "@cubby/schemas/entity";
import { entityManifest } from "@cubby/schemas/entity-manifest";
import type { RelatednessOut } from "@cubby/schemas/relatedness";

import type { RelatednessInput } from "~/contracts/relatedness.contract";
import type { Database } from "~/server/db";
import { readSearchDocumentContexts } from "~/server/generic/embedding/repo/entity-embedding";
import { findSemanticNeighbours } from "~/server/generic/embedding/service/semantic-similarity";
import { RELATEDNESS_MIN_SCORE } from "~/server/generic/embedding/service/semantic/constants";
import { rerankContexts } from "~/server/generic/embedding/service/semantic/reranker";
import { readScalarOverlaps } from "~/server/generic/relatedness/repo/scalar-overlap";
import { hydrateSearchHitRefs } from "~/server/generic/search/service/search.service";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { buildRelatednessLedger } from "./relatedness-ledger";

const productionDependencies = {
  findSemanticNeighbours,
  readScalarOverlaps,
  hydrateSearchHitRefs,
  resolveOrThrow,
  readSearchDocumentContexts,
  rerankContexts,
};
export type RelatednessDependencies = typeof productionDependencies;

function formatContext(doc: {
  title: string;
  subtitle: string | null;
  body: string;
  imageText: string;
}): string {
  return [doc.title, doc.subtitle, doc.body, doc.imageText]
    .filter(Boolean)
    .join("\n");
}

/** One same-entity rail, driven by declared signals and reranked with bge-reranker-base. */
export async function getEntityRelatedness(
  db: Database,
  input: RelatednessInput,
  dependencies: RelatednessDependencies = productionDependencies,
): Promise<RelatednessOut> {
  const signals = entityManifest[input.entity].relatednessSignals;
  if (!signals.length)
    throw new Error(`Relatedness signals are not declared for ${input.entity}`);
  const sourceId = await dependencies.resolveOrThrow(
    db,
    input.entity,
    input.id,
  );
  const contributions: Omit<RelatednessOut["items"][number], "entity">[] = [];
  const entityIdByShortcode = new Map<string, string>();
  let status: RelatednessOut["status"] = "ready";
  let semanticLimit = 8;

  for (const signal of signals) {
    if (signal.kind === "semantic") {
      semanticLimit = signal.limit;
      const semantic = await dependencies.findSemanticNeighbours(db, {
        ...input,
        target: input.entity,
        limit: Math.min(Math.max(signal.limit * 2, 16), 30),
      });
      status = semantic.status;
      for (const { entity, similarity } of semantic.results) {
        if (entity.id === input.id) continue;
        const score = similarity * signal.weight;
        contributions.push({
          shortcode: entity.id,
          title: entity.title,
          score,
          evidence: [{ signal: signal.label, detail: null, weight: score }],
        });
      }
    } else {
      const overlaps = await dependencies.readScalarOverlaps(
        db,
        input.entity,
        sourceId,
        signal,
      );
      const hits = await dependencies.hydrateSearchHitRefs(
        db,
        overlaps.map(({ entityId }) => ({
          entityKind: input.entity,
          entityId,
        })),
      );
      const valuesById = new Map(
        overlaps.map((row) => [row.entityId, row.values]),
      );
      for (const hit of hits) {
        entityIdByShortcode.set(hit.id, hit.entityId);
        contributions.push({
          shortcode: hit.id,
          title: hit.title,
          score: 0,
          evidence: [
            {
              signal: signal.label,
              detail: valuesById.get(hit.entityId)?.join(", ") ?? null,
              weight: 0,
            },
          ],
        });
      }
    }
  }

  let items = buildRelatednessLedger(input.entity, contributions);

  // Rerank the merged semantic + shared-tag candidate pool against the source
  // entity's SearchDocument text when available; falls back to ANN order.
  if (items.length > 1 && status === "ready") {
    const resolvedIds = await Promise.all(
      items.map(async (item) => {
        const known = entityIdByShortcode.get(item.shortcode);
        if (known) return { shortcode: item.shortcode, entityId: known };
        try {
          const entityId = await dependencies.resolveOrThrow(
            db,
            input.entity,
            item.shortcode,
          );
          return { shortcode: item.shortcode, entityId };
        } catch {
          return null;
        }
      }),
    );
    const idByShortcode = new Map(
      resolvedIds
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        .map((entry) => [entry.shortcode, entry.entityId]),
    );
    const refs = [
      { entityKind: input.entity, entityId: sourceId },
      ...[...idByShortcode.values()].map((entityId) => ({
        entityKind: input.entity,
        entityId,
      })),
    ];
    const docs = await dependencies.readSearchDocumentContexts(db, refs);
    const sourceDoc = docs.get(entityRefKey(input.entity, sourceId));
    if (sourceDoc) {
      const rerankable = items.flatMap((item) => {
        const entityId = idByShortcode.get(item.shortcode);
        const doc = entityId
          ? docs.get(entityRefKey(input.entity, entityId))
          : undefined;
        return doc ? [{ item, text: formatContext(doc) }] : [];
      });
      if (rerankable.length > 1) {
        const reranked = await dependencies.rerankContexts(
          formatContext(sourceDoc),
          rerankable.map((entry) => entry.text),
          {
            db,
            topK: Math.max(semanticLimit, rerankable.length),
            operation: `relatedness.${input.entity}`,
            interactive: true,
          },
        );
        if (reranked) {
          const scoreByShortcode = new Map<string, number>();
          for (const hit of reranked) {
            const entry = rerankable[hit.index];
            if (entry) scoreByShortcode.set(entry.item.shortcode, hit.score);
          }
          items = items
            .map((item) => {
              const rerankScore = scoreByShortcode.get(item.shortcode);
              if (rerankScore === undefined) return item;
              return { ...item, score: rerankScore };
            })
            .sort(
              (a, b) =>
                b.score - a.score ||
                a.title.localeCompare(b.title) ||
                a.shortcode.localeCompare(b.shortcode),
            );
        }
      }
    }
  }

  return {
    status,
    items: items
      .filter((item) => item.score >= RELATEDNESS_MIN_SCORE)
      .slice(0, Math.max(semanticLimit, 12)),
  };
}
