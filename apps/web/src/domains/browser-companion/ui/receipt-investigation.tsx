import { purchaseInvestigationTarget } from "@cubby/schemas/browser-repair";
import type { ProductPurchaseOut } from "@cubby/schemas/purchase";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { headerAction } from "~/domains/plugin-helpers";
import { SHIPMENT_INVESTIGATION_READ_FIELDS } from "~/entity/actions/action-read-fields";
import { VerbButton, VerbMenuItem } from "~/entity/actions/action-verb-ui";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import type { EntityActionRow } from "~/entity/actions/entity-actions";
import { readPathValue } from "~/entity/read-path";
import { runHref } from "~/entity/routing/purchase-import-links";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { formatPlainDate } from "~/lib/date-format";
import { Picker } from "~/ui/forms/picker";
import { showErrorToast } from "~/ui/primitives/error-toast";
import { Overlay } from "~/ui/surfaces/overlay";

import { wakeChromeAgentCommands } from "./chrome-bridge";

type InvestigationEntity =
  | "purchase"
  | "shipment"
  | "shopOrder"
  | "financialTransaction"
  | "expense"
  | "product";
type Mode = "repair" | "investigate";
type Intent = "find_receipt" | "find_purchase";

const repairVerb = (intent: Intent) =>
  intent === "find_purchase" ? "findPurchase" : "findReceipt";

const targetIntent = (entity: InvestigationEntity, row: EntityActionRow) =>
  entity === "shipment" && !readPathValue(row, "purchaseId")
    ? "find_purchase"
    : "find_receipt";

const PAGE_SIZE = 50;

async function loadPurchases(id: string, offset = 0) {
  const result = await entityGraph.relation.call({
    entity: "product",
    relation: "purchases",
    id,
    offset,
    limit: PAGE_SIZE,
  });
  return {
    purchases: result.items.filter(
      (row): row is ProductPurchaseOut => "purchaseId" in row,
    ),
    nextOffset:
      offset + PAGE_SIZE < result.totalCount ? offset + PAGE_SIZE : null,
  };
}

type PurchaseChoice = Awaited<ReturnType<typeof loadPurchases>> & {
  row: EntityActionRow;
  mode: Mode;
};

function useReceiptInvestigation(entity: InvestigationEntity) {
  const navigate = useNavigate();
  const [choice, setChoice] = useState<PurchaseChoice | null>(null);
  const [pending, setPending] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const busy = useRef(false);

  async function start(row: EntityActionRow, mode: Mode, purchaseId?: string) {
    if (busy.current) return { success: false };
    busy.current = true;
    setPending(true);
    const toastId = toast.loading("Starting investigation…");
    try {
      if (entity === "product" && !purchaseId) {
        const page = await loadPurchases(row.id);
        if (page.purchases.length > 1 || page.nextOffset !== null) {
          setChoice({ row, mode, ...page });
          return { success: true };
        }
        purchaseId = page.purchases[0]?.purchaseId;
        if (!purchaseId) {
          toast.info("Link a purchase to this product to find its receipt.");
          return { success: false };
        }
      }
      const { runId } = await run.startInvestigation.call({
        target: purchaseInvestigationTarget.parse({
          entity,
          id: row.id,
          ...(purchaseId && { purchaseId }),
        }),
        intent: targetIntent(entity, row),
        mode,
      });
      void wakeChromeAgentCommands();
      setChoice(null);
      await navigate({ to: runHref(runId) });
      return { success: true };
    } catch (error) {
      showErrorToast(error);
      return { success: false };
    } finally {
      toast.dismiss(toastId);
      busy.current = false;
      setPending(false);
    }
  }

  async function loadMore() {
    if (!choice || choice.nextOffset === null) return;
    setLoadingMore(true);
    try {
      const page = await loadPurchases(choice.row.id, choice.nextOffset);
      setChoice((current) =>
        current === choice
          ? {
              ...choice,
              nextOffset: page.nextOffset,
              purchases: [...choice.purchases, ...page.purchases],
            }
          : current,
      );
    } catch (error) {
      showErrorToast(error);
    } finally {
      setLoadingMore(false);
    }
  }

  return {
    start,
    pending,
    chooser: choice && (
      <Overlay
        open
        onOpenChange={(open) => {
          if (!open) setChoice(null);
        }}
        title="Choose a purchase"
        pending={pending}
      >
        <Picker
          label="Purchase"
          placeholder="Search purchases"
          items={choice.purchases.map((purchase) => ({
            id: purchase.purchaseId,
            name: [
              purchase.displayLabel || purchase.vendorName || "Purchase",
              purchase.date && formatPlainDate(purchase.date),
              purchase.orderId,
            ]
              .filter(Boolean)
              .join(" · "),
          }))}
          value={null}
          setValue={(item) => {
            if (item) void start(choice.row, choice.mode, item.id);
          }}
          disabled={pending}
          hasNextPage={choice.nextOffset !== null}
          isFetchingNextPage={loadingMore}
          onLoadMore={() => void loadMore()}
        />
      </Overlay>
    ),
  };
}

export function receiptInvestigationActions(entity: InvestigationEntity) {
  const action = (mode: Mode, intent: Intent = "find_receipt") => {
    const verb =
      mode === "investigate" ? "investigateOnly" : repairVerb(intent);
    const applies = (row: EntityActionRow) =>
      mode === "investigate" || targetIntent(entity, row) === intent;
    return defineEntityAction({
      verb,
      entities: [entity],
      arity: "single",
      surfaces: ["row", "inspector"],
      placement: { inspector: "overflow" },
      group: "organize",
      ...(entity === "shipment" && {
        readFields: SHIPMENT_INVESTIGATION_READ_FIELDS,
      }),
      use: () => {
        const { start, pending, chooser } = useReceiptInvestigation(entity);
        return {
          run: async ([row]) => (row ? start(row, mode) : { success: false }),
          availability: ({ rows: [row] }) => {
            if (row && !applies(row)) return { status: "hidden" };
            if (pending)
              return { status: "disabled", reason: "Starting investigation…" };
            return { status: "available" };
          },
          rowMenuItem: (row) =>
            applies(row) && (
              <VerbMenuItem
                verb={verb}
                disabled={pending}
                onSelect={(event) => {
                  event.stopPropagation();
                  void start(row, mode);
                }}
              />
            ),
          dialog: chooser,
        };
      },
    });
  };
  return [
    action("repair"),
    ...(entity === "shipment" ? [action("repair", "find_purchase")] : []),
    action("investigate"),
  ];
}

export function ReceiptInvestigationDetailActions({
  entity,
  record,
}: {
  entity: InvestigationEntity;
  record: EntityActionRow;
}) {
  const { start, pending, chooser } = useReceiptInvestigation(entity);
  return (
    <>
      <VerbButton
        verb={repairVerb(targetIntent(entity, record))}
        variant="ghost"
        disabled={pending}
        onClick={() => void start(record, "repair")}
      />
      <VerbButton
        verb="investigateOnly"
        variant="ghost"
        disabled={pending}
        onClick={() => void start(record, "investigate")}
      />
      {chooser}
    </>
  );
}

export const receiptInvestigationHeaderAction = <E extends InvestigationEntity>(
  entity: E,
) =>
  headerAction<E>(async () => ({
    default: ({ record }) => (
      <ReceiptInvestigationDetailActions entity={entity} record={record} />
    ),
  }));
