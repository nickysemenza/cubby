import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  ProductBulkCandidatesInput,
  ProductBulkCandidatesOut,
} from "@cubby/schemas/product";
import { uniq } from "es-toolkit";

import {
  externalIdKey,
  findProductsByExternalIds,
  type ExternalIdPair,
} from "~/domains/product/server/repo/find-by-external-ids";
import { vendorSourceIssuers } from "~/domains/product/server/repo/product-identifier-source";
import { findProductNameCandidatesByName } from "~/domains/product/server/repo/resolve-names";
import type { Database } from "~/server/db/database";

const normalizeToken = (value: string): string =>
  value.trim().toLowerCase().replace(/\s+/gu, " ");

/**
 * Deterministic deduplication key for a bulk Product candidate query item so
 * repeated receipt titles/SKUs across a multi-order batch resolve once.
 */
export function productCandidateDedupKey(
  item: ProductBulkCandidatesInput["items"][number],
): string {
  const name = normalizeToken(item.name);
  const brand = item.brandName ? normalizeToken(item.brandName) : "";
  const target = item.targetProductId ?? "";
  const ids = uniq(
    (item.externalIds ?? []).map(({ source, kind, externalId }) =>
      JSON.stringify([
        source.trim().toLowerCase(),
        kind ?? null,
        externalId.trim(),
      ]),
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
    sample: ProductBulkCandidatesInput["items"][number];
    normalizedExternalIds: ExternalIdPair[];
    requestIndices: number[];
    requestKeys: string[];
  };

  const groupsByKey = new Map<string, Group>();
  const groups: Group[] = [];

  for (let index = 0; index < input.items.length; index++) {
    const item = input.items[index]!;
    const dedupKey = productCandidateDedupKey(item);
    let group = groupsByKey.get(dedupKey);
    if (!group) {
      const normalizedExternalIds: ExternalIdPair[] = [];
      const seenIds = new Set<string>();
      for (const ext of item.externalIds ?? []) {
        const pair: ExternalIdPair = {
          source: ext.source.trim().toLowerCase(),
          ...(ext.kind ? { kind: ext.kind } : {}),
          externalId: ext.externalId.trim(),
        };
        const key = externalIdKey(pair);
        if (!seenIds.has(key)) {
          seenIds.add(key);
          normalizedExternalIds.push(pair);
        }
      }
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

  const allDistinctExternalIds: ExternalIdPair[] = [];
  const seenGlobalExternalIds = new Set<string>();
  for (const group of groups) {
    for (const pair of group.normalizedExternalIds) {
      const key = externalIdKey(pair);
      if (!seenGlobalExternalIds.has(key)) {
        seenGlobalExternalIds.add(key);
        allDistinctExternalIds.push(pair);
      }
    }
  }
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
    const exactNameHits = (match?.exact ?? []).map((row) => ({
      id: parseShortcodeFor("product", row.shortcode),
      name: row.name,
      brandName: row.brandName,
      model: row.model,
    }));
    const exactNameIds = new Set(exactNameHits.map((row) => row.id));
    const lexicalCandidates = (match?.candidates ?? [])
      .map((row) => ({
        id: parseShortcodeFor("product", row.shortcode),
        name: row.name,
        brandName: row.brandName,
        model: row.model,
      }))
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
