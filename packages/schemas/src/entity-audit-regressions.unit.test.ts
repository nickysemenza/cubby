import { describe, expect, it } from "vite-plus/test";

import { formatConfidence } from "./ai";
import { browserInvestigateInput } from "./browser-companion";
import {
  browserRepairProposalPayload,
  browserRepairUndoRecord,
  repairWritesLabel,
  runRepairWrite,
} from "./browser-repair";
import { financialTransactionSettlementViolation } from "./financial-transaction";
import { linkProductsInput, linkProductsRequest } from "./repair-writes";
import vendor from "./entity-definitions/11-vendor.entity";
import { calendarDetailInput, calendarWindowInput } from "./calendar";
import { buildActorContext } from "./context";
import product from "./entity-definitions/00-product.entity";
import cookbook from "./entity-definitions/03-cookbook.entity";
import location from "./entity-definitions/04-location.entity";
import inventory from "./entity-definitions/05-inventory.entity";
import meal from "./entity-definitions/06-meal.entity";
import project from "./entity-definitions/09-project.entity";
import task from "./entity-definitions/10-task.entity";
import image from "./entity-definitions/18-image.entity";
import planting from "./entity-definitions/19-planting.entity";
import productCategory from "./entity-definitions/22-productCategory.entity";
import run from "./entity-definitions/23-run.entity";
import deviceInstall from "./entity-definitions/25-deviceInstall.entity";
import plant from "./entity-definitions/26-plant.entity";
import email from "./entity-definitions/28-email.entity";
import imageJob from "./entity-definitions/29-imageJob.entity";
import sourceTransactionRecord from "./entity-definitions/30-sourceTransactionRecord.entity";
import shipment from "./entity-definitions/32-shipment.entity";
import place from "./entity-definitions/37-place.entity";
import {
  fieldSchemasOf,
  parseEntityDeclarationMetadata,
} from "./entity-definitions/definition";
import { userId, type RunId } from "./identifier-fields";

describe("entity contract boundaries", () => {
  it("corrects the display of exact hundredths and still truncates", () => {
    expect(formatConfidence(0.58)).toBe("58% · low");
    expect(formatConfidence(0.5799)).toBe("57% · low");
    expect(formatConfidence(null, "high")).toBe("high");
  });

  it("preserves receipt grouping without setting an execution run", () => {
    const receiptRunId = "8a000000-0000-4000-8000-000000000001" as RunId;
    const actor = buildActorContext(userId.parse("synthetic-member"), "mcp", {
      receiptRunId,
    });
    expect(actor.receiptRunId).toBe(receiptRunId);
    expect(actor.runId).toBeNull();
  });

  it("rejects impossible civil dates and preserves window containment", () => {
    const parent = {
      startDate: "2026-03-01",
      endDateExclusive: "2026-03-05",
    };
    expect(calendarWindowInput.safeParse(parent).success).toBe(true);
    expect(
      calendarWindowInput.safeParse({
        startDate: "2026-02-30",
        endDateExclusive: "2026-03-02",
      }).success,
    ).toBe(false);
    expect(
      calendarDetailInput.safeParse({
        parent,
        startDate: "2026-03-02",
        endDateExclusive: "2026-03-05",
      }).success,
    ).toBe(true);
    expect(
      calendarDetailInput.safeParse({
        parent,
        startDate: "2026-03-02",
        endDateExclusive: "2026-03-06",
      }).success,
    ).toBe(false);
  });
});

describe("audited entity declarations", () => {
  it.each([
    product,
    cookbook,
    location,
    inventory,
    meal,
    project,
    task,
    image,
    planting,
    productCategory,
    run,
    deviceInstall,
    plant,
    email,
    imageJob,
    sourceTransactionRecord,
    shipment,
    place,
  ])("parses the $key declaration metadata", (declaration) => {
    expect(
      parseEntityDeclarationMetadata(declaration, declaration.key).key,
    ).toBe(declaration.key);
  });

  it("rejects whitespace names on write and reads existing names", () => {
    for (const schemas of [fieldSchemasOf(project), fieldSchemasOf(task)]) {
      expect(schemas.create.name.safeParse("  ").success).toBe(false);
      expect(schemas.update.name.safeParse("  ").success).toBe(false);
      expect(schemas.create.name.parse("  Example  ")).toBe("Example");
      expect(schemas.read.name.parse("  ")).toBe("  ");
    }
  });

  it("rejects negative category sort order before storage", () => {
    const schemas = fieldSchemasOf(productCategory);
    expect(schemas.create.sortOrder.parse(undefined)).toBe(0);
    expect(schemas.create.sortOrder.safeParse(-1).success).toBe(false);
    expect(schemas.update.sortOrder.safeParse(-1).success).toBe(false);
    expect(schemas.read.sortOrder.parse(1)).toBe(1);
  });

  it("explains why older image jobs can show zero recorded cost", () => {
    const metadata = parseEntityDeclarationMetadata(imageJob, "imageJob");
    for (const key of ["chargedCost", "standardCost"]) {
      expect(
        metadata.model?.fields.find((field) => field.key === key),
      ).toMatchObject({
        display: { columnGroup: "Recorded cost" },
        explanation: { description: expect.stringMatching(/14 days.*zero/iu) },
      });
    }
  });
});

describe("browser repair wire shapes", () => {
  it("keeps investigation defaults while rejecting fields from another target", () => {
    const input = { targetKind: "product", shortcode: "PRD-2CRC" };
    expect(browserInvestigateInput.parse(input).mode).toBe("repair");
    expect(
      browserInvestigateInput.safeParse({
        ...input,
        focusOrderIds: ["SYNTHETIC-ORDER"],
      }).success,
    ).toBe(false);
  });

  it("reads historical actions and keeps before-only undo evidence", () => {
    const payload = browserRepairProposalPayload.parse({
      summary: "Synthetic historical action",
      findings: [],
      actions: [
        {
          id: " action-1 ",
          kind: "update_purchase_metadata",
          label: " Update synthetic purchase ",
          rationale: " Synthetic evidence ",
        },
      ],
    });
    expect(payload.actions[0]?.id).toBe("action-1");
    const undo = browserRepairUndoRecord.parse({
      reversible: true,
      kind: "update_purchase_metadata",
      before: { locatorExisted: true, orderId: "A" },
      after: { locatorExisted: true, orderId: "B" },
    });
    expect(undo.before).toEqual({ locatorExisted: true, orderId: "A" });
    expect(undo.after).toEqual({ orderId: "B" });
  });

  it("counts link_products with explicit undefined pageOnly as linked items, not store pages", () => {
    expect(
      repairWritesLabel([
        runRepairWrite.parse({
          kind: "link_products",
          receiptRef: "repair_00000000000000000000000000000001",
          purchaseShortcode: "PUR-2CRC",
          expenseShortcode: "EXP-2CRC",
          productShortcode: "PRD-2CRC",
          pageOnly: undefined,
          undone: false,
        }),
        runRepairWrite.parse({
          kind: "link_products",
          receiptRef: "repair_00000000000000000000000000000002",
          purchaseShortcode: "PUR-2CRC",
          expenseShortcode: "EXP-2CRD",
          productShortcode: "PRD-2CRD",
          pageOnly: true,
          undone: false,
        }),
      ]),
    ).toBe("Linked 1 item · Added 1 store page");
  });

  it("enforces mutually exclusive pageRef / acceptedReceipt on linkProducts schemas", () => {
    const base = {
      requestKey: "synthetic-link-1",
      purchaseShortcode: "PUR-2CRC",
      lines: [
        {
          expenseShortcode: "EXP-2CRC",
          choices: [{ existing: "PRD-2CRC" }],
        },
      ],
    };
    const pageRef = "page_00000000000000000000000000000001";
    expect(linkProductsRequest.safeParse(base).success).toBe(false);
    expect(
      linkProductsRequest.safeParse({
        ...base,
        pageRef,
        acceptedReceipt: true,
      }).success,
    ).toBe(false);
    expect(linkProductsRequest.safeParse({ ...base, pageRef }).success).toBe(
      true,
    );
    expect(
      linkProductsRequest.safeParse({ ...base, acceptedReceipt: true }).success,
    ).toBe(true);
    expect(linkProductsInput.safeParse(base).success).toBe(false);
    expect(
      linkProductsInput.safeParse({ ...base, pageRef, acceptedReceipt: true })
        .success,
    ).toBe(false);
  });

  it("uses linked-specific wording for linked-only positive settlement kinds", () => {
    expect(
      financialTransactionSettlementViolation({
        linked: true,
        kind: "interest",
        amount: -5,
      }),
    ).toEqual({
      path: "amount",
      message: "interest linked to a Purchase must be positive",
    });
    expect(
      financialTransactionSettlementViolation({
        linked: false,
        kind: "interest",
        amount: -5,
      }),
    ).toBeNull();
  });

  it("assigns unique fkEdge policy order values for product and vendor", () => {
    for (const declaration of [product, vendor]) {
      const orders = declaration.edges.flatMap((edge) =>
        "policies" in edge &&
        "to" in edge.policies &&
        edge.policies.to.delete.kind === "disposition"
          ? [edge.policies.to.delete.order]
          : [],
      );
      expect(
        new Set(orders).size,
        `${declaration.key} has duplicate fkEdge order values`,
      ).toBe(orders.length);
    }
  });
});
