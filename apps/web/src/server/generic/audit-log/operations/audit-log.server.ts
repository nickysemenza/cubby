import type { AuditLogListOut, auditLogListInput } from "@cubby/schemas/audit";
import {
  deviceId,
  runEntityId,
  type LedgerPartyId,
  type LedgerPartyShortcode,
} from "@cubby/schemas/identifiers";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import type { z } from "zod";

import { auditLogContract } from "~/contracts/audit-log.contract";
import type { Database } from "~/server/db";
import { loadAuditDigestHooks } from "~/server/entity-kernel/plugins";
import { getAuditLog } from "~/server/generic/audit-log/repo/audit-log-read";
import { resolveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

type AuditInput = z.output<typeof auditLogListInput>;
type AuditMemberParty = { id: LedgerPartyId; shortcode: LedgerPartyShortcode };

/** Unknown or mismatched public subjects deliberately produce an empty log. */
export async function listAuditLog(
  db: Database,
  input: AuditInput,
  memberParty?: AuditMemberParty | null,
): Promise<AuditLogListOut> {
  const codes = [input.entityId, input.deviceId, input.runId].filter(
    (code) => code !== undefined,
  );
  const refs = await resolveShortcodes(db, codes);
  const resolve = (code: string | undefined) => {
    const parsed = code ? parseShortcode(code) : null;
    return parsed ? refs.get(parsed.shortcode) : undefined;
  };
  const entity = resolve(input.entityId);
  const device = resolve(input.deviceId);
  const run = resolve(input.runId);
  const subjectUnresolved =
    (input.entityId &&
      (!entity || (input.entityKind && entity.entity !== input.entityKind))) ||
    (input.deviceId && !device) ||
    (input.runId && !run);
  if (subjectUnresolved) return { entries: [] };
  return getAuditLog(db, {
    entityKind: input.entityKind,
    entityKinds: input.entityKinds,
    entityKindsExclude: input.entityKindsExclude,
    entityId: entity?.id,
    memberPartyId: memberParty?.id,
    memberPartyShortcode: memberParty?.shortcode,
    orders: input.orders,
    channel: input.channel,
    writeSource: input.writeSource,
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
  since: async (ctx, input) => {
    const { readActivitySince } = await loadAuditDigestHooks();
    return readActivitySince(ctx.db, ctx.auth.userId, input.since);
  },
  list: async (context, input) =>
    listAuditLog(context.db, input, await context.currentParty()),
});
