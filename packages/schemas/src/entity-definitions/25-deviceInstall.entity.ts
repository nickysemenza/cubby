import { deviceImageInputs } from "./device-quality-inputs";
import { booleanOptions, presenceOptions } from "./filter-helpers";
import { fkEdge, unsupported } from "./edges";
import {
  defaultVal,
  entitySelect,
  hiddenField,
  readField,
  optionalVal,
  readOnly,
  recordBaseFields,
  requiredVal,
} from "./field-policy";
import { z } from "zod";
import { dateTime } from "../codec";
import {
  deviceInstallBundle,
  devicePushRegistration,
} from "../device-fields.js";
import { deviceShortcode, shortcodeSchema } from "../identifier-fields.js";
import { defineEntity, defineEntityModel } from "./definition.js";

const bundleOptions = [
  {
    value: "release",
    label: "Release",
    glyph: "app",
  },
  {
    value: "dev",
    label: "Dev",
    glyph: "debug",
  },
  {
    value: "cli",
    label: "CLI",
    glyph: "terminal",
  },
  {
    value: "simulator",
    label: "Simulator",
    glyph: "mobile",
  },
  {
    value: "e2e",
    label: "E2E",
    glyph: "experiment",
  },
] as const;

const { definition, readSchemas } = defineEntityModel({
  key: "deviceInstall",
  edges: [
    fkEdge({
      column: "HealthConnection.installId",
      from: "row:HealthConnection",
      to: "deviceInstall",
      ownership: {
        kind: "excluded",
        reason:
          "Health data is accessible only through authorized Health operations.",
      },
      toEnd: {
        role: "history",
        label: "Health records",
        description: "Health data tied to the original identity.",
        liveness: {
          kind: "allow-target-deleted",
          reason: "A deleted identity can no longer access its archive.",
        },
      },
      order: 210,
      onDelete: {
        code: "preserve-health",
        effect: "preserve",
        description: "Keep the original identity for retained health records.",
      },
      onMerge: {
        code: "preserve-health",
        effect: "preserve",
        description:
          "Never transfer health authorization or archived data on merge.",
      },
    }),
    fkEdge({
      column: "DeviceAlertDelivery.deviceId",
      from: "row:DeviceAlertDelivery",
      to: "deviceInstall",
      inverse: "deviceInstall.DeviceAlertDelivery",
      ownership: {
        kind: "excluded",
        reason: "Alert delivery state owned by the install.",
      },
      fromEnd: {
        role: "metadata",
        label: "install references",
        description:
          "A row naming the install associated with its alert delivery.",
      },
      toEnd: {
        role: "owned-child",
        label: "alert deliveries",
        description: "A pending background-result alert for this install.",
      },
      order: 0,
      onDelete: {
        code: "cascade-alert-deliveries",
        effect: "hard-delete",
        description:
          "A removed install retains no pending alerts or push credentials.",
        handler: {
          module: "~/domains/device/server/repo/edge-policies",
          export: "deleteDeviceInstallAlertDeliveries",
        },
      },
      onMerge: unsupported("Device installs cannot be merged."),
      fromPolicies: unsupported(
        "Child rows have no independently exposed lifecycle operation.",
      ),
    }),
    fkEdge({
      column: "RunPushRegistration.deviceId",
      from: "row:RunPushRegistration",
      to: "deviceInstall",
      inverse: "deviceInstall.RunPushRegistration",
      ownership: {
        kind: "excluded",
        reason:
          "Push delivery state for a device's Run registration, not a relationship.",
      },
      fromEnd: {
        role: "metadata",
        label: "install references",
        description:
          "A row naming the install associated with its push registration.",
      },
      toEnd: {
        role: "owned-child",
        label: "push registrations",
        description:
          "A Live Activity or notification push registration this install made for a Run it started.",
      },
      order: 1,
      onDelete: {
        code: "cascade-push-registrations",
        effect: "hard-delete",
        description:
          "A removed install receives no more Run pushes; its registrations go with it.",
        handler: {
          module: "~/domains/device/server/repo/edge-policies",
          export: "deleteDeviceInstallPushRegistrations",
        },
      },
      onMerge: unsupported("Device installs cannot be merged."),
      fromPolicies: unsupported(
        "Child rows have no independently exposed lifecycle operation.",
      ),
    }),
    fkEdge({
      column: "DeliveryLiveActivityRegistration.deviceId",
      from: "row:DeliveryLiveActivityRegistration",
      to: "deviceInstall",
      inverse: "deviceInstall.DeliveryLiveActivityRegistration",
      ownership: {
        kind: "excluded",
        reason:
          "ActivityKit push delivery state for an install's delivery Live Activity, not a relationship.",
      },
      fromEnd: {
        role: "metadata",
        label: "install references",
        description:
          "A row naming the install associated with its delivery Live Activity push registration.",
      },
      toEnd: {
        role: "owned-child",
        label: "delivery Live Activity registrations",
        description:
          "The ActivityKit push-to-start and update tokens this install registered for delivery Live Activities.",
      },
      order: 2,
      onDelete: {
        code: "cascade-delivery-live-activity-registrations",
        effect: "hard-delete",
        description:
          "A removed install receives no more delivery Live Activity pushes; its registration goes with it.",
        handler: {
          module: "~/domains/device/server/repo/edge-policies",
          export: "deleteDeviceInstallPushRegistrations",
        },
      },
      onMerge: unsupported("Device installs cannot be merged."),
      fromPolicies: unsupported(
        "Child rows have no independently exposed lifecycle operation.",
      ),
    }),
  ],
  names: { singular: "Device install", plural: "Device installs" },
  route: {
    basePath: "device-installs",
    createOverride: null,
  },
  table: "DeviceInstall",
  identifiers: { brand: "DeviceInstallId", shortcode: "DVI-" },
  presentation: {
    edit: {
      sections: [
        {
          id: "software",
          title: "Software",
          fields: ["bundle", "appVersion", "osVersion", "lastSeenAt"],
        },
        {
          id: "background-work",
          title: "Background work",
          fields: ["automaticWork", "remotePaused"],
        },
      ],
    },
    list: {
      embeddedColumns: [
        "deviceId",
        // First, so a phone reaches the switch without scrolling.
        "remotePaused",
        "bundle",
        "appVersion",
        "lastSeenAt",
        "automaticWork",
        "updateRequired",
        "inactive",
      ],
      rail: [{ field: "lastSeenAt" }],
    },
    titleField: "displayName",
    domain: null,
    nativeBrowse: false,
    description:
      "One installed copy of the Cubby app or CLI on a physical device.",
    emptyState: {
      title: "No installs yet",
      description:
        "An app install registers itself the first time it connects.",
    },
    sameOutput: [["field:deviceId", "field:deviceName"]],
    sections: [
      {
        kind: "custom",
        id: "notifications",
        title: "Notifications",
        weight: "content",
        draws: ["view:notifications"],
      },
      {
        kind: "facts",
        id: "software",
        title: "Software",
        fields: [
          "deviceId",
          "bundle",
          "appVersion",
          "osVersion",
          "lastSeenAt",
          "updateRequired",
        ],
      },
      {
        kind: "facts",
        id: "background-work",
        title: "Background work",
        fields: [
          "automaticWork",
          "remotePaused",
          "appleIntelligenceAvailable",
          "backgroundAlerts",
          "inactive",
        ],
      },
      {
        kind: "facts",
        id: "setup",
        title: "Setup",
        weight: "evidence",
        fields: ["installationId"],
      },
    ],
    detail: {},
  },
  model: {
    fields: [
      hiddenField("displayName", "text", z.string().min(1), {
        provenance: {
          kind: "derived",
          sources: [{ label: "Bundle" }, { label: "App version" }],
        },
        explanation: {
          ruleId: "deviceInstall.displayName",
          description: "The install's bundle kind and reported app version.",
        },
      }),
      {
        key: "deviceId",
        column: true,
        kind: "identifier",
        reference: { entity: "device" },
        control: entitySelect(),
        display: {
          columnGroup: "Device",
          labelPath: "deviceName",
        },
        validation: requiredVal(deviceShortcode),
      },
      {
        key: "deviceName",
        kind: "text",
        nullable: true,
        provenance: {
          kind: "derived",
          sources: [{ label: "Device" }],
        },
        explanation: {
          ruleId: "deviceInstall.deviceName",
          description:
            "The current name of the physical device this install belongs to.",
        },
        validation: readOnly(z.string().nullable()),
      },
      {
        audit: false,
        key: "installationId",
        column: true,
        semanticRole: "externalIdentifier",
        kind: "text",
        control: { kind: "text", placeholder: "Installation identifier" },
        display: { list: false },
        validation: {
          read: z.string().min(1),
          create: z.string().trim().min(1),
          update: null,
        },
      },
      {
        key: "bundle",
        column: { specialized: "enum:bundle" },
        kind: "enum",
        nullable: true,
        control: {
          kind: "select",
          options: [...bundleOptions],
        },
        display: {
          mobile: { slot: "subtitle", priority: 10 },
          columnGroup: "Install",
          optionRole: "category",
          optionColor: "neutral-status",
        },
        validation: optionalVal(deviceInstallBundle.nullable()),
      },
      {
        key: "appVersion",
        column: true,
        control: { kind: "text" },
        kind: "text",
        nullable: true,
        display: {
          mobile: { slot: "meta", priority: 20 },
          columnGroup: "Install",
        },
        validation: {
          read: z.string().nullable(),
          create: z.string().trim().nullable().optional(),
          update: z.string().trim().nullable().optional(),
        },
      },
      {
        key: "osVersion",
        column: true,
        control: { kind: "text" },
        kind: "text",
        nullable: true,
        display: { list: false },
        validation: {
          read: z.string().nullable(),
          create: z.string().trim().nullable().optional(),
          update: z.string().trim().nullable().optional(),
        },
      },
      {
        key: "lastSeenAt",
        column: true,
        control: { kind: "text", placeholder: "ISO date and time" },
        kind: "timestamp",
        nullable: true,
        display: { columnGroup: "Background work", format: "timestamp" },
        validation: {
          read: dateTime.nullable(),
          create: null,
          update: dateTime.nullable().optional(),
        },
      },
      {
        key: "automaticWork",
        column: { defaultValue: true },
        kind: "boolean",
        control: { kind: "checkbox" },
        display: { columnGroup: "Background work", columnLabel: "Automatic" },
        validation: defaultVal(z.boolean(), true),
      },
      {
        key: "remotePaused",
        column: { defaultValue: false },
        kind: "boolean",
        control: { kind: "checkbox" },
        display: { columnGroup: "Background work", columnLabel: "Paused" },
        validation: defaultVal(z.boolean(), false),
      },
      {
        // Written by the companion hello; null until a hello reports it.
        key: "appleIntelligenceAvailable",
        column: true,
        kind: "boolean",
        nullable: true,
        label: "Apple Intelligence",
        display: { columnGroup: "Background work" },
        validation: readOnly(z.boolean().nullable()),
      },
      {
        key: "updateRequired",
        kind: "boolean",
        display: { columnGroup: "Background work", columnLabel: "Update" },
        provenance: {
          kind: "derived",
          sources: [{ label: "App version" }],
        },
        explanation: {
          ruleId: "deviceInstall.update-required",
          description:
            "The install's app version is older than the oldest app build Cubby accepts writes from. An app install cannot process images until it updates; a CLI companion keeps working but should be rebuilt from a current checkout.",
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
          ruleId: "deviceInstall.inactive",
          description:
            "Not seen for 7 days, or never. Inactive installs are left out of active device counts.",
        },
        validation: readOnly(z.boolean().default(false)),
      },
      hiddenField("pushRegistered", "boolean", z.boolean().default(false)),
      readField("backgroundAlerts", "boolean", z.boolean().default(false), {
        column: { defaultValue: false },
        display: { list: false },
      }),
      hiddenField("pushLastError", "text", z.string().nullable(), {
        column: true,
        audit: false,
        nullable: true,
      }),
      {
        key: "pushRegistration",
        column: true,
        audit: false,
        kind: "json",
        nullable: true,
        output: false,
        validation: {
          read: devicePushRegistration.nullable(),
          create: null,
          update: null,
        },
      },
      ...recordBaseFields(shortcodeSchema("deviceInstall")),
    ],

    sort: {
      fields: ["lastSeenAt", "createdAt", "updatedAt"],
    },
    intents: {
      fields: {
        capture: ["deviceId", "installationId"],
        full: [
          "deviceId",
          "installationId",
          "bundle",
          "appVersion",
          "osVersion",
          "lastSeenAt",
          "automaticWork",
          "remotePaused",
        ],
      },
      create: ["capture", "full"],
      update: ["full"],
    },
  },
  storage: {
    indexes: [
      { on: ["installationId"], unique: true, where: "{deletedAt} IS NULL" },
    ],
    checks: [{ column: "bundle", nullClause: true }],
  },
  filters: {
    audit: true,
    descriptors: [
      {
        columnId: "installationId",
        kind: "text",
        placeholder: "Filter by installation ID...",
        deriveSchema: true,
        anyOf: ["installationId"],
      },
      {
        columnId: "bundle",
        kind: "multiselect",
        placeholder: "Filter by bundle...",
        deriveSchema: true,
        schemaRef: {
          module: "@cubby/schemas/device-fields",
          export: "deviceInstallBundle",
        },
        options: bundleOptions.map(({ value, label }) => ({ value, label })),
      },
      {
        columnId: "automaticWork",
        kind: "boolean",
        placeholder: "Filter by automatic work...",
        deriveSchema: true,
        options: booleanOptions("Automatic work on", "Automatic work off"),
      },
      {
        columnId: "remotePaused",
        kind: "boolean",
        placeholder: "Filter by paused state...",
        deriveSchema: true,
        options: booleanOptions("Paused", "Not paused"),
      },
      {
        columnId: "appleIntelligenceAvailable",
        kind: "boolean",
        deriveSchema: true,
        placeholder: "Filter by Apple Intelligence...",
        options: booleanOptions("Available", "Unavailable"),
      },
      {
        columnId: "lastSeenAt",
        label: "Last seen",
        kind: "range",
        deriveSchema: true,
        stored: true,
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
          relationPath: ["device", "hardware"],
          sourceClass: "catalog-reference",
        },
      ],
    },
    dataQuality: {
      displayImage: false,
      inputs: [
        {
          table: "Device",
          match: { id: "deviceId" },
          columns: ["deletedAt", "productId"],
        },
        ...deviceImageInputs([
          { table: "DeviceInstall", from: "deviceId", to: "id" },
        ]),
      ],
      checks: [
        {
          id: "device_install_device",
          facet: "linkage",
          kind: "defect",
          label: "Active device",
          placement: { field: "deviceId" },
          satisfiedLabel: "Active device linked",
          message: "The install points to a retired device.",
        },
        {
          id: "device_install_version",
          facet: "identity",
          kind: "defect",
          label: "App version",
          placement: { field: "appVersion" },
          satisfiedLabel: "App version reported",
          message: "The install has not reported its app version.",
        },
      ],
    },
    countable: false,
    delete: { mode: "soft", bulk: true },
    merge: false,
  },
  extensions: {
    ports: {
      reports: true,
      repository: "~/domains/device/server/repo/device-install",
    },
  },
});

export default defineEntity(definition, () => [], readSchemas);
