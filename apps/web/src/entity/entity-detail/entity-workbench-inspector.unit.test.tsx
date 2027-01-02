import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { entityDetailFor } from "~/entity/entity-detail";
import { entityReadFixture } from "~/entity/fields/field-envelope.fixtures";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

import { EntityWorkbenchInspector } from "./entity-workbench-inspector";

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;

afterEach(() => {
  restoreDispatch?.();
  restoreDispatch = undefined;
  harness?.dispose();
  harness = undefined;
});

describe("EntityWorkbenchInspector", () => {
  it("falls back safely instead of crashing when displayImages envelope is malformed", async () => {
    harness = createEditorBrowserTestHarness();
    const productId = testShortcode("product", "malformed-images");
    const validRecord = entityReadFixture(
      entityFieldEnvelopeSchemas.product.output,
      {
        id: productId,
        name: "Synthetic kettle",
      },
    );
    const malformedRecord = {
      ...validRecord,
      fields: {
        ...validRecord.fields,
        displayImages: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: {
            kind: "value",
            value: [{ unexpectedShape: true }],
          },
        },
      },
    };
    const detailQuery = entityDetailFor("product").queryOptions(productId);
    harness.queryClient.setQueryData<unknown>(
      detailQuery.queryKey,
      malformedRecord,
    );

    restoreDispatch = overrideOperationDispatch(async (operation) => {
      if (operation === "entity.detail") {
        return { ok: true, data: malformedRecord };
      }
      if (operation === "entityReport.getMany") {
        return { ok: true, data: { reports: [] } };
      }
      if (operation === "entity.connectedRecordsPreview") {
        return { ok: true, data: { views: [] } };
      }
      if (operation === "entity.graph") {
        return {
          ok: true,
          data: {
            roots: [],
            nodes: [],
            edges: [],
            branches: [],
            truncated: false,
          },
        };
      }
      return { ok: true, data: {} };
    });

    render(
      <EntityWorkbenchInspector
        entity="product"
        id={productId}
        seedName="Synthetic kettle"
      />,
      { wrapper: harness.wrapper },
    );

    expect(
      await screen.findByRole("heading", { name: "Synthetic kettle" }),
    ).toBeVisible();
  });
});
