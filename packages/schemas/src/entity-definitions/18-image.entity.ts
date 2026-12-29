import { booleanOptions, presenceOptions } from "./filter-helpers";
import { fkEdge } from "./edges";
import { historicalDateRangePresets } from "../date-range";
import {
  entitySelect,
  hiddenField,
  idField,
  readField,
  readOnly,
  timestampField,
} from "./field-policy";
import { imageReadSchemas } from "../image-processing";
import {
  imageCaptureAttribution,
  imageCaptureLocation,
  imageMetadataOutcome,
  imageProvenanceEvidence,
  imageSourceEvidence,
} from "../image-capture-fields.js";
import { imageSightingOut } from "../image-sighting-fields.js";
import { optionalImageRepresentations } from "../image-summary.js";
import { defineEntity, defineEntityModel } from "./definition.js";
import { labelField } from "./label-field.js";
import { imageShortcode, ledgerPartyShortcode } from "../identifier-fields.js";
import { z } from "zod";
import { dateTime } from "../codec";
const generatedImageStatusValues = ["PENDING", "UPLOADED", "FAILED"] as const;
const generatedImageRenderStatusValues = [
  "unverified",
  "verified",
  "failed",
] as const;
const generatedImageStorageStatusValues = [
  "unverified",
  "available",
  "missing",
  "metadata_mismatch",
] as const;
const imageSourceValues = ["own", "catalog", "unknown", "screenshot"] as const;
const { definition, readSchemas } = defineEntityModel(
  {
    key: "image",
    edges: [
      fkEdge({
        column: "ImageProcessingJob.imageId",
        from: "imageJob",
        to: "image",
        toEnd: {
          role: "metadata",
          label: "image processing jobs",
          description:
            "Durable processing state for this original image; queue delivery is only a wakeup for this record.",
        },
        order: 0,
        onDelete: {
          code: "deleteRow",
          effect: "hard-delete",
          description:
            "The original image's durable processing attempts are removed before the original row.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "ImageProcessingJob.imageId",
          },
        },
      }),
      fkEdge({
        column: "SourceOrderObservation.primaryDocumentImageId",
        from: "row:SourceOrderObservation",
        to: "image",
        ownership: {
          kind: "excluded",
          reason: "Immutable source extraction history.",
        },
        toEnd: {
          role: "media",
          label: "observed primary documents",
          description:
            "Optional source media for an immutable extraction; explicit Image deletion clears only this pointer.",
        },
        order: 1,
        onDelete: {
          code: "clearFk",
          effect: "detach",
          description:
            "Explicit Image deletion clears optional media only; extraction, bindings, checksum and captured fingerprint remain immutable.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "SourceOrderObservation.primaryDocumentImageId",
          },
        },
      }),
      fkEdge({
        column: "SourceOrderObservation.screenshotImageId",
        from: "row:SourceOrderObservation",
        to: "image",
        ownership: {
          kind: "excluded",
          reason: "Immutable source extraction history.",
        },
        toEnd: {
          role: "media",
          label: "observed screenshots",
          description:
            "Optional source media for an immutable extraction; explicit Image deletion clears only this pointer.",
        },
        order: 2,
        onDelete: {
          code: "clearFk",
          effect: "detach",
          description:
            "Explicit Image deletion clears optional media only; extraction, bindings, checksum and captured fingerprint remain immutable.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "SourceOrderObservation.screenshotImageId",
          },
        },
      }),
      fkEdge({
        column: "EntityAttachment.imageId",
        from: "row:EntityAttachment",
        to: "image",
        ownership: { kind: "identity", column: "EntityAttachment.entityId" },
        toEnd: {
          role: "media",
          label: "attachments",
          description:
            "A file attached to an entity: a gallery photo, a document, a cookbook cover, or a vendor logo. Says nothing about ownership.",
        },
        order: 3,
        onDelete: {
          code: "deleteRow",
          effect: "hard-delete",
          description:
            "Every entity's association with the image — gallery photo, document, cookbook cover, or vendor logo — is removed along with the image; the subjects survive.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "EntityAttachment.imageId",
          },
        },
      }),
      fkEdge({
        column: "PhotoRunImage.imageId",
        from: "row:PhotoRunImage",
        to: "image",
        ownership: { kind: "column", column: "PhotoRunImage.runId" },
        toEnd: {
          role: "history",
          label: "photo import runs",
          description:
            "A Run-owned image work item preserves picker and processing state.",
        },
        order: 4,
        onDelete: {
          code: "deleteRow",
          effect: "hard-delete",
          description:
            "A photo-inventory worklist row cannot outlive its image: a target always names an entity, so the link is never cleared.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "PhotoRunImage.imageId",
          },
        },
      }),
      fkEdge({
        column: "ImageDerivative.imageId",
        from: "row:ImageDerivative",
        to: "image",
        ownership: { kind: "column", column: "ImageDerivative.imageId" },
        toEnd: {
          role: "media",
          label: "image derivatives",
          description:
            "A transparent representation derived from this original image; it is never a gallery attachment of its own.",
        },
        order: 5,
        onDelete: {
          code: "deleteRow",
          effect: "hard-delete",
          description:
            "Non-gallery derivative records are removed with their original image.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "ImageDerivative.imageId",
          },
        },
      }),
      fkEdge({
        column: "ImportPreparedOrder.primaryDocumentImageId",
        from: "row:ImportPreparedOrder",
        to: "image",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "media",
          label: "prepared primary documents",
          description:
            "The primary source document retained by an immutable prepared import order.",
        },
        order: 6,
        onDelete: {
          code: "clearFk",
          effect: "detach",
          description:
            "Prepared import evidence remains while its deleted primary document link is cleared.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "ImportPreparedOrder.primaryDocumentImageId",
          },
        },
      }),
      fkEdge({
        column: "ImportPreparedOrder.screenshotImageId",
        from: "row:ImportPreparedOrder",
        to: "image",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "media",
          label: "prepared screenshots",
          description:
            "The browser screenshot retained by an immutable prepared import order.",
        },
        order: 7,
        onDelete: {
          code: "clearFk",
          effect: "detach",
          description:
            "Prepared import evidence remains while its deleted screenshot link is cleared.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "ImportPreparedOrder.screenshotImageId",
          },
        },
      }),
      fkEdge({
        column: "OrderMailAttachment.imageId",
        from: "row:OrderMailAttachment",
        to: "image",
        ownership: {
          kind: "excluded",
          reason:
            "Workflow evidence about entities, not a relationship between them.",
        },
        toEnd: {
          role: "media",
          label: "mail attachments",
          description: "A normalized document captured from an order email.",
        },
        order: 8,
        onDelete: {
          code: "clearFk",
          effect: "detach",
          description:
            "The normalized mail attachment remains while its optional stored image is cleared.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "OrderMailAttachment.imageId",
          },
        },
      }),
      fkEdge({
        column: "ImageSighting.imageId",
        from: "row:ImageSighting",
        to: "image",
        ownership: { kind: "column", column: "ImageSighting.imageId" },
        toEnd: {
          role: "owned-child",
          label: "sightings",
          description:
            "A report of this image appearing in a member's photo library or cloud asset; meaningless without the original image.",
        },
        order: 9,
        onDelete: {
          code: "deleteRow",
          effect: "hard-delete",
          description: "A sighting cannot outlive the image it reports on.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "ImageSighting.imageId",
          },
        },
      }),
      fkEdge({
        column: "EntityImagePreference.coverImageId",
        from: "row:EntityImagePreference",
        to: "image",
        ownership: {
          kind: "identity",
          column: "EntityImagePreference.entityId",
        },
        toEnd: {
          role: "metadata",
          label: "pinned covers",
          description: "Root-local cover pin pointing at this image.",
        },
        order: 10,
        onDelete: {
          code: "deleteRow",
          effect: "hard-delete",
          description:
            "Removing a pinned image clears the root-local cover pin so automatic cover selection resumes.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "EntityImagePreference.coverImageId",
          },
        },
      }),
      fkEdge({
        column: "EntityHiddenImage.imageId",
        from: "row:EntityHiddenImage",
        to: "image",
        ownership: {
          kind: "identity",
          column: "EntityHiddenImage.entityId",
        },
        toEnd: {
          role: "metadata",
          label: "hidden display exclusions",
          description:
            "Root-local display exclusion hiding this image on a specific entity.",
        },
        order: 11,
        onDelete: {
          code: "deleteRow",
          effect: "hard-delete",
          description:
            "Removing an image drops any root-local display exclusions referencing it.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "EntityHiddenImage.imageId",
          },
        },
      }),
      fkEdge({
        column: "ImageSubject.imageId",
        from: "row:ImageSubject",
        to: "image",
        ownership: { kind: "column", column: "ImageSubject.imageId" },
        toEnd: {
          role: "metadata",
          label: "subject tags",
          description:
            "Per-image subject tags scoping this image within multi-subject events.",
        },
        order: 12,
        onDelete: {
          code: "deleteRow",
          effect: "hard-delete",
          description:
            "Removing an image drops its per-image subject associations.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "ImageSubject.imageId",
          },
        },
      }),
      fkEdge({
        column: "ProductExperience.imageId",
        from: "row:ProductExperience",
        to: "image",
        ownership: { kind: "column", column: "ProductExperience.productId" },
        toEnd: {
          role: "media",
          label: "product experience photos",
          description: "The photo taken when a member tried a product.",
        },
        order: 13,
        onDelete: {
          code: "clearFk",
          effect: "detach",
          description: "The experience stays without its photo.",
          handler: {
            module: "~/domains/image/server/repo/image",
            export: "clearImageEdge",
            argument: "ProductExperience.imageId",
          },
        },
      }),
    ],

    names: { singular: "Image", plural: "Images" },
    route: {
      listColumns: {
        module: "~/domains/image/ui/list-columns",
        export: "imageListOverride",
      },
      basePath: "images",
      // The upload dialog owns this route's create trigger.
      list: null,
    },
    table: "Image",
    identifiers: { brand: "ImageId", shortcode: "IMG-" },
    presentation: {
      edit: {
        sections: [
          {
            id: "source",
            title: "Source",
            fields: ["source", "sourcePageUrl", "sourceAssetUrl", "sourceName"],
          },
          {
            id: "capture",
            title: "Capture",
            fields: ["capturedAt", "capturedByPartyId"],
          },
        ],
      },
      searchFacts: ["capturedAt", "size"],
      titleField: "filename",
      domain: null,
      description: "Images attached to household records.",
      emptyState: {
        title: "No photos yet",
        description:
          "Add photos to attach them to recipes, products, and places.",
      },
      sections: [
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            {
              title: "Linked records",
              show: "report:image.associations",
              jump: "associations",
            },
            { title: "Size", show: "field:size" },
            { title: "Processing", show: "field:status" },
          ],
        },
        {
          kind: "custom",
          id: "media",
          title: "Image",
          weight: "answer",
          draws: ["photos", "view:image-processing"],
        },
        {
          kind: "report",
          id: "associations",
          title: "Used by",
          weight: "answer",
          report: "image.associations",
        },
        {
          kind: "custom",
          id: "suggestions",
          title: "Suggestions when assigned",
          weight: "evidence",
          selfReporting: false,
          draws: ["view:image-suggestions"],
        },
        {
          kind: "relation",
          id: "image-jobs",
          title: "Image jobs",
          relation: "image-jobs",
          weight: "evidence",
          filter: { descriptor: "imageId" },
        },
        {
          kind: "facts",
          id: "capture",
          title: "Capture",
          fields: [
            "capturedByPartyId",
            "captureAttribution",
            "capturePlaceName",
            "captureDeviceLabel",
            "captureLocation",
            "sightings",
          ],
        },
        {
          kind: "facts",
          id: "source",
          title: "Source",
          fields: [
            "source",
            "sourceName",
            "sourcePageUrl",
            "sourceAssetUrl",
            "useOriginal",
          ],
        },
        {
          kind: "facts",
          id: "file",
          title: "File",
          fields: [
            "contentType",
            "width",
            "height",
            "renderStatus",
            "storageStatus",
            "verifiedAt",
          ],
        },
        {
          kind: "facts",
          id: "technical",
          title: "Storage and hashes",
          weight: "evidence",
          fields: [
            "url",
            "key",
            "sha256",
            "detectedContentType",
            "capturedAtOffsetMinutes",
            "provenanceEvidence",
            "sourceEvidence",
          ],
        },
      ],
      detail: {
        omitRelations: {
          "inventory-sets":
            "Connected records shows the saved looks that share this image.",
          "sighting-devices":
            "Connected records shows the witnessed reporting devices without a second table.",
          "sighting-members":
            "Connected records distinguishes observers from the Captured by photographer.",
        },
        hero: {
          when: { field: "capturedAt", label: "Taken" },
        },
      },
      // An uploaded image displays itself; it loads as list media.
      list: {
        rail: [{ field: "size" }],
      },
    },
    model: {
      grouping: ["metadataOutcome"],
      fields: [
        {
          audit: false,
          key: "filename",
          column: true,
          kind: "text",
          control: { kind: "text" },
          display: {},
          validation: {
            read: z.string(),
            create: null,
            update: z.string().trim().min(1).max(255),
          },
        },
        idField(imageShortcode),
        hiddenField("representations", "json", optionalImageRepresentations, {
          provenance: {
            kind: "derived",
            sources: [{ label: "Original and validated image derivatives" }],
          },
          explanation: {
            ruleId: "image.representations",
            description:
              "The original is preserved. A validated transparent derivative of the current original is preferred unless Use original is selected.",
            resolver: "imageRepresentation",
            sourceDependencies: [
              { path: "representations.original", label: "Original image" },
              {
                path: "representations.transparent",
                label: "Validated transparent derivative",
              },
              {
                path: "representations.preferredKind",
                label: "Selected representation",
              },
              { path: "useOriginal", label: "Use original preference" },
            ],
          },
        }),
        {
          key: "url",
          kind: "text",
          display: { columnGroup: "File", listHidden: true },
          provenance: {
            kind: "derived",
            sources: [{ label: "Image storage" }],
          },
          explanation: {
            ruleId: "image.url",
            description:
              "The public image URL is generated from this Image record's current object-storage key.",
            readPath: "url",
            sourceDependencies: [{ path: "key", label: "Image storage key" }],
          },
          validation: readOnly(z.url()),
        },
        readField("key", "text", z.string(), {
          column: true,
          display: { columnGroup: "File", listHidden: true },
        }),
        readField("size", "number", z.number().int().positive(), {
          column: true,
          display: {
            columnGroup: "File",
            columnBar: true,
            width: "xs",
            format: "bytes",
            mobile: { slot: "trailing", priority: 5 },
          },
        }),
        readField("contentType", "text", z.string(), {
          searchKeyword: true,
          column: true,
          display: {
            columnGroup: "File",
            width: "sm",
            mobile: { slot: "subtitle", priority: 10 },
          },
        }),
        readField("status", "enum", z.enum(generatedImageStatusValues), {
          column: {
            defaultValue: "'PENDING'",
            specialized: "enum:ImageStatus",
          },
          display: {
            columnGroup: "Processing",
            mobile: { slot: "meta", priority: 20 },
            valueOptions: [
              {
                value: "PENDING",
                label: "Pending",
                color: "neutral-status",
              },
              {
                value: "UPLOADED",
                quiet: true,
                label: "Uploaded",
                color: "positive",
              },
              {
                value: "FAILED",
                label: "Failed",
                color: "destructive",
              },
            ],
            optionRole: "status",
            optionColor: "neutral-status",
          },
        }),
        readField("width", "number", z.number().int().positive().nullable(), {
          column: true,
          nullable: true,
          display: { columnGroup: "File", listHidden: true },
        }),
        readField("height", "number", z.number().int().positive().nullable(), {
          column: true,
          nullable: true,
          display: { columnGroup: "File", listHidden: true },
        }),
        {
          output: false,
          key: "perceptualHash",
          column: true,
          kind: "text",
          nullable: true,
        },
        {
          output: false,
          key: "sourceFingerprint",
          column: {
            type: {
              module: "@cubby/schemas/image",
              export: "ImageSourceFingerprint",
            },
          },
          kind: "json",
          nullable: true,
        },
        {
          key: "detectedContentType",
          column: true,
          kind: "text",
          nullable: true,
          // Hidden by default: it repeats Type except when sniffing disagrees
          // with the stored content type, which the detail page shows.
          display: { columnGroup: "File", listHidden: true },
          validation: readOnly(z.string().nullable()),
        },
        readField("sha256", "text", z.string().nullable(), {
          column: true,
          nullable: true,
          display: { columnGroup: "File", listHidden: true },
        }),
        readField(
          "renderStatus",
          "enum",
          z.enum(generatedImageRenderStatusValues).nullable(),
          {
            column: { specialized: "enum:ImageRenderStatus" },
            nullable: true,
            display: {
              columnGroup: "Processing",
              columnLabel: "Render",
              optionRole: "status",
              optionColor: "neutral-status",
              valueOptions: [
                {
                  value: "unverified",
                  label: "Unverified",
                  color: "neutral-status",
                },
                { value: "verified", label: "Verified", color: "positive" },
                { value: "failed", label: "Failed", color: "destructive" },
              ],
            },
          },
        ),
        readField(
          "storageStatus",
          "enum",
          z.enum(generatedImageStorageStatusValues).nullable(),
          {
            column: { specialized: "enum:ImageStorageStatus" },
            nullable: true,
            display: {
              columnGroup: "Processing",
              columnLabel: "Storage",
              optionRole: "status",
              optionColor: "neutral-status",
              valueOptions: [
                {
                  value: "unverified",
                  label: "Unverified",
                  color: "neutral-status",
                },
                { value: "available", label: "Available", color: "positive" },
                { value: "missing", label: "Missing", color: "destructive" },
                {
                  value: "metadata_mismatch",
                  label: "Metadata mismatch",
                  color: "destructive",
                },
              ],
            },
          },
        ),
        {
          audit: false,
          key: "source",
          column: {
            specialized: "enum:source",
            defaultValue: "unknown",
          },
          kind: "enum",
          control: {
            kind: "select",
            options: [
              {
                value: "own",
                label: "Own",
              },
              {
                value: "catalog",
                label: "Catalog",
              },
              {
                value: "unknown",
                label: "Unknown",
                color: "neutral-status",
                glyph: "unknown",
              },
              {
                value: "screenshot",
                label: "Screenshot",
              },
            ],
          },
          display: {
            columnGroup: "Provenance",
            optionRole: "category",
            optionColor: "neutral-status",
            optionGlyph: "image",
          },
          validation: {
            read: z.enum(imageSourceValues),
            create: null,
            update: z.enum(imageSourceValues).optional(),
          },
        },
        {
          audit: false,
          key: "sourcePageUrl",
          column: true,
          control: { kind: "text" },
          kind: "text",
          nullable: true,
          display: { list: false },
          validation: {
            read: z.url().nullable(),
            create: null,
            update: z.url().nullable().optional(),
          },
        },
        {
          audit: false,
          key: "sourceAssetUrl",
          column: true,
          control: { kind: "text" },
          kind: "text",
          nullable: true,
          display: { list: false },
          validation: {
            read: z.url().nullable(),
            create: null,
            update: z.url().nullable().optional(),
          },
        },
        {
          audit: false,
          key: "sourceName",
          column: true,
          control: { kind: "text" },
          kind: "text",
          nullable: true,
          display: { list: false },
          validation: {
            read: z.string().nullable(),
            create: null,
            update: z.string().trim().min(1).max(255).nullable().optional(),
          },
        },
        {
          audit: false,
          key: "useOriginal",
          column: { defaultValue: false },
          control: { kind: "checkbox" },
          kind: "boolean",
          display: { columnGroup: "Processing" },
          validation: {
            read: z.boolean(),
            create: null,
            update: z.boolean().optional(),
          },
        },
        readField("verifiedAt", "timestamp", dateTime.nullable(), {
          column: true,
          nullable: true,
          display: { columnGroup: "Processing" },
        }),
        {
          audit: false,
          key: "capturedAt",
          column: true,
          control: { kind: "text", placeholder: "ISO date and time" },
          kind: "timestamp",
          nullable: true,
          display: { columnGroup: "Provenance", format: "timestamp" },
          validation: {
            read: dateTime.nullable(),
            create: null,
            update: dateTime.nullable().optional(),
          },
        },
        readField(
          "capturedAtOffsetMinutes",
          "number",
          z.number().int().nullable(),
          {
            column: true,
            nullable: true,
            display: { list: false },
          },
        ),
        {
          key: "captureLocation",
          column: {
            specialized: "json:captureLocation",
            type: {
              module: "@cubby/schemas/image-capture-fields",
              export: "ImageCaptureLocation",
            },
          },
          kind: "json",
          nullable: true,
          // Detail-only by design (no `list: true`) — GPS coordinates never
          // belong in a list column.
          display: {
            list: false,
            renderer: { detail: "image-capture-location" },
          },
          validation: readOnly(imageCaptureLocation.nullable()),
        },
        readField("capturePlaceName", "text", z.string().nullable(), {
          column: true,
          nullable: true,
          display: { list: false },
        }),
        readField("captureDeviceLabel", "text", z.string().nullable(), {
          column: true,
          nullable: true,
          display: { list: false },
        }),
        {
          audit: false,
          key: "capturedByPartyId",
          column: true,
          kind: "identifier",
          nullable: true,
          reference: { entity: "ledgerParty" },
          control: entitySelect(),
          display: { columnGroup: "Provenance", columnLabel: "Captured by" },
          explanation: {
            ruleId: "image.capturedBy",
            description:
              "The capturing member is derived by scoring the image's photo-library sightings, falling back to embedded EXIF evidence when there are none, and can always be set manually.",
            resolver: "imageCapture",
            readPath: "capturedByPartyId",
          },
          validation: {
            read: ledgerPartyShortcode.nullable(),
            create: null,
            update: ledgerPartyShortcode.nullable().optional(),
          },
        },
        hiddenField("capturedByName", "text", z.string().nullable(), {
          nullable: true,
          provenance: {
            kind: "derived",
            sources: [
              { label: "Photo library sightings" },
              { label: "Embedded EXIF" },
              { label: "Manual" },
            ],
          },
          explanation: {
            ruleId: "image.capturedByName",
            description:
              "The current name of the derived capturing member, if set.",
          },
        }),
        readField("captureAttribution", "enum", imageCaptureAttribution, {
          column: {
            specialized: "enum:captureAttribution",
            defaultValue: "none",
          },
          display: {
            columnGroup: "Provenance",
            columnLabel: "Attribution",
            optionRole: "status",
            optionColor: "neutral-status",
            valueOptions: [
              { value: "none", label: "None", color: "neutral-status" },
              { value: "derived", label: "Derived", color: "neutral-status" },
              {
                value: "ambiguous",
                label: "Ambiguous",
                stage: "needs_you",
                color: "warning",
              },
              {
                value: "confirmed",
                label: "Confirmed",
                stage: "done",
                color: "positive",
              },
            ],
          },
        }),
        readField(
          "provenanceEvidence",
          "json",
          imageProvenanceEvidence.nullable(),
          {
            column: {
              specialized: "json:provenanceEvidence",
              type: {
                module: "@cubby/schemas/image-capture-fields",
                export: "ImageProvenanceEvidence",
              },
            },
            nullable: true,
            display: {
              list: false,
              detailLabelPath: "provenanceEvidenceLabel",
            },
          },
        ),
        readField("sourceEvidence", "json", imageSourceEvidence.nullable(), {
          column: { specialized: "json:sourceEvidence" },
          nullable: true,
          display: { list: false, detailLabelPath: "sourceEvidence.model" },
        }),
        {
          // Detail-only: the live rows of the `ImageSighting` child table
          // (not an entity), each naming its owner and reporting device.
          key: "sightings",
          kind: "json",
          provenance: {
            kind: "derived",
            sources: [{ label: "Photo library sightings" }],
          },
          display: { list: false, renderer: { detail: "image-sightings" } },
          validation: readOnly(z.array(imageSightingOut).optional()),
        },
        {
          output: false,
          key: "metadataRevision",
          column: true,
          kind: "number",
          nullable: true,
        },
        {
          output: false,
          key: "embeddedMetadata",
          column: {
            specialized: "json:embeddedMetadata",
            type: {
              module: "@cubby/schemas/image",
              export: "StoredImageEmbeddedMetadata",
            },
          },
          kind: "json",
          nullable: true,
        },
        {
          output: false,
          // Terminal EXIF/GPS outcome: a row that can never extract leaves the
          // `metadataRevision` backlog with its raw error instead of pinning it.
          key: "metadataOutcome",
          column: {
            specialized: "enum:ImageMetadataOutcome",
            enum: { values: ["original_missing", "extraction_failed"] },
          },
          kind: "enum",
          nullable: true,
        },
        {
          output: false,
          key: "metadataError",
          column: true,
          kind: "text",
          nullable: true,
        },
        timestampField("createdAt"),
        timestampField("updatedAt"),
        {
          output: false,
          key: "images",
          kind: "json",
          label: "Image",
          // A row IS an image: the thumbnail renders once its file is uploaded.
          display: {
            standard: "image",
            listOrder: 0,
            renderer: { list: "uploaded-image" },
            readFields: ["url", "status", "filename"],
          },
          provenance: {
            kind: "derived",
            sources: [{ label: "Image storage" }],
          },
          validation: readOnly(z.array(z.unknown())),
        },
        { output: false, key: "shortcode", kind: "text" },
        { output: false, key: "deletedAt", kind: "timestamp", nullable: true },
        {
          output: false,
          key: "confirmedDescription",
          column: true,
          kind: "text",
          nullable: true,
        },
        {
          output: false,
          key: "descriptionContentHash",
          column: true,
          kind: "text",
          nullable: true,
        },
        {
          output: false,
          key: "descriptionConfirmedAt",
          column: true,
          kind: "timestamp",
          nullable: true,
        },
        {
          output: false,
          key: "descriptionConfirmationOwner",
          column: {
            type: {
              module: "@cubby/schemas/image-processing",
              export: "ImageDescriptionConfirmationOwner",
            },
          },
          kind: "json",
          nullable: true,
        },
        {
          output: false,
          key: "photoVectorHash",
          column: true,
          kind: "text",
          nullable: true,
        },
        {
          output: false,
          key: "photoEmbeddedAt",
          column: true,
          kind: "timestamp",
          nullable: true,
        },
        {
          output: false,
          key: "photoEmbedFailedAt",
          column: true,
          kind: "timestamp",
          nullable: true,
        },
        {
          output: false,
          key: "photoEmbedAttempts",
          column: { defaultValue: 0 },
          kind: "number",
        },
        // Server-composed text for the evidence above (`display.detailLabelPath`).
        labelField("provenanceEvidenceLabel", "Image provenance evidence"),
      ],

      rows: {
        importTargets: {
          label: "Import targets",
          path: [{ edge: "PhotoRunImage.imageId", direction: "incoming" }],
        },
      },
      derived: {
        // Referenced by a live owner (an attachment, an order document).
        referenced: { type: "boolean" },
        processingIssue: { type: "enum", options: ["failed", "review_needed"] },
        uploadedAgeHours: { type: "number" },
        // Both match on the same import-run target row.
        runId: { via: "importTargets.run" },
        targetState: { via: "importTargets.state" },
      },
      sort: {
        fields: ["createdAt", "updatedAt", "filename", "size", "status"],
      },
    },
    fields: {
      create: null,
      update: { module: "@cubby/schemas/image", export: "imageUpdateInput" },
    },
    storage: {
      columns: [
        {
          key: "wardrobeUploadUserId",
          kind: "text",
          type: { module: "@cubby/schemas/identifiers", export: "UserId" },
          reference: "user",
        },
      ],
      indexes: [
        { on: ["wardrobeUploadUserId"] },
        { on: ["key"], unique: true, where: "{deletedAt} IS NULL" },
        { on: ["createdAt"] },
        { on: ["status"] },
        {
          name: "Image_photo_embedding_pending_idx",
          on: ["updatedAt"],
          where:
            "{deletedAt} IS NULL AND {status} = 'UPLOADED' AND {contentType} <> 'application/pdf' AND {sha256} IS NOT NULL AND ({photoVectorHash} IS NULL OR {photoEmbeddedAt} IS NULL) AND {photoEmbedAttempts} < 3",
        },
        {
          name: "Image_photo_vector_cleanup_idx",
          on: ["id"],
          where: "{deletedAt} IS NOT NULL AND {photoEmbeddedAt} IS NOT NULL",
        },
      ],
      checks: [
        { column: "status" },
        { column: "renderStatus" },
        { column: "storageStatus" },
        { column: "metadataOutcome", values: imageMetadataOutcome.options },
        {
          name: "Image_perceptualHash_format_check",
          sql: "{perceptualHash} IS NULL OR {perceptualHash} ~ '^[0-9a-f]{16}$'",
        },
      ],
      relations: { attachments: { many: "entityAttachment" } },
    },
    filters: {
      schema: { module: "@cubby/schemas/image", export: "imageFilterFields" },
      descriptors: [
        {
          columnId: "metadataOutcome",
          kind: "multiselect",
          deriveSchema: true,
          placeholder: "Filter by metadata outcome...",
          schemaRef: {
            module: "@cubby/schemas/image-capture-fields",
            export: "imageMetadataOutcome",
          },
          options: [
            { value: "original_missing", label: "Original missing" },
            { value: "extraction_failed", label: "Extraction failed" },
          ],
        },
        {
          columnId: "renderStatus",
          kind: "multiselect",
          deriveSchema: true,
          placeholder: "Filter by render status...",
          options: [
            { value: "unverified", label: "Unverified" },
            { value: "verified", label: "Verified" },
            { value: "failed", label: "Failed" },
          ],
        },
        {
          columnId: "storageStatus",
          kind: "multiselect",
          deriveSchema: true,
          placeholder: "Filter by storage status...",
          options: [
            { value: "unverified", label: "Unverified" },
            { value: "available", label: "Available" },
            { value: "missing", label: "Missing" },
            { value: "metadata_mismatch", label: "Metadata mismatch" },
          ],
        },
        {
          columnId: "useOriginal",
          kind: "boolean",
          deriveSchema: true,
          placeholder: "Filter by original use...",
          options: booleanOptions("Uses original", "Uses processed"),
        },
        {
          columnId: "verifiedAt",
          label: "Verified at",
          kind: "range",
          deriveSchema: true,
          stored: true,
          range: { kind: "date" },
          wire: {
            kind: "range",
            from: "verifiedAtFrom",
            to: "verifiedAtTo",
            presence: "verifiedAtPresenceFilter",
          },
          placeholder: "Filter by verified at...",
          options: presenceOptions("Has date"),
        },
        {
          columnId: "filename",
          field: "nameFilter",
          kind: "text",
          placeholder: "Filter by filename...",
          deriveSchema: true,
          anyOf: ["filename"],
          schemaDescription: "Filter by filename (substring)",
        },
        {
          columnId: "status",
          kind: "multiselect",
          placeholder: "Filter by upload status...",
          deriveSchema: true,
          schemaFromRead: true,
          schemaDescription: "Filter by upload status",
          options: [
            { value: "PENDING", label: "Pending", color: "var(--slate)" },
            { value: "UPLOADED", label: "Uploaded", color: "var(--positive)" },
            { value: "FAILED", label: "Failed", color: "var(--destructive)" },
          ],
        },
        {
          columnId: "processingIssue",
          field: "processingIssue",
          kind: "multiselect",
          placeholder: "Filter processing issues...",
          options: [
            { value: "failed", label: "Failed", color: "var(--destructive)" },
            {
              value: "review_needed",
              label: "Needs review",
              color: "var(--warning)",
            },
          ],
        },
        {
          columnId: "entity",
          field: "referencePresenceFilter",
          kind: "presence",
          derived: "referenced",
          placeholder: "Filter references...",
          options: presenceOptions("Has reference"),
        },
        {
          columnId: "createdAt",
          kind: "range",
          placeholder: "Filter by created date...",
          options: [...historicalDateRangePresets],
          expandRef: {
            module: "~/entity/filter-behavior",
            export: "resolveCreatedDate",
          },
          wire: { kind: "range", from: "createdFrom", to: "createdTo" },
        },
        {
          columnId: "updatedAt",
          kind: "range",
          placeholder: "Filter by updated date...",
          options: [...historicalDateRangePresets],
          expandRef: {
            module: "~/entity/filter-behavior",
            export: "resolveUpdatedDate",
          },
          wire: { kind: "range", from: "updatedFrom", to: "updatedTo" },
        },
        {
          columnId: "runId",
          kind: "idMulti",
          placeholder: "Filter by import run...",
          brandRef: { entity: "run" },
        },
        {
          columnId: "targetState",
          kind: "multiselect",
          placeholder: "Filter by import-run target state...",
          options: [
            { value: "pending", label: "Pending", color: "var(--slate)" },
            { value: "prepared", label: "Prepared", color: "var(--info)" },
            {
              value: "completed",
              label: "Completed",
              color: "var(--positive)",
            },
            { value: "skipped", label: "Skipped", color: "var(--slate)" },
            {
              value: "unresolved",
              label: "Unresolved",
              color: "var(--warning)",
            },
            {
              value: "needs_evidence",
              label: "Needs evidence",
              color: "var(--warning)",
            },
            {
              value: "unavailable",
              label: "Unavailable",
              color: "var(--destructive)",
            },
          ],
        },
        {
          columnId: "source",
          kind: "multiselect",
          placeholder: "Filter by source...",
          deriveSchema: true,
          schemaFromRead: true,
          options: [
            { value: "own", label: "Own" },
            { value: "catalog", label: "Catalog" },
            { value: "unknown", label: "Unknown" },
            { value: "screenshot", label: "Screenshot" },
          ],
        },
        {
          columnId: "captureAttribution",
          kind: "multiselect",
          placeholder: "Filter by capture attribution...",
          deriveSchema: true,
          schemaFromRead: true,
          options: [
            { value: "none", label: "None" },
            { value: "derived", label: "Derived" },
            { value: "ambiguous", label: "Ambiguous" },
            { value: "confirmed", label: "Confirmed" },
          ],
        },
        {
          columnId: "capturedAt",
          kind: "range",
          placeholder: "Filter by captured date...",
          deriveSchema: true,
          stored: true,
          range: { kind: "date" },
          options: [...historicalDateRangePresets],
        },
        {
          columnId: "capturedByPartyId",
          kind: "idMulti",
          placeholder: "Filter by captured by...",
          brandRef: { entity: "ledgerParty" },
          currentMember: true,
          deriveSchema: true,
        },
        {
          columnId: "uploadedAgeHours",
          kind: "range",
          placeholder: "Filter by upload age...",
          deriveSchema: true,
          derived: true,
          range: {
            kind: "number",
            nonnegative: true,
            describe: {
              lower: "Only images uploaded at least this many hours ago.",
              upper: "Only images uploaded at most this many hours ago.",
            },
          },
        },
      ],
    },

    // Image filenames and the current preferred description/correction are
    // searchable. The shared search document loader adds only direct owners.
    search: {
      mode: "semantic",
      inputs: [
        {
          table: "AiAnalysis",
          match: { entityId: "id" },
          where: { entityKind: "image", feature: "image-description" },
        },
      ],
    },
    capabilities: {
      auditable: false,
      images: { storage: false },
      delete: { mode: "hard", bulk: true },
      merge: false,
      dataQuality: {
        // Rows the stored evaluator reads beyond its own row (ADR 0021).
        inputs: [
          {
            table: "ImageSighting",
            match: { imageId: "id" },
            columns: ["imageId"],
          },
          { table: "EntityAttachment", match: { imageId: "id" } },
        ],
        checks: [
          {
            id: "image_provenance_unknown",
            satisfiedLabel: "Source recorded",
            placement: { field: "source" },
            facet: "provenance",
            label: "Source",
            message: "This image's origin is unknown.",
          },
          {
            id: "image_capture_attribution",
            satisfiedLabel: "Capture attributed",
            placement: { field: "captureAttribution" },
            facet: "provenance",
            kind: "defect",
            label: "Capture attribution",
            message:
              "Multiple household members could be the photographer; confirm who captured this.",
          },
          {
            id: "image_capture_date",
            satisfiedLabel: "Capture date recorded",
            placement: { field: "capturedAt" },
            facet: "content",
            tier: "polish",
            label: "Capture date",
            message: "No capture date is recorded for this image.",
          },
          {
            id: "image_dimensions",
            satisfiedLabel: "Dimensions recorded",
            placement: { field: "width" },
            facet: "integrity",
            tier: "polish",
            label: "Dimensions",
            message: "Raster image width or height is missing or not positive.",
          },
          {
            id: "image_asset_unusable",
            satisfiedLabel: "File usable",
            placement: { field: "storageStatus" },
            facet: "integrity",
            kind: "defect",
            label: "Unusable file",
            message:
              "The stored file is missing, mismatched, or failed to render.",
          },
          {
            id: "image_sighting_missing",
            satisfiedLabel: "Sightings recorded",
            placement: { field: "sightings" },
            facet: "provenance",
            tier: "polish",
            label: "Sightings",
            message:
              "No live photo-library sighting is recorded for this own-sourced image.",
          },
          {
            id: "image_unattached",
            satisfiedLabel: "Attached to a record",
            placement: { section: "associations" },
            facet: "content",
            label: "Unattached",
            message: "This image is not attached to any record yet.",
          },
        ],
      },
    },
    extensions: {
      ports: {
        reports: true,
        repository: "~/domains/image/server/repo/image.repository",
      },
    },
  },
  imageReadSchemas,
);

export default defineEntity(
  definition,
  (r) => [
    r
      .path("device", "many", [
        { edge: "ImageSighting.imageId", direction: "incoming" },
        { edge: "ImageSighting.deviceId", direction: "outgoing" },
      ])
      .named("sighting-devices", "Sighting devices"),
    r
      .path("ledgerParty", "many", [
        { edge: "ImageSighting.imageId", direction: "incoming" },
        { edge: "ImageSighting.ledgerPartyId", direction: "outgoing" },
      ])
      .named("sighting-members", "Observed by"),
    r.field("capturedByPartyId").named("captured-by", "Captured by"),
  ],
  readSchemas,
);

export { readSchemas };
