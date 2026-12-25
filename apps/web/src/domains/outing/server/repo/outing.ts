import type { ActorContext } from "@cubby/schemas/context";
import type {
  OutingCreateInput,
  OutingUpdateInput,
} from "@cubby/schemas/entities/outing";
import { outingRawOut as rawOutingOut } from "@cubby/schemas/entity-contracts/outing";
import {
  type ArtistId,
  type ArtistShortcode,
  artistShortcode,
  type ExpenseShortcode,
  type LedgerPartyId,
  type LedgerPartyShortcode,
  type OutingId,
  type OutingSetId,
  type OutingShortcode,
  type PlaceId,
  type PlaceShortcode,
  type ProductShortcode,
  type ProjectId,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  formatPlaceLocality,
  type OutingAttendanceInput,
  type OutingAttendanceOut,
  type OutingSetAttendanceInput,
  type OutingSetInput,
  type OutingSetOut,
} from "@cubby/schemas/outing-fields";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";
import { z } from "zod";

import {
  loadPlaceSubtreeIds,
  resolvePlaceInheritanceFromGraph,
} from "~/domains/place/server/repo/place";
import {
  outingRepositoryReadSchema,
  outingSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.outing.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  artist,
  auditLog,
  entityLink,
  expense,
  ledgerParty,
  outing,
  outingAttendance,
  outingSet,
  outingSetArtist,
  outingSetAttendance,
  place,
  product,
  project,
  purchase,
  rankingComparison,
} from "~/server/db/schema";
import {
  asActor,
  createEntityCrud,
  defineMutationWriter,
  defineRepository,
  readMutationById,
  type MutationReceipt,
} from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import {
  computeChanges,
  decodeAuditCursor,
  diffUnorderedIdSet,
  encodeAuditCursor,
  logAuditEntries,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  liveLinks,
  replaceLinkSet,
} from "~/server/generic/entity-links/repo/entity-links";
import { listScaffold } from "~/server/generic/list/repo/list";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { liveAliasSql } from "~/server/lib/live-row";

import { loadOutingTicketCosts } from "./outing-cost";

const outingSetCountSql = sql<number>`(
  SELECT count(*)::int
  FROM "OutingSet" os
  WHERE os."outingId" = "Outing"."id" AND ${liveAliasSql("os")}
)`;

const numericToNumber = (value: string | null): number | null => {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const numberToNumericString = (
  value: number | null | undefined,
): string | null | undefined => {
  if (value == null) return value;
  // oxlint-disable-next-line cubby/no-raw-to-fixed -- PostgreSQL numeric wire representation
  return (Math.round(value * 10) / 10).toFixed(1);
};

const normalizePublicSlug = (value: string | null | undefined): string | null =>
  value?.trim() || null;

/**
 * Freeze `publicSlug` once a non-null slug is assigned. Omitting the field
 * retains the current slug; re-sending the identical slug is a no-op; clearing
 * or changing an already-assigned slug is rejected.
 */
function resolveFrozenPublicSlug(
  currentSlug: string | null,
  incomingSlug: string | null | undefined,
  subject: "Outing" | "Outing set",
): string | null {
  if (incomingSlug === undefined) {
    return currentSlug;
  }
  const nextSlug = normalizePublicSlug(incomingSlug);
  if (currentSlug !== null && nextSlug !== currentSlug) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      nextSlug === null
        ? `${subject} publicSlug cannot be cleared once set.`
        : `${subject} publicSlug cannot be changed once set.`,
    );
  }
  return nextSlug;
}

async function resolveAttendancePartyId(
  tx: DrizzleTransaction,
  shortcode: LedgerPartyShortcode,
  subject: "Outing attendance" | "Set attendance",
): Promise<LedgerPartyId> {
  const partyId = await resolveOrThrow(tx, "ledgerParty", shortcode);
  const [party] = await tx
    .select({ kind: ledgerParty.kind })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.id, partyId), notDeleted(ledgerParty)))
    .limit(1);
  if (!party || party.kind === "household") {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${subject} must belong to an individual person, not the household party.`,
    );
  }
  return partyId;
}

export const outingScaffold = listScaffold("outing", outing, {
  readSchema: outingRepositoryReadSchema,
  derived: {
    setCount: outingSetCountSql,
  },
  read: {
    columns: {
      setCount: outingSetCountSql,
    },
    bindings: (bind) => {
      const details = bind.ids(async ({ db, ids }) => {
        if (ids.length === 0) {
          return {
            placeNameById: new Map<PlaceId, string>(),
            placeLocalityById: new Map<PlaceId, string | null>(),
            projectNameById: new Map<string, string>(),
            setsByOuting: new Map<OutingId, OutingSetOut[]>(),
            attendancesByOuting: new Map<OutingId, OutingAttendanceOut[]>(),
          };
        }

        const queryDb = repositoryQueries(db);
        const outingIds = ids.map((id) => parseEntityId("outing", id));
        const outingRefs = await queryDb
          .select({ id: outing.id, projectId: outing.projectId })
          .from(outing)
          .where(inArray(outing.id, outingIds));
        const projectIds = uniq(
          outingRefs
            .map((r) => r.projectId)
            .filter((id): id is ProjectId => id !== null),
        );

        const [allPlaces, projectRows, setRows, attendanceRows] =
          await Promise.all([
            queryDb
              .select({
                id: place.id,
                shortcode: place.shortcode,
                name: place.name,
                kind: place.kind,
                parentPlaceId: place.parentPlaceId,
                city: place.city,
                region: place.region,
                country: place.country,
              })
              .from(place)
              .where(notDeleted(place)),
            projectIds.length > 0
              ? queryDb
                  .select({ id: project.id, name: project.name })
                  .from(project)
                  .where(
                    and(inArray(project.id, projectIds), notDeleted(project)),
                  )
              : Promise.resolve([]),
            queryDb
              .select()
              .from(outingSet)
              .where(
                and(
                  inArray(outingSet.outingId, outingIds),
                  notDeleted(outingSet),
                ),
              )
              .orderBy(
                asc(outingSet.date),
                asc(outingSet.sortOrder),
                asc(outingSet.id),
              ),
            queryDb
              .select({
                id: outingAttendance.id,
                outingId: outingAttendance.outingId,
                ledgerPartyId: outingAttendance.ledgerPartyId,
                ledgerPartyShortcode: ledgerParty.shortcode,
                ledgerPartyName: ledgerParty.name,
                tier: outingAttendance.tier,
                rating: outingAttendance.rating,
                review: outingAttendance.review,
                publishToSite: outingAttendance.publishToSite,
              })
              .from(outingAttendance)
              .innerJoin(
                ledgerParty,
                and(
                  eq(ledgerParty.id, outingAttendance.ledgerPartyId),
                  notDeleted(ledgerParty),
                ),
              )
              .where(
                and(
                  inArray(outingAttendance.outingId, outingIds),
                  notDeleted(outingAttendance),
                ),
              )
              .orderBy(asc(ledgerParty.name)),
          ]);

        const setIds = setRows.map((s) => s.id);

        const [setArtistRows, setAttendanceRows, ticketCosts] =
          await Promise.all([
            setIds.length > 0
              ? queryDb
                  .select({
                    outingSetId: outingSetArtist.outingSetId,
                    position: outingSetArtist.position,
                    artistShortcode: artist.shortcode,
                    artistName: artist.name,
                  })
                  .from(outingSetArtist)
                  .innerJoin(
                    artist,
                    and(
                      eq(artist.id, outingSetArtist.artistId),
                      notDeleted(artist),
                    ),
                  )
                  .where(
                    and(
                      inArray(outingSetArtist.outingSetId, setIds),
                      notDeleted(outingSetArtist),
                    ),
                  )
                  .orderBy(asc(outingSetArtist.position))
              : Promise.resolve([]),
            setIds.length > 0
              ? queryDb
                  .select({
                    id: outingSetAttendance.id,
                    outingSetId: outingSetAttendance.outingSetId,
                    ledgerPartyShortcode: ledgerParty.shortcode,
                    ledgerPartyName: ledgerParty.name,
                    rating: outingSetAttendance.rating,
                    notes: outingSetAttendance.notes,
                  })
                  .from(outingSetAttendance)
                  .innerJoin(
                    ledgerParty,
                    and(
                      eq(ledgerParty.id, outingSetAttendance.ledgerPartyId),
                      notDeleted(ledgerParty),
                    ),
                  )
                  .where(
                    and(
                      inArray(outingSetAttendance.outingSetId, setIds),
                      notDeleted(outingSetAttendance),
                    ),
                  )
                  .orderBy(asc(ledgerParty.name))
              : Promise.resolve([]),
            loadOutingTicketCosts(db, outingIds),
          ]);

        const placeGraph = new Map(allPlaces.map((p) => [p.id, p]));
        const placeNameById = new Map<PlaceId, string>();
        const placeShortcodeById = new Map<PlaceId, PlaceShortcode>();
        const placeLocalityById = new Map<PlaceId, string | null>();
        for (const p of allPlaces) {
          placeNameById.set(p.id, p.name);
          placeShortcodeById.set(p.id, parseShortcodeFor("place", p.shortcode));
          const inherited = resolvePlaceInheritanceFromGraph(placeGraph, p.id);
          placeLocalityById.set(p.id, inherited.effectiveLocality);
        }

        const projectNameById = new Map<string, string>(
          projectRows.map((p) => [p.id, p.name]),
        );

        const artistsBySet = new Map<OutingSetId, OutingSetOut["artists"]>();
        for (const row of setArtistRows) {
          const list = artistsBySet.get(row.outingSetId) ?? [];
          list.push({
            artistId: parseShortcodeFor("artist", row.artistShortcode),
            artistName: row.artistName,
            position: row.position,
          });
          artistsBySet.set(row.outingSetId, list);
        }

        const attendancesBySet = new Map<
          OutingSetId,
          OutingSetOut["attendances"]
        >();
        for (const row of setAttendanceRows) {
          const list = attendancesBySet.get(row.outingSetId) ?? [];
          list.push({
            ledgerPartyId: parseShortcodeFor(
              "ledgerParty",
              row.ledgerPartyShortcode,
            ),
            ledgerPartyName: row.ledgerPartyName,
            rating: numericToNumber(row.rating),
            notes: row.notes,
          });
          attendancesBySet.set(row.outingSetId, list);
        }

        const setsByOuting = new Map<OutingId, OutingSetOut[]>();
        for (const s of setRows) {
          const list = setsByOuting.get(s.outingId) ?? [];
          list.push({
            id: s.id,
            date: s.date,
            sortOrder: s.sortOrder,
            setType: s.setType,
            stage: s.stage,
            placeOverrideId: s.placeOverrideId
              ? (placeShortcodeById.get(s.placeOverrideId) ?? null)
              : null,
            placeOverrideName: s.placeOverrideId
              ? (placeNameById.get(s.placeOverrideId) ?? null)
              : null,
            placeholderLabel: s.placeholderLabel,
            publicSlug: s.publicSlug,
            artists: artistsBySet.get(s.id) ?? [],
            attendances: attendancesBySet.get(s.id) ?? [],
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
          });
          setsByOuting.set(s.outingId, list);
        }

        const attendancesByOuting = new Map<OutingId, OutingAttendanceOut[]>();
        for (const att of attendanceRows) {
          const cost = ticketCosts.get(`${att.outingId}:${att.ledgerPartyId}`);
          const list = attendancesByOuting.get(att.outingId) ?? [];
          list.push({
            ledgerPartyId: parseShortcodeFor(
              "ledgerParty",
              att.ledgerPartyShortcode,
            ),
            ledgerPartyName: att.ledgerPartyName,
            tier: att.tier,
            rating: numericToNumber(att.rating),
            review: att.review,
            publishToSite: att.publishToSite,
            effectiveTicketPriceCents: cost?.effectiveTicketPriceCents ?? null,
            publicEffectiveTicketPriceCents:
              cost?.publicEffectiveTicketPriceCents ?? null,
          });
          attendancesByOuting.set(att.outingId, list);
        }

        return {
          placeNameById,
          placeLocalityById,
          projectNameById,
          setsByOuting,
          attendancesByOuting,
        };
      });

      return [
        details.fields(
          rawOutingOut.pick({
            placeName: true,
            placeLocality: true,
            projectName: true,
            sets: true,
            attendances: true,
          }),
          (
            row,
            {
              placeNameById,
              placeLocalityById,
              projectNameById,
              setsByOuting,
              attendancesByOuting,
            },
          ) => {
            const oid = parseEntityId("outing", row.id);
            const pid = row.placeId
              ? parseEntityId("place", row.placeId)
              : null;
            return {
              placeName: pid ? (placeNameById.get(pid) ?? null) : null,
              placeLocality: pid ? (placeLocalityById.get(pid) ?? null) : null,
              projectName: row.projectId
                ? (projectNameById.get(row.projectId) ?? null)
                : null,
              sets: setsByOuting.get(oid) ?? [],
              attendances: attendancesByOuting.get(oid) ?? [],
            };
          },
        ),
      ];
    },
  },
});

const outingCrud = createEntityCrud({
  table: outing,
  entity: "outing",
  scaffold: outingScaffold,
  output: rawOutingOut,
  toUpdate: (data: Record<string, unknown>) => buildPartialUpdateValues(data),
});

export const readOutingById = outingCrud.getByID;

/**
 * Called by `deleteByPolicy` before deleting Outing rows:
 * soft-deletes OutingSetArtist and OutingSetAttendance grandchildren and voids
 * any active RankingComparison rows referencing the outing's sets.
 */
export const removeOutingChildren = async (
  tx: DrizzleTransaction,
  ids: OutingId[],
): Promise<void> => {
  if (ids.length === 0) return;
  const now = new Date();
  const sets = await tx
    .select({ id: outingSet.id })
    .from(outingSet)
    .where(and(inArray(outingSet.outingId, ids), notDeleted(outingSet)));
  const setIds = sets.map((s) => s.id);
  if (setIds.length === 0) return;

  await tx
    .update(outingSetArtist)
    .set({ deletedAt: now, updatedAt: now })
    .where(
      and(
        inArray(outingSetArtist.outingSetId, setIds),
        notDeleted(outingSetArtist),
      ),
    );
  await tx
    .update(outingSetAttendance)
    .set({ deletedAt: now, updatedAt: now })
    .where(
      and(
        inArray(outingSetAttendance.outingSetId, setIds),
        notDeleted(outingSetAttendance),
      ),
    );
  await tx
    .update(rankingComparison)
    .set({ voidedAt: now, updatedAt: now })
    .where(
      and(
        isNull(rankingComparison.voidedAt),
        or(
          inArray(rankingComparison.outingSetAId, setIds),
          inArray(rankingComparison.outingSetBId, setIds),
        ),
      ),
    );
};

export const createOuting = defineMutationWriter({
  entity: "outing",
  read: async (
    receipt: MutationReceipt<"outing">,
    db: Database,
    _data: OutingCreateInput,
    _actor: ActorContext,
  ) => readMutationById(outingCrud.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    data: OutingCreateInput,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      if (data.endDate && data.endDate < data.startDate) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "End date cannot be before start date.",
        );
      }
      const placeId = data.placeId
        ? await resolveOrThrow(tx, "place", data.placeId)
        : null;
      const projectId = data.projectId
        ? await resolveOrThrow(tx, "project", data.projectId)
        : null;
      const row = await insertWithShortcode(tx, "outing", {
        name: data.name.trim(),
        kind: data.kind ?? "concert",
        startDate: data.startDate,
        endDate: data.endDate ?? null,
        placeId,
        projectId,
        publicSlug: normalizePublicSlug(data.publicSlug),
        notes: data.notes?.trim() || null,
      });
      const createdId = parseEntityId("outing", row.id);
      await logAuditEntry(tx, actor, {
        entityKind: "outing",
        entityId: createdId,
        action: "create",
      });
      return createdId;
    });
    return readOutput({ entityId: id });
  },
});

type OutingUpdateData = OutingUpdateInput["data"];

export const updateOuting = defineMutationWriter({
  entity: "outing",
  read: async (
    receipt: MutationReceipt<"outing">,
    db: Database,
    _id: OutingShortcode,
    _data: OutingUpdateData,
    _actor: ActorContext,
  ) => readMutationById(outingCrud.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    shortcode: OutingShortcode,
    data: OutingUpdateData,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      const resolvedId = await resolveOrThrow(tx, "outing", shortcode);
      const [existing] = await tx
        .select()
        .from(outing)
        .where(and(eq(outing.id, resolvedId), notDeleted(outing)))
        .limit(1)
        .for("update");
      if (!existing) {
        throw createAppError(
          "OUTING_NOT_FOUND",
          `Outing not found: ${shortcode}`,
        );
      }
      const nextStart = data.startDate ?? existing.startDate;
      const nextEnd =
        data.endDate !== undefined ? data.endDate : existing.endDate;
      if (nextEnd && nextEnd < nextStart) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "End date cannot be before start date.",
        );
      }
      const nextPublicSlug = resolveFrozenPublicSlug(
        existing.publicSlug,
        data.publicSlug,
        "Outing",
      );
      const patch: Partial<typeof outing.$inferInsert> = {};
      if (data.name !== undefined) patch.name = data.name.trim();
      if (data.kind !== undefined) patch.kind = data.kind;
      if (data.startDate !== undefined) patch.startDate = data.startDate;
      if (data.endDate !== undefined) patch.endDate = data.endDate;
      if (data.placeId !== undefined) {
        const nextPlaceId = data.placeId
          ? await resolveOrThrow(tx, "place", data.placeId)
          : null;
        patch.placeId = nextPlaceId;
        // Clear any child OutingSet.placeOverrideId that now matches the outing's new placeId.
        if (nextPlaceId !== null) {
          await tx
            .update(outingSet)
            .set({ placeOverrideId: null, updatedAt: new Date() })
            .where(
              and(
                eq(outingSet.outingId, resolvedId),
                eq(outingSet.placeOverrideId, nextPlaceId),
                notDeleted(outingSet),
              ),
            );
        }
      }
      if (data.projectId !== undefined) {
        patch.projectId = data.projectId
          ? await resolveOrThrow(tx, "project", data.projectId)
          : null;
      }
      if (nextPublicSlug !== existing.publicSlug) {
        patch.publicSlug = nextPublicSlug;
      }
      if (data.notes !== undefined) patch.notes = data.notes?.trim() || null;

      if (Object.keys(patch).length > 0) {
        await tx
          .update(outing)
          .set({ ...patch, updatedAt: new Date() })
          .where(eq(outing.id, resolvedId));
        const changes = computeChanges(existing, { ...existing, ...patch }, [
          "name",
          "kind",
          "startDate",
          "endDate",
          "placeId",
          "projectId",
          "publicSlug",
          "notes",
        ]);
        if (changes && Object.keys(changes).length > 0) {
          await logAuditEntry(tx, actor, {
            entityKind: "outing",
            entityId: resolvedId,
            action: "update",
            changes,
          });
        }
        await recordChange(tx, { kind: "source", categories: ["outing"] });
      }
      return resolvedId;
    });
    return readOutput({ entityId: id });
  },
});

export const outingRepository = defineRepository("outing", {
  schemas: outingSchemaBindings,
  scaffold: outingScaffold,
  create: asActor(createOuting.read),
  update: asActor(updateOuting.read),
});

// ── Owned-child & relationship mutations ──────────────────────────────────

export async function upsertOutingSet(
  db: Database,
  input: { outingId: OutingShortcode; set: OutingSetInput },
  actor: ActorContext,
): Promise<{
  setId: string;
  outing: Awaited<ReturnType<typeof readOutingById>>;
}> {
  const { outingUuid, setUuid } = await withTransaction(db, async (tx) => {
    const resolvedOutingId = await resolveOrThrow(tx, "outing", input.outingId);
    const [parentOuting] = await tx
      .select({ id: outing.id, placeId: outing.placeId })
      .from(outing)
      .where(and(eq(outing.id, resolvedOutingId), notDeleted(outing)))
      .limit(1);
    if (!parentOuting) {
      throw createAppError(
        "OUTING_NOT_FOUND",
        `Outing not found: ${input.outingId}`,
      );
    }

    const placeOverrideId = input.set.placeOverrideId
      ? await resolveOrThrow(tx, "place", input.set.placeOverrideId)
      : null;
    if (
      placeOverrideId !== null &&
      parentOuting.placeId !== null &&
      placeOverrideId === parentOuting.placeId
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Set place override cannot equal the parent outing's place.",
      );
    }

    const artistShortcodes = input.set.artists.map((a) => a.artistId);
    const uniqueArtistCodes = uniq(artistShortcodes);
    if (uniqueArtistCodes.length !== artistShortcodes.length) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "An artist cannot be credited twice on the same set.",
      );
    }
    const resolvedArtists =
      uniqueArtistCodes.length > 0
        ? await resolveAllOrThrow(tx, "artist", uniqueArtistCodes)
        : [];
    const artistIdByCode = new Map<ArtistShortcode, ArtistId>(
      uniqueArtistCodes.map((code, idx) => [code, resolvedArtists[idx]!]),
    );

    const now = new Date();
    let targetSetId: OutingSetId;

    if (input.set.id) {
      const existingId = input.set.id as OutingSetId;
      const [existing] = await tx
        .select({
          id: outingSet.id,
          publicSlug: outingSet.publicSlug,
        })
        .from(outingSet)
        .where(
          and(
            eq(outingSet.id, existingId),
            eq(outingSet.outingId, resolvedOutingId),
            notDeleted(outingSet),
          ),
        )
        .limit(1)
        .for("update");
      if (!existing) {
        throw createAppError("OUTING_NOT_FOUND", "Outing set not found.");
      }
      const nextPublicSlug = resolveFrozenPublicSlug(
        existing.publicSlug,
        input.set.publicSlug,
        "Outing set",
      );
      await tx
        .update(outingSet)
        .set({
          date: input.set.date,
          sortOrder: input.set.sortOrder,
          setType: input.set.setType,
          stage: input.set.stage ?? null,
          placeOverrideId,
          placeholderLabel: input.set.placeholderLabel ?? null,
          publicSlug: nextPublicSlug,
          updatedAt: now,
        })
        .where(eq(outingSet.id, existingId));
      targetSetId = existingId;
      // Soft-delete existing artist credits and re-insert ordered set.
      await tx
        .update(outingSetArtist)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(outingSetArtist.outingSetId, existingId),
            notDeleted(outingSetArtist),
          ),
        );
    } else {
      const [inserted] = await tx
        .insert(outingSet)
        .values({
          outingId: resolvedOutingId,
          date: input.set.date,
          sortOrder: input.set.sortOrder,
          setType: input.set.setType,
          stage: input.set.stage ?? null,
          placeOverrideId,
          placeholderLabel: input.set.placeholderLabel ?? null,
          publicSlug: normalizePublicSlug(input.set.publicSlug),
        })
        .returning({ id: outingSet.id });
      if (!inserted) {
        throw new Error("Failed to insert OutingSet");
      }
      targetSetId = inserted.id;
    }

    if (input.set.artists.length > 0) {
      await tx.insert(outingSetArtist).values(
        input.set.artists.map((entry, idx) => ({
          outingSetId: targetSetId,
          artistId: artistIdByCode.get(entry.artistId)!,
          position: entry.position ?? idx,
        })),
      );
    }

    await logAuditEntry(tx, actor, {
      entityKind: "outing",
      entityId: resolvedOutingId,
      action: "update",
      changes: {
        sets: { from: null, to: targetSetId },
      },
    });
    await recordChange(tx, {
      kind: "source",
      categories: ["outing", "artist"],
    });
    return { outingUuid: resolvedOutingId, setUuid: targetSetId };
  });

  const updated = await readOutingById(db, outingUuid);
  return { setId: setUuid, outing: updated };
}

export async function deleteOutingSet(
  db: Database,
  input: { outingId: OutingShortcode; setId: string },
  actor: ActorContext,
): Promise<{ outing: Awaited<ReturnType<typeof readOutingById>> }> {
  const outingUuid = await withTransaction(db, async (tx) => {
    const resolvedOutingId = await resolveOrThrow(tx, "outing", input.outingId);
    const setId = input.setId as OutingSetId;
    const [existing] = await tx
      .select({ id: outingSet.id })
      .from(outingSet)
      .where(
        and(
          eq(outingSet.id, setId),
          eq(outingSet.outingId, resolvedOutingId),
          notDeleted(outingSet),
        ),
      )
      .limit(1);
    if (!existing) {
      throw createAppError("OUTING_NOT_FOUND", "Outing set not found.");
    }
    const now = new Date();
    await tx
      .update(outingSetArtist)
      .set({ deletedAt: now, updatedAt: now })
      .where(
        and(
          eq(outingSetArtist.outingSetId, setId),
          notDeleted(outingSetArtist),
        ),
      );
    await tx
      .update(outingSetAttendance)
      .set({ deletedAt: now, updatedAt: now })
      .where(
        and(
          eq(outingSetAttendance.outingSetId, setId),
          notDeleted(outingSetAttendance),
        ),
      );
    await tx
      .update(rankingComparison)
      .set({ voidedAt: now, updatedAt: now })
      .where(
        and(
          isNull(rankingComparison.voidedAt),
          or(
            eq(rankingComparison.outingSetAId, setId),
            eq(rankingComparison.outingSetBId, setId),
          ),
        ),
      );
    await tx
      .update(outingSet)
      .set({ deletedAt: now, updatedAt: now })
      .where(eq(outingSet.id, setId));

    await logAuditEntry(tx, actor, {
      entityKind: "outing",
      entityId: resolvedOutingId,
      action: "update",
      changes: { deletedSetId: { from: setId, to: null } },
    });
    await recordChange(tx, {
      kind: "source",
      categories: ["outing", "artist"],
    });
    return resolvedOutingId;
  });

  return { outing: await readOutingById(db, outingUuid) };
}

export async function upsertOutingAttendance(
  db: Database,
  input: { outingId: OutingShortcode; attendance: OutingAttendanceInput },
  actor: ActorContext,
): Promise<{ outing: Awaited<ReturnType<typeof readOutingById>> }> {
  const outingUuid = await withTransaction(db, async (tx) => {
    const resolvedOutingId = await resolveOrThrow(tx, "outing", input.outingId);
    const partyId = await resolveAttendancePartyId(
      tx,
      input.attendance.ledgerPartyId,
      "Outing attendance",
    );

    const now = new Date();
    // Drizzle omits undefined fields on update and uses column defaults on insert.
    const values = {
      tier: input.attendance.tier,
      rating: numberToNumericString(input.attendance.rating),
      review: input.attendance.review,
      publishToSite: input.attendance.publishToSite,
      updatedAt: now,
    };
    await tx
      .insert(outingAttendance)
      .values({ outingId: resolvedOutingId, ledgerPartyId: partyId, ...values })
      .onConflictDoUpdate({
        target: [outingAttendance.outingId, outingAttendance.ledgerPartyId],
        targetWhere: sql`${outingAttendance.deletedAt} IS NULL`,
        set: values,
      });

    await logAuditEntry(tx, actor, {
      entityKind: "outing",
      entityId: resolvedOutingId,
      action: "update",
      changes: {
        attendanceParty: { from: null, to: input.attendance.ledgerPartyId },
      },
    });
    await recordChange(tx, { kind: "source", categories: ["outing"] });
    return resolvedOutingId;
  });

  return { outing: await readOutingById(db, outingUuid) };
}

export async function deleteOutingAttendance(
  db: Database,
  input: { outingId: OutingShortcode; ledgerPartyId: LedgerPartyShortcode },
  actor: ActorContext,
): Promise<{ outing: Awaited<ReturnType<typeof readOutingById>> }> {
  const outingUuid = await withTransaction(db, async (tx) => {
    const resolvedOutingId = await resolveOrThrow(tx, "outing", input.outingId);
    const partyId = await resolveOrThrow(
      tx,
      "ledgerParty",
      input.ledgerPartyId,
    );
    const now = new Date();
    await tx
      .update(outingAttendance)
      .set({ deletedAt: now, updatedAt: now })
      .where(
        and(
          eq(outingAttendance.outingId, resolvedOutingId),
          eq(outingAttendance.ledgerPartyId, partyId),
          notDeleted(outingAttendance),
        ),
      );
    await logAuditEntry(tx, actor, {
      entityKind: "outing",
      entityId: resolvedOutingId,
      action: "update",
      changes: {
        removedAttendanceParty: { from: input.ledgerPartyId, to: null },
      },
    });
    await recordChange(tx, { kind: "source", categories: ["outing"] });
    return resolvedOutingId;
  });
  return { outing: await readOutingById(db, outingUuid) };
}

export async function upsertOutingSetAttendance(
  db: Database,
  input: { outingId: OutingShortcode; setAttendance: OutingSetAttendanceInput },
  actor: ActorContext,
): Promise<{ outing: Awaited<ReturnType<typeof readOutingById>> }> {
  const outingUuid = await withTransaction(db, async (tx) => {
    const resolvedOutingId = await resolveOrThrow(tx, "outing", input.outingId);
    const setId = input.setAttendance.outingSetId as OutingSetId;
    const partyId = await resolveAttendancePartyId(
      tx,
      input.setAttendance.ledgerPartyId,
      "Set attendance",
    );
    const [setRow] = await tx
      .select({ id: outingSet.id })
      .from(outingSet)
      .where(
        and(
          eq(outingSet.id, setId),
          eq(outingSet.outingId, resolvedOutingId),
          notDeleted(outingSet),
        ),
      )
      .limit(1);
    if (!setRow) {
      throw createAppError("OUTING_NOT_FOUND", "Outing set not found.");
    }

    const now = new Date();
    // Drizzle omits undefined fields on update and uses column defaults on insert.
    const values = {
      rating: numberToNumericString(input.setAttendance.rating),
      notes: input.setAttendance.notes,
      updatedAt: now,
    };
    await tx
      .insert(outingSetAttendance)
      .values({ outingSetId: setId, ledgerPartyId: partyId, ...values })
      .onConflictDoUpdate({
        target: [
          outingSetAttendance.outingSetId,
          outingSetAttendance.ledgerPartyId,
        ],
        targetWhere: sql`${outingSetAttendance.deletedAt} IS NULL`,
        set: values,
      });

    await logAuditEntry(tx, actor, {
      entityKind: "outing",
      entityId: resolvedOutingId,
      action: "update",
      changes: {
        setAttendance: {
          from: null,
          to: `${setId}:${input.setAttendance.ledgerPartyId}`,
        },
      },
    });
    await recordChange(tx, { kind: "source", categories: ["outing"] });
    return resolvedOutingId;
  });
  return { outing: await readOutingById(db, outingUuid) };
}

export async function setOutingExpenses(
  db: Database,
  input: {
    outingId: OutingShortcode;
    assignExpenseIds: readonly ExpenseShortcode[];
    unassignExpenseIds: readonly ExpenseShortcode[];
  },
  actor: ActorContext,
): Promise<{ updatedCount: number }> {
  return withTransaction(db, async (tx) => {
    const resolvedOutingId = await resolveOrThrow(tx, "outing", input.outingId);
    const assignIds =
      input.assignExpenseIds.length > 0
        ? await resolveAllOrThrow(tx, "expense", uniq(input.assignExpenseIds))
        : [];
    const unassignIds =
      input.unassignExpenseIds.length > 0
        ? await resolveAllOrThrow(tx, "expense", uniq(input.unassignExpenseIds))
        : [];
    const now = new Date();
    let updatedCount = 0;
    const touchedIds = uniq([...assignIds, ...unassignIds]);
    const before = touchedIds.length
      ? await tx
          .select({ id: expense.id, outingId: expense.outingId })
          .from(expense)
          .where(and(inArray(expense.id, touchedIds), notDeleted(expense)))
          .for("update")
      : [];

    if (assignIds.length > 0) {
      const updated = await tx
        .update(expense)
        .set({ outingId: resolvedOutingId, updatedAt: now })
        .where(and(inArray(expense.id, assignIds), notDeleted(expense)))
        .returning({ id: expense.id });
      updatedCount += updated.length;
    }
    if (unassignIds.length > 0) {
      const updated = await tx
        .update(expense)
        .set({ outingId: null, updatedAt: now })
        .where(
          and(
            inArray(expense.id, unassignIds),
            eq(expense.outingId, resolvedOutingId),
            notDeleted(expense),
          ),
        )
        .returning({ id: expense.id });
      updatedCount += updated.length;
    }

    if (updatedCount > 0) {
      await logAuditEntry(tx, actor, {
        entityKind: "outing",
        entityId: resolvedOutingId,
        action: "update",
        changes: {
          linkedExpenses: {
            from: unassignIds.length,
            to: assignIds.length,
          },
        },
      });
      const assigned = new Set(assignIds);
      const unassigned = new Set(unassignIds);
      await logAuditEntries(
        tx,
        actor,
        before.flatMap(({ id, outingId: from }) => {
          // Unassigning runs last, so it wins for an Expense named in both.
          const afterAssign = assigned.has(id) ? resolvedOutingId : from;
          const to =
            unassigned.has(id) && afterAssign === resolvedOutingId
              ? null
              : afterAssign;
          return from === to
            ? []
            : [
                {
                  entityKind: "expense" as const,
                  entityId: id,
                  action: "update" as const,
                  changes: { outingId: { from, to } },
                },
              ];
        }),
      );
      await recordChange(tx, {
        kind: "source",
        categories: ["outing", "expense"],
      });
    }
    return { updatedCount };
  });
}

const productArtistAuditChangeSchema = z.object({
  from: z.array(artistShortcode),
  to: z.array(artistShortcode),
});

async function loadLiveProductArtistCodes(
  tx: DrizzleTransaction,
  productId: string,
): Promise<ArtistShortcode[]> {
  const rows = await tx
    .select({ shortcode: artist.shortcode })
    .from(entityLink)
    .innerJoin(
      artist,
      and(eq(artist.id, entityLink.toEntityId), notDeleted(artist)),
    )
    .where(
      and(liveLinks("productArtist"), eq(entityLink.fromEntityId, productId)),
    )
    .orderBy(asc(artist.name), asc(artist.shortcode));
  return rows.map((row) => parseShortcodeFor("artist", row.shortcode));
}

function productArtistsUndoStale(message?: string): never {
  throw createAppError(
    "RECORD_WORK_STALE",
    message ??
      "Product artist links changed after that receipt; refresh before retrying.",
  );
}

export async function setProductArtists(
  db: Database,
  input: {
    productId: ProductShortcode;
    artistIds: readonly ArtistShortcode[];
    undoEntryKey?: string;
  },
  actor: ActorContext,
): Promise<{ artistIds: ArtistShortcode[]; auditEntryKey: string | null }> {
  return withTransaction(db, async (tx) => {
    const resolvedProductId = await resolveOrThrow(
      tx,
      "product",
      input.productId,
    );
    const [liveProduct] = await tx
      .select({ id: product.id })
      .from(product)
      .where(and(eq(product.id, resolvedProductId), notDeleted(product)))
      .for("update");
    if (!liveProduct) {
      throw createAppError(
        "PRODUCT_NOT_FOUND",
        `Product ${input.productId} not found.`,
      );
    }

    const beforeCodes = await loadLiveProductArtistCodes(tx, resolvedProductId);
    let targetCodes = uniq(input.artistIds);
    let effectiveActor = actor;

    if (input.undoEntryKey) {
      let auditId: string;
      try {
        auditId = z.uuid().parse(decodeAuditCursor(input.undoEntryKey).id);
      } catch {
        // SILENT: malformed audit keys get the same stale refusal as missing entries.
        productArtistsUndoStale();
      }
      const [entry] = await tx
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityKind, "product"),
            eq(auditLog.entityId, resolvedProductId),
            eq(auditLog.id, auditId),
          ),
        );
      if (!entry || encodeAuditCursor(entry) !== input.undoEntryKey) {
        productArtistsUndoStale();
      }
      const parsedChange = productArtistAuditChangeSchema.safeParse(
        entry.changes?.artistIds,
      );
      if (!parsedChange.success) {
        productArtistsUndoStale();
      }
      const { from, to } = parsedChange.data;
      if (diffUnorderedIdSet(beforeCodes, to) !== undefined) {
        productArtistsUndoStale(
          "Cannot undo artist links because a newer edit already changed them.",
        );
      }
      if (diffUnorderedIdSet(targetCodes, from) !== undefined) {
        productArtistsUndoStale(
          "Undo target artistIds do not match the audit receipt's prior state.",
        );
      }
      targetCodes = uniq(from);
      effectiveActor = { ...actor, writeSource: "repair_undo" };
    }

    const diff = diffUnorderedIdSet(beforeCodes, targetCodes);
    if (!diff) {
      return { artistIds: beforeCodes, auditEntryKey: null };
    }

    const resolvedArtistIds =
      targetCodes.length > 0
        ? await resolveAllOrThrow(tx, "artist", targetCodes)
        : [];
    await replaceLinkSet(
      tx,
      "productArtist",
      resolvedProductId,
      resolvedArtistIds,
    );
    const afterCodes = await loadLiveProductArtistCodes(tx, resolvedProductId);
    const auditEntryKey = await logAuditEntry(tx, effectiveActor, {
      entityKind: "product",
      entityId: resolvedProductId,
      action: "update",
      changes: {
        artistIds: {
          from: beforeCodes,
          to: afterCodes,
        },
      },
    });
    return { artistIds: afterCodes, auditEntryKey };
  });
}

/**
 * Detail roll-up for a Place: supports both direct view and ancestor subtree roll-up,
 * deduplicated by outing ID so multi-venue outings never double-count.
 */
export async function getPlaceOutings(
  db: Database,
  input: { placeId: PlaceShortcode; includeDescendants: boolean },
) {
  const queryDb = repositoryQueries(db);
  const rootPlaceId = await resolveOrThrow(db, "place", input.placeId);
  const placeIds = input.includeDescendants
    ? await loadPlaceSubtreeIds(db, rootPlaceId)
    : [rootPlaceId];

  const [directOutings, overrideSetRows, childPlaceRows] = await Promise.all([
    queryDb
      .select({
        id: outing.id,
        shortcode: outing.shortcode,
        name: outing.name,
        kind: outing.kind,
        startDate: outing.startDate,
        endDate: outing.endDate,
        placeId: outing.placeId,
      })
      .from(outing)
      .where(and(inArray(outing.placeId, placeIds), notDeleted(outing)))
      .orderBy(desc(outing.startDate), asc(outing.name)),
    queryDb
      .select({
        outingId: outingSet.outingId,
        setId: outingSet.id,
        placeOverrideId: outingSet.placeOverrideId,
      })
      .from(outingSet)
      .where(
        and(
          inArray(outingSet.placeOverrideId, placeIds),
          notDeleted(outingSet),
        ),
      ),
    queryDb
      .select({
        id: place.id,
        shortcode: place.shortcode,
        name: place.name,
        kind: place.kind,
        city: place.city,
        region: place.region,
        country: place.country,
      })
      .from(place)
      .where(and(eq(place.parentPlaceId, rootPlaceId), notDeleted(place)))
      .orderBy(asc(place.name)),
  ]);

  const directIds = new Set(directOutings.map((o) => o.id));
  const extraOutingIds = uniq(
    overrideSetRows.map((s) => s.outingId).filter((id) => !directIds.has(id)),
  );
  const extraOutings =
    extraOutingIds.length > 0
      ? await queryDb
          .select({
            id: outing.id,
            shortcode: outing.shortcode,
            name: outing.name,
            kind: outing.kind,
            startDate: outing.startDate,
            endDate: outing.endDate,
            placeId: outing.placeId,
          })
          .from(outing)
          .where(and(inArray(outing.id, extraOutingIds), notDeleted(outing)))
      : [];

  const allOutings = [...directOutings, ...extraOutings].sort(
    (a, b) =>
      b.startDate.localeCompare(a.startDate) || a.name.localeCompare(b.name),
  );

  const placeRows = await queryDb
    .select({ id: place.id, name: place.name, shortcode: place.shortcode })
    .from(place)
    .where(and(inArray(place.id, placeIds), notDeleted(place)));
  const placeById = new Map(placeRows.map((p) => [p.id, p]));

  return {
    placeId: input.placeId,
    includeDescendants: input.includeDescendants,
    childPlaces: childPlaceRows.map((c) => ({
      id: parseShortcodeFor("place", c.shortcode),
      name: c.name,
      kind: c.kind,
      locality: formatPlaceLocality(c),
    })),
    outings: allOutings.map((o) => {
      const p = o.placeId ? placeById.get(o.placeId) : null;
      return {
        id: parseShortcodeFor("outing", o.shortcode),
        name: o.name,
        kind: o.kind,
        startDate: o.startDate,
        endDate: o.endDate,
        placeName: p?.name ?? null,
      };
    }),
  };
}

/**
 * Detail roll-up for an Artist: direct sets + optional member/group credit roll-up
 * (deduplicated by OutingSet ID).
 */
export async function getArtistActivity(
  db: Database,
  input: { artistId: ArtistShortcode },
) {
  const queryDb = repositoryQueries(db);
  const targetId = await resolveOrThrow(db, "artist", input.artistId);
  // Walk artistMember edges downward (group -> members) and upward (member -> groups) for credit summary.
  const memberEdges = await queryDb
    .select({ from: entityLink.fromEntityId, to: entityLink.toEntityId })
    .from(entityLink)
    .where(liveLinks("artistMember"));

  const childrenByGroup = new Map<string, string[]>();
  const parentsByMember = new Map<string, string[]>();
  for (const edge of memberEdges) {
    childrenByGroup.set(edge.from, [
      ...(childrenByGroup.get(edge.from) ?? []),
      edge.to,
    ]);
    parentsByMember.set(edge.to, [
      ...(parentsByMember.get(edge.to) ?? []),
      edge.from,
    ]);
  }

  // Ancestor groups (if you saw a group, its members get group-credit visibility) and direct artist itself.
  const creditArtistIds = new Set<string>([targetId]);
  const stack = [targetId as string];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const parent of parentsByMember.get(cur) ?? []) {
      if (!creditArtistIds.has(parent)) {
        creditArtistIds.add(parent);
        stack.push(parent);
      }
    }
  }

  const rows = await queryDb
    .select({
      setId: outingSet.id,
      setDate: outingSet.date,
      setType: outingSet.setType,
      stage: outingSet.stage,
      artistId: outingSetArtist.artistId,
      outingShortcode: outing.shortcode,
      outingName: outing.name,
      outingKind: outing.kind,
      placeName: place.name,
    })
    .from(outingSetArtist)
    .innerJoin(
      outingSet,
      and(eq(outingSet.id, outingSetArtist.outingSetId), notDeleted(outingSet)),
    )
    .innerJoin(
      outing,
      and(eq(outing.id, outingSet.outingId), notDeleted(outing)),
    )
    .leftJoin(place, and(eq(place.id, outing.placeId), notDeleted(place)))
    .where(
      and(
        inArray(outingSetArtist.artistId, [...creditArtistIds] as ArtistId[]),
        notDeleted(outingSetArtist),
      ),
    )
    .orderBy(desc(outingSet.date), asc(outing.name));

  // Deduplicate by setId, preferring direct credit flag when both match.
  const bySet = new Map<
    string,
    {
      setId: string;
      date: string;
      setType: string;
      stage: string | null;
      outingId: OutingShortcode;
      outingName: string;
      outingKind: string;
      placeName: string | null;
      direct: boolean;
    }
  >();
  for (const row of rows) {
    const existing = bySet.get(row.setId);
    const isDirect = row.artistId === targetId;
    if (!existing) {
      bySet.set(row.setId, {
        setId: row.setId,
        date: row.setDate,
        setType: row.setType,
        stage: row.stage,
        outingId: parseShortcodeFor("outing", row.outingShortcode),
        outingName: row.outingName,
        outingKind: row.outingKind,
        placeName: row.placeName,
        direct: isDirect,
      });
    } else if (isDirect) {
      existing.direct = true;
    }
  }

  const sets = [...bySet.values()];
  return {
    artistId: input.artistId,
    directSetCount: sets.filter((s) => s.direct).length,
    totalCreditedSetCount: sets.length,
    sets,
  };
}

/**
 * Detail financial summary for an Outing: linked expenses (tickets + merch) and
 * merch products derived from `Expense(productId, outingId)`.
 */
export async function getOutingExpenses(
  db: Database,
  input: { outingId: OutingShortcode },
) {
  const oid = await resolveOrThrow(db, "outing", input.outingId);
  const rows = await repositoryQueries(db)
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      name: expense.name,
      date: expense.date,
      costMinor: expense.cost,
      lineKind: expense.lineKind,
      purchaseShortcode: purchase.shortcode,
      productShortcode: product.shortcode,
      productName: product.name,
    })
    .from(expense)
    .leftJoin(
      purchase,
      and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
    )
    .leftJoin(
      product,
      and(eq(product.id, expense.productId), notDeleted(product)),
    )
    .where(and(eq(expense.outingId, oid), notDeleted(expense)))
    .orderBy(desc(expense.date), asc(expense.name));

  const merchByProduct = new Map<
    string,
    { productId: ProductShortcode; productName: string; totalCents: number }
  >();
  for (const r of rows) {
    if (!r.productShortcode || !r.productName) continue;
    const code = parseShortcodeFor("product", r.productShortcode);
    const prev = merchByProduct.get(code);
    const cents = r.costMinor !== null ? Number(r.costMinor) : 0;
    if (prev) {
      prev.totalCents += cents;
    } else {
      merchByProduct.set(code, {
        productId: code,
        productName: r.productName,
        totalCents: cents,
      });
    }
  }

  return {
    outingId: input.outingId,
    expenses: rows.map((r) => ({
      id: parseShortcodeFor("expense", r.shortcode),
      name: r.name,
      date: r.date,
      costCents: r.costMinor !== null ? Number(r.costMinor) : null,
      lineKind: r.lineKind,
      purchaseId: r.purchaseShortcode
        ? parseShortcodeFor("purchase", r.purchaseShortcode)
        : null,
      productId: r.productShortcode
        ? parseShortcodeFor("product", r.productShortcode)
        : null,
      productName: r.productName,
    })),
    merchProducts: [...merchByProduct.values()],
  };
}
