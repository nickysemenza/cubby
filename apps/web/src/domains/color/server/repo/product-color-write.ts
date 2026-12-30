/**
 * Cubby's own writes to a product's color columns. A person's edits go through
 * the ordinary product update; these refuse whatever a person holds.
 */
import type { ActorContext } from "@cubby/schemas/context";
import type { ProductId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";

import { resolveNamedColor } from "~/domains/color/server/policy/resolve-color";
import { assignmentsInForce } from "~/server/ai/fields/repo/field-decisions";
import {
  FIELDS_SCOPE,
  recordScopeKey,
  type FieldAuditProvenance,
} from "~/server/ai/fields/repo/provenance-keys";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withEntityWrite } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { auditLog, product } from "~/server/db/schema";

import { loadColorBook } from "./color";
import { hasOwnColor } from "./color-inputs";

const PROVENANCE_VERSION = 1;

type ColorPatch = Partial<
  Pick<
    typeof product.$inferInsert,
    "color" | "colorFamily" | "secondaryColorFamily" | "colorSwatchHex"
  >
>;

async function writeAudited(
  tx: Database,
  actor: ActorContext,
  before: typeof product.$inferSelect,
  patch: ColorPatch,
  provenance: Pick<FieldAuditProvenance, "inputs" | "rule">,
) {
  const fields = Object.keys(patch) as (keyof ColorPatch)[];
  const q = repositoryQueries(tx);
  await q.update(product).set(patch).where(eq(product.id, before.id));
  await q.insert(auditLog).values({
    entityKind: "product",
    entityId: before.id,
    action: "update",
    changes: Object.fromEntries(
      fields.map((field) => [
        field,
        { from: before[field], to: patch[field] ?? null },
      ]),
    ),
    userId: actor.userId,
    channel: actor.channel,
    oauthClientId: actor.oauthClientId,
    deviceId: actor.deviceId,
    runId: actor.runId,
    provenance: {
      scope: { kind: FIELDS_SCOPE, key: recordScopeKey("product", before.id) },
      version: PROVENANCE_VERSION,
      ...provenance,
    },
  });
}

const lockProduct = async (tx: Database, id: ProductId) =>
  (
    await repositoryQueries(tx)
      .select()
      .from(product)
      .where(and(eq(product.id, id), notDeleted(product)))
      .for("update")
  )[0];

/** Fill a blank color with the name found in the product's own name. */
export function fillTitleColor(
  db: Database,
  id: ProductId,
  filled: { name: string; color: string; answerHash: string },
  actor: ActorContext,
): Promise<boolean> {
  return withEntityWrite(db, "product", async (tx) => {
    const row = await lockProduct(tx, id);
    if (!row || row.name !== filled.name || row.color?.trim()) return false;
    // A person who cleared the color keeps it empty.
    if ((await assignmentsInForce(tx, "product", id, ["color"])).size)
      return false;
    await writeAudited(
      tx,
      actor,
      row,
      { color: filled.color },
      { inputs: [{ kind: "answer", inputHash: filled.answerHash }] },
    );
    return true;
  });
}

/**
 * Once a product's color name says what it looks like, the family and shade
 * Cubby filled in before give way to it. A person's stay.
 */
export function clearFilledColor(
  db: Database,
  id: ProductId,
  actor: ActorContext,
): Promise<boolean> {
  return withEntityWrite(db, "product", async (tx) => {
    const row = await lockProduct(tx, id);
    if (!row?.color?.trim() || !hasOwnColor(row)) return false;
    const book = await loadColorBook(tx);
    if (resolveNamedColor(book, row).pattern === "unknown") return false;
    const held = await assignmentsInForce(tx, "product", id, [
      "colorFamily",
      "secondaryColorFamily",
      "colorSwatchHex",
    ]);
    const patch: ColorPatch = {
      ...(row.colorFamily !== null &&
        !held.has("colorFamily") && { colorFamily: null }),
      ...(row.secondaryColorFamily !== null &&
        !held.has("secondaryColorFamily") && { secondaryColorFamily: null }),
      // A shade belongs to the family a person chose.
      ...(row.colorSwatchHex !== null &&
        !held.has("colorSwatchHex") &&
        !held.has("colorFamily") && { colorSwatchHex: null }),
    };
    if (Object.keys(patch).length === 0) return false;
    await writeAudited(tx, actor, row, patch, {
      inputs: [],
      rule: "color-name",
    });
    return true;
  });
}
