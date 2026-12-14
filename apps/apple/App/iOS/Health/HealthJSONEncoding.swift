import Foundation
import HealthKit

// MARK: - Strict Sendable JSON Tree

/// Strict `Sendable` JSON value representation for building deterministic, compact `detail` strings
/// without touching non-Sendable `[String: Any]` across isolation boundaries.
nonisolated enum HealthJSONValue: Sendable, Hashable, Encodable {
    case string(String)
    case number(Double)
    case integer(Int)
    case bool(Bool)
    case array([HealthJSONValue])
    case object([String: HealthJSONValue])
    case null

    static func finiteNumber(_ value: Double) -> HealthJSONValue {
        value.isFinite ? .number(value) : .null
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value):
            try container.encode(value)
        case .number(let value):
            if value.isFinite {
                try container.encode(value)
            } else {
                try container.encodeNil()
            }
        case .integer(let value):
            try container.encode(value)
        case .bool(let value):
            try container.encode(value)
        case .array(let values):
            try container.encode(values)
        case .object(let dict):
            try container.encode(dict)
        case .null:
            try container.encodeNil()
        }
    }
}

nonisolated enum HealthDetailJSON {
    static func label(_ object: [String: HealthJSONValue]) -> String? {
        for key in [
            "displayName", "categoryLabel", "workoutActivityName", "classification",
            "logStatus", "prescriptionType", "bloodType", "biologicalSex", "fitzpatrickSkinType",
            "wheelchairUse", "severity", "kind",
        ] {
            if case .string(let value) = object[key] { return String(value.unicodeScalars.prefix(200)) }
        }
        return nil
    }

    static func encode(_ object: [String: HealthJSONValue]) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(HealthJSONValue.object(object)),
            let string = String(data: data, encoding: .utf8)
        else {
            return "{}"
        }
        return string
    }
}

// MARK: - Provenance, Device & Metadata Serialization

nonisolated enum HealthProvenanceEncoder {
    /// Primary source string placed on `HealthSyncSample.source`.
    static func sourceIdentifier(for object: HKObject) -> String {
        let bundleID = object.sourceRevision.source.bundleIdentifier
        if !bundleID.isEmpty { return bundleID }
        let name = object.sourceRevision.source.name
        return name.isEmpty ? "unknown" : name
    }

    /// Full provenance fields merged into every sample's `detail` JSON object.
    static func baseDetail(for sample: HKSample) -> [String: HealthJSONValue] {
        var detail: [String: HealthJSONValue] = [
            "sampleType": .string(sample.sampleType.identifier),
            "sourceRevision": encodeSourceRevision(sample.sourceRevision),
        ]
        if sample.hasUndeterminedDuration {
            detail["hasUndeterminedDuration"] = .bool(true)
        }
        if let device = sample.device {
            detail["device"] = encodeDevice(device)
        }
        if let metadata = sample.metadata, !metadata.isEmpty {
            if let timeZone = metadata[HKMetadataKeyTimeZone] as? String, !timeZone.isEmpty {
                detail["timeZone"] = .string(timeZone)
            }
            detail["metadata"] = encodeMetadata(metadata)
        }
        return detail
    }

    static func encodeSourceRevision(_ revision: HKSourceRevision) -> HealthJSONValue {
        var obj: [String: HealthJSONValue] = [
            "name": .string(revision.source.name),
            "bundleIdentifier": .string(revision.source.bundleIdentifier),
        ]
        if let version = revision.version {
            obj["version"] = .string(version)
        }
        if let productType = revision.productType {
            obj["productType"] = .string(productType)
        }
        let os = revision.operatingSystemVersion
        if os.majorVersion != 0 || os.minorVersion != 0 || os.patchVersion != 0 {
            obj["operatingSystemVersion"] = .string(
                "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)"
            )
        }
        return .object(obj)
    }

    static func encodeDevice(_ device: HKDevice) -> HealthJSONValue {
        var obj: [String: HealthJSONValue] = [:]
        if let name = device.name { obj["name"] = .string(name) }
        if let manufacturer = device.manufacturer { obj["manufacturer"] = .string(manufacturer) }
        if let model = device.model { obj["model"] = .string(model) }
        if let hardwareVersion = device.hardwareVersion {
            obj["hardwareVersion"] = .string(hardwareVersion)
        }
        if let firmwareVersion = device.firmwareVersion {
            obj["firmwareVersion"] = .string(firmwareVersion)
        }
        if let softwareVersion = device.softwareVersion {
            obj["softwareVersion"] = .string(softwareVersion)
        }
        if let localIdentifier = device.localIdentifier {
            obj["localIdentifier"] = .string(localIdentifier)
        }
        if let udiDeviceIdentifier = device.udiDeviceIdentifier {
            obj["udiDeviceIdentifier"] = .string(udiDeviceIdentifier)
        }
        return .object(obj)
    }

    static func encodeMetadata(_ metadata: [String: Any]) -> HealthJSONValue {
        var encoded: [String: HealthJSONValue] = [:]
        for (key, value) in metadata {
            encoded[key] = encodeMetadataValue(value)
        }
        return .object(encoded)
    }

    static func encodeMetadataValue(_ value: Any) -> HealthJSONValue {
        if let string = value as? String {
            return .string(string)
        }
        if let date = value as? Date {
            return .string(HealthISO8601.string(from: date))
        }
        if let quantity = value as? HKQuantity {
            return encodeQuantity(quantity)
        }
        if let number = value as? NSNumber {
            if CFGetTypeID(number) == CFBooleanGetTypeID() {
                return .bool(number.boolValue)
            }
            let doubleValue = number.doubleValue
            if doubleValue.isFinite, doubleValue == Double(number.intValue),
                abs(doubleValue) < 9_007_199_254_740_992
            {
                return .integer(number.intValue)
            }
            return .finiteNumber(doubleValue)
        }
        if let data = value as? Data {
            return .string(data.base64EncodedString())
        }
        if let array = value as? [Any] {
            return .array(array.map(encodeMetadataValue))
        }
        if let dict = value as? [String: Any] {
            return encodeMetadata(dict)
        }
        return .string(String(describing: value))
    }

    /// Probes a canonical list of `HKUnit`s safely via `is(compatibleWith:)` so arbitrary
    /// `HKQuantity` values (e.g. inside metadata or workout configurations) never trigger an
    /// Objective-C `NSException`.
    static func encodeQuantity(_ quantity: HKQuantity, preferredUnit: HKUnit? = nil) -> HealthJSONValue {
        if let preferredUnit, quantity.is(compatibleWith: preferredUnit) {
            let value = quantity.doubleValue(for: preferredUnit)
            if value.isFinite {
                return .object([
                    "value": .number(value),
                    "unit": .string(preferredUnit.unitString),
                ])
            }
        }
        for unit in probeUnits where quantity.is(compatibleWith: unit) {
            let value = quantity.doubleValue(for: unit)
            if value.isFinite {
                return .object([
                    "value": .number(value),
                    "unit": .string(unit.unitString),
                ])
            }
        }
        return .object(["description": .string(quantity.description)])
    }

    private static let probeUnits: [HKUnit] = [
        .gramUnit(with: .kilo),
        .meter(),
        .literUnit(with: .milli),
        .kilocalorie(),
        .second(),
        .degreeCelsius(),
        .percent(),
        .count(),
        .count().unitDivided(by: .minute()),
        .meter().unitDivided(by: .second()),
        .millimeterOfMercury(),
        .decibelAWeightedSoundPressureLevel(),
        .decibelHearingLevel(),
        .hertz(),
        .voltUnit(with: .micro),
        .watt(),
        .siemen(),
        .internationalUnit(),
        .diopter(),
        .prismDiopter(),
        .degreeAngle(),
        .lux(),
        .appleEffortScore(),
        HKUnit(from: "mg/dL"),
        HKUnit(from: "mL/(kg*min)"),
        HKUnit(from: "kcal/(kg*hr)"),
        HKUnit(from: "L/min"),
    ]
}

// MARK: - Category & Workout Enum Decoders

nonisolated enum HealthCategoryValueDecoder {
    static func label(for identifier: String, rawValue: Int) -> String {
        let typeID = HKCategoryTypeIdentifier(rawValue: identifier)
        switch typeID {
        case .sleepAnalysis:
            return sleepAnalysisLabel(rawValue)
        case .appleStandHour:
            return standHourLabel(rawValue)
        case .appetiteChanges:
            return appetiteChangesLabel(rawValue)
        case .appleWalkingSteadinessEvent:
            return walkingSteadinessEventLabel(rawValue)
        case .cervicalMucusQuality:
            return cervicalMucusLabel(rawValue)
        case .contraceptive:
            return contraceptiveLabel(rawValue)
        case .environmentalAudioExposureEvent:
            return rawValue == HKCategoryValueEnvironmentalAudioExposureEvent.momentaryLimit.rawValue
                ? "momentaryLimit" : "unknown(\(rawValue))"
        case .headphoneAudioExposureEvent:
            return rawValue == HKCategoryValueHeadphoneAudioExposureEvent.sevenDayLimit.rawValue
                ? "sevenDayLimit" : "unknown(\(rawValue))"
        case .lowCardioFitnessEvent:
            return rawValue == HKCategoryValueLowCardioFitnessEvent.lowFitness.rawValue
                ? "lowFitness" : "unknown(\(rawValue))"
        case .menopausalState:
            return menopausalStateLabel(rawValue)
        case .menstrualFlow, .bleedingDuringPregnancy, .bleedingAfterPregnancy, .bleedingAfterMenopause:
            return vaginalBleedingLabel(rawValue)
        case .ovulationTestResult:
            return ovulationTestLabel(rawValue)
        case .pregnancyTestResult:
            return pregnancyTestLabel(rawValue)
        case .progesteroneTestResult:
            return progesteroneTestLabel(rawValue)
        case .moodChanges, .sleepChanges:
            return presenceLabel(rawValue)
        default:
            if severityIdentifiers.contains(typeID) {
                return severityLabel(rawValue)
            }
            return rawValue == HKCategoryValue.notApplicable.rawValue ? "notApplicable" : "value(\(rawValue))"
        }
    }

    private static let severityIdentifiers: Set<HKCategoryTypeIdentifier> = [
        .abdominalCramps, .acne, .bladderIncontinence, .bloating, .breastPain,
        .chestTightnessOrPain, .chills, .constipation, .coughing, .diarrhea,
        .dizziness, .drySkin, .fainting, .fatigue, .fever, .generalizedBodyAche,
        .hairLoss, .headache, .heartburn, .hotFlashes, .lossOfSmell, .lossOfTaste,
        .lowerBackPain, .memoryLapse, .nausea, .nightSweats, .pelvicPain,
        .rapidPoundingOrFlutteringHeartbeat, .runnyNose, .shortnessOfBreath,
        .sinusCongestion, .skippedHeartbeat, .soreThroat, .vaginalDryness,
        .vomiting, .wheezing,
    ]

    private static func sleepAnalysisLabel(_ rawValue: Int) -> String {
        switch HKCategoryValueSleepAnalysis(rawValue: rawValue) {
        case .inBed: "inBed"
        case .asleepUnspecified: "asleepUnspecified"
        case .awake: "awake"
        case .asleepCore: "asleepCore"
        case .asleepDeep: "asleepDeep"
        case .asleepREM: "asleepREM"
        default: "unknown(\(rawValue))"
        }
    }

    private static func standHourLabel(_ rawValue: Int) -> String {
        switch HKCategoryValueAppleStandHour(rawValue: rawValue) {
        case .stood: "stood"
        case .idle: "idle"
        default: "unknown(\(rawValue))"
        }
    }

    private static func appetiteChangesLabel(_ rawValue: Int) -> String {
        switch HKCategoryValueAppetiteChanges(rawValue: rawValue) {
        case .unspecified: "unspecified"
        case .noChange: "noChange"
        case .decreased: "decreased"
        case .increased: "increased"
        default: "unknown(\(rawValue))"
        }
    }

    private static func walkingSteadinessEventLabel(_ rawValue: Int) -> String {
        switch HKCategoryValueAppleWalkingSteadinessEvent(rawValue: rawValue) {
        case .initialLow: "initialLow"
        case .initialVeryLow: "initialVeryLow"
        case .repeatLow: "repeatLow"
        case .repeatVeryLow: "repeatVeryLow"
        default: "unknown(\(rawValue))"
        }
    }

    private static func cervicalMucusLabel(_ rawValue: Int) -> String {
        switch HKCategoryValueCervicalMucusQuality(rawValue: rawValue) {
        case .dry: "dry"
        case .sticky: "sticky"
        case .creamy: "creamy"
        case .watery: "watery"
        case .eggWhite: "eggWhite"
        default: "unknown(\(rawValue))"
        }
    }

    private static func contraceptiveLabel(_ rawValue: Int) -> String {
        switch HKCategoryValueContraceptive(rawValue: rawValue) {
        case .unspecified: "unspecified"
        case .implant: "implant"
        case .injection: "injection"
        case .intrauterineDevice: "intrauterineDevice"
        case .intravaginalRing: "intravaginalRing"
        case .oral: "oral"
        case .patch: "patch"
        default: "unknown(\(rawValue))"
        }
    }

    private static func menopausalStateLabel(_ rawValue: Int) -> String {
        guard let value = HKCategoryValueMenopausalState(rawValue: rawValue) else {
            return "unknown(\(rawValue))"
        }
        switch value {
        case .menopause: return "menopause"
        case .perimenopause: return "perimenopause"
        case .none: return "none"
        @unknown default: return "unknown(\(rawValue))"
        }
    }

    private static func vaginalBleedingLabel(_ rawValue: Int) -> String {
        guard let value = HKCategoryValueVaginalBleeding(rawValue: rawValue) else {
            return "unknown(\(rawValue))"
        }
        switch value {
        case .unspecified: return "unspecified"
        case .light: return "light"
        case .medium: return "medium"
        case .heavy: return "heavy"
        case .none: return "none"
        @unknown default: return "unknown(\(rawValue))"
        }
    }

    private static func ovulationTestLabel(_ rawValue: Int) -> String {
        switch HKCategoryValueOvulationTestResult(rawValue: rawValue) {
        case .negative: "negative"
        case .luteinizingHormoneSurge: "luteinizingHormoneSurge"
        case .indeterminate: "indeterminate"
        case .estrogenSurge: "estrogenSurge"
        default: "unknown(\(rawValue))"
        }
    }

    private static func pregnancyTestLabel(_ rawValue: Int) -> String {
        switch HKCategoryValuePregnancyTestResult(rawValue: rawValue) {
        case .negative: "negative"
        case .positive: "positive"
        case .indeterminate: "indeterminate"
        default: "unknown(\(rawValue))"
        }
    }

    private static func progesteroneTestLabel(_ rawValue: Int) -> String {
        switch HKCategoryValueProgesteroneTestResult(rawValue: rawValue) {
        case .negative: "negative"
        case .positive: "positive"
        case .indeterminate: "indeterminate"
        default: "unknown(\(rawValue))"
        }
    }

    private static func presenceLabel(_ rawValue: Int) -> String {
        switch HKCategoryValuePresence(rawValue: rawValue) {
        case .present: "present"
        case .notPresent: "notPresent"
        default: "unknown(\(rawValue))"
        }
    }

    private static func severityLabel(_ rawValue: Int) -> String {
        switch HKCategoryValueSeverity(rawValue: rawValue) {
        case .unspecified: "unspecified"
        case .notPresent: "notPresent"
        case .mild: "mild"
        case .moderate: "moderate"
        case .severe: "severe"
        default: "unknown(\(rawValue))"
        }
    }
}

nonisolated enum HealthWorkoutActivityLabel {
    static func name(for type: HKWorkoutActivityType) -> String {
        switch type {
        case .americanFootball: return "americanFootball"
        case .archery: return "archery"
        case .australianFootball: return "australianFootball"
        case .badminton: return "badminton"
        case .barre: return "barre"
        case .baseball: return "baseball"
        case .basketball: return "basketball"
        case .bowling: return "bowling"
        case .boxing: return "boxing"
        case .cardioDance: return "cardioDance"
        case .climbing: return "climbing"
        case .cooldown: return "cooldown"
        case .coreTraining: return "coreTraining"
        case .cricket: return "cricket"
        case .crossCountrySkiing: return "crossCountrySkiing"
        case .crossTraining: return "crossTraining"
        case .curling: return "curling"
        case .cycling: return "cycling"
        case .discSports: return "discSports"
        case .downhillSkiing: return "downhillSkiing"
        case .elliptical: return "elliptical"
        case .equestrianSports: return "equestrianSports"
        case .fencing: return "fencing"
        case .fishing: return "fishing"
        case .fitnessGaming: return "fitnessGaming"
        case .flexibility: return "flexibility"
        case .functionalStrengthTraining: return "functionalStrengthTraining"
        case .golf: return "golf"
        case .gymnastics: return "gymnastics"
        case .handCycling: return "handCycling"
        case .handball: return "handball"
        case .highIntensityIntervalTraining: return "highIntensityIntervalTraining"
        case .hiking: return "hiking"
        case .hockey: return "hockey"
        case .hunting: return "hunting"
        case .jumpRope: return "jumpRope"
        case .kickboxing: return "kickboxing"
        case .lacrosse: return "lacrosse"
        case .martialArts: return "martialArts"
        case .mindAndBody: return "mindAndBody"
        case .mixedCardio: return "mixedCardio"
        case .paddleSports: return "paddleSports"
        case .pickleball: return "pickleball"
        case .pilates: return "pilates"
        case .play: return "play"
        case .preparationAndRecovery: return "preparationAndRecovery"
        case .racquetball: return "racquetball"
        case .rowing: return "rowing"
        case .rugby: return "rugby"
        case .running: return "running"
        case .sailing: return "sailing"
        case .skatingSports: return "skatingSports"
        case .snowSports: return "snowSports"
        case .snowboarding: return "snowboarding"
        case .soccer: return "soccer"
        case .socialDance: return "socialDance"
        case .softball: return "softball"
        case .squash: return "squash"
        case .stairClimbing: return "stairClimbing"
        case .stairs: return "stairs"
        case .stepTraining: return "stepTraining"
        case .surfingSports: return "surfingSports"
        case .swimBikeRun: return "swimBikeRun"
        case .swimming: return "swimming"
        case .tableTennis: return "tableTennis"
        case .taiChi: return "taiChi"
        case .tennis: return "tennis"
        case .trackAndField: return "trackAndField"
        case .traditionalStrengthTraining: return "traditionalStrengthTraining"
        case .transition: return "transition"
        case .underwaterDiving: return "underwaterDiving"
        case .volleyball: return "volleyball"
        case .walking: return "walking"
        case .waterFitness: return "waterFitness"
        case .waterPolo: return "waterPolo"
        case .waterSports: return "waterSports"
        case .wheelchairRunPace: return "wheelchairRunPace"
        case .wheelchairWalkPace: return "wheelchairWalkPace"
        case .wrestling: return "wrestling"
        case .yoga: return "yoga"
        case .other: return "other"
        default:
            switch type.rawValue {
            case 14: return "dance"
            case 15: return "danceInspiredTraining"
            case 30: return "mixedMetabolicCardioTraining"
            default: return "activity(\(type.rawValue))"
            }
        }
    }
}
