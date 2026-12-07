import type { DetailRendererId } from "@cubby/schemas/entity-manifest";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { QueryClient } from "@tanstack/react-query";

import type {
  DetailRecordOf,
  GenericDetailEntity,
} from "~/entity/entity-detail/detail-record";
import { featureRegistry } from "~/entity/feature-registry";
import { entityMetadata } from "~/entity/metadata";
import {
  implemented,
  type PresentationCoverage,
} from "~/entity/presentation-coverage";

import type { DetailFieldRenderer } from "../entity-display";
import { emailDetailFields } from "./email";
import { financialAccountDetailFields } from "./financial-account";
import { imageDetailFields } from "./image-capture";
import { inventoryDetailFields } from "./inventory";
import { ledgerTransferDetailFields } from "./ledger-transfer";
import { productDetailFields } from "./product";
import { recipeDetailFields } from "./recipe";
import { runDetailFields } from "./run";
import { isSharedDetailRenderer, sharedDetailRenderer } from "./shared";
import { shipmentDetailFields } from "./shipment";
import { renderSpendingCategorySummary } from "./spending-category-summary";

export type EntityDetailFieldRenderers<E extends GenericDetailEntity> =
  Readonly<Record<DetailRendererId<E>, DetailFieldRenderer<DetailRecordOf<E>>>>;

type DetailRendererEntity = {
  [E in GenericDetailEntity]: DetailRendererId<E> extends never ? never : E;
}[GenericDetailEntity];

type EntityDetailRendererCoverage<E extends DetailRendererEntity> = Readonly<
  Record<
    Exclude<DetailRendererId<E>, "state" | "progress">,
    PresentationCoverage<DetailFieldRenderer<DetailRecordOf<E>>>
  >
>;

/**
 * Domain rendering for the detail fields whose value is not a scalar — a
 * structured JSON column, an external-id list, a barcode that reads
 * differently as an ISBN. Every other field renders generically
 * (`renderDetailFieldValue`); a JSON field with no entry here shows as
 * readable JSON rather than failing.
 */
const buildDetailRendererCoverage = () => {
  const {
    expense: expenseDetailFields,
    financialTransaction: financialTransactionDetailFields,
  } = featureRegistry().detailFieldRenderers;
  return {
    inventory: {
      ownerLedgerPartyId: implemented(inventoryDetailFields.ownerLedgerPartyId),
    },
    expense: {
      "expense-spending-category": implemented(
        expenseDetailFields["expense-spending-category"],
      ),
      "expense-project": implemented(expenseDetailFields["expense-project"]),
    },
    product: {
      "product-cost": implemented(productDetailFields["product-cost"]),
      "product-id": implemented(productDetailFields["product-id"]),
      "product-category": implemented(productDetailFields["product-category"]),
      "product-primary-gtin": implemented(
        productDetailFields["product-primary-gtin"],
      ),
      "product-fdc-id": implemented(productDetailFields["product-fdc-id"]),
      "product-ingredient": implemented(
        productDetailFields["product-ingredient"],
      ),
      "product-external-ids": implemented(
        productDetailFields["product-external-ids"],
      ),
      "product-tags": implemented(productDetailFields["product-tags"]),
    },
    recipe: {
      "recipe-source": implemented(recipeDetailFields["recipe-source"]),
    },
    email: {
      "email-import-outcome": implemented(
        emailDetailFields["email-import-outcome"],
      ),
    },
    shipment: {
      "shipment-order": implemented(shipmentDetailFields["shipment-order"]),
    },
    run: {
      "run-ai-cost": implemented(runDetailFields["run-ai-cost"]),
      "run-failure-details": implemented(
        runDetailFields["run-failure-details"],
      ),
      "run-failure-code": implemented(runDetailFields["run-failure-code"]),
    },
    financialAccount: {
      "financial-account-identity": implemented(
        financialAccountDetailFields["financial-account-identity"],
      ),
    },
    purchase: {
      "spending-category-summary": implemented((record) => {
        const effectiveRecordSpendingCategorySummary = fieldValueOf(
          record.fields.spendingCategorySummary,
        );
        return {
          value: renderSpendingCategorySummary(
            effectiveRecordSpendingCategorySummary,
          ),
        };
      }),
    },
    financialTransaction: {
      "spending-category-summary": implemented(
        financialTransactionDetailFields["spending-category-summary"],
      ),
      "financial-transaction-vendor-inference": implemented(
        financialTransactionDetailFields[
          "financial-transaction-vendor-inference"
        ],
      ),
      "financial-transaction-allocations": implemented(
        financialTransactionDetailFields["financial-transaction-allocations"],
      ),
    },
    ledgerTransfer: {
      "ledger-transfer-classification": implemented(
        ledgerTransferDetailFields["ledger-transfer-classification"],
      ),
    },
    image: {
      "image-capture-location": implemented(
        imageDetailFields["image-capture-location"],
      ),
      "image-sightings": implemented(imageDetailFields["image-sightings"]),
    },
  } satisfies {
    [E in DetailRendererEntity]: EntityDetailRendererCoverage<E>;
  };
};

let detailCoverage: ReturnType<typeof buildDetailRendererCoverage> | undefined;

/** Every detail renderer disposition; the expense and transaction fills come from the feature registry. */
export const detailRendererCoverage = () =>
  (detailCoverage ??= buildDetailRendererCoverage());

type ErasedDetailCoverage = Readonly<
  Record<string, PresentationCoverage<DetailFieldRenderer<never>>>
>;

const detailCoverageFor = (
  entity: GenericDetailEntity,
): ErasedDetailCoverage | undefined => {
  const coverage = detailRendererCoverage();
  switch (entity) {
    case "inventory":
      return coverage.inventory;
    case "expense":
      return coverage.expense;
    case "product":
      return coverage.product;
    case "recipe":
      return coverage.recipe;
    case "email":
      return coverage.email;
    case "shipment":
      return coverage.shipment;
    case "run":
      return coverage.run;
    case "financialAccount":
      return coverage.financialAccount;
    case "purchase":
      return coverage.purchase;
    case "financialTransaction":
      return coverage.financialTransaction;
    case "ledgerTransfer":
      return coverage.ledgerTransfer;
    case "image":
      return coverage.image;
    default:
      return undefined;
  }
};

/**
 * The renderers for one entity, read through the erased map the page walks.
 * The shared `state` and `progress` rows come from the runtime, for a declared
 * id or the field `presentation.state`/`progress` names.
 */
export const detailFieldRenderersFor = (
  queryClient: QueryClient,
  entity: GenericDetailEntity,
): Readonly<Record<string, DetailFieldRenderer<never>>> | undefined => {
  const coverage = detailCoverageFor(entity);
  const entries = entityMetadata(queryClient, entity).fields.fields.flatMap(
    (field) => {
      const shared = sharedDetailRenderer(queryClient, entity, field);
      if (shared) return [[field.key, shared] as const];
      const renderer = field.display.renderer?.detail;
      if (
        renderer === null ||
        renderer === undefined ||
        isSharedDetailRenderer(renderer)
      )
        return [];
      const disposition = coverage?.[renderer];
      if (disposition === undefined) {
        throw new Error(`No web detail renderer coverage for ${renderer}`);
      }
      if (disposition.kind !== "implemented") {
        throw new Error(`Web detail renderer ${renderer} is not implemented`);
      }
      return [[field.key, disposition.implementation] as const];
    },
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};
