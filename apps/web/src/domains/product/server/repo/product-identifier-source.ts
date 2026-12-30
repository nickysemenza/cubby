import { externalIdSource } from "@cubby/schemas/external-id";
import { vendorId } from "@cubby/schemas/identifiers";
import type { VendorId } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { type Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { repositoryQueries as unwrapDb } from "~/server/db/repository-access.boundary";
import {
  entityExternalId,
  externalSource,
  vendor,
} from "~/server/db/retained-tables";
import { createAppError, createBlockedError } from "~/server/errors/app-error";

const canonicalHost = (url: string) => {
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname)
    throw new Error("Identifier issuer requires an HTTP page host.");
  return parsed.hostname
    .toLowerCase()
    .replace(/^www\./u, "")
    .replace(/\.$/u, "");
};
// Full-host bytes are reversible and preserve dots and hyphens, unlike a
// name slug. Legacy prefix/name registrations never establish domain authority.
const hostSource = (host: string) =>
  externalIdSource.parse(
    `host-${Array.from(new TextEncoder().encode(host), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("")}`,
  );

type IdentifierSourceInput = {
  url?: string;
  vendorId?: typeof vendor.$inferSelect.id;
};
const issuerFields = {
  id: vendor.id,
  shortcode: vendor.shortcode,
};
type RegisteredSource = Pick<
  typeof externalSource.$inferSelect,
  "slug" | "vendorId" | "issuer"
>;
type IssuerVendor = Pick<typeof vendor.$inferSelect, "id" | "shortcode">;
type IssuerRegistry = {
  vendorsById: Map<string, IssuerVendor>;
  issuersByVendor: Map<string, RegisteredSource>;
  sourcesBySlug: Map<string, RegisteredSource>;
};
const registeredFields = {
  slug: externalSource.slug,
  vendorId: externalSource.vendorId,
  issuer: externalSource.issuer,
};

/** Resolve and register the issuer once for exact lookup, grouping and learning. */
async function productIdentifierSource(
  db: Database | DrizzleTransaction,
  input: IdentifierSourceInput,
  mode: { register: true } | { register: false; registry: IssuerRegistry },
): Promise<string | null> {
  const register = mode.register;
  const registry = mode.register ? undefined : mode.registry;
  const database = unwrapDb(db);
  const pageHost = input.url ? canonicalHost(input.url) : null;
  // Discovery hints are not identifier namespace ownership. Explicit Vendor
  // references use stable registered ownership; URL-only claims retain host identity.
  const owner = input.vendorId
    ? registry
      ? registry.vendorsById.get(input.vendorId)
      : (
          await database
            .select(issuerFields)
            .from(vendor)
            .where(
              and(
                eq(vendor.id, input.vendorId),
                notDeleted(vendor),
                isNull(vendor.systemKey),
              ),
            )
            .limit(1)
        )[0]
    : undefined;
  if (input.vendorId && !owner)
    throw new Error(
      "Identifier issuer requires a live ordinary Vendor; Generic / Unbranded cannot issue identifiers.",
    );
  if (!pageHost && !owner)
    throw new Error(
      "Identifier issuer requires a live canonical Vendor or page URL.",
    );
  if (owner) {
    // Export and settlement sources may share the Vendor; only the flagged
    // issuer names its Product identifiers.
    const issuer = registry
      ? registry.issuersByVendor.get(owner.id)
      : (
          await database
            .select(registeredFields)
            .from(externalSource)
            .where(
              and(
                eq(externalSource.vendorId, owner.id),
                eq(externalSource.issuer, true),
              ),
            )
        )[0];
    if (issuer) return issuer.slug;
  }
  const issuerHost = owner ? null : pageHost;
  const slug = owner
    ? externalIdSource.parse(`vendor-${owner.id}`)
    : hostSource(pageHost!);
  if (owner && register) {
    // A new issuer beside owned sources that already hold Product identifiers
    // would hide them from exact lookup and let an import fork a duplicate.
    const holding = await database
      .selectDistinct({ slug: externalSource.slug })
      .from(externalSource)
      .innerJoin(
        entityExternalId,
        and(
          eq(entityExternalId.source, externalSource.slug),
          eq(entityExternalId.entityKind, "product"),
          notDeleted(entityExternalId),
        ),
      )
      .where(
        and(
          eq(externalSource.vendorId, owner.id),
          ne(externalSource.slug, slug),
        ),
      )
      .orderBy(externalSource.slug);
    if (holding.length)
      throw new Error(
        `Identifier issuer is unset for ${owner.shortcode}, whose sources ${holding
          .map((row) => row.slug)
          .join(
            ", ",
          )} already hold Product identifiers. Flag one as its issuer before importing.`,
      );
  }
  // Register with explicit ownership; ensureExternalSources' name matching is
  // not authority for a retained page. An existing row keeps its owner.
  if (register) {
    await database
      .insert(externalSource)
      .values({
        slug,
        label: issuerHost ?? slug,
        vendorId: owner?.id ?? null,
        issuer: Boolean(owner),
      })
      .onConflictDoNothing();
    if (owner)
      await database
        .update(externalSource)
        .set({ issuer: true })
        .where(
          and(
            eq(externalSource.slug, slug),
            eq(externalSource.vendorId, owner.id),
          ),
        );
  }
  const registered = registry
    ? registry.sourcesBySlug.get(slug)
    : (
        await database
          .select(registeredFields)
          .from(externalSource)
          .where(eq(externalSource.slug, slug))
      )[0];
  if (!registered && !register) return null;
  if (!registered || registered.vendorId !== (owner?.id ?? null)) {
    const existingOwnerShortcode = registered?.vendorId
      ? registry
        ? registry.vendorsById.get(registered.vendorId)?.shortcode
        : (
            await database
              .select({ shortcode: vendor.shortcode })
              .from(vendor)
              .where(
                and(
                  eq(vendor.id, registered.vendorId),
                  notDeleted(vendor),
                  isNull(vendor.systemKey),
                ),
              )
              .limit(1)
          )[0]?.shortcode
      : undefined;
    throw new Error(
      `Identifier issuer has incompatible source ownership: ${slug} is registered to ${
        registered?.vendorId
          ? (existingOwnerShortcode ?? "a deleted Vendor")
          : "no Vendor"
      }, not ${owner?.shortcode ?? "an unowned host"}.`,
    );
  }
  return registered.slug;
}

export type IdentifierSourceLookup =
  | { source: string | null; error: null }
  | { source: null; error: string };

/** Registry reads belong to one claim-loading operation; registration writes
 * always read current state and never use this read-only batch snapshot.
 * Each input resolves independently: one unresolvable issuer must not hide the
 * rest of the catalog from exact lookup. */
export const lookupProductIdentifierSources = async (
  db: Database | DrizzleTransaction,
  inputs: readonly IdentifierSourceInput[],
): Promise<IdentifierSourceLookup[]> => {
  if (!inputs.length) return [];
  const database = unwrapDb(db);
  // One registry snapshot per set load, including independent lookup errors.
  const {
    rows: [registryRow],
  } = z
    .object({
      rows: z.tuple([
        z.object({
          vendors: z.array(
            z.object({
              id: vendorId,
              shortcode: z.string(),
            }),
          ),
          sources: z.array(
            z.object({
              slug: z.string(),
              vendorId: vendorId.nullable(),
              issuer: z.boolean(),
            }),
          ),
        }),
      ]),
    })
    .parse(
      await database.execute(sql`SELECT
    coalesce((SELECT jsonb_agg(jsonb_build_object('id', id, ${"shortcode"}::text, shortcode)) FROM "Vendor" WHERE ${notDeleted(vendor)} AND "systemKey" IS NULL), '[]'::jsonb) AS vendors,
    coalesce((SELECT jsonb_agg(jsonb_build_object('slug', slug, 'vendorId', "vendorId", 'issuer', issuer)) FROM "ExternalSource"), '[]'::jsonb) AS sources`),
    );
  const { vendors, sources } = registryRow;
  const registry: IssuerRegistry = {
    vendorsById: new Map(vendors.map((row) => [row.id, row])),
    issuersByVendor: new Map(),
    sourcesBySlug: new Map(),
  };
  for (const source of sources) {
    registry.sourcesBySlug.set(source.slug, source);
    if (source.vendorId && source.issuer)
      registry.issuersByVendor.set(source.vendorId, source);
  }
  return Promise.all(
    inputs.map(async (input) => {
      try {
        return {
          source: await productIdentifierSource(db, input, {
            register: false,
            registry,
          }),
          error: null,
        };
      } catch (error) {
        return { source: null, error: getErrorMessage(error) };
      }
    }),
  );
};
export async function resolveProductIdentifierSource(
  db: Database | DrizzleTransaction,
  input: Parameters<typeof productIdentifierSource>[1],
): Promise<string> {
  const source = await productIdentifierSource(db, input, { register: true });
  if (!source)
    throw new Error("Identifier issuer registration returned no source");
  return source;
}

/** A Vendor names the issuer for every page; the URLs still require HTTP hosts. */
export async function resolveVendorProductIdentifierSource(
  db: Database | DrizzleTransaction,
  input: { vendorId: VendorId; urls: readonly (string | undefined)[] },
) {
  for (const url of input.urls) if (url) canonicalHost(url);
  return resolveProductIdentifierSource(db, { vendorId: input.vendorId });
}

/** For each requested source a Vendor owns: that Vendor and its issuer slug
 * (null when none is flagged). Unowned sources are absent. */
export async function vendorSourceIssuers(
  db: Database | DrizzleTransaction,
  slugs: readonly string[],
): Promise<Map<string, { vendor: string; issuer: string | null }>> {
  if (!slugs.length) return new Map();
  const rows = await unwrapDb(db)
    .select({
      slug: externalSource.slug,
      vendor: vendor.shortcode,
      issuer: sql<
        string | null
      >`(SELECT issuer.slug FROM "ExternalSource" issuer WHERE issuer."vendorId" = ${externalSource.vendorId} AND issuer.issuer)`,
    })
    .from(externalSource)
    .innerJoin(vendor, eq(vendor.id, externalSource.vendorId))
    .where(inArray(externalSource.slug, [...new Set(slugs)]));
  return new Map(
    rows.map((row) => [row.slug, { vendor: row.vendor, issuer: row.issuer }]),
  );
}

/** Product identifiers for a Vendor live under its issuer source: exact
 * matching and import duplicate checks read nothing else. Every Product
 * identifier write path (create, full-array update, patch add) calls this. A
 * Vendor with no flagged issuer is left to the issuer-drift Problem rather
 * than refused, since nothing a member can do flags one. */
export async function assertProductIdentifierIssuerSources(
  db: Database | DrizzleTransaction,
  slugs: readonly string[],
) {
  for (const [slug, owner] of await vendorSourceIssuers(db, slugs)) {
    if (!owner.issuer || owner.issuer === slug) continue;
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Source ${slug} belongs to ${owner.vendor}, whose Product identifiers are written under its issuer source ${owner.issuer}.`,
    );
  }
}

/** A Vendor merge repoints every source; two issuers would leave the survivor
 * with two namespaces for one catalog, so the member reconciles live Product
 * identifiers first. Any losing issuer with zero live Product identifiers is
 * cleared automatically during the merge. */
export async function repointVendorIdentifierSources(
  tx: DrizzleTransaction,
  input: { keepId: VendorId; loserIds: readonly VendorId[] },
) {
  const database = unwrapDb(tx);
  const issuers = await database
    .select({
      slug: externalSource.slug,
      vendorId: externalSource.vendorId,
      vendor: vendor.shortcode,
    })
    .from(externalSource)
    .innerJoin(vendor, eq(vendor.id, externalSource.vendorId))
    .where(
      and(
        inArray(externalSource.vendorId, [input.keepId, ...input.loserIds]),
        eq(externalSource.issuer, true),
      ),
    )
    .orderBy(externalSource.slug);
  if (issuers.length > 1) {
    const loserIssuerSlugs = issuers
      .filter((row) => row.vendorId !== input.keepId)
      .map((row) => row.slug);
    const populatedSlugs = new Set(
      (
        await database
          .selectDistinct({ source: entityExternalId.source })
          .from(entityExternalId)
          .where(
            and(
              inArray(entityExternalId.source, loserIssuerSlugs),
              eq(entityExternalId.entityKind, "product"),
              notDeleted(entityExternalId),
            ),
          )
      ).map((row) => row.source),
    );
    const clearableLoserSlugs = loserIssuerSlugs.filter(
      (slug) => !populatedSlugs.has(slug),
    );
    const clearableSet = new Set(clearableLoserSlugs);
    const remainingIssuers = issuers.filter(
      (row) => !clearableSet.has(row.slug),
    );
    if (remainingIssuers.length > 1)
      throw createBlockedError(
        "ENTITY_DELETE_BLOCKED",
        `Cannot merge vendor: each Vendor issues Product identifiers under its own source (${remainingIssuers
          .map((row) => `${row.vendor}: ${row.slug}`)
          .join(
            ", ",
          )}). Move the losing Vendor's Product identifiers to the surviving issuer before merging.`,
        [],
      );
    if (clearableLoserSlugs.length)
      await database
        .update(externalSource)
        .set({ issuer: false })
        .where(inArray(externalSource.slug, clearableLoserSlugs));
  }
  if (input.loserIds.length)
    await database
      .update(externalSource)
      .set({ vendorId: input.keepId })
      .where(inArray(externalSource.vendorId, [...input.loserIds]));
}

/** A deleted Vendor's sources stay registered unowned; an unowned row issues
 * nothing, so its flag clears with its owner. */
export async function detachVendorIdentifierSources(
  tx: DrizzleTransaction,
  vendorIds: readonly VendorId[],
) {
  if (vendorIds.length)
    await unwrapDb(tx)
      .update(externalSource)
      .set({ vendorId: null, issuer: false })
      .where(inArray(externalSource.vendorId, [...vendorIds]));
}
