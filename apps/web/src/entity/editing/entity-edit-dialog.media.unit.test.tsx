import { gardenEntryFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/gardenEntry";
import { imageOut } from "@cubby/schemas/image";
import { productWithMappingsAndFoodOut } from "@cubby/schemas/product";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { fromAny } from "@total-typescript/shoehorn";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import {
  entityReadFixture,
  fieldValueFixture,
} from "~/entity/fields/field-envelope.fixtures";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { mock } from "~/lib/test/mock-schema";
import { entityBrowserMutationResultSchema } from "~/server/entity-kernel/contracts";

import { staticSuggestionBasisFor } from "./dialog-field-suggestion-provider";
import {
  type EntityEditorPresentation,
  getEntityEditorPresentation,
} from "./editor-presentations";
import { EntityEditDialog } from "./entity-edit-dialog";
import { EntityEditorImages } from "./entity-editor-images";
import { usePhotoIdOwners } from "./media-draft";
import type { EntityEditRequest } from "./types";
import { createEntityMutationPort } from "./use-entity-commands";
import { useEntityEditSession } from "./use-entity-edit-session";

const gardenEntryOut = gardenEntryFieldEnvelopeSchemas.output;

installFeatures();

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  harness.dispose();
});

const image = (id: string, filename: string) =>
  entityReadFixture(imageOut, {
    contentType: "image/jpeg",
    status: "UPLOADED",
    useOriginal: false,
    width: 800,
    height: 600,
    fields: {
      url: fieldValueFixture(
        imageOut.shape.fields.shape.url,
        `https://example.com/${filename}`,
      ),
      representations: fieldValueFixture(
        imageOut.shape.fields.shape.representations,
        {
          original: `https://example.com/${filename}`,
          transparent: null,
          preferred: `https://example.com/${filename}`,
          preferredKind: "original",
        },
      ),
    },
    id: testShortcode("image", id),
    url: `https://example.com/${filename}`,
    filename,
    key: filename,
  });

const recordImageId = testShortcode("image", "IMG-RECORD");

describe("editor presentation media hook", () => {
  const record = mock(gardenEntryOut, {
    seed: 7,
    overrides: {
      fields: {
        // A record image the shell's gallery already shows.
        images: fieldValueFixture(gardenEntryOut.shape.fields.shape.images, [
          image("IMG-RECORD", "record.jpg"),
        ]),
      },
    },
  });
  const request = {
    entity: "gardenEntry" as const,
    operation: "update" as const,
    intent: "full" as const,
    surface: "dialog" as const,
    record,
  };
  const media: NonNullable<EntityEditorPresentation<"gardenEntry">["media"]> = (
    input,
  ) => ({
    actions: (
      <button type="button">
        Identify from {input.pendingImages.length} pending
      </button>
    ),
    // The record image again (deduplicated) plus a second collection.
    extraExistingImages: [
      {
        id: recordImageId,
        url: "https://example.com/record.jpg",
        filename: "record.jpg",
        key: "record.jpg",
      },
      {
        id: testShortcode("image", "IMG-LABEL"),
        url: "https://example.com/label.jpg",
        filename: "label.jpg",
        key: "label.jpg",
      },
    ],
    documents: <p>Manuals go here</p>,
  });

  function Harness() {
    const session = useEntityEditSession(request);
    const photoIdOwners = usePhotoIdOwners();
    const presentation = {
      ...getEntityEditorPresentation(harness.queryClient, request),
      media,
    };
    return (
      <EntityEditorImages
        entity="gardenEntry"
        operation="update"
        presentation={presentation}
        session={session}
        record={record}
        withRemoval
        withReorder={false}
        withPurposes={false}
        photoIdOwners={photoIdOwners}
      />
    );
  }

  it("renders the hook's actions and documents and merges its extra images once", () => {
    render(<Harness />, { wrapper: harness.wrapper });
    expect(
      screen.getByRole("button", { name: "Identify from 0 pending" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Manuals go here")).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: /^Remove record\.jpg$/ }),
    ).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Remove label.jpg" }),
    ).toBeInTheDocument();
  });
});

describe("image block attachment roles", () => {
  // Product is the one gallery whose attachments carry roles; the block
  // offers the role select only for it.
  const product = mock(productWithMappingsAndFoodOut, {
    seed: 8,
    overrides: { unitMappings: [] },
  });
  const record = {
    ...product,
    fields: {
      ...product.fields,
      images: {
        ...product.fields.images,
        result: {
          kind: "live" as const,
          decision: {
            outcome: {
              kind: "value" as const,
              value: [
                { ...image("IMG-RECORD", "record.jpg"), purpose: "item" },
              ],
            },
            provenance: { kind: "computed" as const },
          },
        },
      },
    },
  };
  const request = {
    entity: "product" as const,
    operation: "update" as const,
    intent: "full" as const,
    surface: "dialog" as const,
    record,
  };

  function Harness() {
    const session = useEntityEditSession(request);
    const photoIdOwners = usePhotoIdOwners();
    return (
      <>
        <EntityEditorImages
          entity="product"
          operation="update"
          presentation={getEntityEditorPresentation(
            harness.queryClient,
            request,
          )}
          session={session}
          record={record}
          withRemoval
          withReorder={false}
          withPurposes
          photoIdOwners={photoIdOwners}
        />
        <output data-testid="image-fields">
          {JSON.stringify({
            imageOrder: session.form.watch("imageOrder"),
            pendingImageIds: session.form.watch("pendingImageIds"),
            pendingImagePurposes: session.form.watch("pendingImagePurposes"),
          })}
        </output>
      </>
    );
  }

  // The attachment-role contract `useImageState` documented: a role correction
  // on an existing image rides `pendingImageIds` alongside its purpose, so
  // the repository applies the role without detaching the image.
  it("writes a role correction into pendingImagePurposes and pendingImageIds", async () => {
    render(<Harness />, { wrapper: harness.wrapper });
    fireEvent.click(
      screen.getByRole("combobox", { name: "Attachment role for record.jpg" }),
    );
    const row = await screen.findByRole("option", { name: "Label photo" });
    // Base UI Select commits a mouse click only after a pointerdown on the row.
    fireEvent.pointerDown(row);
    fireEvent.click(row);
    await waitFor(() =>
      expect(screen.getByTestId("image-fields")).toHaveTextContent(
        JSON.stringify({
          imageOrder: [recordImageId],
          pendingImageIds: [recordImageId],
          pendingImagePurposes: { [recordImageId]: "label" },
        }),
      ),
    );
  });
});

describe("EntityEditDialog thrown submit errors", () => {
  // The kernel validates only what the registry declares (required, custom
  // `validate`); a value the generated update schema then rejects used to
  // throw out of `submit()` as an unhandled rejection the dialog never showed.
  it("shows a build failure beside its field instead of swallowing it", async () => {
    const transport = vi.fn(async () =>
      entityBrowserMutationResultSchema.parse({
        action: "update",
        entity: "task",
        item: {},
        sideEffects: {},
      }),
    );
    const mutation = entityMutation.mutate.withTransport(transport);
    const mutationPort = createEntityMutationPort({
      execute: (command) => mutation.forEntity(command.entity).call(command),
    });
    const record = {
      id: testShortcode("task", "TSK-TEST"),
      name: "Laundry",
      status: "not_started",
      due: { start: "2026-08-20", end: null },
    };
    const request: Omit<EntityEditRequest<"task", "update">, "surface"> & {
      intent: "schedule";
    } = {
      entity: "task",
      operation: "update",
      intent: "schedule",
      record: fromAny(record),
      // Not one of `status`'s options: only the update schema catches it.
      seed: fromAny({ status: "bogus" }),
    };
    await act(async () => {
      render(
        <EntityEditDialog
          open
          onOpenChange={vi.fn()}
          mutationPort={mutationPort}
          request={request}
        />,
        { wrapper: harness.wrapper },
      );
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Save changes" }),
    );
    await waitFor(() =>
      expect(screen.getAllByText(/Invalid option/).length).toBeGreaterThan(0),
    );
    // The canonical Zod issue is path-keyed, so it renders beside `status`
    // (the assertion above) rather than in the banner of field-less issues.
    expect(transport).not.toHaveBeenCalled();
  });
});

describe("static suggestion basis", () => {
  // A suggest target's basis may name a record-only field the intent never
  // renders (product `categoryId` ← `classificationEvidence`); the provider
  // can only watch form paths, so that value has to be fixed off the record.
  it("takes basis keys outside the intent roster off the record, and nothing when every key is rendered", () => {
    const productFields = ["name", "brandId", "model", "notes", "categoryId"];
    expect(
      staticSuggestionBasisFor(harness.queryClient, "product", productFields, {
        id: "PRD-TEST",
        classificationEvidence: "Ring-bound sketchbook, 9x12",
      }),
    ).toEqual({ classificationEvidence: "Ring-bound sketchbook, 9x12" });
    expect(
      staticSuggestionBasisFor(
        harness.queryClient,
        "product",
        [...productFields, "classificationEvidence"],
        { id: "PRD-TEST", classificationEvidence: "evidence" },
      ),
    ).toBeUndefined();
    expect(
      staticSuggestionBasisFor(
        harness.queryClient,
        "product",
        productFields,
        undefined,
      ),
    ).toBeUndefined();
  });
});
