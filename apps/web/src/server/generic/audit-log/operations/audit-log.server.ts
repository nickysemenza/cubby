import type { AuditLogListOut, auditLogListInput } from "@cubby/schemas/audit";
import {
  deviceId,
  runEntityId,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import type { z } from "zod";

import { auditLogContract } from "~/contracts/audit-log.contract";
import type { Database } from "~/server/db";
import { getAuditLog } from "~/server/generic/audit-log/repo/audit-log-read";
import { resolveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

type AuditInput = z.output<typeof auditLogListInput>;

/** Unknown or mismatched public subjects deliberately produce an empty log. */
export async function listAuditLog(
  db: Database,
  input: AuditInput,
  memberPartyId?: LedgerPartyId | null,
): Promise<AuditLogListOut> {
  const entity = input.entityId
    ? await resolveShortcode(db, input.entityId)
    : null;
  const device = input.deviceId
    ? await resolveShortcode(db, input.deviceId)
    : null;
  const run = input.runId ? await resolveShortcode(db, input.runId) : null;
  const subjectUnresolved =
    (input.entityId &&
      (!entity || (input.entityKind && entity.entity !== input.entityKind))) ||
    (input.deviceId && !device) ||
    (input.runId && !run);
  if (subjectUnresolved) return { entries: [] };
  return getAuditLog(db, {
    entityKind: input.entityKind,
    entityId: entity?.id,
    memberPartyId,
    channel: input.channel,
    action: input.action,
    oauthClientId: input.oauthClient,
    deviceId: device ? deviceId.parse(device.id) : undefined,
    runId: run ? runEntityId.parse(run.id) : undefined,
    createdAtFrom: input.createdAtFrom,
    createdAtTo: input.createdAtTo,
    limit: input.limit,
    cursor: input.cursor,
  });
}

export const auditLogHandlers = implementOperationDomain(auditLogContract, {
  list: async (context, input) =>
    listAuditLog(context.db, input, (await context.currentParty())?.id ?? null),
});
