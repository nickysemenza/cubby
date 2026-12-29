import {
  plotSeriesRequestSchema,
  type PlotCatalogSpecTable,
  type PlotSeriesRequest,
} from "@cubby/schemas/plot";
import { useId, useState, type FormEvent } from "react";

import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { Input } from "~/ui/primitives/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "~/ui/primitives/popover";

import { withSeriesDimensions } from "./explore-link";

function catalogTableKey(categoryId: string, title: string): string {
  return JSON.stringify([categoryId, title]);
}

export function CatalogSpecControls({
  request,
  tables,
  onChange,
}: {
  request: PlotSeriesRequest;
  tables: readonly PlotCatalogSpecTable[];
  onChange: (request: PlotSeriesRequest) => void;
}) {
  const [open, setOpen] = useState(false);
  const spec = request.catalogSpec;
  const filter = request.filters?.catalogSpec;
  const selected = spec ?? filter;
  const activeTable = tables.find(
    ({ categoryId, title }) =>
      categoryId === selected?.categoryId && title === selected.tableTitle,
  );
  const groupLabel = activeTable?.columns.find(
    ({ key }) => key === spec?.columnKey,
  )?.label;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="xs" variant="outline" />}>
        {groupLabel ? `By ${groupLabel}` : "Catalog spec"}
        {filter ? ` · ${filter.value ?? "Missing"}` : ""}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[min(21rem,calc(100vw-2rem))]">
        {open ? (
          <CatalogSpecForm
            request={request}
            tables={tables}
            onApply={(next) => {
              onChange(next);
              setOpen(false);
            }}
          />
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function CatalogSpecForm({
  request,
  tables,
  onApply,
}: {
  request: PlotSeriesRequest;
  tables: readonly PlotCatalogSpecTable[];
  onApply: (request: PlotSeriesRequest) => void;
}) {
  const grouping = request.catalogSpec;
  const filter = request.filters?.catalogSpec;
  const selected = grouping ?? filter;
  const [tableKey, setTableKey] = useState(
    selected ? catalogTableKey(selected.categoryId, selected.tableTitle) : null,
  );
  const [groupColumn, setGroupColumn] = useState(grouping?.columnKey ?? "");
  const [filterColumn, setFilterColumn] = useState(filter?.columnKey ?? "");
  const [filterMode, setFilterMode] = useState(
    filter ? (filter.value === null ? "missing" : "value") : "any",
  );
  const [error, setError] = useState<string | null>(null);
  const valueId = useId();
  const table = tables.find(
    ({ categoryId, title }) => catalogTableKey(categoryId, title) === tableKey,
  );
  const columns = table?.columns ?? [];
  const columnOptions = columns.map(({ key, label }) => ({
    value: key,
    label,
  }));

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (table && !groupColumn && filterMode === "any") {
      setError("Choose a breakdown or filter for this table.");
      return;
    }
    const next = withSeriesDimensions(
      {
        ...request,
        catalogSpec:
          table && groupColumn
            ? {
                categoryId: table.categoryId,
                tableTitle: table.title,
                columnKey: groupColumn,
              }
            : undefined,
        filters: {
          ...request.filters,
          catalogSpec:
            !table || filterMode === "any"
              ? undefined
              : {
                  categoryId: table.categoryId,
                  tableTitle: table.title,
                  columnKey: filterColumn,
                  value:
                    filterMode === "missing"
                      ? null
                      : String(data.get("value") ?? ""),
                },
        },
      },
      table && groupColumn ? ["catalogSpec"] : [],
    );
    const parsed = plotSeriesRequestSchema.safeParse(next);
    if (!parsed.success) {
      setError(
        "Choose a catalog column to filter. For an exact match, enter a value.",
      );
      return;
    }
    onApply(parsed.data);
  }

  return (
    <form onSubmit={apply} className="grid gap-2 text-xs">
      <Picker
        label="Catalog table"
        placeholder="Choose a catalog table"
        value={tableKey}
        options={tables.map(({ categoryId, categoryName, title }) => ({
          value: catalogTableKey(categoryId, title),
          label: `${categoryName} · ${title}`,
        }))}
        clearable
        onValueChange={(value) => {
          setTableKey(value);
          setGroupColumn("");
          setFilterColumn("");
          setFilterMode("any");
          setError(null);
        }}
      />
      {table ? (
        <>
          <Picker
            mode="choose"
            label="Break down by"
            placeholder="No breakdown"
            value={groupColumn || null}
            options={columnOptions}
            clearable
            onValueChange={(value) => setGroupColumn(value ?? "")}
          />
          <Picker
            mode="choose"
            label="Filter catalog values"
            value={filterMode}
            options={[
              { value: "any", label: "All values" },
              { value: "value", label: "Match a value" },
              { value: "missing", label: "Missing value" },
            ]}
            onValueChange={(value) => setFilterMode(value ?? "any")}
          />
          {filterMode !== "any" ? (
            <Picker
              mode="choose"
              label="Filter column"
              placeholder="Choose a filter column"
              value={filterColumn || null}
              options={columnOptions}
              onValueChange={(value) => setFilterColumn(value ?? "")}
            />
          ) : null}
          {filterMode === "value" ? (
            <div>
              <label htmlFor={valueId}>Catalog value</label>
              <Input
                id={valueId}
                name="value"
                defaultValue={
                  filter &&
                  tableKey ===
                    catalogTableKey(filter.categoryId, filter.tableTitle)
                    ? (filter.value ?? "")
                    : ""
                }
              />
            </div>
          ) : null}
        </>
      ) : null}
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
      <Button type="submit" size="sm">
        Apply
      </Button>
    </form>
  );
}
