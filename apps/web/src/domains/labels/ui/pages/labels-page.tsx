import { getRouteApi, useRouter } from "@tanstack/react-router";
import { uniq } from "es-toolkit";
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { AddLabelsPopover } from "~/domains/labels/ui/add-labels-popover";
import { FormatToggle } from "~/domains/labels/ui/format-toggle";
import { LabelSheet } from "~/domains/labels/ui/label-sheet";
import { LabelSummary } from "~/domains/labels/ui/label-summary";
import { PrintStyles } from "~/domains/labels/ui/print-styles";
import { PtouchPreview } from "~/domains/labels/ui/ptouch-preview";
import {
  isSheetFormat,
  SHEET_LAYOUTS,
  type LabelItem,
} from "~/domains/labels/ui/sheet-layouts";
import { useQrUrls } from "~/domains/labels/ui/use-qr-urls";
import { useShortcodeLookups } from "~/domains/labels/ui/use-shortcode-lookups";
import { Page } from "~/entity/page/page";
import { generateLabelCsv } from "~/lib/label-generator";
import { toggleInSet } from "~/lib/toggle-in-set";
import { NumberInput } from "~/ui/forms/number-input";
import { BackIcon } from "~/ui/icons/back.gen";
import { DownloadIcon } from "~/ui/icons/download.gen";
import { PrintIcon } from "~/ui/icons/print.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { StatusText } from "~/ui/primitives/status-text";

const route = getRouteApi("/_authenticated/labels");
const MAX_LABEL_COPIES = 20;
const NO_ITEMS: LabelItem[] = [];

export function LabelsPage() {
  const {
    codes,
    format = "pls134",
    skip = 0,
    copies: requestedCopies = 1,
  } = route.useSearch();
  const copies = Math.min(requestedCopies, MAX_LABEL_COPIES);
  const sheetLayout = isSheetFormat(format) ? SHEET_LAYOUTS[format] : null;
  const effectiveSkip = sheetLayout
    ? Math.min(skip, sheetLayout.labelsPerSheet - 1)
    : 0;
  const router = useRouter();
  const navigate = route.useNavigate();
  const [hidden, setHidden] = useState<Set<string>>(new Set());

  function handleCodesChange(newCodes: string) {
    void navigate({
      search: { codes: newCodes, format, skip: effectiveSkip, copies },
    });
  }

  const shortcodes = useMemo<string[]>(() => {
    const list =
      codes
        ?.split(",")
        .map((c: string) => c.trim())
        .filter((c: string) => c.length > 0) ?? [];
    return uniq(list);
  }, [codes]);

  const { items, isLoading, error, refetch } = useShortcodeLookups(shortcodes);
  const unresolvedCount = useMemo(() => {
    const resolved = new Set(items.map((item) => item.shortcode));
    return shortcodes.filter((shortcode) => !resolved.has(shortcode)).length;
  }, [items, shortcodes]);

  const exportItems = error ? NO_ITEMS : items;
  const visibleItems = useMemo(
    () => exportItems.filter((item) => !hidden.has(item.shortcode)),
    [exportItems, hidden],
  );
  const qr = useQrUrls(visibleItems, format);
  const visibleLabelItems = useMemo(() => {
    return visibleItems.flatMap((item) => {
      const label = { ...item, qrUrl: qr.qrUrls[item.shortcode] };
      if (copies === 1) return [label];
      return Array.from({ length: copies }, (_, index) => ({
        ...label,
        copyKey:
          index === 0 ? item.shortcode : `${item.shortcode}#${index + 1}`,
      }));
    });
  }, [visibleItems, qr.qrUrls, copies]);
  const hiddenItems = exportItems.filter((item) => hidden.has(item.shortcode));
  const hasExportRows = !isLoading && !error && visibleLabelItems.length > 0;
  const canPrint =
    hasExportRows && !qr.error && visibleLabelItems.every((item) => item.qrUrl);

  function toggleHidden(shortcode: string) {
    setHidden((prev) => toggleInSet(prev, shortcode));
  }

  function handleDownloadCsv() {
    // The visible sheet, not the lookup: Copies and hidden labels apply to the
    // P-Touch export too. Regression: the CSV ignored both.
    const csv = generateLabelCsv(visibleLabelItems);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "labels.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  if (shortcodes.length === 0) {
    return (
      <Page variant="list" title="Print labels">
        <EmptyState
          size="page"
          description="Select items from the locations or products table, or add them here."
          action={
            <AddLabelsPopover codes={codes} onCodesChange={handleCodesChange} />
          }
        >
          No items selected.
        </EmptyState>
      </Page>
    );
  }

  return (
    <>
      <Page
        variant="list"
        title="Print labels"
        actions={
          <div className="flex items-center gap-2 max-md:w-full max-md:flex-wrap">
            <Button variant="outline" onClick={() => router.history.back()}>
              <BackIcon className="mr-2 size-4" />
              Back
            </Button>
            <AddLabelsPopover codes={codes} onCodesChange={handleCodesChange} />
            <FormatToggle
              format={format}
              onChange={(f) =>
                navigate({
                  search: {
                    codes,
                    format: f,
                    copies,
                    skip: isSheetFormat(f)
                      ? Math.min(
                          effectiveSkip,
                          SHEET_LAYOUTS[f].labelsPerSheet - 1,
                        )
                      : 0,
                  },
                })
              }
            />
            {isSheetFormat(format) && (
              <label
                htmlFor="label-skip"
                className="flex items-center gap-1.5 text-sm" /* tight */
              >
                <span className="text-muted-foreground">Skip</span>
                <NumberInput
                  id="label-skip"
                  min={0}
                  max={SHEET_LAYOUTS[format].labelsPerSheet - 1}
                  value={effectiveSkip}
                  onValueChange={(next) =>
                    navigate({
                      search: {
                        codes,
                        format,
                        copies,
                        skip: Math.min(
                          SHEET_LAYOUTS[format].labelsPerSheet - 1,
                          Math.max(0, next ?? 0),
                        ),
                      },
                    })
                  }
                  className="h-11 w-14 text-center text-sm md:h-7.5"
                />
              </label>
            )}
            <label
              htmlFor="label-copies"
              className="flex items-center gap-1.5 text-sm" /* tight */
            >
              <span className="text-muted-foreground">Copies</span>
              <NumberInput
                id="label-copies"
                min={1}
                max={MAX_LABEL_COPIES}
                value={copies}
                onValueChange={(next) =>
                  navigate({
                    search: {
                      codes,
                      format,
                      skip: effectiveSkip,
                      copies: Math.min(
                        MAX_LABEL_COPIES,
                        Math.max(1, next ?? 1),
                      ),
                    },
                  })
                }
                className="h-11 w-14 text-center text-sm md:h-7.5"
              />
            </label>
            {format !== "ptouch" ? (
              <Button onClick={() => window.print()} disabled={!canPrint}>
                <PrintIcon className="mr-2 size-4" />
                Print
              </Button>
            ) : (
              <Button onClick={handleDownloadCsv} disabled={!hasExportRows}>
                <DownloadIcon className="mr-2 size-4" />
                Download CSV
              </Button>
            )}
          </div>
        }
      >
        {isLoading ? (
          <LoadingLine align="center" label="Loading labels…" />
        ) : error ? (
          <div className="space-y-3 py-6">
            <InlineLoadFailure error={error} />
            <Button variant="outline" onClick={() => void refetch()}>
              Retry label lookup
            </Button>
          </div>
        ) : (
          <>
            {unresolvedCount > 0 && (
              <StatusText tone="warning">
                {unresolvedCount} selected code
                {unresolvedCount === 1 ? " wasn't" : "s weren't"} found and
                won't be {isSheetFormat(format) ? "printed" : "exported"}.
              </StatusText>
            )}
            {isSheetFormat(format) ? (
              <>
                <LabelSummary
                  labelCount={visibleLabelItems.length}
                  skip={effectiveSkip}
                  labelsPerSheet={SHEET_LAYOUTS[format].labelsPerSheet}
                />
                <LabelSheet
                  items={visibleLabelItems}
                  layout={SHEET_LAYOUTS[format]}
                  skip={effectiveSkip}
                  onToggle={toggleHidden}
                />
                {qr.error ? (
                  <InlineLoadFailure
                    title="generating label QR codes"
                    error={qr.error}
                    live="alert"
                    onRetry={qr.retry}
                  />
                ) : null}
              </>
            ) : (
              <PtouchPreview items={visibleLabelItems} />
            )}
          </>
        )}
        {hiddenItems.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Description as="span" size="xs">
              Hidden:
            </Description>
            {hiddenItems.map((item) => (
              <Button
                key={item.shortcode}
                type="button"
                variant="outline"
                size="sm"
                className="font-mono"
                aria-label={`Restore ${item.name} label (${item.shortcode})`}
                onClick={() => toggleHidden(item.shortcode)}
              >
                Restore {item.name}
              </Button>
            ))}
          </div>
        )}
      </Page>
      {/* Portal to body so print CSS can hide everything else */}
      {sheetLayout &&
        createPortal(
          <>
            <PrintStyles layout={sheetLayout} />
            {canPrint ? (
              <LabelSheet
                items={visibleLabelItems}
                layout={sheetLayout}
                skip={effectiveSkip}
                printOnly
              />
            ) : (
              <p className="label-sheet hidden">
                {error || qr.error
                  ? "Labels couldn’t be prepared. Return to Cubby and retry before printing."
                  : isLoading || visibleLabelItems.length > 0
                    ? "Preparing labels. Return to Cubby and wait before printing."
                    : "There are no visible labels to print."}
              </p>
            )}
          </>,
          document.body,
        )}
    </>
  );
}
