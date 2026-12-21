/**
 * Member decisions about a Cubby field. A correction from Activity restores
 * the audited prior value only while the displayed write still owns the field.
 */
import type { ActorContext } from "@cubby/schemas/context";
import { isAuditableEntity } from "@cubby/schemas/entity-manifest";
import {
  fieldAuthorityActionInput,
  type fieldAuthorityActionOut,
} from "@cubby/schemas/field-authority";
import { financeReviewContext } from "@cubby/schemas/field-suggestion-policy";
import { undecidedFieldValue } from "@cubby/schemas/field-suggestion-policy";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import {
  deferPurchaseVendorOrderIdentity,
  purchasePatchTouchesOrderIdentity,
} from "~/domains/purchase/server/repo/purchase-order-identity";
import {
  assertMutatedIdsWithinCaptured,
  finalizeShipmentRowsWriteGuard,
  prepareShipmentRowsWriteGuard,
  shipmentPatchTouchesIdentity,
} from "~/domains/shipment/server/repo/shipment-identity-writer";
import { fieldJson, valueKey } from "~/server/ai/policy/field-rules";
import type { Database } from "~/server/db/database";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withEntityWrite, withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import {
  decodeAuditCursor,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";
import { fieldWriteRevision } from "~/server/generic/audit-log/repo/field-write";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { appendDecisions } from "./append-decisions";
import { assignmentsInForce } from "./field-decisions";
import { fieldPlan } from "./plan";
import { refreshCategoryPrecedents } from "./prediction-refresh";
import { FIELDS_SCOPE, recordScopeKey } from "./provenance-keys";

type Input = z.output<typeof fieldAuthorityActionInput>;
type ProductRestore = (
  tx: Database,
  shortcode: string,
  field: string,
  value: string | null,
) => Promise<void>;

const staleWrite = () =>
  createAppError(
    "FIELD_DECISION_STALE",
    "This change is no longer current. Review the field's current value.",
  );
const auditValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const auditChange = z.object({ from: auditValue, to: auditValue });
const revisionInput = z.object({
  kind: z.literal("field_write_revision"),
  revision: z.string(),
});
const answerInput = z.object({
  kind: z.literal("answer"),
  inputHash: z.string(),
});

async function currentAuditedChange(
  tx: Database,
  input: Input,
  recordId: string,
  cursor: string,
  current: unknown,
) {
  const subject = recordScopeKey(input.entity, recordId);
  const { id } = decodeAuditCursor(cursor);
  const [row] = (
    await repositoryQueries(tx).execute<{
      change: unknown;
      inputs: unknown[];
      decisionSince: boolean;
    }>(sql`
      SELECT l.changes->${input.field} AS change, l.provenance->'inputs' AS inputs,
        EXISTS (
          SELECT FROM "Decision" d
          WHERE d.subject = ${subject} AND d.field = ${input.field} AND d.at >= l."createdAt"
        ) AS "decisionSince"
      FROM "AuditLog" l
      WHERE l.id = ${id}::uuid AND l."entityKind" = ${input.entity} AND l."entityId" = ${recordId}::uuid
        AND l.action = ${"update"}
        AND l.provenance->'scope'->>'kind' = ${FIELDS_SCOPE}
        AND l.provenance->'scope'->>'key' = ${subject}
    `)
  ).rows;
  const change = auditChange.safeParse(row?.change).data;
  if (
    !row ||
    !change ||
    row.decisionSince ||
    valueKey(change.to) !== valueKey(current)
  )
    throw staleWrite();
  const revision = row.inputs
    ?.map((entry) => revisionInput.safeParse(entry).data?.revision)
    .find((entry) => entry !== undefined);
  // Older rows have no ordinal. One update is unambiguous even if timestamps
  // tie or transactions commit out of timestamp order.
  if (
    (await fieldWriteRevision(tx, input.entity, recordId, input.field)) !==
    (revision ?? "1")
  )
    throw staleWrite();
  const proposalHash = row.inputs
    ?.map((entry) => answerInput.safeParse(entry).data?.inputHash)
    .find((entry) => entry !== undefined);
  return { change, proposalHash };
}

export async function applyDirectFieldAuthorityAction(
  db: Database,
  actor: ActorContext,
  raw: z.input<typeof fieldAuthorityActionInput>,
  restoreProduct: ProductRestore,
): Promise<z.output<typeof fieldAuthorityActionOut>> {
  const input = fieldAuthorityActionInput.parse(raw);
  const plan = fieldPlan(input.entity, input.field);
  if (financeReviewContext(input.entity, input.field))
    throw new Error("Use spending review to change this field");
  // A money record's itemization changes only through its own writer.
  if (!plan || plan.field.scoped)
    throw new Error(`${input.entity}.${input.field} is not a suggested field`);
  const recordId = await resolveLiveShortcode(db, input.id, input.entity);
  if (!recordId) throw new Error(`Record not found: ${input.id}`);
  const subject = recordScopeKey(input.entity, recordId);
  const write = async (
    tx: Database,
  ): Promise<z.output<typeof fieldAuthorityActionOut>["holder"]> => {
    const query = repositoryQueries(tx);
    const table = plan.entity.table;
    const [row] = await query
      .select()
      .from(table)
      .where(eq(table.id, recordId))
      .for("update");
    if (!row || (plan.entity.hasDeletedAt && row.deletedAt)) throw staleWrite();
    const value = fieldJson(row[input.field]);
    const held = await assignmentsInForce(tx, plan.entity.entity, recordId, [
      input.field,
    ]);
    const empty = undecidedFieldValue(input.entity, input.field, value);
    if (input.action === "release") {
      if (!held.has(input.field))
        throw new Error("Only a person's value can be handed to Cubby");
      if (plan.field.apply !== "auto")
        throw new Error("Cubby does not decide this field on its own");
      if (plan.field.fillOnly)
        throw new Error("Cubby only fills this field; it never revises it");
      await appendDecisions(tx, actor, [
        { channel: "assignment", kind: "release", subject, field: input.field },
      ]);
      return empty ? "open" : "cubby";
    }
    if (held.has(input.field))
      throw createAppError(
        "FIELD_DECISION_STALE",
        "A person already decided this field",
      );
    if (empty)
      throw createAppError("FIELD_DECISION_STALE", "This field holds no value");
    if (input.entity === "product" && !input.suggestionId)
      throw new Error("Open the Cubby change in Activity to review this field");
    const audited = input.suggestionId
      ? await currentAuditedChange(
          tx,
          input,
          recordId,
          input.suggestionId,
          value,
        )
      : null;
    const scalar = auditValue.parse(value);
    if (input.action === "keep") {
      await appendDecisions(tx, actor, [
        {
          channel: "assignment",
          kind: "set",
          subject,
          field: input.field,
          value: scalar,
          proposalHash: audited?.proposalHash,
        },
      ]);
      // Keeping Cubby's category makes it a person's without an entity edit.
      if (input.entity === "product" && input.field === "categoryId")
        await refreshCategoryPrecedents(tx, [
          { productId: recordId, decided: true },
        ]);
      return "person";
    }

    const prior = audited ? audited.change.from : plan.field.undecided;
    const priorEmpty = undecidedFieldValue(input.entity, input.field, prior);
    let referenceCode: string | null = null;
    if (plan.field.reference && !priorEmpty) {
      const reference = SHORTCODE_TABLE[plan.field.reference];
      const priorId = z.uuid().parse(prior);
      const [target] = await query
        .select()
        .from(reference)
        .where(sql`${reference.id} = ${priorId}::uuid`)
        .for("share");
      if (!target || ("deletedAt" in target && target.deletedAt))
        throw new Error(
          "The previous value no longer exists. Choose a replacement.",
        );
      referenceCode = target.shortcode;
    }
    await appendDecisions(tx, actor, [
      {
        channel: "veto",
        kind: "veto",
        subject,
        field: input.field,
        value: scalar,
        proposalHash: audited?.proposalHash,
      },
    ]);
    if (input.entity === "product") {
      await restoreProduct(tx, input.id, input.field, referenceCode);
      const [restored] = await query
        .select()
        .from(table)
        .where(eq(table.id, recordId));
      if (
        !restored ||
        valueKey(restored[input.field]) !== valueKey(prior) ||
        plan.entity.fields.some(
          ({ key }) =>
            key !== input.field &&
            valueKey(restored[key]) !== valueKey(row[key]),
        )
      )
        throw new Error(
          "The previous value conflicts with current Product facts. Choose a replacement.",
        );
    } else {
      const priorPatch = { [input.field]: prior };
      const preparedShipment =
        input.entity === "shipment" && shipmentPatchTouchesIdentity(priorPatch)
          ? await prepareShipmentRowsWriteGuard(tx, {
              op: "update",
              where: eq(table.id, recordId),
              patch: priorPatch,
            })
          : null;
      if (!(
        preparedShipment?.guarded && preparedShipment.capturedIds.length === 0
      )) {
        const targetWhere = preparedShipment?.guarded
          ? sql`${table.id} = ANY(${uuidArrayParam(preparedShipment.capturedIds)})`
          : eq(table.id, recordId);
        const written = await query
          .update(table)
          .set(priorPatch)
          .where(targetWhere)
          .returning({ id: table.id });
        if (preparedShipment?.guarded) {
          assertMutatedIdsWithinCaptured(
            preparedShipment.capturedIds,
            written.map((row) => String(row.id)),
            "Shipment",
          );
        }
      }
      if (preparedShipment && preparedShipment.changedIds.length) {
        await finalizeShipmentRowsWriteGuard(tx, {
          changedIds: preparedShipment.changedIds,
          syncIds: preparedShipment.syncIds,
          validateIds: preparedShipment.validateIds,
          syncTrackingKeys: preparedShipment.trackingKeysChanged,
          validate: true,
        });
      }
      if (
        input.entity === "purchase" &&
        purchasePatchTouchesOrderIdentity({ [input.field]: prior })
      ) {
        await deferPurchaseVendorOrderIdentity(tx, [
          {
            purchaseId: recordId,
            baseline: { kind: "update", before: null },
          },
        ]);
      }
      if (isAuditableEntity(input.entity))
        await logAuditEntry(tx, actor, {
          entityKind: input.entity,
          entityId: recordId,
          action: "update",
          changes: { [input.field]: { from: scalar, to: prior } },
        });
      await appendDecisions(tx, actor, [
        priorEmpty
          ? {
              channel: "assignment",
              kind: "release",
              subject,
              field: input.field,
            }
          : {
              channel: "assignment",
              kind: "set",
              subject,
              field: input.field,
              value: prior,
            },
      ]);
    }
    return priorEmpty && input.entity !== "product" ? "open" : "person";
  };
  // Product's writer takes the money lock before touching a Product row.
  const holder = await (input.entity === "product"
    ? withMoneyLock(db, write)
    : withEntityWrite(db, input.entity, write));
  if (
    input.action === "release" ||
    (input.action === "clear" && holder === "open")
  )
    await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "field_fill",
      entity: input.entity,
      recordId,
      fields: [input.field],
    });
  return { holder };
}
