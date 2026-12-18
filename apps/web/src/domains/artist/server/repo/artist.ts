import type { ActorContext } from "@cubby/schemas/context";
import type {
  ArtistCreateInput,
  ArtistUpdateInput,
} from "@cubby/schemas/entities/artist";
import { artistRawOut as rawArtistOut } from "@cubby/schemas/entity-contracts/artist";
import { MUSICBRAINZ_SOURCE, SPOTIFY_SOURCE } from "@cubby/schemas/external-id";
import {
  type ArtistId,
  type ArtistShortcode,
  type ProductShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";
import { z } from "zod";

import {
  artistRepositoryReadSchema,
  artistSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.artist.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  artist,
  entityExternalId,
  entityLink,
  outingSetArtist,
  product,
} from "~/server/db/schema";
import {
  asActor,
  createEntityCrud,
  defineMutationWriter,
  defineRepository,
  mergeInputFor,
  mergeWithReadback,
  readMutationById,
  type MutationReceipt,
} from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { DECLARED_EDGE_MERGE_HOOKS } from "~/server/generated/declared-edges.gen";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { setSingleExternalId } from "~/server/generic/entity-links/repo/entity-external-ids";
import {
  assertLinkSetAcyclic,
  liveLinks,
  repointLinkEnd,
  replaceLinkSet,
} from "~/server/generic/entity-links/repo/entity-links";
import { listScaffold } from "~/server/generic/list/repo/list";
import {
  finalizeMerge,
  resolveMergeTargets,
} from "~/server/generic/merge/repo/core";
import { applyMergePolicy } from "~/server/generic/removal/repo/dispositions";
import { enterRemovalGate } from "~/server/generic/removal/repo/kernel-writes";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { liveAliasSql } from "~/server/lib/live-row";

const SPOTIFY_SLOT = {
  source: SPOTIFY_SOURCE,
  kind: "spotify_artist_id",
} as const;

const MUSICBRAINZ_SLOT = {
  source: MUSICBRAINZ_SOURCE,
  kind: "musicbrainz_mbid",
} as const;

const artistExternalIdSql = (slot: { source: string; kind: string }) =>
  sql<
    string | null
  >`(SELECT link."externalId" FROM "EntityExternalId" link WHERE link."entityId" = "Artist"."id" AND link."entityKind" = 'artist' AND link."source" = ${slot.source} AND link."kind" = ${slot.kind} AND link."isPrimary" = true AND ${liveAliasSql("link")} LIMIT 1)`;

const artistSetCountSql = sql<number>`(
  SELECT count(DISTINCT osa."outingSetId")::int
  FROM "OutingSetArtist" osa
  INNER JOIN "OutingSet" os ON os."id" = osa."outingSetId" AND ${liveAliasSql("os")}
  WHERE osa."artistId" = "Artist"."id" AND ${liveAliasSql("osa")}
)`;

export const artistScaffold = listScaffold("artist", artist, {
  readSchema: artistRepositoryReadSchema,
  derived: {
    setCount: artistSetCountSql,
  },
  read: {
    columns: {
      spotifyArtistId: artistExternalIdSql(SPOTIFY_SLOT),
      musicbrainzMbid: artistExternalIdSql(MUSICBRAINZ_SLOT),
      setCount: artistSetCountSql,
    },
    bindings: (bind) => {
      const relations = bind.ids(async ({ db, ids }) => {
        if (ids.length === 0) {
          return {
            membersByGroup: new Map<
              string,
              { id: ArtistShortcode; name: string }[]
            >(),
            groupsByMember: new Map<
              string,
              { id: ArtistShortcode; name: string }[]
            >(),
            productsByArtist: new Map<
              string,
              { id: ProductShortcode; name: string }[]
            >(),
          };
        }

        const queryDb = repositoryQueries(db);
        const [memberRows, groupRows, productRows] = await Promise.all([
          queryDb
            .select({
              groupId: entityLink.fromEntityId,
              memberShortcode: artist.shortcode,
              memberName: artist.name,
            })
            .from(entityLink)
            .innerJoin(
              artist,
              and(eq(artist.id, entityLink.toEntityId), notDeleted(artist)),
            )
            .where(
              and(
                liveLinks("artistMember"),
                inArray(entityLink.fromEntityId, [...ids]),
              ),
            )
            .orderBy(asc(artist.name)),
          queryDb
            .select({
              memberId: entityLink.toEntityId,
              groupShortcode: artist.shortcode,
              groupName: artist.name,
            })
            .from(entityLink)
            .innerJoin(
              artist,
              and(eq(artist.id, entityLink.fromEntityId), notDeleted(artist)),
            )
            .where(
              and(
                liveLinks("artistMember"),
                inArray(entityLink.toEntityId, [...ids]),
              ),
            )
            .orderBy(asc(artist.name)),
          queryDb
            .select({
              artistId: entityLink.toEntityId,
              productShortcode: product.shortcode,
              productName: product.name,
            })
            .from(entityLink)
            .innerJoin(
              product,
              and(eq(product.id, entityLink.fromEntityId), notDeleted(product)),
            )
            .where(
              and(
                liveLinks("productArtist"),
                inArray(entityLink.toEntityId, [...ids]),
              ),
            )
            .orderBy(asc(product.name)),
        ]);

        const membersByGroup = new Map<
          string,
          { id: ArtistShortcode; name: string }[]
        >();
        for (const row of memberRows) {
          const list = membersByGroup.get(row.groupId) ?? [];
          list.push({
            id: parseShortcodeFor("artist", row.memberShortcode),
            name: row.memberName,
          });
          membersByGroup.set(row.groupId, list);
        }

        const groupsByMember = new Map<
          string,
          { id: ArtistShortcode; name: string }[]
        >();
        for (const row of groupRows) {
          const list = groupsByMember.get(row.memberId) ?? [];
          list.push({
            id: parseShortcodeFor("artist", row.groupShortcode),
            name: row.groupName,
          });
          groupsByMember.set(row.memberId, list);
        }

        const productsByArtist = new Map<
          string,
          { id: ProductShortcode; name: string }[]
        >();
        for (const row of productRows) {
          const list = productsByArtist.get(row.artistId) ?? [];
          list.push({
            id: parseShortcodeFor("product", row.productShortcode),
            name: row.productName,
          });
          productsByArtist.set(row.artistId, list);
        }

        return { membersByGroup, groupsByMember, productsByArtist };
      });

      return [
        relations.fields(
          rawArtistOut.pick({
            memberArtistIds: true,
            members: true,
            groups: true,
            linkedProducts: true,
          }),
          (row, { membersByGroup, groupsByMember, productsByArtist }) => {
            const members = membersByGroup.get(row.id) ?? [];
            return {
              memberArtistIds: members.map((m) => m.id),
              members,
              groups: groupsByMember.get(row.id) ?? [],
              linkedProducts: productsByArtist.get(row.id) ?? [],
            };
          },
        ),
      ];
    },
  },
});

const artistCrud = createEntityCrud({
  table: artist,
  entity: "artist",
  scaffold: artistScaffold,
  output: rawArtistOut,
  auditUpdateFields: ["name", "aliases", "notes"],
  toUpdate: (data: Record<string, unknown>) => buildPartialUpdateValues(data),
});

export const readArtist = artistCrud.getByShortcode;
export const readArtistById = artistCrud.getByID;

async function syncArtistExternalIds(
  tx: DrizzleTransaction,
  artistId: ArtistId,
  input: {
    spotifyArtistId?: string | null;
    musicbrainzMbid?: string | null;
  },
): Promise<void> {
  const owner = { entityId: artistId, entityKind: "artist" as const };
  if (input.spotifyArtistId !== undefined) {
    const val = input.spotifyArtistId?.trim() || null;
    await setSingleExternalId(
      tx,
      owner,
      SPOTIFY_SLOT,
      val
        ? { externalId: val, url: `https://open.spotify.com/artist/${val}` }
        : null,
    );
  }
  if (input.musicbrainzMbid !== undefined) {
    const val = input.musicbrainzMbid?.trim() || null;
    await setSingleExternalId(
      tx,
      owner,
      MUSICBRAINZ_SLOT,
      val
        ? { externalId: val, url: `https://musicbrainz.org/artist/${val}` }
        : null,
    );
  }
}

export async function setArtistMembersTx(
  tx: DrizzleTransaction,
  groupArtistId: ArtistId,
  memberShortcodes: readonly ArtistShortcode[],
): Promise<void> {
  const uniqueCodes = uniq(memberShortcodes);
  const memberIds =
    uniqueCodes.length > 0
      ? await resolveAllOrThrow(tx, "artist", uniqueCodes)
      : [];
  if (memberIds.includes(groupArtistId)) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "An artist cannot be a member of itself.",
    );
  }
  const acyclic = await assertLinkSetAcyclic(
    tx,
    "artistMember",
    groupArtistId,
    memberIds,
  );
  if (!acyclic) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Artist group membership cannot create a cycle.",
    );
  }
  await replaceLinkSet(tx, "artistMember", groupArtistId, memberIds);
}

export const createArtist = defineMutationWriter({
  entity: "artist",
  read: async (
    receipt: MutationReceipt<"artist">,
    db: Database,
    _data: ArtistCreateInput,
    _actor: ActorContext,
  ) => readMutationById(artistCrud.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    data: ArtistCreateInput,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      const row = await insertWithShortcode(tx, "artist", {
        name: data.name.trim(),
        aliases: data.aliases ?? [],
        notes: data.notes?.trim() || null,
      });
      const createdId = parseEntityId("artist", row.id);
      await syncArtistExternalIds(tx, createdId, {
        spotifyArtistId: data.spotifyArtistId,
        musicbrainzMbid: data.musicbrainzMbid,
      });
      if (data.memberArtistIds && data.memberArtistIds.length > 0) {
        await setArtistMembersTx(tx, createdId, data.memberArtistIds);
      }
      await logAuditEntry(tx, actor, {
        entityKind: "artist",
        entityId: createdId,
        action: "create",
      });
      return createdId;
    });
    return readOutput({ entityId: id });
  },
});

type ArtistUpdateData = ArtistUpdateInput["data"];

export const updateArtist = defineMutationWriter({
  entity: "artist",
  read: async (
    receipt: MutationReceipt<"artist">,
    db: Database,
    _id: ArtistShortcode,
    _data: ArtistUpdateData,
    _actor: ActorContext,
  ) => readMutationById(artistCrud.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    shortcode: ArtistShortcode,
    data: ArtistUpdateData,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      const resolvedId = await resolveOrThrow(tx, "artist", shortcode);
      const [existing] = await tx
        .select()
        .from(artist)
        .where(and(eq(artist.id, resolvedId), notDeleted(artist)))
        .limit(1)
        .for("update");
      if (!existing) {
        throw createAppError(
          "ARTIST_NOT_FOUND",
          `Artist not found: ${shortcode}`,
        );
      }
      const patch: Partial<typeof artist.$inferInsert> = {};
      if (data.name !== undefined) patch.name = data.name.trim();
      if (data.aliases !== undefined) patch.aliases = data.aliases;
      if (data.notes !== undefined) patch.notes = data.notes?.trim() || null;

      if (Object.keys(patch).length > 0) {
        await tx
          .update(artist)
          .set({ ...patch, updatedAt: new Date() })
          .where(eq(artist.id, resolvedId));
        const changes = computeChanges(existing, { ...existing, ...patch }, [
          "name",
          "aliases",
          "notes",
        ]);
        if (changes && Object.keys(changes).length > 0) {
          await logAuditEntry(tx, actor, {
            entityKind: "artist",
            entityId: resolvedId,
            action: "update",
            changes,
          });
        }
      }

      await syncArtistExternalIds(tx, resolvedId, {
        spotifyArtistId: data.spotifyArtistId,
        musicbrainzMbid: data.musicbrainzMbid,
      });
      if (data.memberArtistIds !== undefined) {
        await setArtistMembersTx(tx, resolvedId, data.memberArtistIds);
      }
      await recordChange(tx, { kind: "source", categories: ["artist"] });
      return resolvedId;
    });
    return readOutput({ entityId: id });
  },
});

export interface ArtistMergeEdgeContext {
  tx: DrizzleTransaction;
  keepId: ArtistId;
  loserIds: ArtistId[];
  now: Date;
}

export const artistMergeEdgeHandlers = (context: ArtistMergeEdgeContext) => {
  const { tx, keepId, loserIds, now } = context;
  return {
    moveOutingSetCredits: async () => {
      if (loserIds.length === 0) return;
      const loserCredits = await tx
        .select()
        .from(outingSetArtist)
        .where(
          and(
            inArray(outingSetArtist.artistId, loserIds),
            notDeleted(outingSetArtist),
          ),
        )
        .orderBy(
          asc(outingSetArtist.outingSetId),
          asc(outingSetArtist.position),
        );
      if (loserCredits.length === 0) return;

      const affectedSetIds = uniq(loserCredits.map((c) => c.outingSetId));
      const survivorCredits = await tx
        .select({ outingSetId: outingSetArtist.outingSetId })
        .from(outingSetArtist)
        .where(
          and(
            eq(outingSetArtist.artistId, keepId),
            inArray(outingSetArtist.outingSetId, affectedSetIds),
            notDeleted(outingSetArtist),
          ),
        );
      const setsAlreadyHavingKeep = new Set(
        survivorCredits.map((c) => c.outingSetId),
      );

      for (const credit of loserCredits) {
        if (setsAlreadyHavingKeep.has(credit.outingSetId)) {
          await tx
            .update(outingSetArtist)
            .set({ deletedAt: now, updatedAt: now })
            .where(eq(outingSetArtist.id, credit.id));
        } else {
          await tx
            .update(outingSetArtist)
            .set({ artistId: keepId, updatedAt: now })
            .where(eq(outingSetArtist.id, credit.id));
          setsAlreadyHavingKeep.add(credit.outingSetId);
        }
      }
    },
    moveExternalIds: async () => {
      if (loserIds.length === 0) return;
      const survivorRows = await tx
        .select({
          source: entityExternalId.source,
          kind: entityExternalId.kind,
        })
        .from(entityExternalId)
        .where(
          and(
            eq(entityExternalId.entityKind, "artist"),
            eq(entityExternalId.entityId, keepId),
            notDeleted(entityExternalId),
          ),
        );
      const takenSlots = new Set(
        survivorRows.map((r) => `${r.source}:${r.kind}`),
      );
      const loserRows = await tx
        .select()
        .from(entityExternalId)
        .where(
          and(
            eq(entityExternalId.entityKind, "artist"),
            inArray(entityExternalId.entityId, loserIds),
            notDeleted(entityExternalId),
          ),
        );
      for (const row of loserRows) {
        const slot = `${row.source}:${row.kind}`;
        if (takenSlots.has(slot)) {
          await tx
            .update(entityExternalId)
            .set({ deletedAt: now, updatedAt: now })
            .where(eq(entityExternalId.id, row.id));
        } else {
          await tx
            .update(entityExternalId)
            .set({ entityId: keepId, updatedAt: now })
            .where(eq(entityExternalId.id, row.id));
          takenSlots.add(slot);
        }
      }
    },
    moveMemberLinks: async () => {
      if (loserIds.length === 0) return;
      await repointLinkEnd(tx, {
        kind: "artistMember",
        end: "from",
        keepId,
        loserIds,
        now,
      });
    },
    moveGroupLinks: async () => {
      if (loserIds.length === 0) return;
      await repointLinkEnd(tx, {
        kind: "artistMember",
        end: "to",
        keepId,
        loserIds,
        now,
      });
    },
    moveArtistProducts: async () => {
      if (loserIds.length === 0) return;
      await repointLinkEnd(tx, {
        kind: "productArtist",
        end: "to",
        keepId,
        loserIds,
        now,
      });
    },
  };
};

export async function mergeArtists(
  db: Database,
  input: { keepId: ArtistShortcode; mergeIds: ArtistShortcode[] },
  actor: ActorContext,
) {
  const { keepId, loserIds } = await resolveMergeTargets(db, {
    entity: "artist",
    ...input,
  });
  return withTransaction(db, async (tx) => {
    await enterRemovalGate(tx);
    const rows = await tx
      .select()
      .from(artist)
      .where(inArray(artist.id, [keepId, ...loserIds]))
      .orderBy(artist.id)
      .for("update");
    const keepRow = rows.find((r) => r.id === keepId);
    if (!keepRow) {
      throw createAppError(
        "ARTIST_NOT_FOUND",
        `Artist not found: ${input.keepId}`,
      );
    }
    const loserRows = rows.filter((r) => r.id !== keepId);
    const mergedAliases = uniq([
      ...keepRow.aliases,
      ...loserRows.flatMap((r) => [r.name, ...r.aliases]),
    ]).filter((a) => a.toLowerCase() !== keepRow.name.toLowerCase());

    await tx
      .update(artist)
      .set({ aliases: mergedAliases, updatedAt: new Date() })
      .where(eq(artist.id, keepId));

    const now = new Date();
    await applyMergePolicy(tx, {
      entity: "artist",
      keepId,
      loserIds,
      liveOnly: true,
      overrides: (
        await DECLARED_EDGE_MERGE_HOOKS.artist({ tx, keepId, loserIds, now })
      ).overrides,
    });
    const { removed } = await finalizeMerge(tx, {
      entity: "artist",
      table: artist,
      keepId,
      loserIds,
      removal: "soft",
      actor,
      survivorChanges: { mergedFrom: { from: null, to: loserIds } },
    });

    // Validate acyclicity of artistMember graph after repointing!
    const currentMemberIds = await tx
      .select({ to: entityLink.toEntityId })
      .from(entityLink)
      .where(
        and(liveLinks("artistMember"), eq(entityLink.fromEntityId, keepId)),
      );
    const acyclic = await assertLinkSetAcyclic(
      tx,
      "artistMember",
      keepId,
      currentMemberIds.map((r) => r.to),
    );
    if (!acyclic) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Merging these artists would create a group membership cycle.",
      );
    }

    return {
      mergeSummary: {
        deletedIds: uniq(input.mergeIds),
        merged: removed,
      },
    };
  });
}

const artistMergeInput = mergeInputFor(artistSchemaBindings.id);
const artistMergeSummary = z.object({
  deletedIds: z.array(artistSchemaBindings.id),
  merged: z.number().int().nonnegative(),
});

export const artistRepository = defineRepository("artist", {
  schemas: artistSchemaBindings,
  scaffold: artistScaffold,
  create: asActor(createArtist.read),
  update: asActor(updateArtist.read),
  merge: {
    input: artistMergeInput,
    output: z.object({
      artist: rawArtistOut,
      mergeSummary: artistMergeSummary,
    }),
    item: (output) => output.artist,
    summary: (output) => output.mergeSummary,
    execute: mergeWithReadback(
      mergeArtists,
      readArtist,
      (item, mergeSummary) => ({ artist: item, mergeSummary }),
    ),
  },
});
