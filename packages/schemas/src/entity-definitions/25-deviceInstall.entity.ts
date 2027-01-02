import { deviceImageInputs } from "./device-quality-inputs";
import { booleanOptions, presenceOptions } from "./filter-helpers";
import { fkEdge, unsupported } from "./edges";
import {
  defaultVal,
  hiddenField,
  readField,
  optionalVal,
  recordBaseFields,
  requiredVal,
} from "./field-policy";
import { z } from "zod";
import { dateTime } from "../codec";
import {
  DEVICE_INACTIVE_AFTER_DAYS,
  deviceInstallBundle,
  devicePushRegistration,
} from "../device-fields.js";
import { deviceShortcode, shortcodeSchema } from "../identifier-fields.js";
import { defineEntity } from "./definition.js";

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

export default defineEntity({
  key: "deviceInstall",
  edges: [
    fkEdge({
      column: "HealthConnection.installId",
      from: "row:HealthConnection",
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
  names: "Device install",
  route: {
    createOverride: null,
  },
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
  },
  model: {
    fields: [
      hiddenField("displayName", z.string().min(1), {
        provenance: ["Bundle", "App version"],
        explanation: {
          ruleId: "deviceInstall.displayName",
          description: "The install's bundle kind and reported app version.",
        },
      }),
      {
        key: "deviceId",
        column: true,
        reference: { entity: "device" },
        control: true,
        display: {
          columnGroup: "Device",
          labelPath: "deviceName",
        },
        validation: requiredVal(deviceShortcode),
      },
      readField("deviceName", z.string().nullable(), {
        provenance: "Device",
        explanation: {
          ruleId: "deviceInstall.deviceName",
          description:
            "The current name of the physical device this install belongs to.",
        },
      }),
      {
        audit: false,
        key: "installationId",
        column: true,
        semanticRole: "externalIdentifier",
        control: { placeholder: "Installation identifier" },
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
        control: {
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
        control: true,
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
        control: true,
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
        control: { placeholder: "ISO date and time" },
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
        control: true,
        display: { columnGroup: "Background work", columnLabel: "Automatic" },
        validation: defaultVal(z.boolean(), true),
      },
      {
        key: "remotePaused",
        column: { defaultValue: false },
        control: true,
        display: { columnGroup: "Background work", columnLabel: "Paused" },
        validation: defaultVal(z.boolean(), false),
      },
      readField("appleIntelligenceAvailable", z.boolean().nullable(), {
        column: true,
        label: "Apple Intelligence",
        display: { columnGroup: "Background work" },
      }),
      readField("updateRequired", z.boolean().default(false), {
        display: { columnGroup: "Background work", columnLabel: "Update" },
        provenance: "App version",
        explanation: {
          ruleId: "deviceInstall.update-required",
          description:
            "The install's app version is older than the oldest app build Cubby accepts writes from. An app install cannot process images until it updates; a CLI companion keeps working but should be rebuilt from a current checkout.",
        },
      }),
      readField("inactive", z.boolean().default(false), {
        display: { columnGroup: "Background work" },
        provenance: "Last seen",
        explanation: {
          ruleId: "deviceInstall.inactive",
          description: `Not seen for ${DEVICE_INACTIVE_AFTER_DAYS} days, or never. Inactive installs are left out of active device counts.`,
        },
      }),
      hiddenField("pushRegistered", z.boolean().default(false)),
      readField("backgroundAlerts", z.boolean().default(false), {
        column: { defaultValue: false },
        display: { list: false },
      }),
      hiddenField("pushLastError", z.string().nullable(), {
        column: true,
        audit: false,
      }),
      {
        key: "pushRegistration",
        column: true,
        audit: false,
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
    descriptors: [
      {
        columnId: "installationId",
        kind: "text",
        placeholder: "Filter by installation ID...",
        anyOf: ["installationId"],
      },
      {
        columnId: "bundle",
        schemaRef: {
          module: "@cubby/schemas/device-fields",
          export: "deviceInstallBundle",
        },
        options: bundleOptions.map(({ value, label }) => ({ value, label })),
      },
      {
        columnId: "automaticWork",
        options: booleanOptions("Automatic work on", "Automatic work off"),
      },
      {
        columnId: "remotePaused",
        placeholder: "Filter by paused state...",
        options: booleanOptions("Paused", "Not paused"),
      },
      {
        columnId: "appleIntelligenceAvailable",
        placeholder: "Filter by Apple Intelligence...",
        options: booleanOptions("Available", "Unavailable"),
      },
      {
        columnId: "lastSeenAt",
        label: "Last seen",
        stored: true,
        wire: {
          kind: "range",
          from: "lastSeenAtFrom",
          to: "lastSeenAtTo",
          presence: "lastSeenAtPresenceFilter",
        },
        options: presenceOptions("Seen"),
      },
    ],
  },
  capabilities: {
    images: {
      displaySources: [
        {
          relationPath: ["device", "hardware"],
          sourceClass: "catalog-reference",
        },
      ],
    },
    dataQuality: {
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
  },
  extensions: {
    ports: {
      reports: true,
      repository: "~/domains/device/server/repo/device-install",
    },
  },
});
