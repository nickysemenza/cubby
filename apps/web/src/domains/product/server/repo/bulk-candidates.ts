import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  ProductBulkCandidatesInput,
  ProductBulkCandidatesOut,
} from "@cubby/schemas/product";
import { uniq, uniqBy } from "es-toolkit";

import {
  externalIdKey,
  findProductsByExternalIds,
  type ExternalIdPair,
  type ProductHit,
} from "~/domains/product/server/repo/find-by-external-ids";
import { vendorSourceIssuers } from "~/domains/product/server/repo/product-identifier-source";
import { findProductNameCandidatesByName } from "~/domains/product/server/repo/resolve-names";
import type { Database } from "~/server/db/database";

const normalizeToken = (value: string): string =>
  value.trim().toLowerCase().replace(/\s+/gu, " ");

type CandidateItem = ProductBulkCandidatesInput["items"][number];

const normalizeExternalIds = (item: CandidateItem): ExternalIdPair[] =>
  (item.externalIds ?? []).map(({ source, kind, externalId }) => ({
    source: source.trim().toLowerCase(),
    ...(kind ? { kind } : {}),
    externalId: externalId.trim(),
  }));

const candidateSummary = ({
  shortcode,
  name,
  brandName,
  model,
}: Pick<ProductHit, "shortcode" | "name" | "brandName" | "model">) => ({
  id: parseShortcodeFor("product", shortcode),
  name,
  brandName,
  model,
});

/**
 * Deterministic deduplication key for a bulk Product candidate query item so
 * repeated receipt titles/SKUs across a multi-order batch resolve once.
 */
export function productCandidateDedupKey(item: CandidateItem): string {
  return candidateKey(item, normalizeExternalIds(item));
}

function candidateKey(item: CandidateItem, pairs: readonly ExternalIdPair[]) {
  const name = normalizeToken(item.name);
  const brand = item.brandName ? normalizeToken(item.brandName) : "";
  const target = item.targetProductId ?? "";
  const ids = uniq(
    pairs.map(({ source, kind, externalId }) =>
      JSON.stringify([source, kind ?? null, externalId]),
    ),
  ).sort();
  return JSON.stringify([name, brand, target, ids]);
}

/**
 * Set-based bulk distinct-Product candidate lookup across up to 200 line items
 * in O(1) SQL statements, deduplicating repeated titles and external IDs across
 * the entire batch.
 */
export async function lookupBulkProductCandidates(
  db: Database,
  input: ProductBulkCandidatesInput,
  deps?: {
    findByExternalIds?: typeof findProductsByExternalIds;
    findByName?: typeof findProductNameCandidatesByName;
    findIssuers?: typeof vendorSourceIssuers;
  },
): Promise<ProductBulkCandidatesOut> {
  type Group = {
    dedupKey: string;
    sample: CandidateItem;
    normalizedExternalIds: ExternalIdPair[];
    requestIndices: number[];
    requestKeys: string[];
  };

  const groupsByKey = new Map<string, Group>();
  const groups: Group[] = [];

  for (let index = 0; index < input.items.length; index++) {
    const item = input.items[index]!;
    const pairs = normalizeExternalIds(item);
    const dedupKey = candidateKey(item, pairs);
    let group = groupsByKey.get(dedupKey);
    if (!group) {
      const normalizedExternalIds = uniqBy(pairs, externalIdKey);
      group = {
        dedupKey,
        sample: item,
        normalizedExternalIds,
        requestIndices: [],
        requestKeys: [],
      };
      groupsByKey.set(dedupKey, group);
      groups.push(group);
    }
    group.requestIndices.push(index);
    if (item.key) group.requestKeys.push(item.key);
  }

  const allDistinctExternalIds = uniqBy(
    groups.flatMap((group) => group.normalizedExternalIds),
    externalIdKey,
  );
  const distinctSources = uniq(
    allDistinctExternalIds.map((pair) => pair.source),
  );
  const distinctNames = uniq(groups.map((group) => group.sample.name.trim()));

  const [idHitsByKey, nameMatchesByName, issuersBySource] = await Promise.all([
    (deps?.findByExternalIds ?? findProductsByExternalIds)(
      db,
      allDistinctExternalIds,
    ),
    (deps?.findByName ?? findProductNameCandidatesByName)(db, distinctNames),
    distinctSources.length
      ? (deps?.findIssuers ?? vendorSourceIssuers)(db, distinctSources)
      : Promise.resolve(new Map<string, { issuer: string | null }>()),
  ]);

  const entries = groups.map((group) => {
    const targetProductId = group.sample.targetProductId ?? null;
    const exactIdHits: ProductBulkCandidatesOut["entries"][number]["exactIdHits"] =
      [];
    const seenExactIdShortcodes = new Set<string>();

    for (const pair of group.normalizedExternalIds) {
      const hits = idHitsByKey.get(externalIdKey(pair)) ?? [];
      const issuer = issuersBySource.get(pair.source)?.issuer ?? null;
      for (const hit of hits) {
        const shortcode = parseShortcodeFor("product", hit.shortcode);
        seenExactIdShortcodes.add(shortcode);
        exactIdHits.push({
          id: shortcode,
          name: hit.name,
          brandName: hit.brandName,
          model: hit.model,
          source: pair.source,
          kind: pair.kind ?? null,
          externalId: pair.externalId,
          ownership:
            targetProductId === null
              ? "unique"
              : shortcode === targetProductId
                ? "owned_by_this"
                : "owned_by_other",
          issuer,
        });
      }
    }

    const match = nameMatchesByName.get(group.sample.name.trim());
    const exactNameHits = (match?.exact ?? []).map(candidateSummary);
    const exactNameIds = new Set(exactNameHits.map((row) => row.id));
    const lexicalCandidates = (match?.candidates ?? [])
      .map(candidateSummary)
      .filter(
        (row) =>
          !exactNameIds.has(row.id) && !seenExactIdShortcodes.has(row.id),
      )
      .slice(0, input.maxCandidatesPerItem);

    return {
      dedupKey: group.dedupKey,
      requestIndices: group.requestIndices,
      requestKeys: group.requestKeys,
      name: group.sample.name.trim(),
      targetProductId,
      exactIdHits,
      exactNameHits,
      lexicalCandidates,
    };
  });

  return {
    requestedCount: input.items.length,
    distinctCount: groups.length,
    deduplicatedCount: input.items.length - groups.length,
    entries,
  };
}
