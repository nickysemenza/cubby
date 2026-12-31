import {
  connectedPathNodeSchema,
  connectedRecordsOutputSchema,
  type ConnectedRecordsInput,
  type ConnectedRecordsOutput,
  type ConnectedRecordsPreviewInput,
  type ConnectedRecordsPreviewOutput,
} from "@cubby/schemas/connected-records";
import {
  connectedPathVariants,
  connectionCatalog,
} from "@cubby/schemas/connected-views";
import { entityRefKey, type Entity } from "@cubby/schemas/entity";
import type { RelationshipWitness } from "@cubby/schemas/entity-integrity";
import { allEntities, entityManifest } from "@cubby/schemas/entity-manifest";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import {
  boundTransaction,
  unwrapDb,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import {
  interactiveStatementTimeoutMs,
  withOperationReadBudget,
} from "~/server/db/interactive-read-budget";
import { loadConnectedRecordDomainHooks } from "~/server/entity-kernel/plugins";
import { isStatementTimeout } from "~/server/errors/db-errors";
import { labelSql } from "~/server/generic/entity-graph/repo/record-label";
import { resolvePublicEntityDisplayImagesWithAvatars } from "~/server/generic/entity-links/repo/entity-media";
import {
  compileTraversal,
  createTraversalScope,
} from "~/server/generic/relatedness/repo/traversal";

type PathNode = z.infer<typeof connectedPathNodeSchema>;

const entityByTable = new Map<string, Entity>(
  allEntities.flatMap((entity) => {
    const table = entityManifest[entity].dbTable;
    return table === null ? [] : [[table, entity] as const];
  }),
);

function resolveConnectedView(source: Entity, viewKey: string) {
  const view = connectionCatalog.resolve(source, viewKey);
  if (!view) throw new Error(`Unknown connected view ${source}.${viewKey}`);
  return view;
}

const nodeExpression = async (
  entity: Entity,
  alias: string,
  via?: RelationshipWitness,
): Promise<SQL> =>
  sql`jsonb_build_object(
    'entityKind', ${entity}::text,
    'entityId', ${sql.raw(`${alias}."shortcode"`)},
    'label', ${await labelSql(entity, alias)}
    ${via ? sql`, 'via', ${JSON.stringify(via)}::jsonb` : sql``}
  )`;

/** Routes of the curated indirect views outside `allowed` that no kept view shares. */
function curatedRoutesOutside(
  source: Entity,
  allowed: readonly string[] | undefined,
): ReadonlySet<string> {
  if (allowed === undefined) return new Set();
  const kept = new Set<string>();
  const dropped = new Set<string>();
  for (const view of connectionCatalog.views(source, "context")) {
    const indirect = view.routes.every((route) => route.length > 1);
    const into = indirect && !allowed.includes(view.key) ? dropped : kept;
    for (const route of view.routes) into.add(route.join(">"));
  }
  return new Set([...dropped].filter((route) => !kept.has(route)));
}

export async function compiledConnectedRoutes(
  source: Entity,
  viewKey: string,
  allowedDirectRelations?: readonly string[],
  allowedIndirectViews?: readonly string[],
) {
  const view = resolveConnectedView(source, viewKey);
  if (view.kind === "derived") return [];
  const drawnElsewhere = curatedRoutesOutside(source, allowedIndirectViews);
  const allowed =
    allowedDirectRelations === undefined
      ? null
      : new Set(allowedDirectRelations);
  const selectedRoutes =
    allowed === null
      ? view.routes
      : view.routes.filter(
          (route) =>
            route.length > 1 ||
            (route[0] !== undefined && allowed.has(route[0])),
        );
  const variants = selectedRoutes
    .filter((route) => !drawnElsewhere.has(route.join(">")))
    .flatMap((route) => connectedPathVariants(source, route));
  const distinct = new Map<string, (typeof variants)[number]>();
  for (const variant of variants) {
    if (variant.target !== view.target) {
      throw new Error(
        `Connected view ${source}.${viewKey} reaches ${variant.target}`,
      );
    }
    distinct.set(
      JSON.stringify(variant.witnesses) +
        variant.steps.map((step) => `${step.direction}:${step.edge}`).join("|"),
      variant,
    );
  }
  return Promise.all(
    [...distinct.values()].map(async (variant, index) => {
      const traversal = compileTraversal(source, variant.steps, `c${index}_`, {
        root: "s",
        leaf: "t",
        to: view.target,
        scopedRoots: true,
      });
      const nodes: {
        entity: Entity;
        alias: string;
        via?: RelationshipWitness;
      }[] = [
        { entity: source, alias: "s" },
        ...traversal.hops.flatMap((hop, index) => {
          const entity = entityByTable.get(hop.table);
          return entity === undefined
            ? []
            : [
                {
                  entity,
                  alias: hop.alias,
                  via: variant.witnesses.find(
                    (item) => item.stepCount === index + 1,
                  )?.witness,
                },
              ];
        }),
      ];
      if (nodes.at(-1)?.entity !== view.target) {
        throw new Error(
          `Connected view ${source}.${viewKey} has no target node`,
        );
      }
      return {
        traversal,
        nodes,
        hops: nodes.length - 1,
        path: sql`jsonb_build_array(${sql.join(
          await Promise.all(
            nodes.map((node) =>
              nodeExpression(node.entity, node.alias, node.via),
            ),
          ),
          sql`, `,
        )})`,
      };
    }),
  );
}

const pageRowSchema = z.object({
  totalCount: z.coerce.number().int().nonnegative(),
  items: z.array(
    z.object({
      targetId: z.string(),
      targetLabel: z.string(),
      shortestHops: z.number().int().positive(),
      paths: z.array(z.array(connectedPathNodeSchema).min(2)).min(1),
    }),
  ),
});

const connectedSource = (
  source: ConnectedRecordsInput["source"],
  scope: ReturnType<typeof createTraversalScope>,
): SQL => {
  const definition = entityManifest[source.entityKind];
  if (!definition.dbTable)
    throw new Error(`No local table for ${source.entityKind}`);
  const roots = sql`connected_source AS MATERIALIZED (
    SELECT * FROM ${sql.identifier(definition.dbTable)} s
    WHERE s."shortcode" = ${source.entityId}
      ${definition.softDelete ? sql`AND ${notDeleted("s")}` : sql``}
  )`;
  return sql`WITH ${sql.join([roots, ...scope.ctes()], sql`, `)}`;
};

/** Shared page query for individual tables and the batched detail preview. */
async function prepareConnectedPage(
  input: ConnectedRecordsInput,
  scope: ReturnType<typeof createTraversalScope>,
  allowedDirectRelations?: readonly string[],
  allowedIndirectViews?: readonly string[],
) {
  const { source, viewKey } = input;
  const view = resolveConnectedView(source.entityKind, viewKey);
  // A derived relation has no edge path to witness; its list filter is the
  // whole answer, so there is no per-record route evidence to return.
  if (view.kind === "derived" || input.targetIds?.length === 0)
    return { target: view.target, query: null, hasCandidateHop: false };
  const routes = await compiledConnectedRoutes(
    source.entityKind,
    viewKey,
    allowedDirectRelations,
    allowedIndirectViews,
  );
  if (routes.length === 0) {
    if (
      allowedDirectRelations !== undefined ||
      allowedIndirectViews !== undefined
    )
      return { target: view.target, query: null, hasCandidateHop: false };
    throw new Error(`No routes for ${source.entityKind}.${viewKey}`);
  }
  const targetFilter = input.targetIds
    ? sql`AND t."shortcode" = ANY(${textArrayParam(input.targetIds)})`
    : sql``;
  // Expensive relationship queries produce witnesses once. The IDs feed exact
  // membership, and only witnesses on the requested page are labeled.
  const witnessedRoutes: SQL[] = [];
  const targetIds: SQL[] = [];
  const evidence: SQL[] = [];
  for (const [index, route] of routes.entries()) {
    const path = sql`${route.hops}::int AS hops, ${route.path} AS path`;
    const fromRoute = sql`
      FROM connected_source s
      ${scope.joins(route.traversal)}
      WHERE true ${targetFilter}`;
    if (!route.traversal.hops.some((hop) => hop.candidate)) {
      targetIds.push(sql`SELECT t.id ${fromRoute}`);
      evidence.push(sql`SELECT t.shortcode AS "targetId", ${path}
        ${fromRoute} AND t.id IN (SELECT id FROM page)`);
      continue;
    }
    const witnesses = sql.identifier(`route_${index}`);
    const nodeIds = route.nodes.map((node) => sql.identifier(node.alias));
    witnessedRoutes.push(sql`${witnesses} AS MATERIALIZED (
      SELECT DISTINCT ${sql.join(
        nodeIds.map((node) => sql`${node}.id AS ${node}`),
        sql`, `,
      )}
      ${fromRoute}
    ),`);
    targetIds.push(sql`SELECT t AS id FROM ${witnesses}`);
    evidence.push(sql`SELECT page."targetId", ${path}
      FROM page JOIN ${witnesses} witness ON witness.t = page.id
      ${sql.join(
        route.nodes.map((node, nodeIndex) => {
          const alias = nodeIds[nodeIndex];
          const table = entityManifest[node.entity].dbTable;
          if (!alias || !table)
            throw new Error(`Missing connected node ${node.entity}`);
          return sql`JOIN ${sql.identifier(table)} ${alias} ON ${alias}.id = witness.${alias}`;
        }),
        sql` `,
      )}`);
  }
  const targetTable = entityManifest[view.target].dbTable;
  if (!targetTable) throw new Error(`No local table for ${view.target}`);
  // A route can lead back to where it started; a record is not connected to itself.
  const elsewhere =
    view.target === source.entityKind
      ? sql`WHERE id NOT IN (SELECT id FROM connected_source)`
      : sql``;
  const query = sql`
    WITH ${sql.join(witnessedRoutes, sql` `)}
      target_ids AS MATERIALIZED (SELECT DISTINCT id FROM (${sql.join(targetIds, sql` UNION ALL `)}) reached ${elsewhere}),
      page AS MATERIALIZED (
        SELECT t.id, t.shortcode AS "targetId", ${await labelSql(view.target, "t")} AS "targetLabel"
        FROM target_ids JOIN ${sql.identifier(targetTable)} t USING (id)
        ORDER BY "targetLabel", "targetId"
        LIMIT ${input.limit ?? 20} OFFSET ${input.offset ?? 0}
      ),
      unique_paths AS (SELECT DISTINCT "targetId", hops, path
        FROM (${sql.join(evidence, sql` UNION ALL `)}) witnessed_paths),
      page_items AS (
        SELECT page."targetId", page."targetLabel",
          min(evidence.hops)::int AS "shortestHops",
          jsonb_agg(evidence.path ORDER BY evidence.hops, evidence.path::text) AS "paths"
        FROM page JOIN unique_paths evidence USING ("targetId")
        GROUP BY page."targetId", page."targetLabel"
      )
    SELECT (SELECT count(*)::int FROM target_ids) AS "totalCount",
      COALESCE((SELECT jsonb_agg(to_jsonb(page_items) ORDER BY "targetLabel", "targetId") FROM page_items), '[]'::jsonb) AS "items"
  `;
  return {
    target: view.target,
    query,
    hasCandidateHop: witnessedRoutes.length > 0,
  };
}

function connectedPage(target: Entity, value: unknown): ConnectedRecordsOutput {
  const row = pageRowSchema.parse(value);
  const items = row.items.map((item) => ({
    target: {
      entityKind: target,
      entityId: item.targetId,
      label: item.targetLabel,
    } satisfies PathNode,
    paths: item.paths,
    shortestHops: item.shortestHops,
  }));
  return connectedRecordsOutputSchema.parse({
    targetEntity: target,
    totalCount: row.totalCount,
    items,
  });
}

function withCover(
  node: PathNode,
  covers: ReadonlyMap<string, ImageUrlSummary>,
) {
  const image = covers.get(entityRefKey(node.entityKind, node.entityId));
  return image ? { ...node, image } : node;
}

/**
 * One display-image read for every record a page names: the target and each
 * path node. A preview stamps every view together so a detail screen does
 * not repeat that read once per slot.
 */
async function withCanonicalCovers<T extends ConnectedRecordsOutput>(
  db: Database,
  pages: readonly T[],
): Promise<T[]> {
  const refs = pages.flatMap((page) =>
    page.items.flatMap((item) => [item.target, ...item.paths.flat()]),
  );
  if (refs.length === 0) return [...pages];
  const covers = await resolvePublicEntityDisplayImagesWithAvatars(db, refs);
  if (covers.size === 0) return [...pages];
  return pages.map((page) => ({
    ...page,
    items: page.items.map((item) => ({
      ...item,
      target: withCover(item.target, covers),
      paths: item.paths.map((path) =>
        path.map((node) => withCover(node, covers)),
      ),
    })),
  }));
}

const emptyPage = { totalCount: 0, items: [] };
const STATEMENT_BUDGET_MS = 5_000;
const PREVIEW_STATEMENT_CONCURRENCY = 2;
// `withOperationReadBudget` subtracts its 1s diagnostic reserve from the
// transport budget before computing the statement deadline.
const INTERACTIVE_BUDGET_DIAGNOSTIC_RESERVE_MS = 1_000;

async function runBoundedFailFast(
  tasks: readonly (() => Promise<void>)[],
  concurrency: number,
): Promise<void> {
  if (tasks.length === 0) return;
  let next = 0;
  let firstError: unknown;
  let failed = false;
  const worker = async () => {
    while (!failed) {
      const index = next++;
      const task = tasks[index];
      if (!task) return;
      try {
        await task();
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()),
  );
  if (failed) throw firstError;
}

const statementTimeoutError = () =>
  Object.assign(new Error("canceling statement due to statement timeout"), {
    code: "57014",
  });

async function raceStatementDeadline<T>(
  pending: Promise<T>,
  budgetMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(statementTimeoutError());
    }, budgetMs);
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
    if (timedOut) {
      // SILENT: the abandoned read settles after the timeout rejection.
      void pending.catch(() => undefined);
    }
  }
}

async function executeConnectedRead(
  db: Database,
  query: SQL,
  contextLabel?: string,
) {
  const nested = boundTransaction(db) !== undefined;
  try {
    if (!nested) {
      // Standalone reads stay in autocommit so Hyperdrive can cache them and
      // avoid BEGIN / set_config / COMMIT round trips. The interactive read
      // budget enforces the 5s deadline (client-side + client eviction on
      // Hyperdrive; server-side SET LOCAL when origin has no timeout), with a
      // direct deadline fallback when running outside an interactive budget.
      const client = unwrapDb(db);
      return await withOperationReadBudget(
        true,
        STATEMENT_BUDGET_MS + INTERACTIVE_BUDGET_DIAGNOSTIC_RESERVE_MS,
        () => {
          const pending = client.execute(query, "objects");
          return interactiveStatementTimeoutMs() === undefined
            ? raceStatementDeadline(pending, STATEMENT_BUDGET_MS)
            : pending;
        },
      );
    }
    return await withTransactionDatabase(
      db,
      async (tx) => {
        const client = unwrapDb(tx);
        const [timeout] = await client.execute(
          sql`WITH previous AS MATERIALIZED (
            SELECT setting::int AS ms FROM pg_settings WHERE name = 'statement_timeout'
          ) SELECT ms, set_config(
            'statement_timeout', least(nullif(ms, 0), ${STATEMENT_BUDGET_MS})::text, true
          ) FROM previous`,
          "objects",
        );
        const result = await client.execute(query, "objects");
        // Releasing a savepoint keeps SET LOCAL changes in the outer transaction.
        const { ms } = z.object({ ms: z.number() }).parse(timeout);
        await client.execute(
          sql`SELECT set_config('statement_timeout', ${String(ms)}, true)`,
        );
        return result;
      },
      { accessMode: "read only" },
    );
  } catch (error) {
    if (!isStatementTimeout(error)) throw error;
    const detail = contextLabel ? ` for ${contextLabel}` : "";
    throw new Error(
      `Loading connected records exceeded the database statement timeout (SQLSTATE 57014)${detail}.`,
      { cause: error },
    );
  }
}

/** Complete, paged records and every witnessed provenance route. */
export async function getConnectedRecords(
  db: Database,
  input: ConnectedRecordsInput,
): Promise<ConnectedRecordsOutput> {
  const scope = createTraversalScope("connected_source");
  const plan = await prepareConnectedPage(input, scope);
  const page = plan.query
    ? connectedPage(
        plan.target,
        (
          await executeConnectedRead(
            db,
            sql`${connectedSource(input.source, scope)} SELECT * FROM (${plan.query}) page`,
            `${input.source.entityKind}.${input.viewKey}`,
          )
        )[0],
      )
    : connectedPage(plan.target, emptyPage);
  const { targetIds } = input;
  const [covered, purchased] = await Promise.all([
    withCanonicalCovers(db, [page]),
    input.source.entityKind === "vendor" &&
    input.viewKey === "relation:products" &&
    targetIds?.length
      ? loadConnectedRecordDomainHooks().then(
          ({ loadVendorProductPurchased }) =>
            loadVendorProductPurchased(db, input.source.entityId, targetIds),
        )
      : undefined,
  ]);
  const result = covered[0] ?? page;
  if (!purchased?.size) return result;
  return {
    ...result,
    items: result.items.map((item) => {
      const summary = purchased.get(item.target.entityId);
      return summary ? { ...item, purchased: summary } : item;
    }),
  };
}

/**
 * Plain FK-only views share one compact UNION ALL statement, while each
 * candidate/relationship-query view runs in its own isolated statement so one
 * complex plan cannot bloat or time out the rest of the preview. Filtered-out
 * and derived views are filled in JS without touching Postgres.
 */
export async function getConnectedRecordsPreview(
  db: Database,
  input: ConnectedRecordsPreviewInput,
): Promise<ConnectedRecordsPreviewOutput> {
  const views = connectionCatalog.views(input.source.entityKind, input.scope);
  if (views.length === 0) return { views: [] };

  const planned = await Promise.all(
    views.map(async (view, index) => {
      const scope = createTraversalScope("connected_source");
      const plan = await prepareConnectedPage(
        {
          source: input.source,
          viewKey: view.key,
          limit: input.limit ?? 3,
        },
        scope,
        input.allowedDirectRelations,
        input.allowedIndirectViews,
      );
      return { index, view, scope, ...plan };
    }),
  );

  const rawRows: unknown[] = views.map(() => emptyPage);
  const plainPlans = planned.filter(
    (entry): entry is typeof entry & { query: SQL } =>
      entry.query !== null && !entry.hasCandidateHop,
  );
  const candidatePlans = planned.filter(
    (entry): entry is typeof entry & { query: SQL } =>
      entry.query !== null && entry.hasCandidateHop,
  );

  const tasks: (() => Promise<void>)[] = [];
  if (plainPlans.length > 0) {
    tasks.push(async () => {
      const plainScope = createTraversalScope("connected_source");
      const plainLabel =
        plainPlans.length === 1
          ? `${input.source.entityKind}.${plainPlans[0]!.view.key}`
          : `${input.source.entityKind} [${plainPlans.map((entry) => entry.view.key).join(", ")}]`;
      const result = await executeConnectedRead(
        db,
        sql`${connectedSource(input.source, plainScope)}
          ${sql.join(
            plainPlans.map(
              (entry) =>
                sql`SELECT ${entry.index}::int AS "viewIndex", page."totalCount", page."items" FROM (${entry.query}) page`,
            ),
            sql` UNION ALL `,
          )} ORDER BY "viewIndex"`,
        plainLabel,
      );
      const rows = z
        .array(
          pageRowSchema.extend({ viewIndex: z.number().int().nonnegative() }),
        )
        .parse(result);
      if (rows.length !== plainPlans.length)
        throw new Error("Incomplete connected-record preview");
      for (const row of rows) {
        if (!views[row.viewIndex])
          throw new Error(
            `Unknown connected-record preview index ${row.viewIndex}`,
          );
        rawRows[row.viewIndex] = row;
      }
    });
  }

  for (const entry of candidatePlans) {
    tasks.push(async () => {
      const result = await executeConnectedRead(
        db,
        sql`${connectedSource(input.source, entry.scope)} SELECT * FROM (${entry.query}) page`,
        `${input.source.entityKind}.${entry.view.key}`,
      );
      const [row] = result;
      if (!row) throw new Error("Incomplete connected-record preview");
      rawRows[entry.index] = row;
    });
  }

  await runBoundedFailFast(
    tasks,
    boundTransaction(db) !== undefined ? 1 : PREVIEW_STATEMENT_CONCURRENCY,
  );

  return {
    views: await withCanonicalCovers(
      db,
      views.map((view, index) => ({
        ...connectedPage(view.target, rawRows[index]),
        viewKey: view.key,
        title: view.title,
        evidence: view.evidence ?? false,
      })),
    ),
  };
}
