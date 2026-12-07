import { presenceOptions } from "./filter-helpers";
import { fkEdge, unsupported } from "./edges";
import { attachedImageInputs } from "./image-description-inputs";
import {
  entitySelect,
  optionalVal,
  readOnly,
  recordBaseFields,
} from "./field-policy";
import { z } from "zod";
import { dateTime } from "../codec";
import { devicePlatform } from "../device-fields.js";
import {
  deviceShortcode,
  ledgerPartyShortcode,
  productShortcode,
} from "../identifier-fields.js";
import { defineEntity, defineEntityModel } from "./definition.js";

/** @public The shortcode registry generator parses this module's `definition` and `readSchemas`. */
export const { definition, readSchemas } = defineEntityModel({
  key: "device",
  edges: [
    fkEdge({
      column: "DeviceInstall.deviceId",
      from: "deviceInstall",
      to: "device",
      inverse: "device.installs",
      fromEnd: {
        role: "reference",
        label: "device",
        description: "The physical device this app installation belongs to.",
      },
      toEnd: {
        role: "owned-child",
        label: "installs",
        description:
          "An app or CLI installation registered on this physical device.",
      },
      order: 0,
      onDelete: {
        code: "soft-delete-installs",
        effect: "soft-delete",
        description:
          "Deleting a device retires all of its installs and revokes their push credentials and pending deliveries.",
      },
      onMerge: {
        code: "repoint-installs",
        effect: "repoint",
        description:
          "A merged device's app installations move to the surviving device.",
      },
      fromPolicies: unsupported(
        "This is an outgoing column; the source operation owns its row.",
      ),
    }),
    fkEdge({
      column: "DeviceMachineKey.deviceId",
      from: "row:DeviceMachineKey",
      to: "device",
      inverse: "device.DeviceMachineKey",
      ownership: {
        kind: "excluded",
        reason:
          "Hardware machine keys owned by the device for auto-attaching installs.",
      },
      fromEnd: {
        role: "metadata",
        label: "device references",
        description:
          "A hardware machine key that auto-attaches installs to this device.",
      },
      toEnd: {
        role: "owned-child",
        label: "machine keys",
        description:
          "A machine identifier that maps future installs on this hardware to this device.",
      },
      order: 1,
      onDelete: {
        code: "cascade-machine-keys",
        effect: "hard-delete",
        description:
          "A removed device releases its machine keys so the hardware can register fresh if it returns.",
      },
      onMerge: {
        code: "repoint-machine-keys",
        effect: "repoint",
        description:
          "A merged device's machine keys move to the surviving device so future installs keep attaching here.",
      },
      fromPolicies: unsupported(
        "Child rows have no independently exposed lifecycle operation.",
      ),
    }),
    fkEdge({
      column: "AuditLog.deviceId",
      from: "row:AuditLog",
      to: "device",
      inverse: "device.AuditLog",
      ownership: { kind: "excluded", reason: "History attribution." },
      fromEnd: {
        role: "metadata",
        label: "device references",
        description: "A row naming the device associated with its event.",
      },
      toEnd: {
        role: "history",
        label: "audit entries",
        description:
          "An audit entry written from this device; the column is cleared when the device goes.",
        liveness: {
          kind: "allow-target-deleted",
          reason:
            "Audit attribution can name a retired device; explicit device removal clears this pointer.",
        },
      },
      order: 2,
      onDelete: {
        code: "clearFk",
        effect: "detach",
        description:
          "Audit entries outlive the device; they keep their other attribution.",
      },
      onMerge: {
        code: "repoint-audit-log",
        effect: "repoint",
        description:
          "Audit entries attributed to a merged device move to the surviving device.",
      },
      fromPolicies: unsupported(
        "Child rows have no independently exposed lifecycle operation.",
      ),
    }),
    fkEdge({
      column: "ImageSighting.deviceId",
      from: "row:ImageSighting",
      to: "device",
      inverse: "device.ImageSighting",
      ownership: { kind: "column", column: "ImageSighting.imageId" },
      fromEnd: {
        role: "metadata",
        label: "device references",
        description: "A row naming the device associated with its event.",
      },
      toEnd: {
        role: "owned-child",
        label: "image sightings",
        description:
          "A sighting reported by this device; meaningless without the reporting device.",
      },
      order: 3,
      onDelete: {
        code: "cascade-sightings",
        effect: "hard-delete",
        description:
          "A device's reported sightings are removed with it; affected images are re-derived in the same transaction.",
        handler: {
          module: "~/server/domains/device/repo/edge-policies",
          export: "deleteDeviceSightings",
        },
      },
      onMerge: {
        code: "repoint-image-sightings",
        effect: "repoint",
        description:
          "Image sightings reported by a merged device move to the surviving device.",
      },
      fromPolicies: unsupported(
        "Child rows have no independently exposed lifecycle operation.",
      ),
    }),
  ],
  names: { singular: "Device", plural: "Devices" },
  route: {
    basePath: "devices",
    // Capture exists for registration, but devices are not created from the list.
    createOverride: null,
  },
  table: "Device",
  identifiers: { brand: "DeviceId", shortcode: "DEV-" },
  presentation: {
    list: {
      rail: [{ field: "lastSeenAt" }],
    },
    titleField: "name",
    domain: null,
    description:
      "One physical device (Mac, iPhone, or Simulator) grouping its Cubby app installs.",
    emptyState: {
      title: "No devices yet",
      description:
        "A device registers itself the first time its companion app connects.",
    },
    icons: { phosphor: "DeviceMobile", sfSymbol: "iphone", emoji: "📱" },
    detail: {
      summary: [
        {
          kind: "records",
          id: "member",
          title: "Member",
          viewKey: "relation:owner",
        },
        {
          kind: "records",
          id: "hardware-product",
          title: "Hardware Product",
          viewKey: "relation:hardware",
        },
        {
          kind: "records",
          id: "installs",
          title: "Installs",
          viewKey: "relation:installs",
        },
        {
          kind: "fields",
          id: "last-seen",
          title: "Last seen",
          fields: ["lastSeenAt"],
        },
        {
          kind: "fields",
          id: "update-required",
          title: "Update required",
          fields: ["updateRequired"],
        },
      ],
      omitRelations: {
        installs:
          "The installs slot presents this device's installs with per-install pause toggles and Pause all / Resume all controls.",
      },
      sections: [
        {
          kind: "slot",
          id: "installs",
          title: "Installs",
        },
        { kind: "slot", id: "notifications", title: "Notifications" },
        {
          kind: "fields",
          id: "overview",
          title: "Record",
          fields: [
            "name",
            "platform",
            "ledgerPartyId",
            "productId",
            "lastSeenAt",
          ],
        },
        {
          kind: "fields",
          id: "coverage",
          title: "Coverage and summaries",
          fields: [
            "installCount",
            "activeInstallCount",
            "updateRequired",
            "inactive",
            "createdAt",
            "updatedAt",
          ],
        },
      ],
    },
  },
  model: {
    fields: [
      {
        key: "name",
        kind: "text",
        control: { kind: "text", placeholder: "Device name" },
        display: {},
        validation: {
          read: z.string().min(1),
          create: z.string().trim().min(1),
          update: z.string().trim().min(1).optional(),
        },
      },
      {
        audit: false,
        key: "platform",
        kind: "enum",
        control: {
          kind: "select",
          options: [
            {
              value: "ios",
              label: "iOS",
              glyph: { phosphor: "DeviceMobile", sfSymbol: "iphone" },
            },
            {
              value: "macos",
              label: "macOS",
              glyph: { phosphor: "Laptop", sfSymbol: "laptopcomputer" },
            },
          ],
        },
        display: {
          mobile: { slot: "subtitle", priority: 10 },
          columnGroup: "Device",
          optionRole: "category",
          optionColor: "neutral-status",
        },
        validation: {
          read: devicePlatform,
          create: devicePlatform,
          update: null,
        },
      },
      {
        key: "lastSeenAt",
        kind: "timestamp",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Installs" }],
        },
        explanation: {
          ruleId: "device.last-seen",
          description:
            "The most recent time any live install on this device was seen.",
        },
        display: { columnGroup: "Background work", format: "timestamp" },
        validation: readOnly(dateTime.nullable()),
      },
      {
        key: "installCount",
        kind: "number",
        label: "Installs",
        provenance: {
          kind: "derived",
          sources: [{ label: "Installs" }],
        },
        explanation: {
          ruleId: "device.install-count",
          description: "Live app and CLI installs registered on this device.",
        },
        display: { columnGroup: "Installs", columnLabel: "Installs" },
        validation: readOnly(z.number().int().nonnegative().default(0)),
      },
      {
        key: "activeInstallCount",
        kind: "number",
        label: "Active installs",
        provenance: {
          kind: "derived",
          sources: [{ label: "Installs" }],
        },
        explanation: {
          ruleId: "device.active-install-count",
          description: "Installs on this device seen within the last 7 days.",
        },
        display: { list: false },
        validation: readOnly(z.number().int().nonnegative().default(0)),
      },
      {
        key: "updateRequired",
        kind: "boolean",
        display: { columnGroup: "Background work", columnLabel: "Update" },
        provenance: {
          kind: "derived",
          sources: [{ label: "Installs" }],
        },
        explanation: {
          ruleId: "device.update-required",
          description:
            "True when an active install on this device is older than the oldest app build Cubby accepts writes from.",
        },
        validation: readOnly(z.boolean().default(false)),
      },
      {
        key: "inactive",
        kind: "boolean",
        display: { columnGroup: "Background work" },
        provenance: {
          kind: "derived",
          sources: [{ label: "Last seen" }],
        },
        explanation: {
          ruleId: "device.inactive",
          description:
            "No install on this device has been seen for 7 days, or ever.",
        },
        validation: readOnly(z.boolean().default(false)),
      },
      {
        key: "ledgerPartyId",
        kind: "identifier",
        label: "Person",
        nullable: true,
        reference: { entity: "ledgerParty" },
        control: entitySelect(),
        display: {
          mobile: { slot: "meta", priority: 20 },
          columnGroup: "Device",
          labelPath: "ledgerPartyName",
        },
        validation: optionalVal(ledgerPartyShortcode.nullable()),
      },
      {
        key: "productId",
        kind: "identifier",
        nullable: true,
        reference: { entity: "product" },
        control: {
          kind: "specialized",
          renderer: "entity-select",
          // The Product link identifies the physical device used for activity attribution.
          suggest: { basis: ["name", "platform"], apply: "review" },
        },
        display: { list: false, labelPath: "productName" },
        validation: optionalVal(productShortcode.nullable()),
      },
      {
        key: "ledgerPartyName",
        kind: "text",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Owner" }],
        },
        explanation: {
          ruleId: "device.ledgerPartyName",
          description: "The current name of this device's owner, if set.",
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        key: "productName",
        kind: "text",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Hardware" }],
        },
        explanation: {
          ruleId: "device.productName",
          description:
            "The current name of this device's linked hardware Product, if set.",
        },
        validation: readOnly(z.string().nullable()),
      },
      ...recordBaseFields(deviceShortcode),
    ],
    storage: [
      {
        key: "id",
        specialized: "primary-key:DeviceId",
      },
      { key: "shortcode", specialized: "shortcode" },
      "name",
      { key: "platform", specialized: "enum:platform" },
      "ledgerPartyId",
      "productId",
      { key: "createdAt" },
      { key: "updatedAt", specialized: "updated-at" },
      "deletedAt",
    ],

    derived: {
      lastSeenAt: { type: "date" },
    },

    sort: {
      fields: ["lastSeenAt", "name", "updatedAt"],
    },
    intents: {
      fields: {
        capture: ["name", "platform"],
        full: ["name", "platform", "ledgerPartyId", "productId"],
        identity: ["name"],
      },
      create: ["capture", "full"],
      update: ["full", "identity"],
    },
  },

  storage: {
    checks: [{ column: "platform" }],
    relations: {
      installs: { many: "deviceInstall" },
      machineKeys: { many: "deviceMachineKey" },
    },
  },
  filters: {
    audit: true,

    descriptors: [
      {
        columnId: "name",
        field: "search",
        urlKey: "q",
        kind: "text",
        placeholder: "Search devices...",
        deriveSchema: true,
        anyOf: ["name"],
      },
      {
        columnId: "platform",
        kind: "multiselect",
        placeholder: "Filter by platform...",
        deriveSchema: true,
        schemaFromRead: true,
        options: [
          { value: "ios", label: "iOS" },
          { value: "macos", label: "macOS" },
        ],
      },
      {
        columnId: "ledgerPartyId",
        kind: "idMulti",
        placeholder: "Filter by person...",
        brandRef: { entity: "ledgerParty" },
        currentMember: true,
        deriveSchema: true,
      },
      {
        columnId: "lastSeenAt",
        label: "Last seen",
        kind: "range",
        deriveSchema: true,
        derived: true,
        wire: {
          kind: "range",
          from: "lastSeenAtFrom",
          to: "lastSeenAtTo",
          presence: "lastSeenAtPresenceFilter",
        },
        placeholder: "Filter by last seen...",
        options: presenceOptions("Seen"),
      },
    ],
  },

  search: false,
  capabilities: {
    images: {
      storage: false,
      displaySources: [
        {
          relationPath: ["hardware"],
          sourceClass: "catalog-reference",
          galleryEligible: true,
        },
        {
          relationPath: ["hardware", "brand"],
          sourceClass: "brand-mark",
        },
      ],
    },
    countable: false,
    delete: { mode: "soft", bulk: true },
    merge: true,
    dataQuality: {
      inputs: [
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [{ table: "Device", from: "productId", to: "id" }],
        },
        ...attachedImageInputs([
          { table: "Product", from: "id", to: "id" },
          { table: "Device", from: "productId", to: "id" },
        ]),
        {
          table: "Product",
          match: { id: "id" },
          columns: ["deletedAt", "brandId"],
          path: [{ table: "Device", from: "productId", to: "id" }],
        },
        {
          table: "Vendor",
          match: { id: "id" },
          columns: ["deletedAt", "id"],
          path: [
            { table: "Product", from: "brandId", to: "id" },
            { table: "Device", from: "productId", to: "id" },
          ],
        },
        ...attachedImageInputs([
          { table: "Vendor", from: "id", to: "id" },
          { table: "Product", from: "brandId", to: "id" },
          { table: "Device", from: "productId", to: "id" },
        ]),
      ],

      checks: [
        {
          id: "device_owner_missing",
          satisfiedLabel: "Owner recorded",
          placement: { field: "ledgerPartyId" },
          facet: "identity",
          label: "Owner",
          message: "No owner is recorded for this device.",
        },
      ],
    },
  },
  extensions: {
    ports: {
      repository: {
        module: "~/server/domains/device/repo/device",
        export: "deviceRepository",
      },
    },
  },
});

export default defineEntity(
  definition,
  (r) => ({
    edges: [
      r.declare(
        r.field("ledgerPartyId").named("owner", "Owner"),
        "ledgerParty.devices",
      ),
      r.declare(
        r.field("productId").named("hardware", "Hardware"),
        "product.devices",
      ),
      r.declare(
        r
          .path("deviceInstall", "many", [
            { edge: "DeviceInstall.deviceId", direction: "incoming" },
          ])
          .named("installs", "Installs"),
        "deviceInstall.device",
      ),
    ],
  }),
  readSchemas,
);
