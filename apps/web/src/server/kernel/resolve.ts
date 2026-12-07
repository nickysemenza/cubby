/**
 * Public code resolution (ADR 0029 section 9). An absorbed record's id and
 * shortcode keep resolving to its survivor on reads; writes addressed to it
 * are refused and name the survivor. Web, native and MCP resolve here.
 */
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
} from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db/database";
import {
  resolveEntityIdentity,
  resolveEntityIdentityById,
} from "~/server/entity-kernel/repo/entity-identity";
import { createAppError } from "~/server/errors/app-error";

export type ResolvedRecord = {
  entity: string;
  id: string;
  shortcode: string;
  /** The code the caller named, when it was absorbed into this survivor. */
  absorbed: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * A public code or id for reading: an absorbed record resolves to its
 * survivor. A deleted or unknown record is null.
 */
export async function resolveForRead(
  db: Database,
  codeOrId: string,
): Promise<ResolvedRecord | null> {
  const resolved = UUID.test(codeOrId)
    ? await resolveEntityIdentityById(db, codeOrId)
    : await resolveEntityIdentity(db, codeOrId);
  switch (resolved.state) {
    case "live":
      return {
        entity: resolved.kind,
        id: resolved.id,
        shortcode: resolved.shortcode,
        absorbed: null,
      };
    case "redirected":
      return resolved.canonicalDeletedAt === null
        ? {
            entity: resolved.kind,
            id: resolved.canonicalId,
            shortcode: resolved.canonicalShortcode,
            absorbed: resolved.requested,
          }
        : null;
    default:
      return null;
  }
}

/** A public code or id for writing: an absorbed record is refused, naming its survivor. */
export async function resolveForWrite(
  db: Database,
  entity: ShortcodeEntity,
  codeOrId: string,
): Promise<ResolvedRecord> {
  const resolved = await resolveForRead(db, codeOrId);
  if (!resolved || resolved.entity !== entity)
    throw createAppError(
      ENTITY_NOT_FOUND_REASON[entity],
      `${ENTITY_LABEL[entity]} not found: ${codeOrId}`,
    );
  if (resolved.absorbed)
    throw createAppError(
      "RECORD_ABSORBED",
      `${resolved.absorbed} was merged into ${resolved.shortcode}; write to ${resolved.shortcode} instead.`,
    );
  return resolved;
}
