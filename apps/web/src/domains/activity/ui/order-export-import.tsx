import type { EntityPhase } from "@cubby/schemas/entity-definitions/definition-constants";
import type { RecordStage as KernelStage } from "@cubby/schemas/field-provenance";
import {
  ORDER_EXPORT_MAX_BYTES,
  ORDER_EXPORT_MAX_LABEL,
  ORDER_EXPORT_PAGE_SIZE,
  type OrderExportRow,
} from "@cubby/schemas/order-export";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation } from "@tanstack/react-query";
import { useId, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { imports } from "~/integrations/tanstack-query/generated/domains/imports.gen";
import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { formatOrderExportAmount } from "~/lib/order-export-amount";
import { StateBadge } from "~/ui/domain/state-badge";
import { FileDropField } from "~/ui/forms/file-drop-field";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import {
  ActionFailureNotice,
  InlineLoadFailure,
} from "~/ui/primitives/error-display";
import { Disclosure } from "~/ui/surfaces/disclosure";

import { OrderReadback } from "./order-readback";

const statusStates: Record<
  OrderExportRow["status"],
  { label: string; stage: KernelStage; phase: EntityPhase }
> = {
  matched: { label: "Matched Purchase", stage: "done", phase: "finished" },
  duplicate: { label: "Duplicate", stage: "ended", phase: "finished" },
  adjustment: { label: "Adjustment", stage: "waiting", phase: "active" },
  unmatched: { label: "Unmatched", stage: "waiting", phase: "active" },
  conflict: { label: "Conflict", stage: "stuck", phase: "needs" },
  held: { label: "Review required", stage: "needs_you", phase: "needs" },
};

function formatExportDate(date: string | null | undefined) {
  if (!date) return null;
  return /^\d{4}-\d{2}-\d{2}$/u.test(date)
    ? formatCalendarDay(date, "dateShort")
    : date;
}

export function OrderExportImport() {
  const headingId = useId();
  const [file, setFile] = useState<{ name: string; csv: string } | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const preview = useMutation(imports.previewOrderExport.mutationOptions());
  const commit = useMutation(imports.commitOrderExport.mutationOptions());
  const pending = reading || preview.isPending || commit.isPending;
  const page = preview.data;

  function discard() {
    setFile(null);
    setSelected([]);
    setFileError(null);
    preview.reset();
    commit.reset();
  }

  async function readFile(next: File) {
    discard();
    if (!/\.csv$/iu.test(next.name)) {
      setFileError(
        `Choose a CSV up to ${ORDER_EXPORT_MAX_LABEL}. Extract the CSV from the retailer’s ZIP first.`,
      );
      return;
    }
    setReading(true);
    try {
      const csv = new TextDecoder("utf-8", { fatal: true }).decode(
        await next.arrayBuffer(),
      );
      if (!csv.trim()) {
        setFileError("The CSV is empty.");
        return;
      }
      setFile({ name: next.name, csv });
    } catch {
      // SILENT: A bad file is reported inline with a format-specific message.
      setFileError("The file could not be read as a UTF-8 CSV.");
    } finally {
      setReading(false);
    }
  }

  function inspect(index: number) {
    if (!file) return;
    setSelected([]);
    commit.reset();
    preview.mutate({ csv: file.csv, page: index });
  }

  function save() {
    if (!file || !page || !selected.length) return;
    commit.mutate({
      csv: file.csv,
      page: page.page,
      fingerprint: page.fingerprint,
      selected: page.rows
        .filter(({ key }) => selected.includes(key))
        .map(({ key, targetFingerprint }) => ({ key, targetFingerprint })),
    });
  }

  const receipt = commit.data;
  return (
    <section
      id="retailer-files"
      className="grid gap-3"
      aria-labelledby={headingId}
    >
      <div>
        <h2 id={headingId} className="text-base font-semibold">
          Import retailer files
        </h2>
        <p className="text-sm text-muted-foreground">
          Amazon physical order history or eBay Seller Hub transaction report.
          Preview a CSV, then confirm the rows to import.
        </p>
      </div>
      <div className="grid gap-2">
        <FileDropField
          accept=".csv,text/csv"
          disabled={pending}
          label="Drop a CSV here or choose a file"
          description={`CSV up to ${ORDER_EXPORT_MAX_LABEL}. Extract the CSV from the retailer’s ZIP first.`}
          maxFiles={1}
          maxSize={ORDER_EXPORT_MAX_BYTES}
          onFilesAdded={(files) => {
            const [next] = files;
            if (next) void readFile(next);
          }}
        />
        {file && (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm break-all">{file.name}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => inspect(0)}
            >
              {preview.isPending ? "Reading preview…" : "Preview file"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={pending}
              onClick={discard}
            >
              Discard file
            </Button>
          </div>
        )}
      </div>
      {fileError && (
        <ActionFailureNotice
          title="Couldn't read CSV file"
          messages={[fileError]}
        />
      )}
      {preview.error && (
        <InlineLoadFailure
          title="order export preview"
          error={preview.error}
          isRetrying={preview.isPending}
          onRetry={file ? () => inspect(page?.page ?? 0) : undefined}
        />
      )}
      {commit.error && (
        <ActionFailureNotice
          title="Couldn't commit selected rows"
          error={commit.error}
        />
      )}
      {page && (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-medium">
              {page.provider === "amazon"
                ? "Amazon order history"
                : "eBay settlement evidence"}
            </h3>
            <span className="text-sm text-muted-foreground tabular-nums">
              Rows {formatCount(page.page * ORDER_EXPORT_PAGE_SIZE + 1)}–
              {formatCount(
                page.page * ORDER_EXPORT_PAGE_SIZE + page.rows.length,
              )}{" "}
              of {formatCount(page.total)}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!page.page || pending}
              onClick={() => inspect(page.page - 1)}
            >
              Previous
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                (page.page + 1) * ORDER_EXPORT_PAGE_SIZE >= page.total ||
                pending
              }
              onClick={() => inspect(page.page + 1)}
            >
              Next
            </Button>
          </div>
          <fieldset className="min-w-0" disabled={pending || Boolean(receipt)}>
            <legend className="sr-only">Rows to commit</legend>
            <ul className="divide-y divide-border border-y border-border text-sm">
              {page.rows.map((row) => {
                const statusState = statusStates[row.status];
                return (
                  <li
                    key={row.key}
                    className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 p-2 md:grid-cols-[auto_3fr_2fr_3fr]"
                  >
                    <Checkbox
                      aria-label={`Select CSV row ${row.row}`}
                      className="mt-1 self-start"
                      disabled={!row.selectable}
                      checked={selected.includes(row.key)}
                      onCheckedChange={(checked) => {
                        setSelected((items) =>
                          checked
                            ? [...items, row.key]
                            : items.filter((key) => key !== row.key),
                        );
                      }}
                    />
                    <div className="min-w-0 break-words">
                      <p className="font-medium">
                        {row.reference ?? `Row ${formatCount(row.row)}`}
                      </p>
                      <p className="text-muted-foreground">
                        {[formatExportDate(row.date), row.description]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                      {row.items.length > 0 && (
                        <Disclosure summary="Item amounts">
                          <ul className="grid gap-1">
                            {row.items.map((item, index) => (
                              // Ordered CSV occurrences can share an item title and amount.
                              // oxlint-disable-next-line react/no-array-index-key
                              <li key={index}>
                                {item.quantity
                                  ? `${formatCount(item.quantity)} × `
                                  : ""}
                                {item.title}
                                {item.amount
                                  ? ` · ${formatOrderExportAmount(item.amount)}`
                                  : ""}
                              </li>
                            ))}
                          </ul>
                        </Disclosure>
                      )}
                    </div>
                    <div className="col-start-2 tabular-nums md:col-start-auto">
                      {row.amounts.map((amount) => (
                        <p key={`${amount.label}-${amount.currency}`}>
                          {amount.label} {formatOrderExportAmount(amount)}
                        </p>
                      ))}
                    </div>
                    <div className="col-start-2 space-y-1 md:col-start-auto">
                      <StateBadge
                        option={{
                          label: statusState.label,
                          stage: statusState.stage,
                        }}
                        phase={statusState.phase}
                      />
                      <p className="text-muted-foreground">{row.detail}</p>
                      {row.purchaseId && (
                        <EntityRefLink entity="purchase" id={row.purchaseId} />
                      )}
                      {!!row.possibleShipmentCharges?.length && (
                        <Disclosure summary="Possible shipment charges">
                          <ul className="grid gap-1">
                            {row.possibleShipmentCharges.map((id) => (
                              <li key={id}>
                                <EntityRefLink
                                  entity="financialTransaction"
                                  id={id}
                                />
                              </li>
                            ))}
                          </ul>
                        </Disclosure>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </fieldset>
          {!receipt && (
            <div>
              <Button
                type="button"
                disabled={pending || !selected.length}
                onClick={save}
              >
                {commit.isPending
                  ? "Committing…"
                  : `Commit selected rows${selected.length ? ` (${formatCount(selected.length)})` : ""}`}
              </Button>
            </div>
          )}
          {receipt && (
            <div role="note" className="grid gap-1">
              <div>
                <EntityRefLink entity="run" id={receipt.runId} />
              </div>
              <ul className="text-sm tabular-nums">
                {receipt.items.map((item) => (
                  <li key={item.key}>
                    {page.rows.find(({ key }) => key === item.key)?.reference ??
                      item.key}{" "}
                    · {item.outcome}
                    {item.findingCount > 0
                      ? ` · ${countLabel(item.findingCount, "review finding", { formatted: true })}`
                      : ""}
                  </li>
                ))}
              </ul>
              {page.provider === "amazon" ? (
                <OrderReadback runId={receipt.runId} />
              ) : (
                <p>
                  Seller evidence retained for review. No payment allocations
                  changed.
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
