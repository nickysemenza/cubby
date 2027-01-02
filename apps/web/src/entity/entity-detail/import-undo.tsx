import type { PurchaseRunRepairWrite } from "@cubby/schemas/browser-repair";
import {
  parseShortcodeFor,
  type PurchaseShortcode,
} from "@cubby/schemas/identifiers";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState, type ReactNode } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { entityDetailLink } from "~/entity/entities";
import { PurchaseSeparation } from "~/entity/merge/purchase-separation";
import { financialTransaction } from "~/integrations/tanstack-query/generated/domains/financialTransaction.gen";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { formatCurrency } from "~/lib/number-format";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice, QueryError } from "~/ui/primitives/error-display";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

export function ImportUndo({ id }: { id: string }) {
  const [reviewedFold, setReviewedFold] = useState<string | null>(null);
  const purchaseId = parseShortcodeFor("purchase", id);
  const previewOptions = run.importUndoPreview.queryOptions({ purchaseId });
  const preview = useQuery({
    ...previewOptions,
    // Keep cached across remounts, but tag with run/purchase/expense so import,
    // undo, and purchase edits invalidate immediately.
    meta: {
      ...previewOptions.meta,
      cacheTags: [
        ...(previewOptions.meta?.cacheTags ?? []),
        ["run"],
        ["purchase"],
        ["expense"],
      ],
    },
  });
  if (preview.isError && !reviewedFold)
    return <QueryError query={preview} title="import undo" />;

  const { receiptImport, repairWrites = [] } = preview.data ?? {};
  // Settlement may refresh before the in-flight separation is acknowledged.
  const duplicateFold = reviewedFold ?? preview.data?.duplicateFold;
  const undos = repairWrites.map((write) => (
    <RepairWriteUndo key={write.receiptRef} write={write} />
  ));
  return (
    <>
      {receiptImport ? (
        <ReceiptImportUndo purchaseId={purchaseId} receipt={receiptImport} />
      ) : null}
      {duplicateFold ? (
        <PurchaseSeparation
          key={duplicateFold}
          size="sm"
          target={{ purchaseId, reconcileId: duplicateFold }}
          onOpenChange={(open) => setReviewedFold(open ? duplicateFold : null)}
          commit={async (expectedState) => {
            await financialTransaction.undoDuplicateFold.call({
              purchaseId,
              reconcileId: duplicateFold,
              expectedState,
            });
            return null;
          }}
        />
      ) : null}
      {repairWrites.length > 1 ? (
        <Disclosure
          summary={`Undo what Cubby changed (${repairWrites.length})`}
        >
          <Stack gap="sm">{undos}</Stack>
        </Disclosure>
      ) : (
        undos
      )}
    </>
  );
}

type UndoWords = {
  button: string;
  effect: string;
  confirm: string;
  keep: string;
};

const WRITES = {
  fill_from_billing: {
    button: "Undo billing details",
    effect:
      "Give this charge back the name it had before Cubby read the store’s billing history? A Product linked with it is unlinked. Amount, date and payment stay. Capture won’t fill it in again.",
    confirm: "Restore charge",
    keep: "Keep details",
  },
  itemize_purchase: {
    button: "Undo itemization",
    effect:
      "Replace the items Cubby read from the order with the charge that was here before?",
    confirm: "Remove items",
    keep: "Keep items",
  },
  save_order_page: {
    button: "Undo order page",
    effect: "Restore the order number and link from before Cubby saved them?",
    confirm: "Restore order link",
    keep: "Keep order page",
  },
  link_products: {
    button: "Undo Product link",
    effect: "Restore this item to how it was before Cubby linked it?",
    confirm: "Undo link",
    keep: "Keep link",
  },
  store_page: {
    button: "Undo store page",
    effect: "Remove the store page Cubby saved for this item’s Product?",
    confirm: "Remove store page",
    keep: "Keep store page",
  },
  save_product_cover: {
    button: "Undo cover photo",
    effect: "Remove the cover photo Cubby added to this Product?",
    confirm: "Remove cover",
    keep: "Keep cover",
  },
} satisfies Record<PurchaseRunRepairWrite["kind"] | "store_page", UndoWords>;

/** One change Cubby made from a page. The server decides whether it can still
 * be undone and says why not. */
function RepairWriteUndo({ write }: { write: PurchaseRunRepairWrite }) {
  const undo = useMutation(run.undoRepairWrite.mutationOptions());
  const { receiptRef, purchaseShortcode } = write;
  return (
    <ConfirmedUndo
      undo={undo}
      words={WRITES["pageOnly" in write ? "store_page" : write.kind]}
      onConfirm={() => undo.mutate({ purchaseShortcode, receiptRef })}
      subject={
        write.kind === "link_products" ? (
          <EntityRefLink entity="expense" id={write.expenseShortcode} />
        ) : write.kind === "save_product_cover" ? (
          <EntityRefLink entity="product" id={write.productShortcode} />
        ) : null
      }
    />
  );
}

function ConfirmedUndo({
  undo,
  words,
  onConfirm,
  subject,
}: {
  undo: { isSuccess: boolean; isPending: boolean; error: Error | null };
  words: UndoWords;
  onConfirm: () => void;
  subject?: ReactNode;
}) {
  const [confirm, setConfirm] = useState(false);
  if (undo.isSuccess) return null;
  if (undo.error)
    return <ActionFailureNotice title="Couldn't undo" error={undo.error} />;
  if (!confirm)
    return (
      <Row gap="xs" align="center" wrap>
        <Button size="sm" variant="outline" onClick={() => setConfirm(true)}>
          {words.button}
        </Button>
        {subject}
      </Row>
    );
  return (
    <Stack gap="sm">
      <p className="text-sm">{words.effect}</p>
      <Row gap="xs" align="center" wrap>
        <Button size="sm" disabled={undo.isPending} onClick={onConfirm}>
          {words.confirm}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={undo.isPending}
          onClick={() => setConfirm(false)}
        >
          {words.keep}
        </Button>
        {subject}
      </Row>
    </Stack>
  );
}

function ReceiptImportUndo({
  purchaseId,
  receipt,
}: {
  purchaseId: PurchaseShortcode;
  receipt: NonNullable<
    Awaited<ReturnType<typeof run.importUndoPreview.call>>["receiptImport"]
  >;
}) {
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState(false);
  const undo = useMutation(run.undoPrepared.mutationOptions());
  if (undo.isError)
    return (
      <ActionFailureNotice
        title="Couldn’t undo receipt import"
        error={undo.error}
        messages={
          undo.error
            ? undefined
            : [
                "Couldn’t confirm the undo. Refresh the purchase to review its current records.",
              ]
        }
      />
    );
  if (undo.isSuccess) return null;
  if (!confirm)
    return (
      <Button size="sm" variant="outline" onClick={() => setConfirm(true)}>
        Undo receipt import
      </Button>
    );
  const { lineCount, totalMinor, removesPurchase, runId, operationId } =
    receipt;
  const expenses = `${lineCount} ${lineCount === 1 ? "expense" : "expenses"}`;
  const total = formatCurrency(Number(totalMinor) / 100, 2, {
    fixedCents: true,
  });
  const words = removesPurchase
    ? {
        effect: `Remove this purchase and ${expenses} from spending (${total})? Cubby keeps the original evidence and skips this purchase on replay.`,
        confirm: "Remove purchase",
        keep: "Keep purchase",
      }
    : lineCount === 0
      ? {
          effect:
            "Undo the changes Cubby made when it linked this receipt? The purchase and its expenses stay.",
          confirm: "Undo receipt link",
          keep: "Keep receipt link",
        }
      : {
          effect: `Remove ${expenses} added by this receipt (${total})? The purchase stays. Cubby restores any expenses the import replaced.`,
          confirm: "Remove imported expenses",
          keep: "Keep imported expenses",
        };
  return (
    <Stack gap="sm">
      <p className="text-sm">{words.effect}</p>
      <Row gap="xs" align="center" wrap>
        <Button
          size="sm"
          disabled={undo.isPending}
          onClick={() =>
            undo.mutate(
              { purchaseId, operationId, runId },
              {
                onSuccess: () => {
                  if (removesPurchase)
                    void navigate(entityDetailLink("run", runId));
                },
              },
            )
          }
        >
          {words.confirm}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={undo.isPending}
          onClick={() => setConfirm(false)}
        >
          {words.keep}
        </Button>
      </Row>
    </Stack>
  );
}
