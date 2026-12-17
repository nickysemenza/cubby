import type {
  EntityReportOut,
  OperatorHealth,
  ReportBlock,
  ReportCommand,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { worseOperatorHealth } from "@cubby/schemas/entity-report";
import {
  emailStatus,
  mailboxClassification,
} from "@cubby/schemas/mailbox-research";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { operationCommandRequest } from "~/contracts/define";
import { readVendorEmailFunnel } from "~/domains/observability/server/repo/email";
import {
  attachedImageHealth,
  attachedImageRow,
  readAttachedImages,
} from "~/domains/product/server/repo/report-product-operator";
import { GENERIC_BRAND_SYSTEM_KEY } from "~/domains/vendor/server/repo/product-brand";
import { vendorContract } from "~/domains/vendor/vendor.contract";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  httpLink,
  isoText,
  operatorRows,
} from "~/server/generic/entity-report/repo/operator-baseline";

const vendorRow = z.object({
  id: z.uuid(),
  systemKey: z.string().nullable(),
  website: z.string().nullable(),
  senders: z.array(z.string()),
  browserDomains: z.array(z.string()),
  aliases: z.array(z.string()),
  hasSenderPolicies: z.boolean(),
  hasOrderEvidence: z.boolean(),
  purchases: z.number(),
  lastPurchase: z.string().nullable(),
});

const senderRow = z.object({
  sender: z.string(),
  total: z.number(),
  related: z.number(),
  unrelated: z.number(),
  uncertain: z.number(),
  unclassified: z.number(),
  imported: z.number(),
  lastSeen: z.string().nullable(),
});

/** The address an Email's sender header names, as `Email_sender_address_idx` normalizes it. */
const senderAddress = sql`lower(trim(coalesce(substring(e.sender from '<([^>]+)>'), e.sender)))`;

/**
 * `vendor.operator`: the identity a Vendor's mail import and browser capture resolve against —
 * verified order senders with how each one's Emails classified (hit/miss), browser domains and
 * aliases, its website and logo trace, and how recently its Purchases were imported.
 * Email bodies and subjects never appear here: counts are per sender address only.
 */
export async function vendorOperatorReport(
  db: Database,
  code: string,
): Promise<EntityReportOut> {
  const [vendor] = await operatorRows(
    db,
    vendorRow,
    sql`SELECT v.id::text AS id, v."systemKey", v.website, v."orderEmailSenders" AS senders, v."browserDomains", v.aliases,
      v."orderEmailSenderPolicies" <> '{}'::jsonb AS "hasSenderPolicies", v."orderEvidence" IS NOT NULL AS "hasOrderEvidence",
      (SELECT count(*)::int FROM "Purchase" p WHERE p."vendorId" = v.id AND ${notDeleted("p")}) AS purchases,
      (SELECT ${isoText(sql`max(p."createdAt")`)} FROM "Purchase" p WHERE p."vendorId" = v.id AND ${notDeleted("p")}) AS "lastPurchase"
    FROM "Vendor" v WHERE v.shortcode = ${code} AND ${notDeleted("v")} LIMIT 1`,
  );
  if (!vendor)
    return {
      blocks: [
        { kind: "note", text: "This vendor is deleted.", tone: "muted" },
      ],
    };
  if (vendor.systemKey === GENERIC_BRAND_SYSTEM_KEY)
    return {
      blocks: [
        {
          kind: "note",
          text: "Generic / Unbranded is a Brand only; it has no import identity.",
          tone: "muted",
        },
      ],
      operator: {
        health: "ok",
        summary: "Brand only",
        sentryUrl: null,
        cloudflareUrl: null,
        durationMs: null,
        runId: null,
      },
    };
  const senders = vendor.senders.map((sender) => sender.trim().toLowerCase());
  const [mail, logos, emailFunnel] = await Promise.all([
    senders.length
      ? operatorRows(
          db,
          senderRow,
          sql`SELECT s.sender, count(e.id)::int AS total,
            count(e.id) FILTER (WHERE e.classification = ${mailboxClassification.enum.related})::int AS related,
            count(e.id) FILTER (WHERE e.classification = ${mailboxClassification.enum.unrelated})::int AS unrelated,
            count(e.id) FILTER (WHERE e.classification = ${mailboxClassification.enum.uncertain})::int AS uncertain,
            count(e.id) FILTER (WHERE e.id IS NOT NULL AND e.classification IS NULL)::int AS unclassified,
            count(e.id) FILTER (WHERE e.status = ${emailStatus.enum.completed} AND e."runId" IS NOT NULL)::int AS imported,
            ${isoText(sql`max(e."receivedAt")`)} AS "lastSeen"
          FROM unnest(${textArrayParam(senders)}) AS s(sender)
          LEFT JOIN "Email" e ON ${senderAddress} = s.sender AND ${notDeleted("e")}
          GROUP BY s.sender ORDER BY count(e.id) DESC`,
        )
      : Promise.resolve([]),
    readAttachedImages(db, "vendor", vendor.id),
    readVendorEmailFunnel(db, vendor.id),
  ]);

  let health: OperatorHealth = "ok";
  const notes: string[] = [];
  const raise = (to: OperatorHealth, note: string) => {
    health = worseOperatorHealth(health, to);
    notes.push(note);
  };
  if (!senders.length && !vendor.website && !vendor.browserDomains.length)
    raise(
      "warning",
      "No sender, website or browser domain to identify this seller",
    );
  const silent = mail.filter((row) => row.total === 0);
  if (silent.length)
    notes.push(`${countLabel(silent.length, "sender")} never seen`);
  const misses = mail.reduce(
    (sum, row) => sum + row.unrelated + row.uncertain,
    0,
  );
  const hits = mail.reduce((sum, row) => sum + row.related, 0);
  if (hits + misses >= 10 && misses / (hits + misses) > 0.5)
    raise(
      "warning",
      `${Math.round((misses / (hits + misses)) * 100)}% of sender mail classified unrelated or uncertain`,
    );
  if (emailFunnel && emailFunnel.failed > 0)
    raise(
      "warning",
      `${countLabel(emailFunnel.failed, "order email")} failed to import`,
    );
  const logoIntegrity = attachedImageHealth(logos);
  if (logoIntegrity.health !== "ok")
    raise(logoIntegrity.health, `Logo ${logoIntegrity.notes.join(", ")}`);
  if (!logos.length) notes.push("No logo");

  const identityRows: ReportRecordRow[] = [
    ...vendor.browserDomains.map((domain): ReportRecordRow => ({
      entity: null,
      id: null,
      key: `domain:${domain}`,
      title: domain,
      trailing: "Browser domain",
    })),
    ...(vendor.aliases.length
      ? [
          {
            entity: null,
            id: null,
            key: "aliases",
            title: vendor.aliases.join(", "),
            trailing: "Aliases",
          },
        ]
      : []),
    {
      entity: null,
      id: null,
      key: "evidence",
      title: "Order evidence configuration",
      trailing: null,
      state: vendor.hasOrderEvidence
        ? { kind: "done", label: "Configured" }
        : { kind: "not_reached", label: "Not configured" },
      lines: vendor.hasSenderPolicies
        ? [{ text: "Per-sender policies set", tone: "muted" }]
        : undefined,
    },
  ];

  const commands: ReportCommand[] = vendor.website
    ? [
        {
          id: `operator:fetch-logo:${code}`,
          label: logos.length ? "Refresh logo" : "Fetch logo",
          prominent: !logos.length,
          confirm: null,
          request: operationCommandRequest(vendorContract, "fetchLogo", {
            id: code,
          }),
        },
      ]
    : [];

  const blocks: ReportBlock[] = [
    {
      kind: "stats",
      title: "Import identity",
      figures: [
        {
          label: "Order senders",
          value: senders.length,
          format: "count",
          icon: "email",
        },
        {
          label: "Sender mail classified related",
          icon: "verified",
          value: hits,
          format: "count",
        },
        {
          label: "Missed",
          icon: "noMatch",
          value: misses,
          format: "count",
          tone: misses > hits ? "warning" : undefined,
        },
        ...(emailFunnel && emailFunnel.known > 0
          ? [
              {
                label: "Email linked",
                icon: "link",
                value: emailFunnel.linked,
                format: "count" as const,
              },
              {
                label: "Email failed",
                icon: "error",
                value: emailFunnel.failed,
                format: "count" as const,
                tone: emailFunnel.failed > 0 ? ("warning" as const) : undefined,
              },
            ]
          : []),
        {
          label: "Purchases",
          value: vendor.purchases,
          format: "count",
          icon: "purchase",
        },
        {
          label: "Last purchase",
          icon: "date",
          value: null,
          format: "text",
          text: vendor.lastPurchase?.slice(0, 10) ?? "—",
        },
      ],
    },
    {
      kind: "records",
      key: "operator:senders",
      title: "Order senders",
      empty: "No verified order Email sender.",
      rows: mail.map((row): ReportRecordRow => ({
        entity: null,
        id: null,
        key: `sender:${row.sender}`,
        title: row.sender,
        trailing: `${row.related}/${row.total}`,
        state:
          row.total === 0
            ? { kind: "not_reached", label: "Never seen" }
            : row.related === 0
              ? { kind: "warning", label: "No hits" }
              : { kind: "done", label: "Matching" },
        lines: [
          {
            text: [
              `${row.related} related`,
              row.unrelated ? `${row.unrelated} unrelated` : null,
              row.uncertain ? `${row.uncertain} uncertain` : null,
              row.unclassified ? `${row.unclassified} unclassified` : null,
              `${row.imported} imported`,
            ]
              .filter(Boolean)
              .join(" · "),
            tone: "muted",
          },
          ...(row.lastSeen
            ? [
                {
                  text: `Last seen ${row.lastSeen.slice(0, 10)}`,
                  tone: "muted" as const,
                },
              ]
            : []),
        ],
      })),
    },
    {
      kind: "records",
      key: "operator:identity",
      title: "Browser capture and evidence",
      empty: "",
      rows: identityRows,
    },
    {
      kind: "records",
      key: "operator:logo",
      title: "Website and logo",
      empty: "",
      rows: [
        {
          entity: null,
          id: null,
          key: "website",
          title: vendor.website ?? "No website",
          trailing: null,
          state: vendor.website
            ? { kind: "done", label: "Set" }
            : { kind: "not_reached", label: "Missing" },
          externalLink: httpLink("Open website", vendor.website),
        },
        ...logos.map(attachedImageRow),
      ],
      commands,
    },
  ];
  return {
    blocks,
    operator: {
      health,
      summary: notes.length
        ? notes.join(" · ")
        : `${countLabel(senders.length, "sender")} matching`,
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: null,
      runId: null,
    },
  };
}
