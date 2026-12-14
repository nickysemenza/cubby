import Foundation
import HealthKit

// MARK: - Catalog Models

public nonisolated enum HealthTypeGroup: String, Sendable, Hashable, Codable, CaseIterable {
    case bodyMeasurements
    case fitness
    case workoutsAndActivity
    case heart
    case sleep
    case nutrition
    case vitals
    case respiratory
    case mobility
    case hearing
    case mentalWellbeing
    case reproductiveHealth
    case symptoms
    case medications
    case characteristics
    case clinicalRecords
    case derivedStatistics
    case other
}

public nonisolated enum HealthTypeKind: String, Sendable, Hashable, Codable {
    case quantity
    case category
    case characteristic
    case correlation
    case workout
    case workoutRoute
    case heartbeatSeries
    case electrocardiogram
    case audiogram
    case activitySummary
    case stateOfMind
    case scoredAssessment
    case visionPrescription
    case medicationDoseEvent
    case userAnnotatedMedication
    case cdaDocument
    case clinicalRecord
    case workoutEffortRelationship
    case dailyActivityStatistics
    case verifiableClinicalRecord
}

public nonisolated enum HealthTypeAvailability: Sendable, Hashable, Codable {
    case available
    case requiresPerObjectAuthorization
    case requiresClinicalRecords
    case unavailable(reason: String)

    public var isSelectable: Bool {
        switch self {
        case .available, .requiresPerObjectAuthorization, .requiresClinicalRecords:
            true
        case .unavailable:
            false
        }
    }

    public var unavailableReason: String? {
        if case .unavailable(let reason) = self { return reason }
        return nil
    }
}

public nonisolated enum HealthBackgroundCadence: String, Sendable, Hashable, Codable {
    case immediate
    case hourly
    case daily
    case none

    var hkFrequency: HKUpdateFrequency? {
        switch self {
        case .immediate: .immediate
        case .hourly: .hourly
        case .daily: .daily
        case .none: nil
        }
    }
}

/// Complete catalog entry for an iOS 27 HealthKit type or Cubby derived HealthKit reader.
public nonisolated struct HealthTypeDescriptor: Sendable, Hashable, Codable, Identifiable {
    public var id: String { identifier }

    public let identifier: String
    public let displayName: String
    public let group: HealthTypeGroup
    public let kind: HealthTypeKind
    public let canonicalUnit: String?
    public let backgroundCadence: HealthBackgroundCadence
    public let supportsAnchoredQuery: Bool
    public let availability: HealthTypeAvailability
    public let notes: String?

    public init(
        identifier: String,
        displayName: String,
        group: HealthTypeGroup,
        kind: HealthTypeKind,
        canonicalUnit: String?,
        backgroundCadence: HealthBackgroundCadence,
        supportsAnchoredQuery: Bool,
        availability: HealthTypeAvailability,
        notes: String? = nil
    ) {
        self.identifier = identifier
        self.displayName = displayName
        self.group = group
        self.kind = kind
        self.canonicalUnit = canonicalUnit
        self.backgroundCadence = backgroundCadence
        self.supportsAnchoredQuery = supportsAnchoredQuery
        self.availability = availability
        self.notes = notes
    }
}

// MARK: - Synthetic Type Identifiers

public nonisolated enum HealthSyntheticTypeIdentifier {
    public static let workoutEffortRelationship = "CubbyHealthTypeWorkoutEffortRelationship"
    public static let verifiableClinicalRecord = "CubbyHealthTypeVerifiableClinicalRecord"
    public static let dailyStatisticsPrefix = "CubbyHealthDailyStatistics."

    public static func dailyStatistics(for quantityIdentifier: HKQuantityTypeIdentifier) -> String {
        "\(dailyStatisticsPrefix)\(quantityIdentifier.rawValue)"
    }

    public static func quantityIdentifier(fromDailyStatistics identifier: String) -> HKQuantityTypeIdentifier?
    {
        guard identifier.hasPrefix(dailyStatisticsPrefix) else { return nil }
        let suffix = String(identifier.dropFirst(dailyStatisticsPrefix.count))
        return HKQuantityTypeIdentifier(rawValue: suffix)
    }
}

// MARK: - Complete iOS 27.2 HealthKit Catalog

/// Exhaustive catalog of every HealthKit data type in the iOS 27.2 SDK plus specialized
/// relationship and daily deduplicated statistics readers.
public nonisolated enum HealthKitCatalog {

    /// High-priority core identifiers synced first during recent-first catch-up and recommended as defaults.
    public static let defaultCoreIdentifiers: [String] = [
        HKQuantityTypeIdentifier.bodyMass.rawValue,
        HKQuantityTypeIdentifier.bodyFatPercentage.rawValue,
        HKQuantityTypeIdentifier.leanBodyMass.rawValue,
        HKQuantityTypeIdentifier.activeEnergyBurned.rawValue,
        HKQuantityTypeIdentifier.basalEnergyBurned.rawValue,
        HKQuantityTypeIdentifier.stepCount.rawValue,
        HKQuantityTypeIdentifier.restingHeartRate.rawValue,
        HKQuantityTypeIdentifier.heartRateVariabilitySDNN.rawValue,
        HKQuantityTypeIdentifier.heartRateVariabilityRMSSD.rawValue,
        HKQuantityTypeIdentifier.dietaryEnergyConsumed.rawValue,
        HKQuantityTypeIdentifier.dietaryProtein.rawValue,
        HKQuantityTypeIdentifier.dietaryCarbohydrates.rawValue,
        HKQuantityTypeIdentifier.dietaryFatTotal.rawValue,
        HKQuantityTypeIdentifier.dietaryFiber.rawValue,
        HKCategoryTypeIdentifier.sleepAnalysis.rawValue,
        HKObjectType.workoutType().identifier,
        HKObjectType.activitySummaryType().identifier,
        HealthSyntheticTypeIdentifier.dailyStatistics(for: .activeEnergyBurned),
        HealthSyntheticTypeIdentifier.dailyStatistics(for: .basalEnergyBurned),
        HealthSyntheticTypeIdentifier.dailyStatistics(for: .stepCount),
    ]

    /// Cumulative activity types for which HealthKit statistics deduplicate overlapping sources.
    public static let dailyStatisticsQuantityIdentifiers: [HKQuantityTypeIdentifier] = [
        .activeEnergyBurned,
        .basalEnergyBurned,
        .stepCount,
        .distanceWalkingRunning,
        .distanceCycling,
        .distanceSwimming,
        .flightsClimbed,
        .appleExerciseTime,
        .appleMoveTime,
        .appleStandTime,
    ]

    /// Every cataloged HealthKit type in deterministic display order.
    public static let allDescriptors: [HealthTypeDescriptor] = buildCatalog()

    /// Fast lookup by identifier string.
    public static let descriptorsByIdentifier: [String: HealthTypeDescriptor] = Dictionary(
        uniqueKeysWithValues: allDescriptors.map { ($0.identifier, $0) }
    )

    /// All types that can be selected and synced on iOS 27 (excludes documented unavailable/deprecated entries).
    public static let selectableDescriptors: [HealthTypeDescriptor] = allDescriptors.filter {
        $0.availability.isSelectable
    }

    /// Documented unavailable or deprecated SDK types with explicit reasons.
    public static let unavailableDescriptors: [HealthTypeDescriptor] = allDescriptors.filter {
        !$0.availability.isSelectable
    }

    public static func descriptor(for identifier: String) -> HealthTypeDescriptor? {
        descriptorsByIdentifier[identifier]
    }

    public static func coverageReport() -> HealthCoverageReport {
        var available = 0
        var perObject = 0
        var clinical = 0
        var derived = 0
        var unavailable: [HealthCoverageReport.UnavailableHealthType] = []

        for item in allDescriptors {
            if item.kind == .dailyActivityStatistics {
                derived += 1
            }
            switch item.availability {
            case .available:
                available += 1
            case .requiresPerObjectAuthorization:
                perObject += 1
            case .requiresClinicalRecords:
                clinical += 1
            case .unavailable(let reason):
                unavailable.append(.init(identifier: item.identifier, reason: reason))
            }
        }

        return HealthCoverageReport(
            totalCatalogTypes: allDescriptors.count,
            availableCount: available,
            perObjectAuthorizationCount: perObject,
            clinicalRecordCount: clinical,
            derivedStatisticsCount: derived,
            unavailableTypes: unavailable
        )
    }

    // MARK: - HKObjectType Resolution

    /// Resolves the `HKObjectType` used for querying a catalog identifier, if the identifier maps directly
    /// to a single `HKObjectType`. Returns `nil` for synthetic/unavailable types.
    public static func objectType(for identifier: String) -> HKObjectType? {
        guard let descriptor = descriptor(for: identifier), descriptor.availability.isSelectable else {
            return nil
        }
        switch descriptor.kind {
        case .quantity:
            return HKQuantityType(HKQuantityTypeIdentifier(rawValue: identifier))
        case .category:
            return HKCategoryType(HKCategoryTypeIdentifier(rawValue: identifier))
        case .characteristic:
            return HKCharacteristicType(HKCharacteristicTypeIdentifier(rawValue: identifier))
        case .correlation:
            return HKCorrelationType(HKCorrelationTypeIdentifier(rawValue: identifier))
        case .workout:
            return HKObjectType.workoutType()
        case .workoutRoute:
            return HKSeriesType.workoutRoute()
        case .heartbeatSeries:
            return HKSeriesType.heartbeat()
        case .electrocardiogram:
            return HKObjectType.electrocardiogramType()
        case .audiogram:
            return HKObjectType.audiogramSampleType()
        case .activitySummary:
            return HKObjectType.activitySummaryType()
        case .stateOfMind:
            return HKObjectType.stateOfMindType()
        case .scoredAssessment:
            return HKScoredAssessmentType(HKScoredAssessmentTypeIdentifier(rawValue: identifier))
        case .visionPrescription:
            return HKObjectType.visionPrescriptionType()
        case .medicationDoseEvent:
            return HKObjectType.medicationDoseEventType()
        case .userAnnotatedMedication:
            return HKObjectType.userAnnotatedMedicationType()
        case .cdaDocument:
            return HKDocumentType(HKDocumentTypeIdentifier(rawValue: identifier))
        case .clinicalRecord:
            return HKClinicalType(HKClinicalTypeIdentifier(rawValue: identifier))
        case .workoutEffortRelationship, .dailyActivityStatistics, .verifiableClinicalRecord:
            return nil
        }
    }

    /// Resolves the `HKSampleType` for anchored queries and observers, when applicable.
    public static func sampleType(for identifier: String) -> HKSampleType? {
        objectType(for: identifier) as? HKSampleType
    }

    /// Expands selected identifiers into the exact set of `HKObjectType`s valid for
    /// `HKHealthStore.requestAuthorization(toShare:read:)`.
    ///
    /// Rules enforced:
    /// - Never passes `HKCorrelationType` directly (HealthKit throws `NSInvalidArgumentException`);
    ///   instead expands `.bloodPressure` and `.food` to their constituent quantity types.
    /// - Excludes types requiring per-object authorization (`requiresPerObjectAuthorization()`),
    ///   which must be requested via `requestPerObjectReadAuthorization(for:predicate:)`.
    /// - Excludes clinical record types when `supportsHealthRecords` is `false`.
    /// - Expands synthetic workout effort relationship & daily statistics types to their underlying types.
    public static func authorizationReadTypes(
        for identifiers: [String],
        supportsHealthRecords: Bool
    ) -> (
        bulkTypes: Set<HKObjectType>,
        perObjectTypes: [HKObjectType],
        skippedUnavailable: [String]
    ) {
        var bulkTypes: Set<HKObjectType> = []
        var perObjectTypes: [HKObjectType] = []
        var seenPerObject: Set<String> = []
        var skipped: [String] = []

        for identifier in identifiers {
            guard let descriptor = descriptor(for: identifier) else {
                skipped.append(identifier)
                continue
            }
            switch descriptor.availability {
            case .unavailable:
                skipped.append(identifier)
                continue
            case .requiresClinicalRecords:
                guard supportsHealthRecords else {
                    skipped.append(identifier)
                    continue
                }
            case .available, .requiresPerObjectAuthorization:
                break
            }

            switch descriptor.kind {
            case .correlation:
                if identifier == HKCorrelationTypeIdentifier.bloodPressure.rawValue {
                    bulkTypes.insert(HKQuantityType(.bloodPressureSystolic))
                    bulkTypes.insert(HKQuantityType(.bloodPressureDiastolic))
                } else if identifier == HKCorrelationTypeIdentifier.food.rawValue {
                    for dietary in dietaryQuantityIdentifiers {
                        bulkTypes.insert(HKQuantityType(dietary))
                    }
                }
            case .workoutEffortRelationship:
                bulkTypes.insert(HKObjectType.workoutType())
                bulkTypes.insert(HKQuantityType(.workoutEffortScore))
                bulkTypes.insert(HKQuantityType(.estimatedWorkoutEffortScore))
            case .dailyActivityStatistics:
                if let qtyID = HealthSyntheticTypeIdentifier.quantityIdentifier(
                    fromDailyStatistics: identifier)
                {
                    bulkTypes.insert(HKQuantityType(qtyID))
                }
            case .verifiableClinicalRecord:
                skipped.append(identifier)
            default:
                guard let objectType = objectType(for: identifier) else {
                    skipped.append(identifier)
                    continue
                }
                if objectType.requiresPerObjectAuthorization()
                    || descriptor.availability == .requiresPerObjectAuthorization
                {
                    if seenPerObject.insert(objectType.identifier).inserted {
                        perObjectTypes.append(objectType)
                    }
                } else {
                    bulkTypes.insert(objectType)
                }
            }
        }

        return (bulkTypes, perObjectTypes, skipped)
    }

    /// Resolves the canonical `HKUnit` for any `HKQuantityTypeIdentifier`.
    /// Body mass and lean body mass ALWAYS use `"kg"`.
    public static func canonicalUnit(for identifier: HKQuantityTypeIdentifier) -> HKUnit {
        if let unitString = quantityUnitSpecs[identifier] {
            return HKUnit(from: unitString)
        }
        return .count()
    }

    // MARK: - Dietary Constituent List (for HKCorrelationTypeIdentifier.food)

    public static let dietaryQuantityIdentifiers: [HKQuantityTypeIdentifier] = [
        .dietaryBiotin,
        .dietaryCaffeine,
        .dietaryCalcium,
        .dietaryCarbohydrates,
        .dietaryChloride,
        .dietaryCholesterol,
        .dietaryChromium,
        .dietaryCopper,
        .dietaryEnergyConsumed,
        .dietaryFatMonounsaturated,
        .dietaryFatPolyunsaturated,
        .dietaryFatSaturated,
        .dietaryFatTotal,
        .dietaryFiber,
        .dietaryFolate,
        .dietaryIodine,
        .dietaryIron,
        .dietaryMagnesium,
        .dietaryManganese,
        .dietaryMolybdenum,
        .dietaryNiacin,
        .dietaryPantothenicAcid,
        .dietaryPhosphorus,
        .dietaryPotassium,
        .dietaryProtein,
        .dietaryRiboflavin,
        .dietarySelenium,
        .dietarySodium,
        .dietarySugar,
        .dietaryThiamin,
        .dietaryVitaminA,
        .dietaryVitaminB12,
        .dietaryVitaminB6,
        .dietaryVitaminC,
        .dietaryVitaminD,
        .dietaryVitaminE,
        .dietaryVitaminK,
        .dietaryWater,
        .dietaryZinc,
    ]

    // MARK: - Canonical Quantity Unit Map (all 121 iOS 27.2 HKQuantityTypeIdentifiers)

    private struct QuantitySpec {
        let id: HKQuantityTypeIdentifier
        let name: String
        let group: HealthTypeGroup
        let unit: String
        let cadence: HealthBackgroundCadence
    }

    private static let quantitySpecs: [QuantitySpec] = [
        // Body Measurements (8)
        .init(
            id: .appleSleepingWristTemperature, name: "Sleeping Wrist Temperature",
            group: .bodyMeasurements, unit: "degC", cadence: .daily),
        .init(
            id: .bodyFatPercentage, name: "Body Fat Percentage",
            group: .bodyMeasurements, unit: "%", cadence: .immediate),
        .init(
            id: .bodyMass, name: "Weight",
            group: .bodyMeasurements, unit: "kg", cadence: .immediate),
        .init(
            id: .bodyMassIndex, name: "Body Mass Index",
            group: .bodyMeasurements, unit: "count", cadence: .immediate),
        .init(
            id: .electrodermalActivity, name: "Electrodermal Activity",
            group: .bodyMeasurements, unit: "S", cadence: .daily),
        .init(
            id: .height, name: "Height",
            group: .bodyMeasurements, unit: "m", cadence: .daily),
        .init(
            id: .leanBodyMass, name: "Lean Body Mass",
            group: .bodyMeasurements, unit: "kg", cadence: .immediate),
        .init(
            id: .waistCircumference, name: "Waist Circumference",
            group: .bodyMeasurements, unit: "m", cadence: .daily),

        // Fitness (32)
        .init(
            id: .activeEnergyBurned, name: "Active Energy",
            group: .fitness, unit: "kcal", cadence: .hourly),
        .init(
            id: .appleExerciseTime, name: "Exercise Minutes",
            group: .fitness, unit: "min", cadence: .hourly),
        .init(
            id: .appleMoveTime, name: "Move Minutes",
            group: .fitness, unit: "min", cadence: .hourly),
        .init(
            id: .appleStandTime, name: "Stand Minutes",
            group: .fitness, unit: "min", cadence: .hourly),
        .init(
            id: .basalEnergyBurned, name: "Resting Energy",
            group: .fitness, unit: "kcal", cadence: .hourly),
        .init(
            id: .crossCountrySkiingSpeed, name: "Cross Country Skiing Speed",
            group: .fitness, unit: "m/s", cadence: .daily),
        .init(
            id: .cyclingCadence, name: "Cycling Cadence",
            group: .fitness, unit: "count/min", cadence: .daily),
        .init(
            id: .cyclingFunctionalThresholdPower, name: "Cycling FTP",
            group: .fitness, unit: "W", cadence: .daily),
        .init(
            id: .cyclingPower, name: "Cycling Power",
            group: .fitness, unit: "W", cadence: .daily),
        .init(
            id: .cyclingSpeed, name: "Cycling Speed",
            group: .fitness, unit: "m/s", cadence: .daily),
        .init(
            id: .distanceCrossCountrySkiing, name: "Cross Country Skiing Distance",
            group: .fitness, unit: "m", cadence: .daily),
        .init(
            id: .distanceCycling, name: "Cycling Distance",
            group: .fitness, unit: "m", cadence: .hourly),
        .init(
            id: .distanceDownhillSnowSports, name: "Downhill Snow Sports Distance",
            group: .fitness, unit: "m", cadence: .daily),
        .init(
            id: .distancePaddleSports, name: "Paddle Sports Distance",
            group: .fitness, unit: "m", cadence: .daily),
        .init(
            id: .distanceRowing, name: "Rowing Distance",
            group: .fitness, unit: "m", cadence: .daily),
        .init(
            id: .distanceSkatingSports, name: "Skating Sports Distance",
            group: .fitness, unit: "m", cadence: .daily),
        .init(
            id: .distanceSwimming, name: "Swimming Distance",
            group: .fitness, unit: "m", cadence: .hourly),
        .init(
            id: .distanceWalkingRunning, name: "Walking + Running Distance",
            group: .fitness, unit: "m", cadence: .hourly),
        .init(
            id: .distanceWheelchair, name: "Wheelchair Distance",
            group: .fitness, unit: "m", cadence: .hourly),
        .init(
            id: .estimatedWorkoutEffortScore, name: "Estimated Workout Effort",
            group: .fitness, unit: "appleEffortScore", cadence: .daily),
        .init(
            id: .flightsClimbed, name: "Flights Climbed",
            group: .fitness, unit: "count", cadence: .hourly),
        .init(
            id: .nikeFuel, name: "NikeFuel",
            group: .fitness, unit: "count", cadence: .daily),
        .init(
            id: .paddleSportsSpeed, name: "Paddle Sports Speed",
            group: .fitness, unit: "m/s", cadence: .daily),
        .init(
            id: .physicalEffort, name: "Physical Effort",
            group: .fitness, unit: "kcal/(kg*hr)", cadence: .hourly),
        .init(
            id: .pushCount, name: "Pushes",
            group: .fitness, unit: "count", cadence: .hourly),
        .init(
            id: .rowingSpeed, name: "Rowing Speed",
            group: .fitness, unit: "m/s", cadence: .daily),
        .init(
            id: .runningPower, name: "Running Power",
            group: .fitness, unit: "W", cadence: .daily),
        .init(
            id: .runningSpeed, name: "Running Speed",
            group: .fitness, unit: "m/s", cadence: .daily),
        .init(
            id: .stepCount, name: "Steps",
            group: .fitness, unit: "count", cadence: .hourly),
        .init(
            id: .swimmingStrokeCount, name: "Swimming Strokes",
            group: .fitness, unit: "count", cadence: .daily),
        .init(
            id: .underwaterDepth, name: "Underwater Depth",
            group: .fitness, unit: "m", cadence: .daily),
        .init(
            id: .workoutEffortScore, name: "Workout Effort",
            group: .fitness, unit: "appleEffortScore", cadence: .immediate),

        // Hearing Health (3)
        .init(
            id: .environmentalAudioExposure, name: "Environmental Sound Levels",
            group: .hearing, unit: "dBASPL", cadence: .daily),
        .init(
            id: .environmentalSoundReduction, name: "Environmental Sound Reduction",
            group: .hearing, unit: "dBASPL", cadence: .daily),
        .init(
            id: .headphoneAudioExposure, name: "Headphone Audio Levels",
            group: .hearing, unit: "dBASPL", cadence: .daily),

        // Heart (9)
        .init(
            id: .atrialFibrillationBurden, name: "AFib History",
            group: .heart, unit: "%", cadence: .daily),
        .init(
            id: .heartRate, name: "Heart Rate",
            group: .heart, unit: "count/min", cadence: .hourly),
        .init(
            id: .heartRateRecoveryOneMinute, name: "Cardio Recovery",
            group: .heart, unit: "count/min", cadence: .daily),
        .init(
            id: .heartRateVariabilityRMSSD, name: "Heart Rate Variability (RMSSD)",
            group: .heart, unit: "ms", cadence: .hourly),
        .init(
            id: .heartRateVariabilitySDNN, name: "Heart Rate Variability (SDNN)",
            group: .heart, unit: "ms", cadence: .hourly),
        .init(
            id: .peripheralPerfusionIndex, name: "Peripheral Perfusion Index",
            group: .heart, unit: "%", cadence: .daily),
        .init(
            id: .restingHeartRate, name: "Resting Heart Rate",
            group: .heart, unit: "count/min", cadence: .hourly),
        .init(
            id: .vo2Max, name: "Cardio Fitness (VO2 Max)",
            group: .heart, unit: "mL/(kg*min)", cadence: .daily),
        .init(
            id: .walkingHeartRateAverage, name: "Walking Heart Rate Average",
            group: .heart, unit: "count/min", cadence: .daily),

        // Mobility (11)
        .init(
            id: .appleWalkingSteadiness, name: "Walking Steadiness",
            group: .mobility, unit: "%", cadence: .daily),
        .init(
            id: .runningGroundContactTime, name: "Ground Contact Time",
            group: .mobility, unit: "ms", cadence: .daily),
        .init(
            id: .runningStrideLength, name: "Running Stride Length",
            group: .mobility, unit: "m", cadence: .daily),
        .init(
            id: .runningVerticalOscillation, name: "Vertical Oscillation",
            group: .mobility, unit: "cm", cadence: .daily),
        .init(
            id: .sixMinuteWalkTestDistance, name: "Six-Minute Walk",
            group: .mobility, unit: "m", cadence: .daily),
        .init(
            id: .stairAscentSpeed, name: "Stair Speed: Up",
            group: .mobility, unit: "m/s", cadence: .daily),
        .init(
            id: .stairDescentSpeed, name: "Stair Speed: Down",
            group: .mobility, unit: "m/s", cadence: .daily),
        .init(
            id: .walkingAsymmetryPercentage, name: "Walking Asymmetry",
            group: .mobility, unit: "%", cadence: .daily),
        .init(
            id: .walkingDoubleSupportPercentage, name: "Double Support Time",
            group: .mobility, unit: "%", cadence: .daily),
        .init(
            id: .walkingSpeed, name: "Walking Speed",
            group: .mobility, unit: "m/s", cadence: .daily),
        .init(
            id: .walkingStepLength, name: "Walking Step Length",
            group: .mobility, unit: "m", cadence: .daily),

        // Nutrition (39)
        .init(id: .dietaryBiotin, name: "Biotin", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryCaffeine, name: "Caffeine", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryCalcium, name: "Calcium", group: .nutrition, unit: "g", cadence: .hourly),
        .init(
            id: .dietaryCarbohydrates, name: "Carbohydrates", group: .nutrition, unit: "g",
            cadence: .immediate),
        .init(id: .dietaryChloride, name: "Chloride", group: .nutrition, unit: "g", cadence: .hourly),
        .init(
            id: .dietaryCholesterol, name: "Dietary Cholesterol", group: .nutrition, unit: "g",
            cadence: .hourly),
        .init(id: .dietaryChromium, name: "Chromium", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryCopper, name: "Copper", group: .nutrition, unit: "g", cadence: .hourly),
        .init(
            id: .dietaryEnergyConsumed, name: "Dietary Energy", group: .nutrition, unit: "kcal",
            cadence: .immediate),
        .init(
            id: .dietaryFatMonounsaturated, name: "Monounsaturated Fat",
            group: .nutrition, unit: "g", cadence: .hourly),
        .init(
            id: .dietaryFatPolyunsaturated, name: "Polyunsaturated Fat",
            group: .nutrition, unit: "g", cadence: .hourly),
        .init(
            id: .dietaryFatSaturated, name: "Saturated Fat", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryFatTotal, name: "Total Fat", group: .nutrition, unit: "g", cadence: .immediate),
        .init(id: .dietaryFiber, name: "Fiber", group: .nutrition, unit: "g", cadence: .immediate),
        .init(id: .dietaryFolate, name: "Folate", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryIodine, name: "Iodine", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryIron, name: "Iron", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryMagnesium, name: "Magnesium", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryManganese, name: "Manganese", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryMolybdenum, name: "Molybdenum", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryNiacin, name: "Niacin", group: .nutrition, unit: "g", cadence: .hourly),
        .init(
            id: .dietaryPantothenicAcid, name: "Pantothenic Acid",
            group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryPhosphorus, name: "Phosphorus", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryPotassium, name: "Potassium", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryProtein, name: "Protein", group: .nutrition, unit: "g", cadence: .immediate),
        .init(id: .dietaryRiboflavin, name: "Riboflavin", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietarySelenium, name: "Selenium", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietarySodium, name: "Sodium", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietarySugar, name: "Dietary Sugar", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryThiamin, name: "Thiamin", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryVitaminA, name: "Vitamin A", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryVitaminB12, name: "Vitamin B12", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryVitaminB6, name: "Vitamin B6", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryVitaminC, name: "Vitamin C", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryVitaminD, name: "Vitamin D", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryVitaminE, name: "Vitamin E", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryVitaminK, name: "Vitamin K", group: .nutrition, unit: "g", cadence: .hourly),
        .init(id: .dietaryWater, name: "Water", group: .nutrition, unit: "mL", cadence: .hourly),
        .init(id: .dietaryZinc, name: "Zinc", group: .nutrition, unit: "g", cadence: .hourly),

        // Other & Vitals (9)
        .init(
            id: .bloodAlcoholContent, name: "Blood Alcohol Content",
            group: .other, unit: "%", cadence: .daily),
        .init(
            id: .bloodPressureDiastolic, name: "Blood Pressure Diastolic",
            group: .vitals, unit: "mmHg", cadence: .immediate),
        .init(
            id: .bloodPressureSystolic, name: "Blood Pressure Systolic",
            group: .vitals, unit: "mmHg", cadence: .immediate),
        .init(
            id: .insulinDelivery, name: "Insulin Delivery",
            group: .other, unit: "IU", cadence: .immediate),
        .init(
            id: .numberOfAlcoholicBeverages, name: "Alcohol Consumption",
            group: .other, unit: "count", cadence: .daily),
        .init(
            id: .numberOfTimesFallen, name: "Number of Times Fallen",
            group: .other, unit: "count", cadence: .immediate),
        .init(
            id: .timeInDaylight, name: "Time in Daylight",
            group: .other, unit: "min", cadence: .daily),
        .init(
            id: .uvExposure, name: "UV Index",
            group: .other, unit: "count", cadence: .daily),
        .init(
            id: .waterTemperature, name: "Water Temperature",
            group: .other, unit: "degC", cadence: .daily),

        // Reproductive Health (1)
        .init(
            id: .basalBodyTemperature, name: "Basal Body Temperature",
            group: .reproductiveHealth, unit: "degC", cadence: .daily),

        // Respiratory (7)
        .init(
            id: .appleSleepingBreathingDisturbances, name: "Breathing Disturbances",
            group: .respiratory, unit: "count", cadence: .daily),
        .init(
            id: .forcedExpiratoryVolume1, name: "Forced Expiratory Volume (FEV1)",
            group: .respiratory, unit: "L", cadence: .daily),
        .init(
            id: .forcedVitalCapacity, name: "Forced Vital Capacity",
            group: .respiratory, unit: "L", cadence: .daily),
        .init(
            id: .inhalerUsage, name: "Inhaler Usage",
            group: .respiratory, unit: "count", cadence: .immediate),
        .init(
            id: .oxygenSaturation, name: "Blood Oxygen",
            group: .respiratory, unit: "%", cadence: .hourly),
        .init(
            id: .peakExpiratoryFlowRate, name: "Peak Expiratory Flow Rate",
            group: .respiratory, unit: "L/min", cadence: .daily),
        .init(
            id: .respiratoryRate, name: "Respiratory Rate",
            group: .respiratory, unit: "count/min", cadence: .hourly),

        // Vital Signs (2)
        .init(
            id: .bloodGlucose, name: "Blood Glucose",
            group: .vitals, unit: "mg/dL", cadence: .immediate),
        .init(
            id: .bodyTemperature, name: "Body Temperature",
            group: .vitals, unit: "degC", cadence: .immediate),
    ]

    private static let quantityUnitSpecs: [HKQuantityTypeIdentifier: String] = Dictionary(
        uniqueKeysWithValues: quantitySpecs.map { ($0.id, $0.unit) }
    )

    // MARK: - Category Specs (all 71 non-deprecated iOS 27.2 HKCategoryTypeIdentifiers)

    private struct CategorySpec {
        let id: HKCategoryTypeIdentifier
        let name: String
        let group: HealthTypeGroup
        let cadence: HealthBackgroundCadence
    }

    private static let categorySpecs: [CategorySpec] = [
        // Fitness (1)
        .init(id: .appleStandHour, name: "Stand Hours", group: .fitness, cadence: .hourly),

        // Hearing Health (2)
        .init(
            id: .environmentalAudioExposureEvent, name: "Environmental Sound Exposure Events",
            group: .hearing, cadence: .daily),
        .init(
            id: .headphoneAudioExposureEvent, name: "Headphone Audio Exposure Events",
            group: .hearing, cadence: .daily),

        // Heart (5)
        .init(
            id: .highHeartRateEvent, name: "High Heart Rate Notifications", group: .heart, cadence: .immediate
        ),
        .init(id: .hypertensionEvent, name: "Hypertension Notifications", group: .heart, cadence: .immediate),
        .init(
            id: .irregularHeartRhythmEvent, name: "Irregular Rhythm Notifications",
            group: .heart, cadence: .immediate),
        .init(
            id: .lowCardioFitnessEvent, name: "Low Cardio Fitness Notifications",
            group: .heart, cadence: .daily),
        .init(
            id: .lowHeartRateEvent, name: "Low Heart Rate Notifications", group: .heart, cadence: .immediate),

        // Mental Wellbeing (1)
        .init(id: .mindfulSession, name: "Mindful Minutes", group: .mentalWellbeing, cadence: .daily),

        // Mobility (1)
        .init(
            id: .appleWalkingSteadinessEvent, name: "Walking Steadiness Notifications",
            group: .mobility, cadence: .daily),

        // Other (2)
        .init(id: .handwashingEvent, name: "Handwashing", group: .other, cadence: .daily),
        .init(id: .toothbrushingEvent, name: "Toothbrushing", group: .other, cadence: .daily),

        // Reproductive Health (18)
        .init(
            id: .bleedingAfterMenopause, name: "Bleeding After Menopause",
            group: .reproductiveHealth, cadence: .daily),
        .init(
            id: .bleedingAfterPregnancy, name: "Bleeding After Pregnancy",
            group: .reproductiveHealth, cadence: .daily),
        .init(
            id: .bleedingDuringPregnancy, name: "Bleeding During Pregnancy",
            group: .reproductiveHealth, cadence: .daily),
        .init(
            id: .cervicalMucusQuality, name: "Cervical Mucus Quality",
            group: .reproductiveHealth, cadence: .daily),
        .init(id: .contraceptive, name: "Contraception", group: .reproductiveHealth, cadence: .daily),
        .init(
            id: .infrequentMenstrualCycles, name: "Infrequent Periods",
            group: .reproductiveHealth, cadence: .daily),
        .init(id: .intermenstrualBleeding, name: "Spotting", group: .reproductiveHealth, cadence: .daily),
        .init(
            id: .irregularMenstrualCycles, name: "Irregular Periods",
            group: .reproductiveHealth, cadence: .daily),
        .init(id: .lactation, name: "Lactation", group: .reproductiveHealth, cadence: .daily),
        .init(id: .menopausalState, name: "Menopausal State", group: .reproductiveHealth, cadence: .daily),
        .init(id: .menstrualFlow, name: "Menstruation", group: .reproductiveHealth, cadence: .daily),
        .init(
            id: .ovulationTestResult, name: "Ovulation Test Result",
            group: .reproductiveHealth, cadence: .daily),
        .init(
            id: .persistentIntermenstrualBleeding, name: "Persistent Spotting",
            group: .reproductiveHealth, cadence: .daily),
        .init(id: .pregnancy, name: "Pregnancy", group: .reproductiveHealth, cadence: .daily),
        .init(
            id: .pregnancyTestResult, name: "Pregnancy Test Result",
            group: .reproductiveHealth, cadence: .daily),
        .init(
            id: .progesteroneTestResult, name: "Progesterone Test Result",
            group: .reproductiveHealth, cadence: .daily),
        .init(
            id: .prolongedMenstrualPeriods, name: "Prolonged Periods",
            group: .reproductiveHealth, cadence: .daily),
        .init(id: .sexualActivity, name: "Sexual Activity", group: .reproductiveHealth, cadence: .daily),

        // Respiratory (1)
        .init(id: .sleepApneaEvent, name: "Sleep Apnea Notifications", group: .respiratory, cadence: .daily),

        // Sleep (1)
        .init(id: .sleepAnalysis, name: "Sleep", group: .sleep, cadence: .immediate),

        // Symptoms (39)
        .init(id: .abdominalCramps, name: "Abdominal Cramps", group: .symptoms, cadence: .daily),
        .init(id: .acne, name: "Acne", group: .symptoms, cadence: .daily),
        .init(id: .appetiteChanges, name: "Appetite Changes", group: .symptoms, cadence: .daily),
        .init(id: .bladderIncontinence, name: "Bladder Incontinence", group: .symptoms, cadence: .daily),
        .init(id: .bloating, name: "Bloating", group: .symptoms, cadence: .daily),
        .init(id: .breastPain, name: "Breast Pain", group: .symptoms, cadence: .daily),
        .init(id: .chestTightnessOrPain, name: "Chest Tightness or Pain", group: .symptoms, cadence: .daily),
        .init(id: .chills, name: "Chills", group: .symptoms, cadence: .daily),
        .init(id: .constipation, name: "Constipation", group: .symptoms, cadence: .daily),
        .init(id: .coughing, name: "Coughing", group: .symptoms, cadence: .daily),
        .init(id: .diarrhea, name: "Diarrhea", group: .symptoms, cadence: .daily),
        .init(id: .dizziness, name: "Dizziness", group: .symptoms, cadence: .daily),
        .init(id: .drySkin, name: "Dry Skin", group: .symptoms, cadence: .daily),
        .init(id: .fainting, name: "Fainting", group: .symptoms, cadence: .daily),
        .init(id: .fatigue, name: "Fatigue", group: .symptoms, cadence: .daily),
        .init(id: .fever, name: "Fever", group: .symptoms, cadence: .daily),
        .init(id: .generalizedBodyAche, name: "Generalized Body Ache", group: .symptoms, cadence: .daily),
        .init(id: .hairLoss, name: "Hair Loss", group: .symptoms, cadence: .daily),
        .init(id: .headache, name: "Headache", group: .symptoms, cadence: .daily),
        .init(id: .heartburn, name: "Heartburn", group: .symptoms, cadence: .daily),
        .init(id: .hotFlashes, name: "Hot Flashes", group: .symptoms, cadence: .daily),
        .init(id: .lossOfSmell, name: "Loss of Smell", group: .symptoms, cadence: .daily),
        .init(id: .lossOfTaste, name: "Loss of Taste", group: .symptoms, cadence: .daily),
        .init(id: .lowerBackPain, name: "Lower Back Pain", group: .symptoms, cadence: .daily),
        .init(id: .memoryLapse, name: "Memory Lapse", group: .symptoms, cadence: .daily),
        .init(id: .moodChanges, name: "Mood Changes", group: .symptoms, cadence: .daily),
        .init(id: .nausea, name: "Nausea", group: .symptoms, cadence: .daily),
        .init(id: .nightSweats, name: "Night Sweats", group: .symptoms, cadence: .daily),
        .init(id: .pelvicPain, name: "Pelvic Pain", group: .symptoms, cadence: .daily),
        .init(
            id: .rapidPoundingOrFlutteringHeartbeat, name: "Rapid, Pounding, or Fluttering Heartbeat",
            group: .symptoms, cadence: .daily),
        .init(id: .runnyNose, name: "Runny Nose", group: .symptoms, cadence: .daily),
        .init(id: .shortnessOfBreath, name: "Shortness of Breath", group: .symptoms, cadence: .daily),
        .init(id: .sinusCongestion, name: "Sinus Congestion", group: .symptoms, cadence: .daily),
        .init(id: .skippedHeartbeat, name: "Skipped Heartbeat", group: .symptoms, cadence: .daily),
        .init(id: .sleepChanges, name: "Sleep Changes", group: .symptoms, cadence: .daily),
        .init(id: .soreThroat, name: "Sore Throat", group: .symptoms, cadence: .daily),
        .init(id: .vaginalDryness, name: "Vaginal Dryness", group: .symptoms, cadence: .daily),
        .init(id: .vomiting, name: "Vomiting", group: .symptoms, cadence: .daily),
        .init(id: .wheezing, name: "Wheezing", group: .symptoms, cadence: .daily),
    ]

    // MARK: - Catalog Builder

    private static func buildCatalog() -> [HealthTypeDescriptor] {
        var list: [HealthTypeDescriptor] = []

        // 1. All 121 Quantity Types
        for spec in quantitySpecs {
            list.append(
                HealthTypeDescriptor(
                    identifier: spec.id.rawValue,
                    displayName: spec.name,
                    group: spec.group,
                    kind: .quantity,
                    canonicalUnit: spec.unit,
                    backgroundCadence: spec.cadence,
                    supportsAnchoredQuery: true,
                    availability: .available
                )
            )
        }

        // 2. All 71 Non-Deprecated Category Types
        for spec in categorySpecs {
            list.append(
                HealthTypeDescriptor(
                    identifier: spec.id.rawValue,
                    displayName: spec.name,
                    group: spec.group,
                    kind: .category,
                    canonicalUnit: nil,
                    backgroundCadence: spec.cadence,
                    supportsAnchoredQuery: true,
                    availability: .available
                )
            )
        }

        // 3. All 6 Characteristic Types (non-sample snapshots)
        let characteristics: [(HKCharacteristicTypeIdentifier, String)] = [
            (.activityMoveMode, "Activity Move Mode"),
            (.biologicalSex, "Biological Sex"),
            (.bloodType, "Blood Type"),
            (.dateOfBirth, "Date of Birth"),
            (.fitzpatrickSkinType, "Fitzpatrick Skin Type"),
            (.wheelchairUse, "Wheelchair Use"),
        ]
        for (id, name) in characteristics {
            list.append(
                HealthTypeDescriptor(
                    identifier: id.rawValue,
                    displayName: name,
                    group: .characteristics,
                    kind: .characteristic,
                    canonicalUnit: nil,
                    backgroundCadence: .none,
                    supportsAnchoredQuery: false,
                    availability: .available,
                    notes:
                        "Non-sample profile characteristic read directly from HKHealthStore with deterministic UUID."
                )
            )
        }

        // 4. Correlations (2) — authorized via constituent quantity types
        list.append(
            HealthTypeDescriptor(
                identifier: HKCorrelationTypeIdentifier.bloodPressure.rawValue,
                displayName: "Blood Pressure Correlation",
                group: .vitals,
                kind: .correlation,
                canonicalUnit: "mmHg",
                backgroundCadence: .none,
                supportsAnchoredQuery: true,
                availability: .available,
                notes:
                    "Authorized via systolic/diastolic quantity types; HealthKit disallows direct correlation authorization."
            )
        )
        list.append(
            HealthTypeDescriptor(
                identifier: HKCorrelationTypeIdentifier.food.rawValue,
                displayName: "Food Correlation",
                group: .nutrition,
                kind: .correlation,
                canonicalUnit: nil,
                backgroundCadence: .none,
                supportsAnchoredQuery: true,
                availability: .available,
                notes:
                    "Authorized via constituent dietary quantity types; HealthKit disallows direct correlation authorization."
            )
        )

        // 5. Workouts, Routes, Effort Relationships & Activity Summaries
        list.append(
            HealthTypeDescriptor(
                identifier: HKObjectType.workoutType().identifier,
                displayName: "Workouts",
                group: .workoutsAndActivity,
                kind: .workout,
                canonicalUnit: "s",
                backgroundCadence: .immediate,
                supportsAnchoredQuery: true,
                availability: .available
            )
        )
        list.append(
            HealthTypeDescriptor(
                identifier: HKSeriesType.workoutRoute().identifier,
                displayName: "Workout Routes",
                group: .workoutsAndActivity,
                kind: .workoutRoute,
                canonicalUnit: "count",
                backgroundCadence: .daily,
                supportsAnchoredQuery: true,
                availability: .available,
                notes: "Streams CLLocation coordinates via HKWorkoutRouteQueryDescriptor."
            )
        )
        list.append(
            HealthTypeDescriptor(
                identifier: HealthSyntheticTypeIdentifier.workoutEffortRelationship,
                displayName: "Workout Effort Relationships",
                group: .workoutsAndActivity,
                kind: .workoutEffortRelationship,
                canonicalUnit: nil,
                backgroundCadence: .none,
                supportsAnchoredQuery: true,
                availability: .available,
                notes:
                    "Uses HKWorkoutEffortRelationshipQueryDescriptor linking workouts and activities to effort samples."
            )
        )
        list.append(
            HealthTypeDescriptor(
                identifier: HKObjectType.activitySummaryType().identifier,
                displayName: "Activity Rings (Daily Summaries)",
                group: .workoutsAndActivity,
                kind: .activitySummary,
                canonicalUnit: nil,
                backgroundCadence: .none,
                supportsAnchoredQuery: false,
                availability: .available,
                notes:
                    "Daily non-sample snapshots read via HKActivitySummaryQueryDescriptor with deterministic per-day UUID."
            )
        )

        // 6. Heart Series & ECG & Audiogram
        list.append(
            HealthTypeDescriptor(
                identifier: HKSeriesType.heartbeat().identifier,
                displayName: "Heartbeat Series",
                group: .heart,
                kind: .heartbeatSeries,
                canonicalUnit: "count",
                backgroundCadence: .daily,
                supportsAnchoredQuery: true,
                availability: .available,
                notes: "Streams beat-to-beat intervals via HKHeartbeatSeriesQueryDescriptor."
            )
        )
        list.append(
            HealthTypeDescriptor(
                identifier: HKObjectType.electrocardiogramType().identifier,
                displayName: "Electrocardiogram (ECG)",
                group: .heart,
                kind: .electrocardiogram,
                canonicalUnit: "count/min",
                backgroundCadence: .immediate,
                supportsAnchoredQuery: true,
                availability: .available,
                notes: "Streams Lead I voltage waveform in microvolts via HKElectrocardiogramQueryDescriptor."
            )
        )
        list.append(
            HealthTypeDescriptor(
                identifier: HKObjectType.audiogramSampleType().identifier,
                displayName: "Audiogram",
                group: .hearing,
                kind: .audiogram,
                canonicalUnit: "dBHL",
                backgroundCadence: .daily,
                supportsAnchoredQuery: true,
                availability: .available
            )
        )

        // 7. Mental Wellbeing (State of Mind & Scored Assessments)
        list.append(
            HealthTypeDescriptor(
                identifier: HKObjectType.stateOfMindType().identifier,
                displayName: "State of Mind",
                group: .mentalWellbeing,
                kind: .stateOfMind,
                canonicalUnit: nil,
                backgroundCadence: .immediate,
                supportsAnchoredQuery: true,
                availability: .available
            )
        )
        list.append(
            HealthTypeDescriptor(
                identifier: HKScoredAssessmentTypeIdentifier.GAD7.rawValue,
                displayName: "Anxiety Risk (GAD-7)",
                group: .mentalWellbeing,
                kind: .scoredAssessment,
                canonicalUnit: "count",
                backgroundCadence: .daily,
                supportsAnchoredQuery: true,
                availability: .available
            )
        )
        list.append(
            HealthTypeDescriptor(
                identifier: HKScoredAssessmentTypeIdentifier.PHQ9.rawValue,
                displayName: "Depression Risk (PHQ-9)",
                group: .mentalWellbeing,
                kind: .scoredAssessment,
                canonicalUnit: "count",
                backgroundCadence: .daily,
                supportsAnchoredQuery: true,
                availability: .available
            )
        )

        // 8. Vision Prescriptions (per-object authorization)
        list.append(
            HealthTypeDescriptor(
                identifier: HKObjectType.visionPrescriptionType().identifier,
                displayName: "Vision Prescriptions",
                group: .bodyMeasurements,
                kind: .visionPrescription,
                canonicalUnit: nil,
                backgroundCadence: .none,
                supportsAnchoredQuery: true,
                availability: .requiresPerObjectAuthorization,
                notes: "Requires interactive per-object authorization via requestPerObjectReadAuthorization."
            )
        )

        // 9. Medications (iOS 26+)
        list.append(
            HealthTypeDescriptor(
                identifier: HKObjectType.medicationDoseEventType().identifier,
                displayName: "Medication Dose Events",
                group: .medications,
                kind: .medicationDoseEvent,
                canonicalUnit: nil,
                backgroundCadence: .immediate,
                supportsAnchoredQuery: true,
                availability: .available
            )
        )
        list.append(
            HealthTypeDescriptor(
                identifier: HKObjectType.userAnnotatedMedicationType().identifier,
                displayName: "Tracked Medications",
                group: .medications,
                kind: .userAnnotatedMedication,
                canonicalUnit: nil,
                backgroundCadence: .none,
                supportsAnchoredQuery: false,
                availability: .requiresPerObjectAuthorization,
                notes:
                    "Requires per-object authorization; queried via HKUserAnnotatedMedicationQueryDescriptor with deterministic UUID."
            )
        )

        // 10. CDA Clinical Document (per-object authorization via HKDocumentQuery)
        list.append(
            HealthTypeDescriptor(
                identifier: HKDocumentTypeIdentifier.CDA.rawValue,
                displayName: "CDA Clinical Documents",
                group: .clinicalRecords,
                kind: .cdaDocument,
                canonicalUnit: nil,
                backgroundCadence: .none,
                supportsAnchoredQuery: false,
                availability: .requiresPerObjectAuthorization,
                notes: "Requires interactive HKDocumentQuery to authorize and read XML document content."
            )
        )

        // 11. Clinical Health Records (9 FHIR-backed types, gated by supportsHealthRecords & entitlement)
        let clinicalRecords: [(HKClinicalTypeIdentifier, String)] = [
            (.allergyRecord, "Allergies (Clinical)"),
            (.clinicalNoteRecord, "Clinical Notes"),
            (.conditionRecord, "Conditions (Clinical)"),
            (.coverageRecord, "Insurance Coverage"),
            (.immunizationRecord, "Immunizations (Clinical)"),
            (.labResultRecord, "Lab Results (Clinical)"),
            (.medicationRecord, "Medications (Clinical)"),
            (.procedureRecord, "Procedures (Clinical)"),
            (.vitalSignRecord, "Clinical Vitals"),
        ]
        for (id, name) in clinicalRecords {
            list.append(
                HealthTypeDescriptor(
                    identifier: id.rawValue,
                    displayName: name,
                    group: .clinicalRecords,
                    kind: .clinicalRecord,
                    canonicalUnit: nil,
                    backgroundCadence: .none,
                    supportsAnchoredQuery: true,
                    availability: .requiresClinicalRecords,
                    notes:
                        "Requires com.apple.developer.healthkit.access (health-records) entitlement and Health Records availability."
                )
            )
        }

        // 12. Daily Deduplicated Activity Statistics (10 synthetic cumulative readers)
        for qtyID in dailyStatisticsQuantityIdentifiers {
            let base = quantitySpecs.first { $0.id == qtyID }
            let unit = base?.unit ?? "count"
            let baseName = base?.name ?? qtyID.rawValue
            list.append(
                HealthTypeDescriptor(
                    identifier: HealthSyntheticTypeIdentifier.dailyStatistics(for: qtyID),
                    displayName: "\(baseName) (Daily Deduplicated)",
                    group: .derivedStatistics,
                    kind: .dailyActivityStatistics,
                    canonicalUnit: unit,
                    backgroundCadence: .none,
                    supportsAnchoredQuery: false,
                    availability: .available,
                    notes:
                        "Computes HealthKit deduplicated daily cumulative sums via HKStatisticsCollectionQueryDescriptor."
                )
            )
        }

        // 13. Explicitly Documented Unavailable / Deprecated SDK Types
        list.append(
            HealthTypeDescriptor(
                identifier: HealthSyntheticTypeIdentifier.verifiableClinicalRecord,
                displayName: "Verifiable Clinical Records (SMART Health Cards)",
                group: .clinicalRecords,
                kind: .verifiableClinicalRecord,
                canonicalUnit: nil,
                backgroundCadence: .none,
                supportsAnchoredQuery: false,
                availability: .unavailable(
                    reason:
                        "Requires restricted Apple entitlement com.apple.developer.healthkit.verifiable-health-records and one-time interactive consent per query."
                )
            )
        )
        list.append(
            HealthTypeDescriptor(
                identifier: "HKCategoryTypeIdentifierAudioExposureEvent",
                displayName: "Audio Exposure Event (Deprecated)",
                group: .hearing,
                kind: .category,
                canonicalUnit: nil,
                backgroundCadence: .none,
                supportsAnchoredQuery: false,
                availability: .unavailable(
                    reason:
                        "Deprecated in iOS 14; replaced by HKCategoryTypeIdentifierEnvironmentalAudioExposureEvent."
                )
            )
        )

        return list
    }
}
