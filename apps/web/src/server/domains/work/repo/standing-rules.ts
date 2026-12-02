import type { ActorContext } from "@cubby/schemas/context";
import { entitySchema } from "@cubby/schemas/entity";
import { financialAccountSourceAliases } from "@cubby/schemas/financial-account-fields";
import {
  emailShortcode,
  financialAccountShortcode,
  vendorAccountShortcode,
  vendorShortcode,
  type LedgerPartyId,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type {
  standingRule,
  standingRuleRef,
} from "~/contracts/work-queue.contract";
import type { Database } from "~/server/db/database";
import { getDb, withHouseholdWriteDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { updateFinancialAccount } from "~/server/domains/financial-account/repo/financial-account";
import {
  listSenderTemplateRules,
  removeSenderTemplateRule,
} from "~/server/domains/purchase-import/repo/gmail/sender-template-routing";
import { updateVendorAccount } from "~/server/domains/vendor-account/repo/vendor-account";
import { updateVendor } from "~/server/domains/vendor/repo/vendor";
import { isoText } from "~/server/kernel/sql-time";

type Rule = z.output<typeof standingRule>;
type RuleRef = z.output<typeof standingRuleRef>;

const key = sql`encode(sha256(convert_to(rule.operand::text, 'UTF8')), 'hex')`;

function rules(member: LedgerPartyId) {
  return sql`
    SELECT ${entitySchema.enum.financialAccount}::text AS entity, account.id, account.shortcode AS target,
      account.name AS name, ${"sourceAliases"}::text AS field, alias.value AS operand,
      alias.value->>'alias' AS coverage, alias.value->>'source' AS source,
      account."sourceAliases" AS roster
    FROM "FinancialAccount" account
    LEFT JOIN "LedgerParty" holder ON holder.id = account."ledgerPartyId" AND ${notDeleted("holder")}
    CROSS JOIN LATERAL jsonb_array_elements(account."sourceAliases") AS alias(value)
    WHERE ${notDeleted("account")}
      AND (account."ledgerPartyId" IS NULL OR account."ledgerPartyId" = ${member}::uuid
        OR holder.kind = ${ledgerPartyKind.enum.household})
    UNION ALL
    SELECT ${entitySchema.enum.vendor}::text, vendor.id, vendor.shortcode, vendor.name, 'aliases', to_jsonb(alias.value),
      alias.value, NULL, to_jsonb(vendor.aliases)
    FROM "Vendor" vendor CROSS JOIN LATERAL unnest(vendor.aliases) AS alias(value)
    WHERE ${notDeleted("vendor")}
    UNION ALL
    SELECT ${entitySchema.enum.vendorAccount}::text, account.id, account.shortcode, vendor.name, 'standingMailPurchaser',
      'true'::jsonb, party.name, NULL, NULL
    FROM "VendorAccount" account
    JOIN "Vendor" vendor ON vendor.id = account."vendorId" AND ${notDeleted("vendor")}
    JOIN "LedgerParty" party ON party.id = account."ledgerPartyId" AND ${notDeleted("party")}
    WHERE account."standingMailPurchaser" AND ${notDeleted("account")}
      AND account."ledgerPartyId" = ${member}::uuid
  `;
}

export async function listStandingRules(
  db: Database,
  member: LedgerPartyId,
): Promise<Rule[]> {
  const { rows } = await getDb(db).execute<Rule>(sql`
    SELECT DISTINCT rule.entity, rule.target, rule.name, rule.coverage, rule.source,
      ${key} AS key, setter.name AS "setBy", ${isoText(sql`receipt."createdAt"`)} AS "setAt"
    FROM (${rules(member)}) rule
    LEFT JOIN LATERAL (
      SELECT audit."userId", audit."createdAt"
      FROM "AuditLog" audit
      WHERE audit."entityKind" = rule.entity AND audit."entityId" = rule.id
        AND CASE WHEN rule.field = 'standingMailPurchaser'
          THEN audit.changes->rule.field->'to' = 'true'::jsonb
            AND audit.changes->rule.field->'from' IS DISTINCT FROM 'true'::jsonb
          ELSE audit.changes->rule.field->'to' @> jsonb_build_array(rule.operand)
            AND NOT coalesce(audit.changes->rule.field->'from' @> jsonb_build_array(rule.operand), false)
        END
      ORDER BY audit."createdAt" DESC, audit.id DESC LIMIT 1
    ) receipt ON true
    LEFT JOIN "user" setter ON setter.id = receipt."userId"
    ORDER BY rule.entity, rule.name, rule.target, rule.coverage, key`);
  const senderRules = await listSenderTemplateRules(db, member);
  return [
    ...rows,
    ...senderRules.map((rule) => ({
      entity: "email" as const,
      target: emailShortcode.parse(rule.target),
      key: rule.key,
      name: rule.name,
      coverage: `Decided from this sender’s last ${rule.count} identical outcomes`,
      source: null,
      setBy: null,
      setAt: rule.createdAt,
    })),
  ];
}

export async function removeStandingRule(
  db: Database,
  actor: ActorContext,
  member: LedgerPartyId,
  ref: RuleRef,
): Promise<boolean> {
  return withHouseholdWriteDatabase(db, async (tx) => {
    if (ref.entity === "email")
      return removeSenderTemplateRule(tx, member, actor, ref);
    const [rule] = (
      await getDb(tx).execute<{ roster: unknown }>(sql`
      SELECT CASE WHEN rule.roster IS NULL THEN NULL
        ELSE (SELECT coalesce(jsonb_agg(item.value ORDER BY item.ordinal), '[]'::jsonb)
          FROM jsonb_array_elements(rule.roster) WITH ORDINALITY item(value, ordinal)
          WHERE item.value <> rule.operand) END AS roster
      FROM (${rules(member)}) rule
      WHERE rule.entity = ${ref.entity} AND rule.target = ${ref.target} AND ${key} = ${ref.key}
      LIMIT 1`)
    ).rows;
    if (!rule) return false;
    switch (ref.entity) {
      case "financialAccount":
        await updateFinancialAccount(
          tx,
          financialAccountShortcode.parse(ref.target),
          {
            sourceAliases: financialAccountSourceAliases.parse(rule.roster),
          },
          actor,
        );
        break;
      case "vendor":
        await updateVendor(
          tx,
          vendorShortcode.parse(ref.target),
          {
            aliases: z.array(z.string()).parse(rule.roster),
          },
          actor,
        );
        break;
      case "vendorAccount":
        await updateVendorAccount(
          tx,
          vendorAccountShortcode.parse(ref.target),
          {
            standingMailPurchaser: false,
          },
          actor,
        );
        break;
    }
    return true;
  });
}
