/**
 * The saved facts an itemization review reads: the declared basis as the
 * record's form shows it. The question, its hash and its staleness check all
 * read this one value, and none of it holds the current answer.
 */
import { entityRefKey } from "@cubby/schemas/entity";
import { entityFieldByKey } from "@cubby/schemas/entity-fields";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { basisValueOf } from "@cubby/schemas/field-suggestion";
import { parseEntityId, parseEntityRef } from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";

import { resolveDraftEvidenceFields } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { normalizeBasisValue } from "~/server/ai/policy/field-basis-text";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { financialTransactionAllocation } from "~/server/db/schema";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { lookupEntityLabels } from "~/server/generic/shortcode/repo/shortcode-resolver";
import type { ShortcodeTable } from "~/server/generic/shortcode/repo/shortcode-tables";

import {
  ITEMIZATION_FIELD,
  type FieldsRow,
  type ItemizationReviewEntity,
} from "./plan";

export type ItemizationEvidence = {
  publicId: string;
  /** What the model reads: text as clipped for the prompt, references by name. */
  subject: Record<string, string | null>;
  /** The same facts as `suggestFields` takes them, references by shortcode. */
  basis: Record<string, string | null>;
  /** Display names of the references in `basis`, by shortcode. */
  labels: Record<string, string>;
  /** A reviewed reimbursement decides the field, so there is nothing to ask. */
  settled: boolean;
};

/** The live records a basis reference names, by shortcode. */
async function liveReferences(
  db: Database,
  entity: ShortcodeEntity,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const table: ShortcodeTable = SHORTCODE_TABLE[entity];
  const rows = await repositoryQueries(db)
    .select({ id: table.id, shortcode: table.shortcode })
    .from(table)
    .where(and(inArray(table.id, [...ids]), notDeleted(table)))
    .orderBy(table.shortcode);
  const refs = rows.map((row) => parseEntityRef(entity, String(row.id)));
  const labels = await lookupEntityLabels(db, refs);
  return rows.map((row) => ({
    code: String(row.shortcode),
    label: labels.get(entityRefKey(entity, String(row.id))) ?? null,
  }));
}

/** `FinancialTransaction.purchaseId` has no column: allocations hold the link. */
async function linkedPurchaseIds(db: Database, transactionId: string) {
  const link = financialTransactionAllocation;
  const rows = await repositoryQueries(db)
    .selectDistinct({ id: link.purchaseId })
    .from(link)
    .where(
      and(
        eq(
          link.transactionId,
          parseEntityId("financialTransaction", transactionId),
        ),
        notDeleted(link),
      ),
    );
  return rows.map((row) => row.id);
}

/** One live record's itemization evidence, or null when the record is gone. */
export async function loadItemizationEvidence(
  db: Database,
  entity: ItemizationReviewEntity,
  recordId: string,
): Promise<ItemizationEvidence | null> {
  const table: ShortcodeTable = SHORTCODE_TABLE[entity];
  const [row]: FieldsRow[] = await repositoryQueries(db)
    .select()
    .from(table)
    .where(and(eq(table.id, recordId), notDeleted(table)));
  if (!row) return null;
  const publicId = String(row.shortcode);
  const evidence: ItemizationEvidence = {
    publicId,
    subject: {},
    basis: {},
    labels: {},
    settled: false,
  };
  const keys =
    entityFieldByKey(entity, ITEMIZATION_FIELD)?.control?.suggest?.basis ?? [];
  for (const key of keys) {
    const reference = entityFieldByKey(entity, key)?.reference?.entity;
    if (!reference) {
      const text = normalizeBasisValue(basisValueOf(row[key]));
      evidence.basis[key] = text;
      evidence.subject[key] = text;
      continue;
    }
    const stored = row[key];
    const linked = await liveReferences(
      db,
      // SAFETY: a declared basis reference names a shortcode entity.
      reference as ShortcodeEntity,
      key === "purchaseId"
        ? await linkedPurchaseIds(db, recordId)
        : typeof stored === "string"
          ? [stored]
          : [],
    );
    const label =
      linked.flatMap((ref) => (ref.label ? [ref.label] : [])).join("; ") ||
      null;
    const code = linked[0]?.code ?? null;
    evidence.basis[key] = code;
    evidence.subject[key] = label;
    if (code && label) evidence.labels[code] = label;
    // A split charge has no single Purchase. Name every order it settles, and
    // mark the link unedited so the resolver keeps reading the allocations.
    if (linked.length > 1) evidence.basis.__draftFields = "[]";
  }
  if (entity === "financialTransaction") {
    const resolved = await resolveDraftEvidenceFields(db, {
      entity,
      entityId: publicId,
      basis: {},
    });
    evidence.settled = resolved[ITEMIZATION_FIELD]?.mode === "allocated";
  }
  return evidence;
}
