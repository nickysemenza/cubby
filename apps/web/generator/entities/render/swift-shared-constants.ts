import {
  MEAL_CHARGE_MAX_DAYS_AFTER,
  MEAL_HOME_FALLBACK_RADIUS_METERS,
  MEAL_RESTAURANT_MATCH_RADIUS_METERS,
  MEAL_RESTAURANT_MAX_GPS_ACCURACY_METERS,
} from "@cubby/schemas/values/meal-restaurant";
import {
  COACHING_MAX_CALORIE_CEILING_KCAL,
  COACHING_MAX_GAIN_RATE_PCT,
  COACHING_MAX_LOSS_RATE_PCT,
  COACHING_COVERAGE_WINDOW_DAYS,
  COACHING_MIN_CALORIE_FLOOR_KCAL,
  CHECK_IN_RECOMMENDATION_LABELS,
  CHECK_IN_STATUS_LABELS,
  COACHING_MODE_LABELS,
  COMPLETENESS_LABELS,
  CONFIDENCE_DETAILS,
  CONFIDENCE_LABELS,
  DAY_OF_WEEK_FULL_LABELS,
  DAY_OF_WEEK_LABELS,
  DAY_OF_WEEK_ORDER,
  DAY_REVIEW_REASON_LABELS,
  EXPENDITURE_STATUS_LABELS,
  GOAL_KIND_LABELS,
  HOLD_REASON_LABELS,
  INTAKE_SOURCE_LABELS,
  REVIEW_CHOICE_HINTS,
  REVIEW_CHOICE_LABELS,
  SAFETY_ADJUSTMENT_LABELS,
  WEIGHT_SOURCE_LABELS,
} from "@cubby/schemas/coaching";
import { MERGE_IMPACT_LABELS } from "@cubby/schemas/entity-integrity";
import {
  DATA_QUALITY_STATUS_LABEL,
  KERNEL_STAGE_LABEL,
} from "@cubby/schemas/field-envelope-presentation";
import { ENTITY_TIMELINE_KIND_LABELS } from "@cubby/schemas/entity-timeline";
import {
  NEEDS_YOU_ANOMALY_LABELS,
  NEEDS_YOU_SUPPLIER_LABELS,
} from "@cubby/schemas/needs-you";
import { SHIPMENT_STATUS_LABELS } from "@cubby/schemas/shipment-fields";
import {
  LATE_LOGGING_SLOT,
  MEAL_SLOTS,
  mealTypeValues,
} from "@cubby/schemas/meal-classification";
import {
  NUTRIENT_CATALOG,
  NUTRIENT_GROUP_LABELS,
} from "@cubby/schemas/usda-food";
import { swiftCaseName } from "./swift-catalog.ts";
import {
  DELIVERY_CODE_PATTERNS,
  OTP_DENY_PATTERNS,
} from "@cubby/schemas/message-intake";
import {
  NAV_CONTEXT,
  NAV_ROOTS,
  NAV_VISIBLE,
  SIDEBAR_SECTIONS,
  type NavDestination,
  navDestination,
} from "@cubby/schemas/sidebar-manifest";
import {
  ACTIVE_RUN_STATUSES,
  COMPANION_DEVICE_SYNC_MS,
  FOOD_HISTORY_DAYS,
  HEALTH_NORMAL_DAYS,
  HEALTH_RECENT_SYNC_DAYS,
  LEFTOVER_WINDOW_DAYS,
  STALE_RUN_GRACE_MINUTES,
  STALE_RUN_MS,
  DISTINCT_FROM_QUOTE_MAX,
  DISTINCT_FROM_URL_MAX,
  HOUSEHOLD_TIMEZONE,
  QUIET_HOURS_START,
  QUIET_HOURS_END,
  IMAGE_WIDTHS,
  PHOTO_RUN_IMAGE_LIMIT,
  PRODUCT_DECISION_REASON_MAX,
  TASK_BOARD_INBOX_LABEL,
  TASK_BOARD_UNTITLED_PROJECT_LABEL,
} from "@cubby/schemas/values/client-constants";
import { ORDER_SCOPE_LABELS, ORDER_SCOPES } from "@cubby/schemas/values/filter";
import { SEARCH_STOPWORDS } from "@cubby/schemas/values/search-stopwords";
import { SHARED_COPY } from "@cubby/schemas/values/shared-copy";
import { APPLE_MARKETING_VERSION } from "@cubby/schemas/values/apple-client-version";
import {
  APPLE_APP_IDENTITIES,
  APPLE_BACKGROUND_TASK_IDENTIFIERS,
  APPLE_DEVELOPMENT_TEAM,
  APPLE_E2E_BUNDLE_IDENTIFIER,
} from "@cubby/schemas/values/apple-app-identity";
import {
  IMPORT_REPORT_RUN_PURPOSES,
  OWNED_AI_WORK_PURPOSES,
  STEP_RUN_PURPOSES,
} from "@cubby/schemas/compiler/activity-fields";
import { identifierKindPresentation } from "@cubby/schemas/external-id";
import {
  WAYFINDING_DOMAINS,
  WAYFINDING_DOMAIN_PRESENTATION,
} from "@cubby/schemas/entity-definitions/definition-constants";
import {
  readAppOrigin,
  readR2PublicUrl,
} from "#web/tooling/workerd/cloudflare-public-config.ts";
import { generatedHeader } from "../../artifacts.ts";
import type { EntityArtifacts } from "../declarations.ts";

const swiftString = (value: string): string => JSON.stringify(value);

/** What Apple can open; web-only destinations stay out of the Swift. */
const appleSections = SIDEBAR_SECTIONS.map((section) => {
  const destinations: readonly NavDestination[] = section.destinations;
  return {
    ...section,
    destinations: destinations.filter(({ webOnly }) => !webOnly),
  };
});

function swiftDestination(destination: NavDestination): string {
  const query = Object.entries(destination.search ?? {}).map(
    ([key, value]) => `${swiftString(key)}: ${swiftString(value)}`,
  );
  return `Destination(${[
    `id: .${swiftCaseName(destination.id)}`,
    `label: ${swiftString(destination.label)}`,
    `route: ${swiftString(destination.route)}`,
    `query: [${query.length > 0 ? query.join(", ") : ":"}]`,
    `entity: ${destination.entity ? `.${swiftCaseName(destination.entity)}` : "nil"}`,
    `icon: ${destination.icon ? `.${destination.icon}` : "nil"}`,
    `root: ${destination.root ? `.${destination.root}` : "nil"}`,
    `aliases: [${(destination.aliases ?? []).map(swiftString).join(", ")}]`,
  ].join(", ")})`;
}

const swiftLabels = (labels: Record<string, string>): string =>
  Object.entries(labels)
    .map(
      ([key, label]) => `        ${swiftString(key)}: ${swiftString(label)},`,
    )
    .join("\n");

/**
 * Renders the constants and vocabulary the native app must not restate: the
 * image-transform rungs and media host, the household time zone, and each
 * wayfinding line's title and SF Symbol. Everything here is read from the
 * same declaration the web client imports, so the two cannot drift. The app's
 * marketing version is the server's compatibility minimum.
 */
/** A plain string becomes a constant; one with `{name}` slots becomes a function. */
const copyMember = (name: string, template: string) => {
  const slots = [
    ...new Set([...template.matchAll(/\{(\w+)\}/g)].map(([, slot]) => slot)),
  ];
  if (slots.length === 0)
    return `        public static let ${name} = ${swiftString(template)}`;
  const parameters = slots.map((slot) => `${slot}: String`).join(", ");
  const body = swiftString(template).replace(/\{(\w+)\}/g, "\\($1)");
  return `        public static func ${name}(${parameters}) -> String { ${body} }`;
};

const copyGroup = (group: string, entries: Readonly<Record<string, string>>) =>
  [
    `    public enum ${group[0]?.toUpperCase()}${group.slice(1)} {`,
    ...Object.entries(entries).map(([name, text]) => copyMember(name, text)),
    "    }",
  ].join("\n");

export const renderSwiftSharedConstants = (): EntityArtifacts[] => {
  const domainCases = (property: "label" | "icon") =>
    WAYFINDING_DOMAINS.map(
      (domain) =>
        `        case .${domain}: ${property === "icon" ? `.${WAYFINDING_DOMAIN_PRESENTATION[domain].icon}` : swiftString(WAYFINDING_DOMAIN_PRESENTATION[domain].label)}`,
    ).join("\n");
  return [
    {
      relativePath:
        "apps/apple/CubbyKit/Sources/CubbyKit/Generated/SidebarManifest.swift",
      source:
        generatedHeader +
        `// swift-format-ignore-file

import CubbyAPISupport

public enum SidebarManifest {
    /// The five main destinations, in order.
    public enum Root: String, CaseIterable, Identifiable, Hashable, Codable, Sendable {
${NAV_ROOTS.map(({ id }) => `        case ${id}`).join("\n")}

        public var id: String { rawValue }
        public var label: String {
            switch self {
${NAV_ROOTS.map(({ id, label }) => `            case .${id}: ${swiftString(label)}`).join("\n")}
            }
        }
        public var icon: CubbyIcon {
            switch self {
${NAV_ROOTS.map(({ id, icon }) => `            case .${id}: .${icon}`).join("\n")}
            }
        }
        /// The web route the root opens.
        public var route: String {
            switch self {
${NAV_ROOTS.map(({ id, opens }) => `            case .${id}: ${swiftString(navDestination(opens).route)}`).join("\n")}
            }
        }
    }
    /// Stable across label and route changes.
    public enum DestinationID: String, CaseIterable, Hashable, Codable, Sendable {
${appleSections
  .flatMap(({ destinations }) => destinations)
  .map(
    ({ id }) =>
      `        case ${swiftCaseName(id)}${swiftCaseName(id) === id ? "" : ` = ${swiftString(id)}`}`,
  )
  .join("\n")}
    }
    public struct Destination: Identifiable, Hashable, Sendable {
        public let id: DestinationID
        public let label: String
        public let route: String
        /// Search the web route opens with.
        public let query: [String: String]
        public let entity: EntityKey?
        /// Entity destinations draw EntityManifest's descriptor icon.
        public let icon: CubbyIcon?
        /// The one root that owns it, or nil when only search and device navigation reach it.
        public let root: Root?
        /// Other names search matches.
        public let aliases: [String]
    }
    public struct Section: Identifiable, Sendable {
        public let id: String
        public let label: String
        public let domain: WayfindingDomain?
        public let destinations: [Destination]
    }
    /// Every destination by topic.
    public static let sections: [Section] = [
${appleSections
  .map(
    (
      section,
    ) => `        Section(id: ${swiftString(section.id)}, label: ${swiftString(section.label)}, domain: ${section.domain ? `.${section.domain}` : "nil"}, destinations: [
${section.destinations.map((destination) => `            ${swiftDestination(destination)},`).join("\n")}
        ]),`,
  )
  .join("\n")}
    ]
    /// Links that stay visible when another section is active.
    public static func visible(in root: Root) -> [Destination] {
        Array(context(in: root).prefix(visibleCount(in: root)))
    }

    private static func visibleCount(in root: Root) -> Int {
        switch root {
${NAV_ROOTS.map(({ id }) => `        case .${id}: ${NAV_VISIBLE[id].length}`).join("\n")}
        }
    }

    /// Desktop links beneath the active root, in display order.
    public static func context(in root: Root) -> [Destination] {
        switch root {
${NAV_ROOTS.map(({ id }) => `        case .${id}: [${NAV_CONTEXT[id].map((item) => `destination(.${swiftCaseName(item)})`).join(", ")}]`).join("\n")}
        }
    }

    /// A root's destinations in catalogue order.
    public static func destinations(in root: Root) -> [Destination] {
        sections.flatMap(\\.destinations).filter { $0.root == root }
    }

    public static func destination(_ id: DestinationID) -> Destination {
        byID[id]!
    }

    private static let byID = Dictionary(
        uniqueKeysWithValues: sections.flatMap(\\.destinations).map { ($0.id, $0) })
}
`,
    },
    {
      relativePath:
        "apps/apple/CubbyKit/Sources/CubbyKit/Generated/IdentifierKinds.swift",
      source:
        generatedHeader +
        `
public enum IdentifierKind: String, Codable, Sendable, CaseIterable {
${Object.entries(identifierKindPresentation)
  .map(([kind]) => `    case ${kind}`)
  .join("\n")}
    public var label: String {
        switch self {
${Object.entries(identifierKindPresentation)
  .map(([kind, value]) => `        case .${kind}: ${swiftString(value.label)}`)
  .join("\n")}
        }
    }
    public var isBarcode: Bool {
        switch self {
${Object.entries(identifierKindPresentation)
  .map(
    ([kind, value]) => `        case .${kind}: ${value.format === "barcode"}`,
  )
  .join("\n")}
        }
    }
}
`,
    },
    {
      relativePath: "apps/apple/Generated/MacDebugAppIdentity.xcconfig",
      source:
        generatedHeader +
        '#include "AppleVersion.xcconfig"\n' +
        `CUBBY_APP_BUNDLE_IDENTIFIER = ${APPLE_APP_IDENTITIES.development.bundleIdentifier}\n` +
        `CUBBY_APP_PRODUCT_NAME = ${APPLE_APP_IDENTITIES.development.productName}\n` +
        `CUBBY_CALLBACK_SCHEME = ${APPLE_APP_IDENTITIES.development.callbackScheme}\n`,
    },
    {
      relativePath:
        "apps/apple/CubbyKit/Sources/CubbyKit/Generated/AppleAppIdentity.swift",
      source:
        generatedHeader +
        `import Foundation

public struct AppleAppIdentity: Hashable, Sendable {
    public let bundleIdentifier: String
    public let productName: String
    public let callbackScheme: String
    public var sessionService: String { "\\(bundleIdentifier).session" }
    public var installationService: String { "\\(bundleIdentifier).installation" }
    public var imageCacheName: String { productName.lowercased().replacingOccurrences(of: " ", with: "-") + "-images" }
${Object.entries(APPLE_APP_IDENTITIES)
  .map(
    ([name, identity]) =>
      `    public static let ${name} = Self(bundleIdentifier: ${swiftString(identity.bundleIdentifier)}, productName: ${swiftString(identity.productName)}, callbackScheme: ${swiftString(identity.callbackScheme)})`,
  )
  .join("\n")}
    public static let current = Bundle.main.bundleIdentifier == development.bundleIdentifier ? development : production
    /// The Mac import fixture's isolated bundle (\`APPLE_E2E_BUNDLE_IDENTIFIER\`).
    public static let e2eBundleIdentifier = ${swiftString(APPLE_E2E_BUNDLE_IDENTIFIER)}
}

/// BGTaskScheduler identifiers (\`APPLE_BACKGROUND_TASK_IDENTIFIERS\`); project.yml permits them.
public enum AppleBackgroundTask {
${Object.entries(APPLE_BACKGROUND_TASK_IDENTIFIERS)
  .map(([name, id]) => `    public static let ${name} = ${swiftString(id)}`)
  .join("\n")}
}
`,
    },
    {
      // project.yml's configFiles; releases override only CURRENT_PROJECT_VERSION.
      relativePath: "apps/apple/Generated/AppleVersion.xcconfig",
      source:
        generatedHeader +
        "// APPLE_MARKETING_VERSION (packages/schemas/src/values/apple-client-version.ts).\n" +
        `MARKETING_VERSION = ${APPLE_MARKETING_VERSION}\n` +
        `CUBBY_APP_BUNDLE_IDENTIFIER = ${APPLE_APP_IDENTITIES.production.bundleIdentifier}\n` +
        `CUBBY_APP_PRODUCT_NAME = ${APPLE_APP_IDENTITIES.production.productName}\n` +
        `CUBBY_CALLBACK_SCHEME = ${APPLE_APP_IDENTITIES.production.callbackScheme}\n` +
        `DEVELOPMENT_TEAM = ${APPLE_DEVELOPMENT_TEAM}\n` +
        Object.entries(APPLE_BACKGROUND_TASK_IDENTIFIERS)
          .map(
            ([name, id]) =>
              `CUBBY_BACKGROUND_TASK_${name.replace(/[A-Z]/gu, (c) => `_${c}`).toUpperCase()} = ${id}\n`,
          )
          .join(""),
    },
    {
      relativePath:
        "apps/apple/CubbyKit/Sources/CubbyKit/Generated/SharedConstants.swift",
      source:
        generatedHeader +
        "// swift-format-ignore-file\n\n" +
        "/// Constants declared once in TypeScript (`packages/schemas/src/values/client-constants.ts`,\n" +
        "/// `apps/web/cloudflare.config.ts`) and shared with the web client.\n" +
        "public enum SharedConstants {\n" +
        Object.entries({
          shipmentStatusLabels: SHIPMENT_STATUS_LABELS,
          dataQualityStatusLabels: DATA_QUALITY_STATUS_LABEL,
          kernelStageLabels: KERNEL_STAGE_LABEL,
          needsYouAnomalyLabels: NEEDS_YOU_ANOMALY_LABELS,
          needsYouSupplierLabels: NEEDS_YOU_SUPPLIER_LABELS,
          mergeImpactLabels: MERGE_IMPACT_LABELS,
          entityTimelineKindLabels: ENTITY_TIMELINE_KIND_LABELS,
          coachingRecommendationLabels: CHECK_IN_RECOMMENDATION_LABELS,
          coachingCheckInStatusLabels: CHECK_IN_STATUS_LABELS,
          coachingModeLabels: COACHING_MODE_LABELS,
          coachingCompletenessLabels: COMPLETENESS_LABELS,
          coachingConfidenceDetails: CONFIDENCE_DETAILS,
          coachingConfidenceLabels: CONFIDENCE_LABELS,
          coachingWeekdayShortLabels: DAY_OF_WEEK_LABELS,
          coachingDayReviewReasonLabels: DAY_REVIEW_REASON_LABELS,
          coachingExpenditureStatusLabels: EXPENDITURE_STATUS_LABELS,
          coachingGoalLabels: GOAL_KIND_LABELS,
          coachingHoldReasonLabels: HOLD_REASON_LABELS,
          coachingIntakeSourceLabels: INTAKE_SOURCE_LABELS,
          coachingReviewHints: REVIEW_CHOICE_HINTS,
          coachingReviewLabels: REVIEW_CHOICE_LABELS,
          coachingSafetyAdjustmentLabels: SAFETY_ADJUSTMENT_LABELS,
          coachingWeightSourceLabels: WEIGHT_SOURCE_LABELS,
        })
          .map(
            ([name, labels]) =>
              `    public nonisolated static let ${name}: [String: String] = [\n${swiftLabels(labels)}\n    ]\n`,
          )
          .join("") +
        `    public static let coachingWeekdayNames: [String] = [${DAY_OF_WEEK_ORDER.map((day) => swiftString(DAY_OF_WEEK_FULL_LABELS[day])).join(", ")}]\n` +
        `    public static let coachingCoverageWindowDays = ${COACHING_COVERAGE_WINDOW_DAYS}\n` +
        `    public static let coachingMinCalorieFloorKcal = ${COACHING_MIN_CALORIE_FLOOR_KCAL}\n` +
        `    public static let coachingMaxCalorieCeilingKcal = ${COACHING_MAX_CALORIE_CEILING_KCAL}\n` +
        `    public static let coachingMaxLossRatePct: Double = ${COACHING_MAX_LOSS_RATE_PCT}\n` +
        `    public static let coachingMaxGainRatePct: Double = ${COACHING_MAX_GAIN_RATE_PCT}\n` +
        `    public nonisolated static let unknownShipmentStatusLabel = ${swiftString(SHIPMENT_STATUS_LABELS.unknown)}\n` +
        `    public static let messageDeliveryCodePatterns: [String] = [${DELIVERY_CODE_PATTERNS.map(swiftString).join(", ")}]\n` +
        `    public static let messageVerificationPatterns: [String] = [${OTP_DENY_PATTERNS.map(swiftString).join(", ")}]\n` +
        "    /// Cloudflare image-transform rungs (`IMAGE_WIDTHS`).\n" +
        `    public static let imageWidths: [Int] = [${IMAGE_WIDTHS.join(", ")}]\n` +
        "    /// The R2 bucket's public origin (`R2_PUBLIC_URL` in cloudflare.config.ts).\n" +
        `    public static let mediaOrigin = ${swiftString(readR2PublicUrl())}\n` +
        "    /// The production app origin (`APP_ORIGIN` in cloudflare.config.ts).\n" +
        `    public static let appOrigin = ${swiftString(readAppOrigin())}\n` +
        "    /// The version this checkout's Apple builds carry (`APPLE_MARKETING_VERSION`).\n" +
        `    public static let appleMarketingVersion = ${swiftString(APPLE_MARKETING_VERSION)}\n` +
        "    /// The household's IANA time zone (`HOUSEHOLD_TIMEZONE`).\n" +
        `    public static let householdTimeZoneIdentifier = ${swiftString(HOUSEHOLD_TIMEZONE)}\n` +
        `    public static let quietHoursStart = ${QUIET_HOURS_START}\n` +
        `    public static let quietHoursEnd = ${QUIET_HOURS_END}\n` +
        "    /// The task board lane for tasks with no project (`TASK_BOARD_INBOX_LABEL`).\n" +
        `    public static let taskBoardInboxLabel = ${swiftString(TASK_BOARD_INBOX_LABEL)}\n` +
        "    /// A board lane's title for a project with no name (`TASK_BOARD_UNTITLED_PROJECT_LABEL`).\n" +
        `    public static let taskBoardUntitledProjectLabel = ${swiftString(TASK_BOARD_UNTITLED_PROJECT_LABEL)}\n` +
        "    /// Run purposes with import report presentation (`IMPORT_REPORT_RUN_PURPOSES`).\n" +
        `    public static let importReportRunPurposes: [String] = [${IMPORT_REPORT_RUN_PURPOSES.map(swiftString).join(", ")}]\n` +
        "    /// Run purposes whose AI evaluations the Run owns (`OWNED_AI_WORK_PURPOSES`).\n" +
        `    public static let ownedAiWorkRunPurposes: [String] = [${OWNED_AI_WORK_PURPOSES.map(swiftString).join(", ")}]\n` +
        "    /// Run purposes that page an ordered step ledger (`STEP_RUN_PURPOSES`).\n" +
        `    public static let stepRunPurposes: [String] = [${STEP_RUN_PURPOSES.map(swiftString).join(", ")}]\n` +
        "    /// Run statuses in which a run is still moving (`ACTIVE_RUN_STATUSES`).\n" +
        `    public static let activeRunStatuses: [String] = [${ACTIVE_RUN_STATUSES.map(swiftString).join(", ")}]\n` +
        "    /// The most photos one photo-inventory Run holds (`PHOTO_RUN_IMAGE_LIMIT`).\n" +
        `    public static let photoRunImageLimit = ${PHOTO_RUN_IMAGE_LIMIT}\n` +
        `    public static let distinctFromURLMax = ${DISTINCT_FROM_URL_MAX}\n` +
        `    public static let distinctFromQuoteMax = ${DISTINCT_FROM_QUOTE_MAX}\n` +
        "    /// The longest reason for an unresolved Product decision (`PRODUCT_DECISION_REASON_MAX`).\n" +
        `    public static let productDecisionReasonMax = ${PRODUCT_DECISION_REASON_MAX}\n` +
        "    /// How often an idle companion refreshes its Device row (`COMPANION_DEVICE_SYNC_MS`).\n" +
        `    public static let companionDeviceSyncMilliseconds = ${COMPANION_DEVICE_SYNC_MS}\n` +
        "    /// Minutes without progress before a running Run is stalled (`STALE_RUN_GRACE_MINUTES`).\n" +
        `    public static let staleRunGraceMinutes = ${STALE_RUN_GRACE_MINUTES}\n` +
        "    /// Days of direct Diary servings a food's history reads (`FOOD_HISTORY_DAYS`).\n" +
        `    public static let foodHistoryDays = ${FOOD_HISTORY_DAYS}\n` +
        `    public static let mealRestaurantMatchRadiusMeters: Double = ${MEAL_RESTAURANT_MATCH_RADIUS_METERS}\n` +
        `    public static let mealRestaurantMaxGpsAccuracyMeters: Double = ${MEAL_RESTAURANT_MAX_GPS_ACCURACY_METERS}\n` +
        `    public static let mealHomeFallbackRadiusMeters: Double = ${MEAL_HOME_FALLBACK_RADIUS_METERS}\n` +
        "    /// Days after a meal its card charge can be dated (`MEAL_CHARGE_MAX_DAYS_AFTER`).\n" +
        `    public static let mealChargeMaxDaysAfter = ${MEAL_CHARGE_MAX_DAYS_AFTER}\n\n` +
        "    /// Days a cooked batch stays offered as leftovers (`LEFTOVER_WINDOW_DAYS`).\n" +
        `    public static let leftoverWindowDays = ${LEFTOVER_WINDOW_DAYS}\n` +
        "    /// Recent days a new Health type uploads first (`HEALTH_RECENT_SYNC_DAYS`).\n" +
        `    public nonisolated static let healthRecentSyncDays = ${HEALTH_RECENT_SYNC_DAYS}\n` +
        `    public nonisolated static let healthNormalDays = ${HEALTH_NORMAL_DAYS}\n` +
        "    /// Milliseconds without a Health sync report before the iPhone run is stale (`STALE_RUN_MS`).\n" +
        `    public nonisolated static let staleRunMs = ${STALE_RUN_MS}\n` +
        "    /// PostgreSQL English stopwords shared by server, web, and native catalog search (`SEARCH_STOPWORDS`).\n" +
        `    public nonisolated static let searchStopwords: Set<String> = [${[...SEARCH_STOPWORDS].sort().map(swiftString).join(", ")}]\n` +
        "}\n\n" +
        `public struct MealSlotPresentation: Sendable {
    public let id: String
    public let label: String
    public let startMinutes: Int
    public let logBeforeHour: Int?

    public static let all: [Self] = [
${mealTypeValues
  .map((id) => {
    const slot = MEAL_SLOTS[id];
    return `        Self(id: ${swiftString(id)}, label: ${swiftString(slot.label)}, startMinutes: ${slot.startMinutes}, logBeforeHour: ${slot.logBeforeHour ?? "nil"}),`;
  })
  .join("\n")}
    ]
    public static let byID = Dictionary(uniqueKeysWithValues: all.map { ($0.id, $0) })

    public static func defaultForLogging(hour: Int) -> String {
        all.first { slot in slot.logBeforeHour.map { hour < $0 } ?? false }?.id ?? ${swiftString(LATE_LOGGING_SLOT)}
    }
}

public struct NutrientCatalogItem: Identifiable, Hashable, Sendable {
    public enum Group: String, CaseIterable, Identifiable, Sendable {
${Object.entries(NUTRIENT_GROUP_LABELS)
  .map(([group, label]) => `        case ${group} = ${swiftString(label)}`)
  .join("\n")}

        public var id: String { rawValue }
    }

    public var id: String { key }
    public let key: String
    public let label: String
    public let unit: String
    public let dailyValue: Double?
    public let group: Group
    public var isCalories: Bool { key == "kcal" }

    public static let all: [Self] = [
${NUTRIENT_CATALOG.map((item) => `        Self(key: ${swiftString(item.key)}, label: ${swiftString(item.label)}, unit: ${swiftString(item.unit)}, dailyValue: ${item.dailyValue ?? "nil"}, group: .${item.group}),`).join("\n")}
    ]
}

` +
        `/// Wording both clients show (\`SHARED_COPY\`).
public enum SharedCopy {
${Object.entries(SHARED_COPY)
  .map(([group, entries]) => copyGroup(group, entries))
  .join("\n\n")}
}

` +
        `/// Whose orders a read starts on (\`ORDER_SCOPES\`).
public enum OrderScope: String, CaseIterable, Hashable, Sendable {
${ORDER_SCOPES.map((scope) => `    case ${scope}`).join("\n")}

    public var label: String {
        switch self {
${ORDER_SCOPES.map((scope) => `        case .${scope}: ${swiftString(ORDER_SCOPE_LABELS[scope])}`).join("\n")}
        }
    }
}

` +
        "extension WayfindingDomain {\n" +
        "    /// The line's name (`WAYFINDING_DOMAIN_PRESENTATION.label`).\n" +
        "    public var title: String {\n" +
        "        switch self {\n" +
        `${domainCases("label")}\n` +
        "        }\n" +
        "    }\n\n" +
        "    /// The group icon (`WAYFINDING_DOMAIN_PRESENTATION.icon`).\n" +
        "    public var icon: CubbyIcon {\n" +
        "        switch self {\n" +
        `${domainCases("icon")}\n` +
        "        }\n" +
        "    }\n" +
        "}\n",
    },
  ];
};
