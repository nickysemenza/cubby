import type { StartPurchaseRepairInput } from "@cubby/schemas/browser-repair";
import {
  vendorShortcode,
  vendorAccountShortcode,
  purchaseShortcode,
} from "@cubby/schemas/identifiers";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";

import {
  VendorMailHistory,
  VendorAccountMailHistory,
} from "~/domains/email/ui/import-mail-history";
import { PurchaseLinePeopleAction } from "~/domains/purchase/ui/purchase-line-people";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { PurchaseDetailActions } from "~/entity/entity-detail/report-slot";
import { runHref } from "~/entity/routing/purchase-import-links";
import { rippleFor } from "~/integrations/tanstack-query/cache-tags";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { Button, buttonVariants } from "~/ui/primitives/button";
import { DialogTrigger } from "~/ui/primitives/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/ui/primitives/dropdown-menu";
import { Input } from "~/ui/primitives/input";
import { Spinner } from "~/ui/primitives/spinner";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";

import {
  captureUrlWithChrome,
  useChromeBridgeStatus,
  wakeChromeAgentCommands,
} from "./chrome-bridge";
import { ReceiptInvestigationDetailActions } from "./receipt-investigation";

function isHttps(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

async function openUrlInChrome(url: string) {
  const res = await captureUrlWithChrome({
    url,
    destination: "auto",
    openVisible: true,
  });
  if (!res.ok) toast.error(res.error);
}

function reportChromeFailure(
  res: { error: string; needsHuman?: boolean },
  openUrl: string,
) {
  if (res.needsHuman) {
    toast.warning(res.error, {
      action: {
        label: "Open in Chrome",
        onClick: () => {
          void openUrlInChrome(openUrl);
        },
      },
    });
    return;
  }
  toast.error(res.error);
}

/**
 * Product research and enrichment start a Run and open its live view.
 */
function StartInvestigationButton({
  payload,
}: {
  payload: StartPurchaseRepairInput;
}) {
  const { status } = useChromeBridgeStatus();
  const [starting, setStarting] = useState(false);
  const navigate = useNavigate();
  const publicResearch =
    "publicResearch" in payload && payload.publicResearch === true;
  if (!publicResearch && (!status?.connected || status.paused)) return null;
  const label = publicResearch
    ? "Search public web by barcode"
    : "Enrich product in Chrome";
  const errorMessage = publicResearch
    ? "Could not start public product research."
    : "Could not start Chrome product enrichment.";

  const handleInvestigate = async (includedOnly = false) => {
    setStarting(true);
    try {
      const data = await run.startRepair.call(
        publicResearch && includedOnly && "productShortcode" in payload
          ? { ...payload, includedOnly: true }
          : payload,
      );
      if (!publicResearch) void wakeChromeAgentCommands();
      toast.success(
        !data.created
          ? "Opened the existing investigation."
          : publicResearch
            ? "Started public product research."
            : "Started Chrome product enrichment.",
      );
      try {
        await navigate({ to: runHref(data.runId) });
      } catch (navError) {
        toast.error(
          navError instanceof Error
            ? navError.message
            : "Could not open the investigation run.",
        );
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : errorMessage);
    } finally {
      setStarting(false);
    }
  };

  if (publicResearch)
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={starting}
          render={<Button type="button" variant="outline" size="sm" />}
        >
          {starting ? "Starting…" : label}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => void handleInvestigate()}>
            Use normal paid fallback
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => void handleInvestigate(true)}>
            Use included credits and plan only
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={starting}
      onClick={() => void handleInvestigate()}
    >
      {starting ? <Spinner className="mr-1.5" aria-hidden="true" /> : null}
      {starting ? "Starting…" : label}
    </Button>
  );
}

export type ReconciliationTarget =
  | { vendorShortcode: DetailRecordOf<"vendor">["id"]; mode: "repair" }
  | Extract<
      StartPurchaseRepairInput,
      { vendorAccountShortcode: string } | { purchaseShortcode: string }
    >;

const reconciliationDate = z.iso.date();

function UncontrolledReconciliationDialog({
  target,
  browserAvailable,
}: {
  target: ReconciliationTarget;
  browserAvailable: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <ReconciliationDialog
      target={target}
      browserAvailable={browserAvailable}
      open={open}
      onOpenChange={setOpen}
      trigger={(starting) => (
        <DialogTrigger
          disabled={starting}
          render={<Button type="button" variant="outline" size="sm" />}
        >
          Reconcile now
        </DialogTrigger>
      )}
    />
  );
}

function ReconcileNow({ target }: { target: ReconciliationTarget }) {
  const { status } = useChromeBridgeStatus();
  return (
    <UncontrolledReconciliationDialog
      target={target}
      browserAvailable={!!status?.connected && !status.paused}
    />
  );
}

/** Controlled reconciliation dialog (no trigger); mounts Chrome bridge status only when rendered. */
export function ControlledReconciliationDialog({
  target,
  open,
  onOpenChange,
}: {
  target: ReconciliationTarget;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { status } = useChromeBridgeStatus();
  return (
    <ReconciliationDialog
      target={target}
      browserAvailable={!!status?.connected && !status.paused}
      open={open}
      onOpenChange={onOpenChange}
    />
  );
}

// The Work list checks the extension once for the whole selection.
export function ReconcileWorkRecord({
  entity,
  id,
  browserAvailable,
}: {
  entity: string;
  id: string;
  browserAvailable: boolean;
}) {
  if (entity === "purchase")
    return (
      <UncontrolledReconciliationDialog
        browserAvailable={browserAvailable}
        target={{
          purchaseShortcode: purchaseShortcode.parse(id),
          mode: "repair",
        }}
      />
    );
  if (entity === "vendorAccount")
    return (
      <UncontrolledReconciliationDialog
        browserAvailable={browserAvailable}
        target={{
          vendorAccountShortcode: vendorAccountShortcode.parse(id),
          mode: "repair",
        }}
      />
    );
  if (entity === "vendor")
    return (
      <UncontrolledReconciliationDialog
        browserAvailable={browserAvailable}
        target={{ vendorShortcode: vendorShortcode.parse(id), mode: "repair" }}
      />
    );
  return null;
}

export function ReconciliationDialog({
  target,
  browserAvailable,
  open,
  onOpenChange,
  trigger,
}: {
  target: ReconciliationTarget;
  browserAvailable: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger?: ReactNode | ((starting: boolean) => ReactNode);
}) {
  const navigate = useNavigate();
  const id = useId();
  const [includedOnly, setIncludedOnly] = useState(false);
  const [mode, setMode] = useState<"fill_gaps" | "refresh_all">("fill_gaps");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [starting, setStarting] = useState(false);
  const account = !("purchaseShortcode" in target);

  const resetDraft = () => {
    setMode("fill_gaps");
    setIncludedOnly(false);
    setFrom("");
    setTo("");
  };
  const prevOpenRef = useRef(open);
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      resetDraft();
    }
    prevOpenRef.current = open;
  }, [open]);

  const start = async () => {
    const startDate = account ? from.trim() : "";
    const endDate = account ? to.trim() : "";
    if (startDate && !reconciliationDate.safeParse(startDate).success) {
      throw new Error("Enter a valid From date in YYYY-MM-DD format.");
    }
    if (endDate && !reconciliationDate.safeParse(endDate).success) {
      throw new Error("Enter a valid To date in YYYY-MM-DD format.");
    }
    if (startDate && endDate && startDate > endDate) {
      throw new Error("The From date must be on or before the To date.");
    }

    setStarting(true);
    try {
      const input = {
        ...target,
        ...(includedOnly && { includedOnly: true as const }),
        reconciliation: {
          mode,
          ...(startDate ? { from: startDate } : {}),
          ...(endDate ? { to: endDate } : {}),
        },
      };
      const data = await run.startRepair.call(input);
      if (browserAvailable) void wakeChromeAgentCommands();
      onOpenChange(false);
      toast.success(
        data.created
          ? "Started reconciliation."
          : "Joined the existing reconciliation run.",
      );
      try {
        await navigate({ to: runHref(data.runId) });
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : "Could not open the reconciliation run.",
        );
      }
    } finally {
      setStarting(false);
    }
  };

  return (
    <Overlay
      open={open}
      onOpenChange={(next) => {
        if (next) resetDraft();
        onOpenChange(next);
      }}
      title={
        "vendorShortcode" in target
          ? "Reconcile your vendor account"
          : account
            ? "Reconcile account"
            : "Reconcile purchase"
      }
      trigger={typeof trigger === "function" ? trigger(starting) : trigger}
      primary={{
        label: "Start reconciliation",
        pendingLabel: "Starting…",
        onClick: start,
      }}
    >
      {!browserAvailable && (
        <p className="text-sm text-muted-foreground">
          Pi can start with saved evidence. Site visits need a connected,
          unpaused browser.
        </p>
      )}
      <fieldset disabled={starting} className="space-y-2">
        <legend className="text-sm font-medium">Scope</legend>
        <label className="flex min-h-8 items-center gap-2 text-sm max-sm:min-h-11">
          <input
            type="radio"
            name={`${id}-mode`}
            className="accent-primary"
            checked={mode === "fill_gaps"}
            onChange={() => setMode("fill_gaps")}
          />
          Fill gaps
        </label>
        <label className="flex min-h-8 items-center gap-2 text-sm max-sm:min-h-11">
          <input
            type="radio"
            name={`${id}-mode`}
            className="accent-primary"
            checked={mode === "refresh_all"}
            onChange={() => setMode("refresh_all")}
          />
          Refresh all
        </label>
      </fieldset>
      {account && (
        <fieldset
          disabled={starting}
          aria-describedby={`${id}-date-help`}
          className="space-y-2"
        >
          <legend className="text-sm font-medium">
            Order dates (optional)
          </legend>
          <p id={`${id}-date-help`} className="text-xs text-muted-foreground">
            Enter dates as YYYY-MM-DD. Both dates are inclusive. Setting either
            date excludes orders without a date.
          </p>
          <div className="grid grid-cols-2 gap-2">
            <label htmlFor={`${id}-From`} className="space-y-1 text-sm">
              <span>From</span>
              <Input
                id={`${id}-From`}
                value={from}
                onChange={(event) => setFrom(event.target.value)}
              />
            </label>
            <label htmlFor={`${id}-To`} className="space-y-1 text-sm">
              <span>To</span>
              <Input
                id={`${id}-To`}
                value={to}
                onChange={(event) => setTo(event.target.value)}
              />
            </label>
          </div>
        </fieldset>
      )}
      <label className="flex min-h-8 items-center gap-2 text-sm max-sm:min-h-11">
        <input
          type="checkbox"
          className="accent-primary"
          disabled={starting}
          checked={includedOnly}
          onChange={(event) => setIncludedOnly(event.target.checked)}
        />
        Use included credits and plan only
      </label>
    </Overlay>
  );
}

/** What Cubby has read of this record's mail, on the Background work page. */
function MailCoverageLink({
  search,
}: {
  search: { vendor: string } | { account: string };
}) {
  return (
    <Link
      to="/system/background"
      search={{ view: "mail", ...search }}
      className={buttonVariants({ variant: "ghost", size: "sm" })}
    >
      Mail coverage
    </Link>
  );
}

export function VendorHeaderActions({
  record,
}: {
  record: DetailRecordOf<"vendor">;
}) {
  return (
    <Row gap="xs" wrap>
      <ReconcileNow target={{ vendorShortcode: record.id, mode: "repair" }} />
      <VendorMailHistory record={record} />
      <MailCoverageLink search={{ vendor: record.id }} />
    </Row>
  );
}

/** Header actions on a VendorAccount page: reconciliation and mail import. */
export function VendorAccountHeaderActions({
  record,
}: {
  record: DetailRecordOf<"vendorAccount">;
}) {
  return (
    <Row gap="xs" wrap>
      <ReconcileNow
        target={{ vendorAccountShortcode: record.id, mode: "repair" }}
      />
      <VendorAccountMailHistory record={record} />
      <MailCoverageLink search={{ account: record.id }} />
    </Row>
  );
}

/** Header actions on a Purchase page: reconciliation and report actions. */
export function PurchaseHeaderActions({
  record,
}: {
  record: DetailRecordOf<"purchase">;
}) {
  const orderUrl = isHttps(record.orderUrl) ? record.orderUrl : null;
  return (
    <>
      <ReceiptInvestigationDetailActions entity="purchase" record={record} />
      <ReconcileNow
        target={{
          purchaseShortcode: record.id,
          mode: "repair",
          ...(orderUrl ? { url: orderUrl } : {}),
        }}
      />
      <PurchaseDetailActions record={record} />
      <PurchaseLinePeopleAction record={record} />
    </>
  );
}

/** Header action on a Product page: Pi-durable Chrome investigation & enrichment. */
export function ProductChromeRefreshAction({
  record,
}: {
  record: DetailRecordOf<"product">;
}) {
  const listingUrl =
    record.externalIds.find((entry) => isHttps(entry.url))?.url ?? null;
  return (
    <Row gap="xs" wrap>
      <StartInvestigationButton
        payload={{
          productShortcode: record.id,
          mode: "investigate",
          publicResearch: true,
        }}
      />
      <StartInvestigationButton
        payload={{
          productShortcode: record.id,
          mode: "repair",
          ...(listingUrl ? { url: listingUrl } : {}),
        }}
      />
    </Row>
  );
}

/**
 * Fallback button inside the Recipe URL scraper: fetches via the member's
 * signed-in Chrome tab (bypassing server-side bot walls) and saves/dedupes.
 */
export function GrabRecipeWithChromeButton({
  url,
  disabled,
}: {
  url: string | null | undefined;
  disabled?: boolean;
}) {
  const { status } = useChromeBridgeStatus();
  const [running, setRunning] = useState(false);
  const [savedShortcode, setSavedShortcode] = useState<string | null>(null);
  const queryClient = useQueryClient();
  if (!status?.connected || status.paused) return null;
  const validUrl = isHttps(url) ? url : null;

  const handleGrab = async () => {
    if (!validUrl) return;
    setRunning(true);
    setSavedShortcode(null);
    try {
      const res = await captureUrlWithChrome({
        url: validUrl,
        destination: "recipe",
      });
      if (!res.ok) {
        reportChromeFailure(res, validUrl);
        return;
      }
      const code = res.data.shortcode ?? null;
      setSavedShortcode(code);
      toast.success(
        res.data.stage === "updated"
          ? "Recipe is already in Cubby."
          : "Recipe captured via Chrome.",
      );
      void invalidateOperationTags(queryClient, rippleFor(["recipe", "image"]));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Row gap="xs" align="center" className="shrink-0">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled || running || !validUrl}
        onClick={() => void handleGrab()}
      >
        {running ? <Spinner className="mr-1.5" aria-hidden="true" /> : null}
        {running ? "Grabbing…" : "Grab with Chrome"}
      </Button>
      {savedShortcode ? (
        <EntityRefLink entity="recipe" id={savedShortcode} />
      ) : null}
    </Row>
  );
}
