/**
 * Cubby's own writes to a product's color text. A person's edits go through the
 * ordinary product update; these refuse whatever a person holds.
 */
import type { ActorContext } from "@cubby/schemas/context";
import type { ProductId } from "@cubby/schemas/identifiers";
import { and, desc, eq, sql } from "drizzle-orm";

import { fieldWorkStopped } from "~/domains/run/server/repo/execution-read";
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

const PROVENANCE_VERSION = 1;

/** Marks the audit row of a color read from the product's name. */
const TITLE_RULE = "title-color";

async function writeColorText(
  tx: Database,
  actor: ActorContext,
  before: typeof product.$inferSelect,
  color: string | null,
  provenance: Pick<FieldAuditProvenance, "inputs" | "rule">,
) {
  const q = repositoryQueries(tx);
  await q.update(product).set({ color }).where(eq(product.id, before.id));
  await q.insert(auditLog).values({
    entityKind: "product",
    entityId: before.id,
    action: "update",
    changes: { color: { from: before.color, to: color } },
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

/** Whether the Run this work belongs to was cancelled or retired. */
export const actorStopped = async (
  db: Database,
  { runId }: ActorContext,
  lock = false,
) => runId !== null && (await fieldWorkStopped(db, runId, lock));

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
    if (await actorStopped(tx, actor, true)) return false;
    const row = await lockProduct(tx, id);
    if (!row || row.name !== filled.name || row.color?.trim()) return false;
    // A person who cleared the color keeps it empty.
    if ((await assignmentsInForce(tx, "product", id, ["color"])).size)
      return false;
    await writeColorText(tx, actor, row, filled.color, {
      inputs: [{ kind: "answer", inputHash: filled.answerHash }],
      rule: TITLE_RULE,
    });
    return true;
  });
}

/**
 * Blank a color Cubby filled in, while nobody has touched it since. It leaves
 * no decision behind, so a later fill can write it again. Returns why not.
 */
export function undoTitleColor(
  db: Database,
  id: ProductId,
  actor: ActorContext,
): Promise<string | null> {
  return withEntityWrite(db, "product", async (tx) => {
    const row = await lockProduct(tx, id);
    if (!row) return "The product is gone.";
    const [latest] = await repositoryQueries(tx)
      .select({
        changes: auditLog.changes,
        rule: sql<string | null>`${auditLog.provenance}->>'rule'`,
      })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "product"),
          eq(auditLog.entityId, id),
          sql`${auditLog.changes} ? ${"color"}::text`,
        ),
      )
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(1);
    if (latest?.rule !== TITLE_RULE) return "Cubby did not fill this color.";
    if (
      row.color === null ||
      latest.changes?.color?.to !== row.color ||
      (await assignmentsInForce(tx, "product", id, ["color"])).size
    )
      return "The color changed since.";
    await writeColorText(tx, actor, row, null, {
      inputs: [],
      rule: `${TITLE_RULE}-undo`,
    });
    return null;
  });
}
