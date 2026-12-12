import {
  ORDER_EXPORT_MAX_BYTES,
  ORDER_EXPORT_PAGE_SIZE,
  type OrderExportRow,
} from "@cubby/schemas/order-export";
import type { CaptureConvergenceInput } from "@cubby/schemas/retailer-capture";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { imports } from "~/integrations/tanstack-query/generated/domains/imports.gen";
import { work } from "~/integrations/tanstack-query/generated/domains/work.gen";
import { formatOrderExportAmount } from "~/lib/order-export-amount";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Disclosure } from "~/ui/surfaces/disclosure";

const statusLabels: Record<OrderExportRow["status"], string> = {
  matched: "Matched Purchase",
  duplicate: "Duplicate",
  adjustment: "Adjustment",
  unmatched: "Unmatched",
  conflict: "Conflict",
  held: "Review required",
};

export function OrderExportImport() {
  const pickerId = useId();
  const [file, setFile] = useState<{ name: string; csv: string } | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const preview = useMutation(imports.previewOrderExport.mutationOptions());
  const commit = useMutation(imports.commitOrderExport.mutationOptions());
  const pending = reading || preview.isPending || commit.isPending;
  const page = preview.data;
  const error = preview.error ?? commit.error;

  function discard() {
    setFile(null);
    setSelected([]);
    setFileError(null);
    preview.reset();
    commit.reset();
  }

  async function readFile(next: File) {
    discard();
    if (!/\.csv$/iu.test(next.name) || next.size > ORDER_EXPORT_MAX_BYTES) {
      setFileError(
        "Choose a CSV up to 2 MB. Extract the CSV from the retailer’s ZIP first.",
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
      aria-labelledby={`${pickerId}-heading`}
    >
      <div>
        <h2 id={`${pickerId}-heading`} className="text-base font-semibold">
          Import retailer files
        </h2>
        <p className="text-sm text-muted-foreground">
          Amazon physical order history or eBay Seller Hub transaction report.
          Preview a CSV, then confirm the rows to import.
        </p>
      </div>
      <div
        className="grid gap-2 rounded-control border border-dashed border-border p-3"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          if (pending) return;
          const [dropped] = event.dataTransfer.files;
          if (event.dataTransfer.files.length === 1 && dropped)
            void readFile(dropped);
          else setFileError("Choose one CSV at a time.");
        }}
      >
        <label htmlFor={pickerId} className="font-medium">
          Drop a CSV here or choose a file
        </label>
        <input
          id={pickerId}
          className="max-w-full text-sm file:mr-2 file:rounded-control file:border-0 file:bg-well file:px-2 file:py-1"
          type="file"
          accept=".csv,text/csv"
          disabled={pending}
          onChange={(event) => {
            const next = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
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
        <p role="alert" className="text-sm text-destructive">
          {fileError}
        </p>
      )}
      {error && <ErrorDisplay error={error} />}
      {page && (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-medium">
              {page.provider === "amazon"
                ? "Amazon order history"
                : "eBay settlement evidence"}
            </h3>
            <span className="text-sm text-muted-foreground">
              Rows {page.page * ORDER_EXPORT_PAGE_SIZE + 1}–
              {page.page * ORDER_EXPORT_PAGE_SIZE + page.rows.length} of{" "}
              {page.total}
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
              {page.rows.map((row) => (
                <li
                  key={row.key}
                  className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 p-2 md:grid-cols-[auto_3fr_2fr_3fr]"
                >
                  <input
                    type="checkbox"
                    aria-label={`Select CSV row ${row.row}`}
                    className="mt-1 self-start"
                    disabled={!row.selectable}
                    checked={selected.includes(row.key)}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setSelected((items) =>
                        checked
                          ? [...items, row.key]
                          : items.filter((key) => key !== row.key),
                      );
                    }}
                  />
                  <div className="min-w-0 break-words">
                    <p className="font-medium">
                      {row.reference ?? `Row ${row.row}`}
                    </p>
                    <p className="text-muted-foreground">
                      {[row.date, row.description].filter(Boolean).join(" · ")}
                    </p>
                    {row.items.length > 0 && (
                      <Disclosure summary="Item amounts">
                        <ul className="grid gap-1">
                          {row.items.map((item, index) => (
                            // Ordered CSV occurrences can share an item title and amount.
                            // oxlint-disable-next-line react/no-array-index-key
                            <li key={index}>
                              {item.quantity ? `${item.quantity} × ` : ""}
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
                  <div className="col-start-2 md:col-start-auto">
                    <p className="font-medium">{statusLabels[row.status]}</p>
                    <p className="text-muted-foreground">{row.detail}</p>
                    {row.purchaseId && (
                      <EntityRefLink entity="purchase" id={row.purchaseId} />
                    )}
                  </div>
                </li>
              ))}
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
                  : `Commit selected rows${selected.length ? ` (${selected.length})` : ""}`}
              </Button>
            </div>
          )}
          {receipt && (
            <output className="grid gap-1">
              <div>
                <EntityRefLink entity="run" id={receipt.runId} />
              </div>
              <ul className="text-sm">
                {receipt.items.map((item) => (
                  <li key={item.key}>
                    {page.rows.find(({ key }) => key === item.key)?.reference ??
                      item.key}{" "}
                    · {item.outcome}
                    {item.findingCount > 0
                      ? ` · ${item.findingCount} review findings`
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
            </output>
          )}
        </div>
      )}
    </section>
  );
}

function OrderReadback({
  runId,
}: {
  runId: NonNullable<CaptureConvergenceInput["runId"]>;
}) {
  const read = useQuery({
    ...work.captureConvergence.queryOptions({ runId, includeItems: true }),
    refetchOnWindowFocus: "always",
    refetchOnMount: "always",
  });
  if (read.isError)
    return (
      <ErrorDisplay
        title="order outcomes"
        error={read.error}
        onRetry={() => void read.refetch()}
      />
    );
  const rows = read.data?.items;
  return (
    <div className="grid gap-2 text-sm">
      <div className="flex items-center gap-2">
        <strong>Current order outcomes</strong>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={read.isFetching}
          onClick={() => void read.refetch()}
        >
          {read.isFetching ? "Checking…" : "Check again"}
        </Button>
      </div>
      {!read.data ? null : !rows?.length ? (
        <p>
          No order observations found for this run. Outcomes are unverified.
        </p>
      ) : (
        rows.map((row) => (
          <div
            key={row.externalKey}
            className="flex flex-wrap items-center gap-2"
          >
            {row.purchaseId ? (
              <EntityRefLink entity="purchase" id={row.purchaseId} />
            ) : (
              <span>{row.orderId ?? "Order"}</span>
            )}
            {row.status === "cancelled_zero_net" ? (
              <span>Cancelled · zero net</span>
            ) : (
              <>
                {row.status === "needs_review" ? (
                  <span>Review extraction</span>
                ) : row.status === "pending_reconcile" ? (
                  <span>Reconciliation pending</span>
                ) : null}
                <span>{row.itemized ? "Itemized" : "Awaiting items"}</span>
                {row.itemLines > 0 ? (
                  <span>
                    {row.linkedProductLines} of {row.itemLines} lines linked ·{" "}
                    {row.identifiedLines} with a verified identifier or model
                  </span>
                ) : null}
                <span>
                  {row.paymentSettled
                    ? "Payment settled"
                    : "Payment unconfirmed"}
                </span>
              </>
            )}
          </div>
        ))
      )}
    </div>
  );
}
