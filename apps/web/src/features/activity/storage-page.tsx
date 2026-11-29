import type { Entity } from "@cubby/schemas/entity";
import type {
  CloudStorage,
  DurableObjectClassStorage,
  DurableObjectStorageInventory,
  PostgresStorage,
} from "@cubby/schemas/kernel/storage-inventory";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";

import { entities, isBrowserRoutedEntity } from "~/entity/entities";
import { Page } from "~/entity/page/page";
import RTable from "~/entity/table/table";
import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";
import { formatBytes, formatCount } from "~/lib/number-format";
import { StaticTable } from "~/ui/data-table/static-table";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-table/table-meta";
import { useLocalTable } from "~/ui/data-table/use-local-table";
import { CellMagnitudeBar } from "~/ui/data-table/visuals/cell-visual";
import { EmptyState } from "~/ui/feedback/empty-state";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Panel } from "~/ui/layout/panel";
import { Section } from "~/ui/layout/section";
import { Stack } from "~/ui/layout/stack";
import { SidePanel } from "~/ui/overlays/side-panel";
import { Button } from "~/ui/primitives/button";
import { DateDisplay } from "~/ui/values/date-display";

const NEON = "Neon";
const KV_TABLE = "(key-value)";

type Instance = DurableObjectClassStorage["instances"][number];

/** One table of one store; a Durable Object table sums every instance. */
type StorageRow = {
  id: string;
  store: string;
  table: string;
  entity: Entity | null;
  rows: number;
  estimated: boolean;
  bytes: number | null;
  tableBytes: number | null;
  indexBytes: number | null;
  toastBytes: number | null;
  deadRows: number | null;
  seqScans: number | null;
  indexScans: number | null;
  lastVacuum: string | null;
  lastAnalyze: string | null;
  instances: { instance: Instance; rows: number; bytes: number | null }[];
};

const storeName = (className: string) =>
  className.replace(/DurableObject$|Agent$/, "");

const READ_ONCE = {
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

function postgresRows(data: PostgresStorage): StorageRow[] {
  return data.tables.map((table) => ({
    id: `neon:${table.table}`,
    store: NEON,
    table: table.table,
    entity: table.entity,
    rows: table.estimatedRows,
    estimated: true,
    bytes: table.totalBytes,
    tableBytes: table.tableBytes,
    indexBytes: table.indexBytes,
    toastBytes: table.toastBytes,
    deadRows: table.deadRows,
    seqScans: table.seqScans,
    indexScans: table.indexScans,
    lastVacuum: table.lastVacuum,
    lastAnalyze: table.lastAnalyze,
    instances: [],
  }));
}

function durableRows(data: DurableObjectStorageInventory): StorageRow[] {
  return data.classes.flatMap((entry) => {
    const byTable = new Map<string, StorageRow>();
    for (const instance of entry.instances) {
      const tables = [
        ...instance.tables,
        ...(instance.kvKeys === null
          ? []
          : [{ name: KV_TABLE, rows: instance.kvKeys, bytes: null }]),
      ];
      for (const table of tables) {
        const row = byTable.get(table.name) ?? {
          id: `${entry.binding}:${table.name}`,
          store: storeName(entry.className),
          table: table.name,
          entity: null,
          rows: 0,
          estimated: false,
          bytes: 0,
          tableBytes: null,
          indexBytes: null,
          toastBytes: null,
          deadRows: null,
          seqScans: null,
          indexScans: null,
          lastVacuum: null,
          lastAnalyze: null,
          instances: [],
        };
        row.rows += table.rows;
        row.bytes =
          row.bytes === null || table.bytes === null
            ? null
            : row.bytes + table.bytes;
        row.instances.push({ instance, rows: table.rows, bytes: table.bytes });
        byTable.set(table.name, row);
      }
    }
    return [...byTable.values()];
  });
}

const helper = createCubbyColumnHelper<StorageRow>();

function bytesCell(value: number | null, maximum: number) {
  return value === null ? (
    <span className="text-muted-foreground">—</span>
  ) : (
    <CellMagnitudeBar value={value} maximum={maximum}>
      {formatBytes(value)}
    </CellMagnitudeBar>
  );
}

const countCell = (value: number | null) =>
  value === null ? (
    <span className="text-muted-foreground">—</span>
  ) : (
    formatCount(value)
  );

const dateCell = (value: string | null) =>
  value ? (
    <DateDisplay timestamp={value} />
  ) : (
    <span className="text-muted-foreground">—</span>
  );

function useColumns(rows: readonly StorageRow[]) {
  const stores = useMemo(
    () => [...new Set(rows.map((row) => row.store))],
    [rows],
  );
  const maximum = Math.max(1, ...rows.map((row) => row.bytes ?? 0));
  return useMemo(
    () =>
      createCubbyColumnCollection<StorageRow>((add) => {
        add(
          helper.accessor("store", {
            header: "Store",
            size: 150,
            filterFn: "equals",
            meta: attachCubbyColumnMeta<StorageRow>({
              mobile: { slot: "meta", priority: 0 },
              filterConfig: {
                filterType: "select",
                placeholder: "Filter store",
                options: stores.map((store) => ({
                  value: store,
                  label: store,
                })),
                facetCount: true,
              },
            }),
          }),
        );
        add(
          helper.accessor("table", {
            header: "Table",
            size: 260,
            meta: attachCubbyColumnMeta<StorageRow>({
              mono: true,
              mobile: { slot: "title", priority: 0 },
            }),
            cell: ({ row }) => {
              const entity = row.original.entity;
              const definition =
                entity && isBrowserRoutedEntity(entity)
                  ? entities[entity]
                  : undefined;
              return (
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate">{row.original.table}</span>
                  {definition ? (
                    <Link
                      to={`/${definition.basePath}`}
                      className="shrink-0 font-sans text-xs text-muted-foreground underline-offset-2 hover:underline"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {definition.label}
                    </Link>
                  ) : null}
                </span>
              );
            },
          }),
        );
        add(
          helper.accessor("rows", {
            header: "Rows",
            size: 110,
            meta: attachCubbyColumnMeta<StorageRow>({
              numeric: true,
              mobile: { slot: "meta", priority: 1 },
            }),
            cell: ({ row }) => (
              <span
                title={
                  row.original.estimated
                    ? "Planner estimate; open the row for an exact count"
                    : undefined
                }
              >
                {row.original.estimated ? "~" : ""}
                {formatCount(row.original.rows)}
              </span>
            ),
          }),
        );
        add(
          helper.accessor((row) => row.bytes ?? -1, {
            id: "bytes",
            header: "Size",
            size: 150,
            meta: attachCubbyColumnMeta<StorageRow>({
              numeric: true,
              mobile: { slot: "trailing", priority: 0 },
            }),
            cell: ({ row }) => bytesCell(row.original.bytes, maximum),
          }),
        );
        for (const [id, header] of [
          ["tableBytes", "Heap"],
          ["indexBytes", "Indexes"],
          ["toastBytes", "TOAST"],
        ] as const)
          add(
            helper.accessor((row) => row[id] ?? -1, {
              id,
              header,
              size: 100,
              meta: attachCubbyColumnMeta<StorageRow>({ numeric: true }),
              cell: ({ row }) =>
                row.original[id] === null ? (
                  <span className="text-muted-foreground">—</span>
                ) : (
                  formatBytes(row.original[id] ?? 0)
                ),
            }),
          );
        for (const [id, header] of [
          ["deadRows", "Dead rows"],
          ["seqScans", "Seq scans"],
          ["indexScans", "Index scans"],
        ] as const)
          add(
            helper.accessor((row) => row[id] ?? -1, {
              id,
              header,
              size: 110,
              meta: attachCubbyColumnMeta<StorageRow>({ numeric: true }),
              cell: ({ row }) => countCell(row.original[id]),
            }),
          );
        for (const [id, header] of [
          ["lastVacuum", "Last vacuum"],
          ["lastAnalyze", "Last analyze"],
        ] as const)
          add(
            helper.accessor((row) => row[id] ?? "", {
              id,
              header,
              size: 120,
              cell: ({ row }) => dateCell(row.original[id]),
            }),
          );
      }),
    [stores, maximum],
  );
}

function ExactCount({ table }: { table: string }) {
  const [asked, setAsked] = useState(false);
  const query = useQuery({
    ...machinery.storageExactCount.queryOptions({ table }),
    ...READ_ONCE,
    enabled: asked,
  });
  if (!asked)
    return (
      <Button size="sm" variant="outline" onClick={() => setAsked(true)}>
        Count rows exactly
      </Button>
    );
  if (query.isError)
    return <ErrorDisplay title="exact count" error={query.error} />;
  return (
    <output className="text-sm">
      {query.data
        ? `${formatCount(query.data.rows)} rows exactly`
        : "Counting…"}
    </output>
  );
}

function RowInspector({
  row,
  onClose,
}: {
  row: StorageRow;
  onClose: () => void;
}) {
  return (
    <SidePanel
      label="Storage table"
      eyebrow={row.store}
      title={row.table}
      onClose={onClose}
    >
      <Stack gap="md">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">Rows</dt>
          <dd>
            {row.estimated ? "~" : ""}
            {formatCount(row.rows)}
          </dd>
          <dt className="text-muted-foreground">Size</dt>
          <dd>{row.bytes === null ? "—" : formatBytes(row.bytes)}</dd>
        </dl>
        {row.store === NEON ? <ExactCount table={row.table} /> : null}
        {row.instances.length ? (
          <StaticTable
            rows={row.instances}
            rowKey={(item) => item.instance.name}
            columns={[
              {
                id: "instance",
                header: "Instance",
                rowHeader: true,
                cellClassName: "font-mono text-xs whitespace-normal break-all",
                cell: (item) =>
                  item.instance.run ? (
                    <span>
                      {item.instance.run.id} · {item.instance.run.status}
                      {item.instance.run.awaitingRetirement
                        ? " · awaiting retirement"
                        : ""}
                    </span>
                  ) : (
                    item.instance.name
                  ),
              },
              {
                id: "rows",
                header: "Rows",
                cellClassName: "text-right tabular-nums",
                cell: (item) => formatCount(item.rows),
              },
              {
                id: "file",
                header: "Instance file",
                cellClassName: "text-right tabular-nums",
                cell: (item) => formatBytes(item.instance.databaseBytes),
              },
            ]}
          />
        ) : null}
      </Stack>
    </SidePanel>
  );
}

type Tile = {
  label: string;
  value: string;
  detail?: string;
  error?: string | null;
};

function totals(
  postgres: PostgresStorage | undefined,
  objects: DurableObjectStorageInventory | undefined,
  cloud: CloudStorage | undefined,
): Tile[] {
  const tiles: Tile[] = [];
  if (postgres)
    tiles.push({
      label: "Neon Postgres",
      value: formatBytes(postgres.databaseBytes),
      detail: `${formatCount(postgres.tables.length)} tables · billed storage also counts history`,
    });
  for (const entry of objects?.classes ?? []) {
    const failed = entry.instances.filter((instance) => instance.error);
    tiles.push({
      label: storeName(entry.className),
      value: formatBytes(
        entry.instances.reduce(
          (sum, instance) => sum + instance.databaseBytes,
          0,
        ),
      ),
      detail: [
        `${formatCount(entry.instances.length)} ${entry.instances.length === 1 ? "instance" : "instances"}`,
        entry.retiredInstances
          ? `${formatCount(entry.retiredInstances)} retired`
          : null,
        entry.unmeasuredInstances
          ? `${formatCount(entry.unmeasuredInstances)} older not measured`
          : null,
        entry.instances.some((instance) => instance.run?.awaitingRetirement)
          ? `${formatCount(entry.instances.filter((instance) => instance.run?.awaitingRetirement).length)} awaiting retirement`
          : null,
      ]
        .filter(Boolean)
        .join(" · "),
      error: failed.length
        ? `${failed.length} unreadable: ${failed[0]?.name}: ${failed[0]?.error}`
        : null,
    });
  }
  for (const store of cloud?.stores ?? []) {
    const unit =
      store.kind === "vectorize"
        ? "vectors"
        : store.kind === "queue"
          ? "messages queued"
          : "objects";
    tiles.push({
      label: `${store.kind === "r2" ? "R2" : store.kind === "queue" ? "Queue" : "Vectorize"} ${store.name}`,
      value:
        store.bytes !== null
          ? formatBytes(store.bytes)
          : store.items !== null
            ? formatCount(store.items)
            : "—",
      detail:
        store.items !== null
          ? `${formatCount(store.items)} ${unit}`
          : undefined,
      error: store.error,
    });
  }
  return tiles;
}

function TotalsStrip({ tiles }: { tiles: Tile[] }) {
  return (
    <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {tiles.map((tile) => (
        <Panel
          key={tile.label}
          tone="default"
          render={<li />}
          className="min-w-0"
        >
          <p className="truncate text-xs text-muted-foreground">{tile.label}</p>
          <p className="text-lg font-semibold tabular-nums">{tile.value}</p>
          {tile.detail ? (
            <p className="text-xs text-muted-foreground">{tile.detail}</p>
          ) : null}
          {tile.error ? (
            <p className="mt-1 font-mono text-xs break-words text-destructive">
              {tile.error}
            </p>
          ) : null}
        </Panel>
      ))}
    </ul>
  );
}

export function StoragePage() {
  const postgres = useQuery({
    ...machinery.storagePostgres.queryOptions({}),
    ...READ_ONCE,
  });
  const objects = useQuery({
    ...machinery.storageDurableObjects.queryOptions({}),
    ...READ_ONCE,
  });
  const cloud = useQuery({
    ...machinery.storageCloud.queryOptions({}),
    ...READ_ONCE,
  });
  const rows = useMemo(
    () => [
      ...(postgres.data ? postgresRows(postgres.data) : []),
      ...(objects.data ? durableRows(objects.data) : []),
    ],
    [postgres.data, objects.data],
  );
  const columns = useColumns(rows);
  const search = useMemo(
    () => ({
      text: (row: StorageRow) =>
        `${row.store} ${row.table} ${row.entity ?? ""}`,
      placeholder: "Search table or store",
    }),
    [],
  );
  const table = useLocalTable({
    rows,
    columns,
    getRowId: (row) => row.id,
    search,
  });
  const [openId, setOpenId] = useState<string | null>(null);
  const open = rows.find((row) => row.id === openId);
  const close = () => setOpenId(null);
  const fetching =
    postgres.isFetching || objects.isFetching || cloud.isFetching;
  const refresh = () => {
    void postgres.refetch();
    void objects.refetch();
    void cloud.refetch();
  };
  return (
    <Page variant="list" title="Storage" layout="full" bodyGutter="standard">
      <Stack gap="lg">
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">
            Measured live on each visit; nothing is stored.
            {objects.isPending ? " Reading Durable Objects…" : ""}
            {cloud.isPending ? " Reading Cloudflare analytics…" : ""}
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={fetching}
            onClick={refresh}
          >
            {fetching ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
        {postgres.isError ? (
          <ErrorDisplay
            title="Postgres storage"
            error={postgres.error}
            onRetry={() => void postgres.refetch()}
          />
        ) : null}
        {objects.isError ? (
          <ErrorDisplay
            title="Durable Object storage"
            error={objects.error}
            onRetry={() => void objects.refetch()}
          />
        ) : null}
        {cloud.isError ? (
          <ErrorDisplay
            title="Cloudflare storage"
            error={cloud.error}
            onRetry={() => void cloud.refetch()}
          />
        ) : null}
        <TotalsStrip tiles={totals(postgres.data, objects.data, cloud.data)} />
        <Section
          headingAs="h2"
          title="Tables"
          count={rows.length}
          caption={
            postgres.data?.countersSince ? (
              <>
                Scan and vacuum counters since compute start{" "}
                <DateDisplay timestamp={postgres.data.countersSince} />. Durable
                Object rows sum every instance.
              </>
            ) : undefined
          }
        >
          <RTable
            table={table}
            embedded
            ariaLabel="Storage tables"
            isLoading={postgres.isPending}
            withoutImages="Storage tables are not records."
            currentRowId={open?.id}
            onRowClick={(row) => setOpenId(row.id)}
            disableMobileDetailsHref
            inspector={{
              content: open ? (
                <RowInspector row={open} onClose={close} />
              ) : null,
              title: "Storage table",
              onClose: close,
            }}
            emptyState={
              <EmptyState
                size="inline"
                description="Clear the search or store filter."
              >
                No tables match
              </EmptyState>
            }
          />
        </Section>
        {postgres.data ? (
          <>
            <Section
              headingAs="h2"
              title="Unused indexes"
              count={postgres.data.unusedIndexes.length}
              caption="Never scanned since compute start, excluding unique and constraint indexes."
            >
              <StaticTable
                rows={postgres.data.unusedIndexes}
                rowKey={(row) => row.index}
                emptyMessage="Every index has been scanned."
                columns={[
                  {
                    id: "index",
                    header: "Index",
                    rowHeader: true,
                    cellClassName: "font-mono text-xs",
                    cell: (row) => row.index,
                  },
                  {
                    id: "table",
                    header: "Table",
                    cellClassName: "font-mono text-xs",
                    cell: (row) => row.table,
                  },
                  {
                    id: "bytes",
                    header: "Size",
                    cellClassName: "text-right tabular-nums",
                    cell: (row) => formatBytes(row.bytes),
                  },
                ]}
              />
            </Section>
            <Section
              headingAs="h2"
              title="Slowest statements"
              count={postgres.data.slowQueries.length}
              caption="Top 20 by total execution time, from pg_stat_statements."
            >
              {postgres.data.slowQueriesError ? (
                <p className="font-mono text-xs text-destructive">
                  {postgres.data.slowQueriesError}
                </p>
              ) : (
                <StaticTable
                  rows={postgres.data.slowQueries}
                  rowKey={(_, index) => String(index)}
                  columns={[
                    {
                      id: "query",
                      header: "Statement",
                      rowHeader: true,
                      headClassName: "w-1/2",
                      cellClassName: "whitespace-normal font-mono text-xs",
                      cell: (row) => (
                        <span className="line-clamp-3 break-all">
                          {row.query}
                        </span>
                      ),
                    },
                    {
                      id: "total",
                      header: "Total",
                      cellClassName: "text-right tabular-nums",
                      cell: (row) => `${formatCount(row.totalMs / 1000, 1)} s`,
                    },
                    {
                      id: "calls",
                      header: "Calls",
                      cellClassName: "text-right tabular-nums",
                      cell: (row) => formatCount(row.calls),
                    },
                    {
                      id: "mean",
                      header: "Mean",
                      cellClassName: "text-right tabular-nums",
                      cell: (row) => `${formatCount(row.meanMs, 1)} ms`,
                    },
                    {
                      id: "rows",
                      header: "Rows",
                      cellClassName: "text-right tabular-nums",
                      cell: (row) => formatCount(row.rows),
                    },
                  ]}
                />
              )}
            </Section>
          </>
        ) : null}
      </Stack>
    </Page>
  );
}
