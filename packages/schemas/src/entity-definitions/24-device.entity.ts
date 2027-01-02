import { presenceOptions } from "./filter-helpers";
import { fkEdge, unsupported } from "./edges";
import { deviceImageInputs } from "./device-quality-inputs";
import {
  optionalVal,
  readField,
  recordBaseFields,
  trimmedNameVal,
} from "./field-policy";
import { z } from "zod";
import { dateTime } from "../codec";
import {
  DEVICE_INACTIVE_AFTER_DAYS,
  devicePlatform,
} from "../device-fields.js";
import {
  deviceShortcode,
  ledgerPartyShortcode,
  productShortcode,
} from "../identifier-fields.js";
import { defineEntity } from "./definition.js";

const DEVICE_PLATFORM_OPTIONS = [
  {
    value: "ios",
    label: "iOS",
    glyph: "mobile",
  },
  {
    value: "macos",
    label: "macOS",
    glyph: "laptop",
  },
] as const;

export default defineEntity(
  {
    key: "device",
    edges: [
      fkEdge({
        column: "DeviceInstall.deviceId",
        from: "deviceInstall",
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
            module: "~/domains/device/server/repo/edge-policies",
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
    route: {
      // Capture exists for registration, but devices are not created from the list.
      createOverride: null,
    },
    presentation: {
      list: {
        embeddedColumns: [
          "platform",
          "ledgerPartyId",
          "lastSeenAt",
          "installCount",
        ],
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
      sameOutput: [
        ["field:ledgerPartyId", "field:ledgerPartyName"],
        ["field:productId", "field:productName"],
      ],
      sections: [
        {
          kind: "figures",
          id: "totals",
          title: "Totals",
          figures: [
            { title: "Installs", show: "field:installCount", jump: "installs" },
            { title: "Active installs", show: "field:activeInstallCount" },
          ],
        },
        {
          kind: "custom",
          id: "installs",
          title: "Installs",
          weight: "answer",
          draws: ["relation:installs"],
        },
        {
          kind: "custom",
          id: "notifications",
          title: "Notifications",
          weight: "evidence",
          selfReporting: false,
          draws: ["view:notifications"],
        },
        {
          kind: "facts",
          id: "about",
          title: "About",
          fields: [
            "platform",
            "ledgerPartyId",
            "productId",
            "lastSeenAt",
            "updateRequired",
            "inactive",
          ],
        },
      ],
    },
    model: {
      fields: [
        {
          key: "name",
          column: true,
          control: { placeholder: "Device name" },
          display: {},
          validation: trimmedNameVal(),
        },
        {
          audit: false,
          key: "platform",
          column: { specialized: "enum:platform" },
          control: {
            options: [...DEVICE_PLATFORM_OPTIONS],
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
        readField("lastSeenAt", dateTime.nullable(), {
          provenance: "Installs",
          explanation: {
            ruleId: "device.last-seen",
            description:
              "The most recent time any live install on this device was seen.",
          },
          display: {
            columnGroup: "Background work",
            format: "timestamp",
          },
        }),
        readField("installCount", z.number().int().nonnegative().default(0), {
          label: "Installs",
          provenance: "Installs",
          explanation: {
            ruleId: "device.install-count",
            description: "Live app and CLI installs registered on this device.",
          },
          display: {
            columnGroup: "Installs",
            columnLabel: "Installs",
            listHidden: true,
          },
        }),
        readField(
          "activeInstallCount",
          z.number().int().nonnegative().default(0),
          {
            label: "Active installs",
            provenance: "Installs",
            explanation: {
              ruleId: "device.active-install-count",
              description: `Installs on this device seen within the last ${DEVICE_INACTIVE_AFTER_DAYS} days.`,
            },
            display: { list: false },
          },
        ),
        readField("updateRequired", z.boolean().default(false), {
          display: {
            columnGroup: "Background work",
            columnLabel: "Update",
            listHidden: true,
          },
          provenance: "Installs",
          explanation: {
            ruleId: "device.update-required",
            description:
              "True when an active install on this device is older than the oldest app build Cubby accepts writes from.",
          },
        }),
        readField("inactive", z.boolean().default(false), {
          display: { columnGroup: "Background work", listOrder: 4 },
          provenance: "Last seen",
          explanation: {
            ruleId: "device.inactive",
            description: `No install on this device has been seen for ${DEVICE_INACTIVE_AFTER_DAYS} days, or ever.`,
          },
        }),
        {
          key: "ledgerPartyId",
          column: true,
          label: "Person",
          reference: { entity: "ledgerParty" },
          control: true,
          display: {
            mobile: { slot: "meta", priority: 20 },
            columnGroup: "Device",
            labelPath: "ledgerPartyName",
            listOrder: 1,
          },
          validation: optionalVal(ledgerPartyShortcode.nullable()),
        },
        {
          key: "productId",
          column: true,
          reference: { entity: "product" },
          control: {
            // The Product link identifies the physical device used for activity attribution.
            suggest: { basis: ["name", "platform"], apply: "review" },
          },
          display: { list: false, labelPath: "productName" },
          validation: optionalVal(productShortcode.nullable()),
        },
        readField("ledgerPartyName", z.string().nullable(), {
          provenance: "Owner",
          explanation: {
            ruleId: "device.ledgerPartyName",
            description: "The current name of this device's owner, if set.",
          },
        }),
        readField("productName", z.string().nullable(), {
          provenance: "Hardware",
          explanation: {
            ruleId: "device.productName",
            description:
              "The current name of this device's linked hardware Product, if set.",
          },
        }),
        ...recordBaseFields(deviceShortcode),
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
      descriptors: [
        {
          columnId: "name",
          field: "search",
          urlKey: "q",
          kind: "text",
          placeholder: "Search devices...",
          anyOf: ["name"],
        },
        {
          columnId: "platform",
          schemaFromRead: true,
          options: DEVICE_PLATFORM_OPTIONS.map(({ value, label }) => ({
            value,
            label,
          })),
        },
        {
          columnId: "ledgerPartyId",
          currentMember: true,
        },
        {
          columnId: "lastSeenAt",
          label: "Last seen",
          derived: true,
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
      merge: true,
      dataQuality: {
        inputs: deviceImageInputs(),
        checks: [
          {
            id: "device_owner_missing",
            satisfiedLabel: "Owner recorded",
            placement: { field: "ledgerPartyId" },
            facet: "identity",
            kind: "defect",
            label: "Owner",
            message: "No owner is recorded for this device.",
          },
        ],
      },
    },
    extensions: {
      ports: {
        repository: "~/domains/device/server/repo/device",
      },
    },
  },
  (r) => [
    r.field("ledgerPartyId").named("owner", "Owner"),
    r.field("productId").named("hardware", "Hardware"),
    r
      .path("deviceInstall", "many", [
        { edge: "DeviceInstall.deviceId", direction: "incoming" },
      ])
      .named("installs", "Installs"),
  ],
);
