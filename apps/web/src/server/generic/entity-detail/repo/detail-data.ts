import { connectionCatalog } from "@cubby/schemas/connected-views";
import type { AuditChannel } from "@cubby/schemas/context";
import { entityRefKey, entitySchema, type Entity } from "@cubby/schemas/entity";
import {
  detailActivityActorSchema,
  detailActivityEventSchema,
  detailActivityInputSchema,
  detailActivityOutputSchema,
  monthlyExpenseSpendOutputSchema,
  type DetailActivityInput,
  type DetailActivityPage,
  type MonthlyExpenseSpend,
  type MonthlyExpenseSpendInput,
} from "@cubby/schemas/entity-detail-data";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entityManifest } from "@cubby/schemas/entity-manifest";
import { entitySummary } from "@cubby/schemas/entity-summary";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import { expenseFiltersSchema } from "@cubby/schemas/project";
import { pageChartViews } from "@cubby/schemas/record-page";
import {
  endOfMonth,
  // oxlint-disable-next-line cubby/no-inline-display-format -- query bounds
  format,
  parseISO,
  startOfMonth,
  subMonths,
} from "date-fns";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted, actualExpenseSql } from "~/server/db/helpers/predicates";
import { loadExpenseAnalyticsHooks } from "~/server/entity-kernel/plugins";
import { loadKernelScaffold } from "~/server/entity-kernel/scaffold-loader";
import { labelSql } from "~/server/generic/entity-graph/repo/record-label";
import { compiledConnectedRoutes } from "~/server/generic/entity-links/repo/connected-records";
import { resolvePublicEntityDisplayImagesWithAvatars } from "~/server/generic/entity-links/repo/entity-media";
import { createTraversalScope } from "~/server/generic/relatedness/repo/traversal";
import { jsonCursor } from "~/server/lib/json-cursor";

const activityCursor = jsonCursor(
  z.object({ date: z.iso.datetime(), id: z.string() }).strict(),
  { invalid: "Invalid activity cursor" },
);
/** Agent (MCP) and system writes fold as Cubby's; every other channel is a member's. */
const CUBBY_CHANNELS = [
  "mcp",
  "system",
] as const satisfies readonly AuditChannel[];

const activityRowSchema = z.object({
  id: z.string(),
  kind: z.enum(["record", "change"]),
  entity: z.string(),
  shortcode: z.string(),
  title: z.string(),
  subtitle: z.string().nullable(),
  date: z.string().datetime(),
  allDay: z.boolean(),
  amountCents: z.coerce.number().int().nullable(),
  actor: detailActivityActorSchema.nullable(),
});

function root(entity: Entity, shortcode: string) {
  const table = entityManifest[entity].dbTable;
  if (!table) throw new Error(`No local table for ${entity}`);
  const scope = createTraversalScope("detail_source");
  return {
    joins: scope.joins,
    ctes: () => [
      sql`detail_source AS MATERIALIZED (
        SELECT * FROM ${sql.identifier(table)} s
        WHERE s."shortcode" = ${shortcode}
          ${entityManifest[entity].softDelete ? sql`AND ${notDeleted("s")}` : sql``}
      )`,
      ...scope.ctes(),
    ],
  };
}

function viewTarget(entity: Entity, viewKey: string): Entity {
  const target = connectionCatalog.resolve(entity, viewKey)?.target;
  if (!target) throw new Error(`Unknown detail view ${entity}.${viewKey}`);
  return target;
}

/** Current household calendar month plus its eleven predecessors; actual costs only. */
export async function getMonthlyExpenseSpend(
  db: Database,
  input: MonthlyExpenseSpendInput,
  today = householdLocalDate(),
): Promise<MonthlyExpenseSpend> {
  const { entityKind, entityId } = input.source;
  const charts = pageChartViews(entitySummary[entityKind].page);
  if (input.viewKey === undefined && charts.length > 1)
    throw new Error(
      `Ambiguous monthly expense chart for ${entityKind}; provide viewKey`,
    );
  const viewKey =
    input.viewKey === undefined
      ? charts[0]
      : charts.find((view) => view === input.viewKey);
  if (viewKey === undefined)
    throw new Error(
      `No monthly expense chart declared for ${entityKind}.${input.viewKey ?? ""}`,
    );
  if (viewTarget(entityKind, viewKey) !== "expense")
    throw new Error(
      `Monthly spend must target Expense: ${entityKind}.${viewKey}`,
    );
  const scopedSpend = (
    await loadKernelScaffold(entityKind)
  )?.monthlySpendScope?.(entityId);
  if (scopedSpend) {
    const current = startOfMonth(parseISO(today));
    const months = Array.from({ length: 12 }, (_, index) =>
      format(subMonths(current, 11 - index), "yyyy-MM"),
    );
    const filters = expenseFiltersSchema.parse({
      ...scopedSpend,
      future: false,
      dateFrom: format(subMonths(current, 11), "yyyy-MM-dd"),
      dateTo: format(endOfMonth(current), "yyyy-MM-dd"),
    });
    // Category charts group the same scoped shares as the Ledger, including
    // inherited purposes and shared charges; direct override edges are incomplete.
    const { expenseMonthlySummary, expenseMonthlyCategorySpend } =
      await loadExpenseAnalyticsHooks();
    // Only a spending category's total rests on suggested categories.
    const period =
      filters.spendingCategoryId === undefined
        ? (await expenseMonthlySummary(db, filters)).map((row) => ({
            month: row.month,
            cents: Math.round(row.net * 100),
            suggestedCents: null,
          }))
        : await expenseMonthlyCategorySpend(db, filters);
    const byMonth = new Map(period.map((row) => [row.month, row]));
    return monthlyExpenseSpendOutputSchema.parse(
      months.map((month) => {
        const row = byMonth.get(month);
        return {
          month,
          cents: row?.cents ?? 0,
          suggestedCents: row?.suggestedCents ?? undefined,
        };
      }),
    );
  }
  const source = root(entityKind, entityId);
  const routes = await compiledConnectedRoutes(entityKind, viewKey);
  if (!routes.length)
    throw new Error(
      `No traversable Expense paths for ${entityKind}.${viewKey}`,
    );
  const lines = routes.map(
    (route) => sql`
    SELECT DISTINCT t."id", t."date", t."costMinor"
    FROM detail_source s ${source.joins(route.traversal)}
    WHERE ${sql.raw(actualExpenseSql("t"))}
  `,
  );
  const result = await unwrapDb(db).execute(
    sql`
    WITH ${sql.join(source.ctes(), sql`, `)}, months AS (
      SELECT generate_series(date_trunc(${"month"}, ${today}::date) - interval '11 months', date_trunc(${"month"}, ${today}::date), interval '1 month')::date AS month
    ), lines AS (${sql.join(lines, sql` UNION `)})
    SELECT to_char(months.month, 'YYYY-MM') AS month,
      coalesce(sum(lines."costMinor"), 0)::float AS cents
    FROM months LEFT JOIN lines ON lines."date" >= months.month AND lines."date" < months.month + interval '1 month'
    GROUP BY months.month ORDER BY months.month
  `,
    "objects",
  );
  return monthlyExpenseSpendOutputSchema.parse(result);
}

/** Keyset pagination is applied after deduplicating and merging every source. */
export async function getDetailActivity(
  db: Database,
  rawInput: DetailActivityInput,
): Promise<DetailActivityPage> {
  const input = detailActivityInputSchema.parse(rawInput);
  const { entityKind, entityId } = input.source;
  const source = root(entityKind, entityId);
  const activeRelations = entitySummary[
    entityKind
  ].detail.activityRelations.flatMap((entry) => {
    const target = viewTarget(entityKind, `relation:${entry.relation}`);
    return input.entity && input.entity !== target ? [] : [{ entry, target }];
  });
  const compiledRelations = await Promise.all(
    activeRelations.map(async ({ entry, target }) => {
      const [scaffold, routes, targetLabel] = await Promise.all([
        loadKernelScaffold(target),
        compiledConnectedRoutes(entityKind, `relation:${entry.relation}`),
        labelSql(target, "t"),
      ]);
      const date = sql`t.${sql.identifier(entry.dateField)}`;
      const amountColumn = scaffold?.activityAmountColumn();
      const amount = amountColumn
        ? sql`t.${sql.identifier(amountColumn)}::float`
        : sql`NULL::float`;
      // A calendar-date field reads back as UTC midnight; flag it so clients
      // format the day without a zone shift.
      const fields: readonly { key: string; kind: string }[] =
        entityFieldModels[target].fields;
      const allDay =
        fields.find((field) => field.key === entry.dateField)?.kind === "date";
      return { target, date, amount, allDay, routes, targetLabel };
    }),
  );
  const queries: SQL[] = [];
  for (const {
    target,
    date,
    amount,
    allDay,
    routes,
    targetLabel,
  } of compiledRelations) {
    for (const route of routes) {
      queries.push(sql`
        SELECT DISTINCT ${`record:${target}:`} || t."shortcode" AS id, ${detailActivityEventSchema.shape.kind.enum.record}::text AS kind,
          ${target}::text AS entity, t."shortcode", ${targetLabel} AS title,
          NULL::text AS subtitle, ${date}::timestamp AS date,
          ${allDay}::boolean AS "allDay",
          ${amount} AS "amountCents", NULL::text AS actor
        FROM detail_source s ${source.joins(route.traversal)}
        WHERE ${date} IS NOT NULL
      `);
    }
  }
  if (!input.entity || input.entity === entityKind) {
    queries.push(sql`
      SELECT 'change:' || a."id"::text AS id, ${detailActivityEventSchema.shape.kind.enum.change}::text AS kind,
        ${entityKind}::text AS entity, s."shortcode", a."action" AS title,
        (SELECT string_agg(key, ', ' ORDER BY key) FROM jsonb_object_keys(a."changes") key) AS subtitle,
        a."createdAt" AS date, false AS "allDay", NULL::float AS "amountCents",
        CASE WHEN a."channel" IN (${CUBBY_CHANNELS[0]}, ${CUBBY_CHANNELS[1]}) THEN ${detailActivityActorSchema.enum.cubby} ELSE ${detailActivityActorSchema.enum.member} END::text AS actor
      FROM detail_source s JOIN "AuditLog" a ON a."entityId" = s."id" AND a."entityKind" = ${entityKind}
    `);
  }
  if (!queries.length) return { items: [], nextCursor: null };
  const cursor = input.cursor ? activityCursor.decode(input.cursor) : null;
  const result = await unwrapDb(db).execute(
    sql`
    WITH ${sql.join(source.ctes(), sql`, `)}, events AS (${sql.join(queries, sql` UNION `)})
    SELECT id, kind, entity, shortcode, title, subtitle, "allDay", "amountCents", actor,
      to_char(date, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date FROM events
    ${cursor ? sql`WHERE (date, id) < (${cursor.date}::timestamptz AT TIME ZONE 'UTC', ${cursor.id})` : sql``}
    ORDER BY date DESC, id DESC LIMIT ${input.limit + 1}
  `,
    "objects",
  );
  const rows = z.array(activityRowSchema).parse(result);
  const items = rows.slice(0, input.limit).map((row) => ({
    ...row,
    subtitle: row.subtitle ?? undefined,
    amountCents: row.amountCents ?? undefined,
    actor: row.actor ?? undefined,
  }));
  const recordRefs = items.flatMap((item) => {
    if (item.kind !== "record" || !item.shortcode) return [];
    const entityKind = entitySchema.safeParse(item.entity);
    return entityKind.success
      ? [{ entityKind: entityKind.data, entityId: item.shortcode }]
      : [];
  });
  const covers: ReadonlyMap<string, ImageUrlSummary> =
    recordRefs.length === 0
      ? new Map()
      : await resolvePublicEntityDisplayImagesWithAvatars(db, recordRefs);
  const last = items.at(-1);
  return detailActivityOutputSchema.parse({
    items: items.map((item) => {
      if (item.kind !== "record" || !item.shortcode) return item;
      const entityKind = entitySchema.safeParse(item.entity);
      const image = entityKind.success
        ? covers.get(entityRefKey(entityKind.data, item.shortcode))
        : undefined;
      return image ? { ...item, image } : item;
    }),
    nextCursor:
      rows.length > input.limit && last
        ? activityCursor.encode({ date: last.date, id: last.id })
        : null,
  });
}
