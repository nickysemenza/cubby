import CoreLocation
import CryptoKit
import Foundation
import HealthKit

// MARK: - Specialized HealthKit Readers & Serializers

nonisolated enum HealthSpecializedReaders {
    private static func finiteDouble(_ value: Double?) -> Double? {
        guard let value, value.isFinite else { return nil }
        return value
    }

    // MARK: - Generic HKSample Dispatch

    static func serializeSample(
        _ sample: HKSample,
        descriptor: HealthTypeDescriptor,
        healthStore: HKHealthStore,
        preferredUnitString: String?,
        expandQuantitySeries: Bool
    ) async throws -> HealthSyncSample {
        if let quantitySample = sample as? HKQuantitySample {
            return try await serializeQuantitySample(
                quantitySample,
                descriptor: descriptor,
                healthStore: healthStore,
                preferredUnitString: preferredUnitString,
                expandQuantitySeries: expandQuantitySeries
            )
        }
        if let categorySample = sample as? HKCategorySample {
            return serializeCategorySample(categorySample)
        }
        if let correlation = sample as? HKCorrelation {
            return serializeCorrelation(correlation)
        }
        if let workout = sample as? HKWorkout {
            return serializeWorkout(workout)
        }
        if let workoutRoute = sample as? HKWorkoutRoute {
            return try await serializeWorkoutRoute(workoutRoute, healthStore: healthStore)
        }
        if let heartbeatSeries = sample as? HKHeartbeatSeriesSample {
            return try await serializeHeartbeatSeries(heartbeatSeries, healthStore: healthStore)
        }
        if let ecg = sample as? HKElectrocardiogram {
            return try await serializeElectrocardiogram(ecg, healthStore: healthStore)
        }
        if let audiogram = sample as? HKAudiogramSample {
            return serializeAudiogram(audiogram)
        }
        if let stateOfMind = sample as? HKStateOfMind {
            return serializeStateOfMind(stateOfMind)
        }
        if let gad7 = sample as? HKGAD7Assessment {
            return serializeGAD7(gad7)
        }
        if let phq9 = sample as? HKPHQ9Assessment {
            return serializePHQ9(phq9)
        }
        if let vision = sample as? HKVisionPrescription {
            return serializeVisionPrescription(vision)
        }
        if let medicationDose = sample as? HKMedicationDoseEvent {
            return serializeMedicationDoseEvent(medicationDose)
        }
        if let cda = sample as? HKCDADocumentSample {
            return serializeCDADocument(cda)
        }
        if let clinical = sample as? HKClinicalRecord {
            return serializeClinicalRecord(clinical)
        }
        return serializeFallbackSample(sample)
    }

    // MARK: - Quantity Samples (+ Quantity Series)

    private static func serializeQuantitySample(
        _ sample: HKQuantitySample,
        descriptor: HealthTypeDescriptor,
        healthStore: HKHealthStore,
        preferredUnitString: String?,
        expandQuantitySeries: Bool
    ) async throws -> HealthSyncSample {
        let qtyID = HKQuantityTypeIdentifier(rawValue: sample.quantityType.identifier)
        let canonical = HealthKitCatalog.canonicalUnit(for: qtyID)
        let resolvedUnit: HKUnit
        let numericValue: Double?

        if sample.quantity.is(compatibleWith: canonical) {
            resolvedUnit = canonical
            numericValue = finiteDouble(sample.quantity.doubleValue(for: canonical))
        } else if let fallbackString = descriptor.canonicalUnit {
            let fallbackUnit = HKUnit(from: fallbackString)
            if sample.quantity.is(compatibleWith: fallbackUnit) {
                resolvedUnit = fallbackUnit
                numericValue = finiteDouble(sample.quantity.doubleValue(for: fallbackUnit))
            } else {
                resolvedUnit = canonical
                numericValue = nil
            }
        } else {
            resolvedUnit = canonical
            numericValue = nil
        }

        var detail = HealthProvenanceEncoder.baseDetail(for: sample)
        detail["aggregationStyle"] = .string(aggregationStyleLabel(sample.quantityType.aggregationStyle))
        detail["count"] = .integer(sample.count)
        if let preferredUnitString {
            detail["preferredUnit"] = .string(preferredUnitString)
        }

        if let discrete = sample as? HKDiscreteQuantitySample {
            var stats: [String: HealthJSONValue] = [:]
            if discrete.minimumQuantity.is(compatibleWith: resolvedUnit),
                let value = finiteDouble(discrete.minimumQuantity.doubleValue(for: resolvedUnit))
            {
                stats["min"] = .number(value)
            }
            if discrete.maximumQuantity.is(compatibleWith: resolvedUnit),
                let value = finiteDouble(discrete.maximumQuantity.doubleValue(for: resolvedUnit))
            {
                stats["max"] = .number(value)
            }
            if discrete.averageQuantity.is(compatibleWith: resolvedUnit),
                let value = finiteDouble(discrete.averageQuantity.doubleValue(for: resolvedUnit))
            {
                stats["average"] = .number(value)
            }
            if discrete.mostRecentQuantity.is(compatibleWith: resolvedUnit),
                let value = finiteDouble(discrete.mostRecentQuantity.doubleValue(for: resolvedUnit))
            {
                stats["mostRecent"] = .number(value)
            }
            let recentInterval = discrete.mostRecentQuantityDateInterval
            stats["mostRecentStart"] = .string(HealthISO8601.string(from: recentInterval.start))
            stats["mostRecentEnd"] = .string(HealthISO8601.string(from: recentInterval.end))
            detail["discreteStatistics"] = .object(stats)
        } else if let cumulative = sample as? HKCumulativeQuantitySample {
            if cumulative.sumQuantity.is(compatibleWith: resolvedUnit),
                let value = finiteDouble(cumulative.sumQuantity.doubleValue(for: resolvedUnit))
            {
                detail["cumulativeSum"] = .number(value)
            }
        }

        if expandQuantitySeries, sample.count > 1 {
            let predicate = HKQuery.predicateForObject(with: sample.uuid)
            let seriesDescriptor = HKQuantitySeriesSampleQueryDescriptor(
                predicate: .quantitySample(type: sample.quantityType, predicate: predicate),
                options: [.orderByQuantitySampleStartDate]
            )
            var seriesPoints: [HealthJSONValue] = []
            for try await datum in seriesDescriptor.results(for: healthStore) {
                try Task.checkCancellation()
                guard datum.quantity.is(compatibleWith: resolvedUnit),
                    let value = finiteDouble(datum.quantity.doubleValue(for: resolvedUnit))
                else { continue }
                seriesPoints.append(
                    .object([
                        "start": .string(HealthISO8601.string(from: datum.dateInterval.start)),
                        "end": .string(HealthISO8601.string(from: datum.dateInterval.end)),
                        "value": .number(value),
                    ])
                )
            }
            if !seriesPoints.isEmpty {
                detail["series"] = .array(seriesPoints)
            }
        }

        return HealthSyncSample(
            uuid: sample.uuid.uuidString,
            start: HealthISO8601.string(from: sample.startDate),
            end: HealthISO8601.string(from: sample.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: sample),
            unit: numericValue == nil ? nil : resolvedUnit.unitString,
            value: numericValue,
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - Category Samples

    private static func serializeCategorySample(_ sample: HKCategorySample) -> HealthSyncSample {
        var detail = HealthProvenanceEncoder.baseDetail(for: sample)
        let label = HealthCategoryValueDecoder.label(
            for: sample.categoryType.identifier,
            rawValue: sample.value
        )
        detail["categoryValue"] = .integer(sample.value)
        detail["categoryLabel"] = .string(label)

        return HealthSyncSample(
            uuid: sample.uuid.uuidString,
            start: HealthISO8601.string(from: sample.startDate),
            end: HealthISO8601.string(from: sample.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: sample),
            unit: nil,
            value: Double(sample.value),
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - Correlations (Blood Pressure, Food)

    private static func serializeCorrelation(_ correlation: HKCorrelation) -> HealthSyncSample {
        var detail = HealthProvenanceEncoder.baseDetail(for: correlation)
        var encodedObjects: [HealthJSONValue] = []
        var systolicMmHg: Double?
        var diastolicMmHg: Double?

        let sortedObjects = correlation.objects.sorted { lhs, rhs in
            if lhs.sampleType.identifier != rhs.sampleType.identifier {
                return lhs.sampleType.identifier < rhs.sampleType.identifier
            }
            return lhs.uuid.uuidString < rhs.uuid.uuidString
        }

        for object in sortedObjects {
            var item: [String: HealthJSONValue] = [
                "uuid": .string(object.uuid.uuidString),
                "type": .string(object.sampleType.identifier),
                "start": .string(HealthISO8601.string(from: object.startDate)),
                "end": .string(HealthISO8601.string(from: object.endDate)),
                "source": .string(HealthProvenanceEncoder.sourceIdentifier(for: object)),
            ]
            if let qty = object as? HKQuantitySample {
                let qtyID = HKQuantityTypeIdentifier(rawValue: qty.quantityType.identifier)
                let unit = HealthKitCatalog.canonicalUnit(for: qtyID)
                if qty.quantity.is(compatibleWith: unit),
                    let val = finiteDouble(qty.quantity.doubleValue(for: unit))
                {
                    item["value"] = .number(val)
                    item["unit"] = .string(unit.unitString)
                    if qtyID == .bloodPressureSystolic { systolicMmHg = val }
                    if qtyID == .bloodPressureDiastolic { diastolicMmHg = val }
                }
            } else if let cat = object as? HKCategorySample {
                item["categoryValue"] = .integer(cat.value)
                item["categoryLabel"] = .string(
                    HealthCategoryValueDecoder.label(
                        for: cat.categoryType.identifier,
                        rawValue: cat.value
                    )
                )
            }
            if let meta = object.metadata, !meta.isEmpty {
                item["metadata"] = HealthProvenanceEncoder.encodeMetadata(meta)
            }
            encodedObjects.append(.object(item))
        }

        detail["objects"] = .array(encodedObjects)
        if let systolicMmHg { detail["systolicMmHg"] = .number(systolicMmHg) }
        if let diastolicMmHg { detail["diastolicMmHg"] = .number(diastolicMmHg) }

        return HealthSyncSample(
            uuid: correlation.uuid.uuidString,
            start: HealthISO8601.string(from: correlation.startDate),
            end: HealthISO8601.string(from: correlation.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: correlation),
            unit: systolicMmHg != nil ? "mmHg" : nil,
            value: systolicMmHg,
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - Workouts

    private static func serializeWorkout(_ workout: HKWorkout) -> HealthSyncSample {
        var detail = HealthProvenanceEncoder.baseDetail(for: workout)
        detail["workoutActivityType"] = .integer(Int(workout.workoutActivityType.rawValue))
        detail["workoutActivityName"] = .string(
            HealthWorkoutActivityLabel.name(for: workout.workoutActivityType)
        )
        let duration = finiteDouble(workout.duration)
        if let duration {
            detail["durationSeconds"] = .number(duration)
        }

        if let events = workout.workoutEvents, !events.isEmpty {
            detail["workoutEvents"] = .array(events.map(encodeWorkoutEvent))
        }

        if !workout.allStatistics.isEmpty {
            detail["statistics"] = encodeWorkoutStatistics(workout.allStatistics)
        }

        if let zoneGroups = workout.zoneGroupsByType, !zoneGroups.isEmpty {
            detail["zoneGroups"] = encodeWorkoutZoneGroups(zoneGroups)
        }

        if !workout.workoutActivities.isEmpty {
            detail["workoutActivities"] = .array(workout.workoutActivities.map(encodeWorkoutActivity))
        }

        return HealthSyncSample(
            uuid: workout.uuid.uuidString,
            start: HealthISO8601.string(from: workout.startDate),
            end: HealthISO8601.string(from: workout.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: workout),
            unit: duration == nil ? nil : "s",
            value: duration,
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    private static func encodeWorkoutEvent(_ event: HKWorkoutEvent) -> HealthJSONValue {
        var obj: [String: HealthJSONValue] = [
            "type": .integer(event.type.rawValue),
            "typeName": .string(workoutEventLabel(event.type)),
            "start": .string(HealthISO8601.string(from: event.dateInterval.start)),
            "end": .string(HealthISO8601.string(from: event.dateInterval.end)),
        ]
        if let meta = event.metadata, !meta.isEmpty {
            obj["metadata"] = HealthProvenanceEncoder.encodeMetadata(meta)
        }
        return .object(obj)
    }

    private static func encodeWorkoutActivity(_ activity: HKWorkoutActivity) -> HealthJSONValue {
        var obj: [String: HealthJSONValue] = [
            "uuid": .string(activity.uuid.uuidString),
            "start": .string(HealthISO8601.string(from: activity.startDate)),
            "configuration": encodeWorkoutConfiguration(activity.workoutConfiguration),
        ]
        if let duration = finiteDouble(activity.duration) {
            obj["durationSeconds"] = .number(duration)
        }
        if let endDate = activity.endDate {
            obj["end"] = .string(HealthISO8601.string(from: endDate))
        }
        if let meta = activity.metadata, !meta.isEmpty {
            obj["metadata"] = HealthProvenanceEncoder.encodeMetadata(meta)
        }
        if !activity.workoutEvents.isEmpty {
            obj["workoutEvents"] = .array(activity.workoutEvents.map(encodeWorkoutEvent))
        }
        if !activity.allStatistics.isEmpty {
            obj["statistics"] = encodeWorkoutStatistics(activity.allStatistics)
        }
        if let zoneGroups = activity.zoneGroupsByType, !zoneGroups.isEmpty {
            obj["zoneGroups"] = encodeWorkoutZoneGroups(zoneGroups)
        }
        return .object(obj)
    }

    private static func encodeWorkoutConfiguration(_ config: HKWorkoutConfiguration) -> HealthJSONValue {
        var obj: [String: HealthJSONValue] = [
            "activityType": .integer(Int(config.activityType.rawValue)),
            "activityName": .string(HealthWorkoutActivityLabel.name(for: config.activityType)),
            "locationType": .string(workoutLocationLabel(config.locationType)),
            "swimmingLocationType": .string(swimmingLocationLabel(config.swimmingLocationType)),
        ]
        if let lapLength = config.lapLength {
            obj["lapLength"] = HealthProvenanceEncoder.encodeQuantity(lapLength, preferredUnit: .meter())
        }
        return .object(obj)
    }

    private static func encodeWorkoutStatistics(
        _ statsByType: [HKQuantityType: HKStatistics]
    ) -> HealthJSONValue {
        var dict: [String: HealthJSONValue] = [:]
        for (qtyType, stats) in statsByType {
            let qtyID = HKQuantityTypeIdentifier(rawValue: qtyType.identifier)
            let unit = HealthKitCatalog.canonicalUnit(for: qtyID)
            var entry: [String: HealthJSONValue] = [
                "unit": .string(unit.unitString),
                "start": .string(HealthISO8601.string(from: stats.startDate)),
                "end": .string(HealthISO8601.string(from: stats.endDate)),
            ]
            if let sum = stats.sumQuantity(), sum.is(compatibleWith: unit),
                let value = finiteDouble(sum.doubleValue(for: unit))
            {
                entry["sum"] = .number(value)
            }
            if let avg = stats.averageQuantity(), avg.is(compatibleWith: unit),
                let value = finiteDouble(avg.doubleValue(for: unit))
            {
                entry["average"] = .number(value)
            }
            if let minQ = stats.minimumQuantity(), minQ.is(compatibleWith: unit),
                let value = finiteDouble(minQ.doubleValue(for: unit))
            {
                entry["min"] = .number(value)
            }
            if let maxQ = stats.maximumQuantity(), maxQ.is(compatibleWith: unit),
                let value = finiteDouble(maxQ.doubleValue(for: unit))
            {
                entry["max"] = .number(value)
            }
            if let recent = stats.mostRecentQuantity(), recent.is(compatibleWith: unit),
                let value = finiteDouble(recent.doubleValue(for: unit))
            {
                entry["mostRecent"] = .number(value)
            }
            if let duration = stats.duration(), duration.is(compatibleWith: .second()),
                let value = finiteDouble(duration.doubleValue(for: .second()))
            {
                entry["durationSeconds"] = .number(value)
            }
            dict[qtyType.identifier] = .object(entry)
        }
        return .object(dict)
    }

    private static func encodeWorkoutZoneGroups(
        _ zoneGroups: [HKQuantityType: HKWorkoutZoneGroup]
    ) -> HealthJSONValue {
        var dict: [String: HealthJSONValue] = [:]
        for (qtyType, group) in zoneGroups {
            let qtyID = HKQuantityTypeIdentifier(rawValue: qtyType.identifier)
            let unit = HealthKitCatalog.canonicalUnit(for: qtyID)
            let sourceName: String =
                switch group.configuration.source {
                case .system: "system"
                case .user: "user"
                case .app: "app"
                @unknown default: "unknown"
                }
            let durations: [HealthJSONValue] = group.zoneDurations.map { item in
                var zoneObj: [String: HealthJSONValue] = [
                    "index": .integer(item.zone.index),
                    "durationSeconds": .finiteNumber(item.duration),
                ]
                if let minQ = item.zone.minimum {
                    zoneObj["minimum"] = HealthProvenanceEncoder.encodeQuantity(minQ, preferredUnit: unit)
                }
                if let maxQ = item.zone.maximum {
                    zoneObj["maximum"] = HealthProvenanceEncoder.encodeQuantity(maxQ, preferredUnit: unit)
                }
                return .object(zoneObj)
            }
            dict[qtyType.identifier] = .object([
                "source": .string(sourceName),
                "zones": .array(durations),
            ])
        }
        return .object(dict)
    }

    // MARK: - Workout Route (GPS Series)

    private static func serializeWorkoutRoute(
        _ route: HKWorkoutRoute,
        healthStore: HKHealthStore
    ) async throws -> HealthSyncSample {
        let queryDescriptor = HKWorkoutRouteQueryDescriptor(route)
        var points: [HealthJSONValue] = []
        var minLat = Double.infinity
        var maxLat = -Double.infinity
        var minLon = Double.infinity
        var maxLon = -Double.infinity

        for try await location in queryDescriptor.results(for: healthStore) {
            try Task.checkCancellation()
            let lat = location.coordinate.latitude
            let lon = location.coordinate.longitude
            if lat.isFinite && lon.isFinite {
                if lat < minLat { minLat = lat }
                if lat > maxLat { maxLat = lat }
                if lon < minLon { minLon = lon }
                if lon > maxLon { maxLon = lon }
            }

            var point: [String: HealthJSONValue] = [
                "t": .string(HealthISO8601.string(from: location.timestamp)),
                "lat": .finiteNumber(lat),
                "lon": .finiteNumber(lon),
                "alt": .finiteNumber(location.altitude),
                "hAcc": .finiteNumber(location.horizontalAccuracy),
                "vAcc": .finiteNumber(location.verticalAccuracy),
                "speed": .finiteNumber(location.speed),
                "speedAcc": .finiteNumber(location.speedAccuracy),
                "course": .finiteNumber(location.course),
                "courseAcc": .finiteNumber(location.courseAccuracy),
            ]
            if let floor = location.floor {
                point["floor"] = .integer(floor.level)
            }
            points.append(.object(point))
        }

        var detail = HealthProvenanceEncoder.baseDetail(for: route)
        detail["pointCount"] = .integer(points.count)
        if minLat.isFinite && maxLat.isFinite && minLon.isFinite && maxLon.isFinite {
            detail["boundingBox"] = .object([
                "minLat": .number(minLat),
                "maxLat": .number(maxLat),
                "minLon": .number(minLon),
                "maxLon": .number(maxLon),
            ])
        }
        detail["locations"] = .array(points)

        return HealthSyncSample(
            uuid: route.uuid.uuidString,
            start: HealthISO8601.string(from: route.startDate),
            end: HealthISO8601.string(from: route.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: route),
            unit: "count",
            value: Double(points.count),
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - Heartbeat Series

    private static func serializeHeartbeatSeries(
        _ sample: HKHeartbeatSeriesSample,
        healthStore: HKHealthStore
    ) async throws -> HealthSyncSample {
        let queryDescriptor = HKHeartbeatSeriesQueryDescriptor(sample)
        var beats: [HealthJSONValue] = []
        for try await beat in queryDescriptor.results(for: healthStore) {
            try Task.checkCancellation()
            guard beat.timeIntervalSinceStart.isFinite else { continue }
            beats.append(
                .object([
                    "t": .number(beat.timeIntervalSinceStart),
                    "gap": .bool(beat.precededByGap),
                ])
            )
        }

        var detail = HealthProvenanceEncoder.baseDetail(for: sample)
        detail["beatCount"] = .integer(beats.count)
        detail["beats"] = .array(beats)

        return HealthSyncSample(
            uuid: sample.uuid.uuidString,
            start: HealthISO8601.string(from: sample.startDate),
            end: HealthISO8601.string(from: sample.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: sample),
            unit: "count",
            value: Double(beats.count),
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - Electrocardiogram (ECG)

    private static func serializeElectrocardiogram(
        _ ecg: HKElectrocardiogram,
        healthStore: HKHealthStore
    ) async throws -> HealthSyncSample {
        let bpmUnit = HKUnit.count().unitDivided(by: .minute())
        let microvoltUnit = HKUnit.voltUnit(with: .micro)

        var voltages: [HealthJSONValue] = []
        let queryDescriptor = HKElectrocardiogramQueryDescriptor(ecg)
        for try await measurement in queryDescriptor.results(for: healthStore) {
            try Task.checkCancellation()
            if measurement.timeSinceSampleStart.isFinite,
                let qty = measurement.quantity(for: .appleWatchSimilarToLeadI),
                qty.is(compatibleWith: microvoltUnit),
                let microvolts = finiteDouble(qty.doubleValue(for: microvoltUnit))
            {
                voltages.append(
                    .object([
                        "t": .number(measurement.timeSinceSampleStart),
                        "uV": .number(microvolts),
                    ])
                )
            }
        }

        var detail = HealthProvenanceEncoder.baseDetail(for: ecg)
        detail["classification"] = .string(ecgClassificationLabel(ecg.classification))
        detail["classificationRaw"] = .integer(ecg.classification.rawValue)
        detail["symptomsStatus"] = .string(ecgSymptomsStatusLabel(ecg.symptomsStatus))
        detail["numberOfVoltageMeasurements"] = .integer(ecg.numberOfVoltageMeasurements)
        if let freq = ecg.samplingFrequency, freq.is(compatibleWith: .hertz()),
            let hz = finiteDouble(freq.doubleValue(for: .hertz()))
        {
            detail["samplingFrequencyHz"] = .number(hz)
        }
        var avgHR: Double?
        if let hr = ecg.averageHeartRate, hr.is(compatibleWith: bpmUnit),
            let value = finiteDouble(hr.doubleValue(for: bpmUnit))
        {
            avgHR = value
            detail["averageHeartRateBPM"] = .number(value)
        }
        detail["lead"] = .string("appleWatchSimilarToLeadI")
        detail["voltageMeasurements"] = .array(voltages)

        return HealthSyncSample(
            uuid: ecg.uuid.uuidString,
            start: HealthISO8601.string(from: ecg.startDate),
            end: HealthISO8601.string(from: ecg.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: ecg),
            unit: avgHR == nil ? nil : bpmUnit.unitString,
            value: avgHR,
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - Audiogram

    private static func serializeAudiogram(_ audiogram: HKAudiogramSample) -> HealthSyncSample {
        let hzUnit = HKUnit.hertz()
        let dbhlUnit = HKUnit.decibelHearingLevel()
        var points: [HealthJSONValue] = []

        for point in audiogram.sensitivityPoints {
            var item: [String: HealthJSONValue] = [:]
            if point.frequency.is(compatibleWith: hzUnit),
                let hz = finiteDouble(point.frequency.doubleValue(for: hzUnit))
            {
                item["frequencyHz"] = .number(hz)
            }
            let tests: [HealthJSONValue] = point.tests.map { test in
                var testObj: [String: HealthJSONValue] = [
                    "side": .string(test.side == .left ? "left" : "right"),
                    "conductionType": .string(test.type == .air ? "air" : "unknown(\(test.type.rawValue))"),
                    "masked": .bool(test.masked),
                ]
                if test.sensitivity.is(compatibleWith: dbhlUnit),
                    let dbhl = finiteDouble(test.sensitivity.doubleValue(for: dbhlUnit))
                {
                    testObj["sensitivityDBHL"] = .number(dbhl)
                }
                if let range = test.clampingRange {
                    var clamp: [String: HealthJSONValue] = [:]
                    if let lower = range.lowerBound, lower.is(compatibleWith: dbhlUnit),
                        let dbhl = finiteDouble(lower.doubleValue(for: dbhlUnit))
                    {
                        clamp["lowerBoundDBHL"] = .number(dbhl)
                    }
                    if let upper = range.upperBound, upper.is(compatibleWith: dbhlUnit),
                        let dbhl = finiteDouble(upper.doubleValue(for: dbhlUnit))
                    {
                        clamp["upperBoundDBHL"] = .number(dbhl)
                    }
                    testObj["clampingRange"] = .object(clamp)
                }
                return .object(testObj)
            }
            item["tests"] = .array(tests)
            points.append(.object(item))
        }

        var detail = HealthProvenanceEncoder.baseDetail(for: audiogram)
        detail["sensitivityPoints"] = .array(points)

        return HealthSyncSample(
            uuid: audiogram.uuid.uuidString,
            start: HealthISO8601.string(from: audiogram.startDate),
            end: HealthISO8601.string(from: audiogram.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: audiogram),
            unit: nil,
            value: Double(points.count),
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - State of Mind (iOS 18+)

    private static func serializeStateOfMind(_ sample: HKStateOfMind) -> HealthSyncSample {
        var detail = HealthProvenanceEncoder.baseDetail(for: sample)
        let valence = finiteDouble(sample.valence)
        detail["kind"] = .string(sample.kind == .dailyMood ? "dailyMood" : "momentaryEmotion")
        if let valence {
            detail["valence"] = .number(valence)
        }
        detail["valenceClassification"] = .string(
            stateOfMindValenceLabel(sample.valenceClassification)
        )
        detail["labels"] = .array(sample.labels.map { .string(stateOfMindLabelName($0)) })
        detail["labelRawValues"] = .array(sample.labels.map { .integer($0.rawValue) })
        detail["associations"] = .array(sample.associations.map { .string(stateOfMindAssociationName($0)) })
        detail["associationRawValues"] = .array(sample.associations.map { .integer($0.rawValue) })

        return HealthSyncSample(
            uuid: sample.uuid.uuidString,
            start: HealthISO8601.string(from: sample.startDate),
            end: HealthISO8601.string(from: sample.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: sample),
            unit: nil,
            value: valence,
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - Scored Assessments (GAD-7 & PHQ-9, iOS 18+)

    private static func serializeGAD7(_ sample: HKGAD7Assessment) -> HealthSyncSample {
        var detail = HealthProvenanceEncoder.baseDetail(for: sample)
        detail["assessment"] = .string("GAD7")
        detail["score"] = .integer(sample.score)
        detail["risk"] = .string(gad7RiskLabel(sample.risk))
        detail["riskRaw"] = .integer(sample.risk.rawValue)
        detail["answers"] = .array(sample.answers.map { .integer($0.rawValue) })

        return HealthSyncSample(
            uuid: sample.uuid.uuidString,
            start: HealthISO8601.string(from: sample.startDate),
            end: HealthISO8601.string(from: sample.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: sample),
            unit: "count",
            value: Double(sample.score),
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    private static func serializePHQ9(_ sample: HKPHQ9Assessment) -> HealthSyncSample {
        var detail = HealthProvenanceEncoder.baseDetail(for: sample)
        detail["assessment"] = .string("PHQ9")
        detail["score"] = .integer(sample.score)
        detail["risk"] = .string(phq9RiskLabel(sample.risk))
        detail["riskRaw"] = .integer(sample.risk.rawValue)
        detail["answers"] = .array(sample.answers.map { .integer($0.rawValue) })

        return HealthSyncSample(
            uuid: sample.uuid.uuidString,
            start: HealthISO8601.string(from: sample.startDate),
            end: HealthISO8601.string(from: sample.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: sample),
            unit: "count",
            value: Double(sample.score),
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - Vision Prescriptions (iOS 16+)

    private static func serializeVisionPrescription(_ prescription: HKVisionPrescription) -> HealthSyncSample
    {
        var detail = HealthProvenanceEncoder.baseDetail(for: prescription)
        detail["prescriptionType"] = .string(
            prescription.prescriptionType == .glasses ? "glasses" : "contacts"
        )
        detail["dateIssued"] = .string(HealthISO8601.string(from: prescription.dateIssued))
        if let expiration = prescription.expirationDate {
            detail["expirationDate"] = .string(HealthISO8601.string(from: expiration))
        }

        if let glasses = prescription as? HKGlassesPrescription {
            if let right = glasses.rightEye { detail["rightEye"] = encodeGlassesLens(right) }
            if let left = glasses.leftEye { detail["leftEye"] = encodeGlassesLens(left) }
        } else if let contacts = prescription as? HKContactsPrescription {
            detail["brand"] = .string(contacts.brand)
            if let right = contacts.rightEye { detail["rightEye"] = encodeContactsLens(right) }
            if let left = contacts.leftEye { detail["leftEye"] = encodeContactsLens(left) }
        }

        return HealthSyncSample(
            uuid: prescription.uuid.uuidString,
            start: HealthISO8601.string(from: prescription.startDate),
            end: HealthISO8601.string(from: prescription.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: prescription),
            unit: nil,
            value: nil,
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    private static func encodeBaseLens(_ lens: HKLensSpecification) -> [String: HealthJSONValue] {
        var obj: [String: HealthJSONValue] = [
            "sphere": HealthProvenanceEncoder.encodeQuantity(lens.sphere, preferredUnit: .diopter())
        ]
        if let cylinder = lens.cylinder {
            obj["cylinder"] = HealthProvenanceEncoder.encodeQuantity(cylinder, preferredUnit: .diopter())
        }
        if let axis = lens.axis {
            obj["axis"] = HealthProvenanceEncoder.encodeQuantity(axis, preferredUnit: .degreeAngle())
        }
        if let addPower = lens.addPower {
            obj["addPower"] = HealthProvenanceEncoder.encodeQuantity(addPower, preferredUnit: .diopter())
        }
        return obj
    }

    private static func encodeGlassesLens(_ lens: HKGlassesLensSpecification) -> HealthJSONValue {
        let mmUnit = HKUnit.meterUnit(with: .milli)
        var obj = encodeBaseLens(lens)
        if let vertex = lens.vertexDistance {
            obj["vertexDistance"] = HealthProvenanceEncoder.encodeQuantity(vertex, preferredUnit: mmUnit)
        }
        if let farPD = lens.farPupillaryDistance {
            obj["farPupillaryDistance"] = HealthProvenanceEncoder.encodeQuantity(farPD, preferredUnit: mmUnit)
        }
        if let nearPD = lens.nearPupillaryDistance {
            obj["nearPupillaryDistance"] = HealthProvenanceEncoder.encodeQuantity(
                nearPD, preferredUnit: mmUnit)
        }
        if let prism = lens.prism {
            obj["prism"] = .object([
                "eye": .string(prism.eye == .left ? "left" : "right"),
                "amount": HealthProvenanceEncoder.encodeQuantity(
                    prism.amount, preferredUnit: .prismDiopter()),
                "angle": HealthProvenanceEncoder.encodeQuantity(prism.angle, preferredUnit: .degreeAngle()),
                "verticalAmount": HealthProvenanceEncoder.encodeQuantity(
                    prism.verticalAmount, preferredUnit: .prismDiopter()),
                "verticalBase": .string(prismBaseLabel(prism.verticalBase)),
                "horizontalAmount": HealthProvenanceEncoder.encodeQuantity(
                    prism.horizontalAmount, preferredUnit: .prismDiopter()),
                "horizontalBase": .string(prismBaseLabel(prism.horizontalBase)),
            ])
        }
        return .object(obj)
    }

    private static func encodeContactsLens(_ lens: HKContactsLensSpecification) -> HealthJSONValue {
        let mmUnit = HKUnit.meterUnit(with: .milli)
        var obj = encodeBaseLens(lens)
        if let baseCurve = lens.baseCurve {
            obj["baseCurve"] = HealthProvenanceEncoder.encodeQuantity(baseCurve, preferredUnit: mmUnit)
        }
        if let diameter = lens.diameter {
            obj["diameter"] = HealthProvenanceEncoder.encodeQuantity(diameter, preferredUnit: mmUnit)
        }
        return .object(obj)
    }

    // MARK: - Medication Dose Events (iOS 26+)

    private static func serializeMedicationDoseEvent(_ event: HKMedicationDoseEvent) -> HealthSyncSample {
        var detail = HealthProvenanceEncoder.baseDetail(for: event)
        detail["scheduleType"] = .string(
            event.scheduleType == .schedule ? "schedule" : "asNeeded"
        )
        detail["logStatus"] = .string(medicationLogStatusLabel(event.logStatus))
        detail["logStatusRaw"] = .integer(event.logStatus.rawValue)
        detail["medicationConceptDomain"] = .string(event.medicationConceptIdentifier.domain.rawValue)
        detail["medicationConceptKey"] = .string(stableConceptKey(event.medicationConceptIdentifier))
        detail["unit"] = .string(event.unit.unitString)
        if let scheduledDate = event.scheduledDate {
            detail["scheduledDate"] = .string(HealthISO8601.string(from: scheduledDate))
        }
        if let scheduledDose = finiteDouble(event.scheduledDoseQuantity) {
            detail["scheduledDoseQuantity"] = .number(scheduledDose)
        }
        let dose = finiteDouble(event.doseQuantity)
        if let dose {
            detail["doseQuantity"] = .number(dose)
        }

        return HealthSyncSample(
            uuid: event.uuid.uuidString,
            start: HealthISO8601.string(from: event.startDate),
            end: HealthISO8601.string(from: event.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: event),
            unit: dose == nil ? nil : event.unit.unitString,
            value: dose,
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - CDA Documents

    private static func serializeCDADocument(_ sample: HKCDADocumentSample) -> HealthSyncSample {
        var detail = HealthProvenanceEncoder.baseDetail(for: sample)
        if let doc = sample.document {
            var docObj: [String: HealthJSONValue] = [
                "title": .string(doc.title),
                "patientName": .string(doc.patientName),
                "authorName": .string(doc.authorName),
                "custodianName": .string(doc.custodianName),
            ]
            if let data = doc.documentData {
                docObj["byteCount"] = .integer(data.count)
                if let xml = String(data: data, encoding: .utf8) {
                    docObj["xml"] = .string(xml)
                } else {
                    docObj["xmlBase64"] = .string(data.base64EncodedString())
                }
            }
            detail["document"] = .object(docObj)
        }

        return HealthSyncSample(
            uuid: sample.uuid.uuidString,
            start: HealthISO8601.string(from: sample.startDate),
            end: HealthISO8601.string(from: sample.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: sample),
            unit: nil,
            value: nil,
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - Clinical Records (FHIR)

    private static func serializeClinicalRecord(_ record: HKClinicalRecord) -> HealthSyncSample {
        var detail = HealthProvenanceEncoder.baseDetail(for: record)
        detail["clinicalType"] = .string(record.clinicalType.identifier)
        detail["displayName"] = .string(record.displayName)

        let sourceID = HealthProvenanceEncoder.sourceIdentifier(for: record)
        if let fhir = record.fhirResource {
            var fhirObj: [String: HealthJSONValue] = [
                "resourceType": .string(fhir.resourceType.rawValue),
                "identifier": .string(fhir.identifier),
                "fhirVersion": .string(fhir.fhirVersion.stringRepresentation),
                "fhirRelease": .string(fhir.fhirVersion.fhirRelease.rawValue),
                "byteCount": .integer(fhir.data.count),
            ]
            if let sourceURL = fhir.sourceURL {
                fhirObj["sourceURL"] = .string(sourceURL.absoluteString)
            }
            if let jsonString = String(data: fhir.data, encoding: .utf8) {
                fhirObj["json"] = .string(jsonString)
            } else {
                fhirObj["dataBase64"] = .string(fhir.data.base64EncodedString())
            }
            detail["fhirResource"] = .object(fhirObj)
            // Apple documents that HKClinicalRecord.uuid is not stable across Health Records refreshes;
            // provide the documented composite identity so the server can reconcile records cleanly.
            detail["stableClinicalIdentity"] = .string(
                HealthDeterministicUUID.make(
                    namespace: "clinicalRecord",
                    key: "\(sourceID)|\(fhir.resourceType.rawValue)|\(fhir.identifier)"
                )
            )
        }

        return HealthSyncSample(
            uuid: record.uuid.uuidString,
            start: HealthISO8601.string(from: record.startDate),
            end: HealthISO8601.string(from: record.endDate),
            source: sourceID,
            unit: nil,
            value: nil,
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    private static func serializeFallbackSample(_ sample: HKSample) -> HealthSyncSample {
        let detail = HealthProvenanceEncoder.baseDetail(for: sample)
        return HealthSyncSample(
            uuid: sample.uuid.uuidString,
            start: HealthISO8601.string(from: sample.startDate),
            end: HealthISO8601.string(from: sample.endDate),
            source: HealthProvenanceEncoder.sourceIdentifier(for: sample),
            unit: nil,
            value: nil,
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - Non-Sample Reader: Characteristics (6 types)

    /// Reads a single `HKCharacteristicTypeIdentifier` snapshot. Returns `nil` if not set.
    static func readCharacteristic(
        identifier: String,
        healthStore: HKHealthStore,
        now: Date = Date()
    ) throws -> HealthSyncSample? {
        let charID = HKCharacteristicTypeIdentifier(rawValue: identifier)
        let isoNow = HealthISO8601.string(from: now)
        let uuid = HealthDeterministicUUID.make(namespace: "characteristic", key: identifier)
        var detail: [String: HealthJSONValue] = [
            "characteristicType": .string(identifier),
            "snapshotKind": .string("characteristic"),
        ]
        var numericValue: Double?

        switch charID {
        case .dateOfBirth:
            let components = try healthStore.dateOfBirthComponents()
            guard let dateString = HealthISO8601.calendarDateString(from: components) else {
                return nil
            }
            detail["dateOfBirth"] = .string(dateString)
            if let year = components.year { detail["year"] = .integer(year) }
            if let month = components.month { detail["month"] = .integer(month) }
            if let day = components.day { detail["day"] = .integer(day) }

        case .biologicalSex:
            let sex = try healthStore.biologicalSex().biologicalSex
            guard sex != .notSet else { return nil }
            numericValue = Double(sex.rawValue)
            detail["biologicalSex"] = .string(biologicalSexLabel(sex))
            detail["rawValue"] = .integer(sex.rawValue)

        case .bloodType:
            let blood = try healthStore.bloodType().bloodType
            guard blood != .notSet else { return nil }
            numericValue = Double(blood.rawValue)
            detail["bloodType"] = .string(bloodTypeLabel(blood))
            detail["rawValue"] = .integer(blood.rawValue)

        case .fitzpatrickSkinType:
            let skin = try healthStore.fitzpatrickSkinType().skinType
            guard skin != .notSet else { return nil }
            numericValue = Double(skin.rawValue)
            detail["fitzpatrickSkinType"] = .string(fitzpatrickLabel(skin))
            detail["rawValue"] = .integer(skin.rawValue)

        case .wheelchairUse:
            let wheelchair = try healthStore.wheelchairUse().wheelchairUse
            guard wheelchair != .notSet else { return nil }
            numericValue = Double(wheelchair.rawValue)
            detail["wheelchairUse"] = .string(wheelchair == .yes ? "yes" : "no")
            detail["rawValue"] = .integer(wheelchair.rawValue)

        case .activityMoveMode:
            let mode = try healthStore.activityMoveMode().activityMoveMode
            numericValue = Double(mode.rawValue)
            detail["activityMoveMode"] = .string(
                mode == .appleMoveTime ? "appleMoveTime" : "activeEnergy"
            )
            detail["rawValue"] = .integer(mode.rawValue)

        default:
            return nil
        }

        return HealthSyncSample(
            uuid: uuid,
            start: isoNow,
            end: isoNow,
            source: "com.apple.health",
            unit: nil,
            value: numericValue,
            detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
        )
    }

    // MARK: - Non-Sample Reader: Activity Summaries

    static func readActivitySummaries(
        healthStore: HKHealthStore,
        earliestDate: Date?,
        timeZone: TimeZone,
        now: Date = Date()
    ) async throws -> [HealthSyncSample] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone

        let predicate: NSPredicate?
        if let earliestDate {
            let clampedStart = min(earliestDate, now)
            var startComp = calendar.dateComponents([.era, .year, .month, .day], from: clampedStart)
            startComp.calendar = calendar
            var endComp = calendar.dateComponents([.era, .year, .month, .day], from: now)
            endComp.calendar = calendar
            predicate = HKQuery.predicate(forActivitySummariesBetweenStart: startComp, end: endComp)
        } else {
            predicate = nil
        }

        let queryDescriptor = HKActivitySummaryQueryDescriptor(predicate: predicate)
        let summaries = try await queryDescriptor.result(for: healthStore)
        let kcalUnit = HKUnit.kilocalorie()
        let minUnit = HKUnit.minute()
        let countUnit = HKUnit.count()

        var encoded: [HealthSyncSample] = []
        encoded.reserveCapacity(summaries.count)

        for summary in summaries {
            let comp = summary.dateComponents(for: calendar)
            guard let dayKey = HealthISO8601.calendarDateString(from: comp),
                let dayStart = calendar.date(from: comp),
                let dayEnd = calendar.date(byAdding: .day, value: 1, to: dayStart)
            else {
                continue
            }

            let activeEnergy =
                summary.activeEnergyBurned.is(compatibleWith: kcalUnit)
                ? (finiteDouble(summary.activeEnergyBurned.doubleValue(for: kcalUnit)) ?? 0) : 0
            let activeEnergyGoal =
                summary.activeEnergyBurnedGoal.is(compatibleWith: kcalUnit)
                ? (finiteDouble(summary.activeEnergyBurnedGoal.doubleValue(for: kcalUnit)) ?? 0) : 0
            let moveTime =
                summary.appleMoveTime.is(compatibleWith: minUnit)
                ? (finiteDouble(summary.appleMoveTime.doubleValue(for: minUnit)) ?? 0) : 0
            let moveTimeGoal =
                summary.appleMoveTimeGoal.is(compatibleWith: minUnit)
                ? (finiteDouble(summary.appleMoveTimeGoal.doubleValue(for: minUnit)) ?? 0) : 0
            let exerciseTime =
                summary.appleExerciseTime.is(compatibleWith: minUnit)
                ? (finiteDouble(summary.appleExerciseTime.doubleValue(for: minUnit)) ?? 0) : 0
            let exerciseGoal: Double? =
                summary.exerciseTimeGoal.flatMap {
                    $0.is(compatibleWith: minUnit) ? finiteDouble($0.doubleValue(for: minUnit)) : nil
                }
            let standHours =
                summary.appleStandHours.is(compatibleWith: countUnit)
                ? (finiteDouble(summary.appleStandHours.doubleValue(for: countUnit)) ?? 0) : 0
            let standGoal: Double? =
                summary.standHoursGoal.flatMap {
                    $0.is(compatibleWith: countUnit) ? finiteDouble($0.doubleValue(for: countUnit)) : nil
                }

            var detail: [String: HealthJSONValue] = [
                "snapshotKind": .string("activitySummary"),
                "date": .string(dayKey),
                "timeZone": .string(timeZone.identifier),
                "activityMoveMode": .string(
                    summary.activityMoveMode == .appleMoveTime ? "appleMoveTime" : "activeEnergy"
                ),
                "isPaused": .bool(summary.isPaused),
                "activeEnergyBurnedKcal": .number(activeEnergy),
                "activeEnergyBurnedGoalKcal": .number(activeEnergyGoal),
                "appleMoveTimeMin": .number(moveTime),
                "appleMoveTimeGoalMin": .number(moveTimeGoal),
                "appleExerciseTimeMin": .number(exerciseTime),
                "appleStandHours": .number(standHours),
            ]
            if let exerciseGoal { detail["exerciseTimeGoalMin"] = .number(exerciseGoal) }
            if let standGoal { detail["standHoursGoal"] = .number(standGoal) }

            let uuid = HealthDeterministicUUID.make(namespace: "activitySummary", key: dayKey)
            encoded.append(
                HealthSyncSample(
                    uuid: uuid,
                    start: HealthISO8601.string(from: dayStart),
                    end: HealthISO8601.string(from: dayEnd),
                    source: "com.apple.health",
                    unit: "kcal",
                    value: activeEnergy,
                    detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
                )
            )
        }

        // Most recent days first so recent-first uploads prioritize current rings.
        encoded.sort { $0.start > $1.start }
        return encoded
    }

    // MARK: - Non-Sample Reader: User Annotated Medications (iOS 26+)

    static func readUserAnnotatedMedications(
        healthStore: HKHealthStore,
        now: Date = Date()
    ) async throws -> [HealthSyncSample] {
        let descriptor = HKUserAnnotatedMedicationQueryDescriptor()
        let medications = try await descriptor.result(for: healthStore)
        let isoNow = HealthISO8601.string(from: now)

        return medications.map { item in
            let conceptKey = stableConceptKey(item.medication.identifier)
            let uuid = HealthDeterministicUUID.make(
                namespace: "userAnnotatedMedication",
                key: conceptKey
            )
            let codings: [HealthJSONValue] = item.medication.relatedCodings
                .sorted {
                    if $0.system != $1.system { return $0.system < $1.system }
                    if $0.code != $1.code { return $0.code < $1.code }
                    return ($0.version ?? "") < ($1.version ?? "")
                }
                .map { coding in
                    var obj: [String: HealthJSONValue] = [
                        "system": .string(coding.system),
                        "code": .string(coding.code),
                    ]
                    if let version = coding.version {
                        obj["version"] = .string(version)
                    }
                    return .object(obj)
                }

            var detail: [String: HealthJSONValue] = [
                "snapshotKind": .string("userAnnotatedMedication"),
                "conceptKey": .string(conceptKey),
                "conceptDomain": .string(item.medication.identifier.domain.rawValue),
                "displayText": .string(item.medication.displayText),
                "generalForm": .string(item.medication.generalForm.rawValue),
                "isArchived": .bool(item.isArchived),
                "hasSchedule": .bool(item.hasSchedule),
                "relatedCodings": .array(codings),
            ]
            if let nickname = item.nickname {
                detail["nickname"] = .string(nickname)
            }

            return HealthSyncSample(
                uuid: uuid,
                start: isoNow,
                end: isoNow,
                source: "com.apple.health",
                unit: nil,
                value: nil,
                detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
            )
        }
    }

    // MARK: - Specialized Reader: CDA Documents (HKDocumentQuery)

    static func readCDADocuments(
        healthStore: HKHealthStore,
        earliestDate: Date?,
        limit: Int = 20
    ) async throws -> [HealthSyncSample] {
        let docType = HKDocumentType(.CDA)
        let boundedLimit = max(1, limit)
        let predicate = earliestDate.map {
            HKQuery.predicateForSamples(withStart: $0, end: nil, options: [])
        }

        final class QueryBox: @unchecked Sendable {
            private let lock = NSLock()
            var collected: [HKCDADocumentSample] = []
            var finished = false
            var query: HKDocumentQuery?
            var continuation: CheckedContinuation<[HKCDADocumentSample], any Error>?

            func append(_ samples: [HKCDADocumentSample], limit: Int) {
                lock.lock()
                if collected.count < limit {
                    let remaining = limit - collected.count
                    collected.append(contentsOf: samples.prefix(remaining))
                }
                lock.unlock()
            }

            func bind(
                query: HKDocumentQuery,
                continuation: CheckedContinuation<[HKCDADocumentSample], any Error>
            ) -> Bool {
                lock.lock()
                defer { lock.unlock() }
                if finished {
                    return false
                }
                self.query = query
                self.continuation = continuation
                return true
            }

            func finish() -> (CheckedContinuation<[HKCDADocumentSample], any Error>?, HKDocumentQuery?) {
                lock.lock()
                defer { lock.unlock() }
                guard !finished else { return (nil, nil) }
                finished = true
                let cont = continuation
                let activeQuery = query
                continuation = nil
                query = nil
                return (cont, activeQuery)
            }

            func currentSamples() -> [HKCDADocumentSample] {
                lock.lock()
                defer { lock.unlock() }
                return collected
            }
        }

        let box = QueryBox()
        let documents: [HKCDADocumentSample] = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let sort = NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: false)
                let query = HKDocumentQuery(
                    documentType: docType,
                    predicate: predicate,
                    limit: boundedLimit,
                    sortDescriptors: [sort],
                    includeDocumentData: true
                ) { _, results, done, error in
                    if let error {
                        let (cont, _) = box.finish()
                        cont?.resume(throwing: error)
                        return
                    }
                    if let cdaSamples = results as? [HKCDADocumentSample], !cdaSamples.isEmpty {
                        box.append(cdaSamples, limit: boundedLimit)
                    }
                    if done {
                        let finalSamples = box.currentSamples()
                        let (cont, _) = box.finish()
                        cont?.resume(returning: finalSamples)
                    }
                }
                if box.bind(query: query, continuation: continuation) {
                    healthStore.execute(query)
                } else {
                    continuation.resume(throwing: CancellationError())
                }
            }
        } onCancel: {
            let (cont, activeQuery) = box.finish()
            if let activeQuery {
                healthStore.stop(activeQuery)
            }
            cont?.resume(throwing: CancellationError())
        }

        return documents.map(serializeCDADocument)
    }

    // MARK: - Specialized Reader: Workout Effort Relationships (iOS 18+)

    static func readWorkoutEffortRelationships(
        healthStore: HKHealthStore,
        anchor: HKQueryAnchor?
    ) async throws -> (samples: [HealthSyncSample], newAnchor: HKQueryAnchor) {
        let queryDescriptor = HKWorkoutEffortRelationshipQueryDescriptor(
            predicate: nil,
            anchor: anchor,
            option: .default
        )
        let result = try await queryDescriptor.result(for: healthStore)
        let samples: [HealthSyncSample] = result.relationships.map { relationship in
            let workout = relationship.workout
            let activityID = relationship.activity?.uuid.uuidString ?? "root"
            let uuid = HealthDeterministicUUID.make(
                namespace: "workoutEffortRelationship",
                key: "\(workout.uuid.uuidString)|\(activityID)"
            )
            let startDate = relationship.activity?.startDate ?? workout.startDate
            let endDate = relationship.activity?.endDate ?? workout.endDate

            let effortUnit = HKUnit.appleEffortScore()
            var primaryScore: Double?
            let relatedItems: [HealthJSONValue] = (relationship.samples ?? []).map { sample in
                var item: [String: HealthJSONValue] = [
                    "uuid": .string(sample.uuid.uuidString),
                    "type": .string(sample.sampleType.identifier),
                    "start": .string(HealthISO8601.string(from: sample.startDate)),
                    "end": .string(HealthISO8601.string(from: sample.endDate)),
                    "source": .string(HealthProvenanceEncoder.sourceIdentifier(for: sample)),
                ]
                if let qtySample = sample as? HKQuantitySample,
                    qtySample.quantity.is(compatibleWith: effortUnit),
                    let score = finiteDouble(qtySample.quantity.doubleValue(for: effortUnit))
                {
                    item["value"] = .number(score)
                    item["unit"] = .string(effortUnit.unitString)
                    if primaryScore == nil { primaryScore = score }
                }
                return .object(item)
            }

            var detail: [String: HealthJSONValue] = [
                "snapshotKind": .string("workoutEffortRelationship"),
                "workoutUUID": .string(workout.uuid.uuidString),
                "workoutActivityType": .string(
                    HealthWorkoutActivityLabel.name(for: workout.workoutActivityType)
                ),
                "relatedSamples": .array(relatedItems),
            ]
            if let activity = relationship.activity {
                detail["workoutActivityUUID"] = .string(activity.uuid.uuidString)
            }

            return HealthSyncSample(
                uuid: uuid,
                start: HealthISO8601.string(from: startDate),
                end: HealthISO8601.string(from: endDate),
                source: HealthProvenanceEncoder.sourceIdentifier(for: workout),
                unit: primaryScore == nil ? nil : effortUnit.unitString,
                value: primaryScore,
                detail: HealthDetailJSON.encode(detail), label: HealthDetailJSON.label(detail)
            )
        }
        return (samples, result.newAnchor)
    }

    // MARK: - Helpers & Enum Labels

    private static func stableConceptKey(_ identifier: HKHealthConceptIdentifier) -> String {
        if let data = try? NSKeyedArchiver.archivedData(
            withRootObject: identifier,
            requiringSecureCoding: true
        ) {
            let digest = SHA256.hash(data: data)
            return digest.map { String(format: "%02x", $0) }.joined()
        }
        return HealthDeterministicUUID.sha256Hex("\(identifier.domain.rawValue)|\(identifier.description)")
    }

    private static func aggregationStyleLabel(_ style: HKQuantityAggregationStyle) -> String {
        switch style {
        case .cumulative: "cumulative"
        case .discreteArithmetic: "discreteArithmetic"
        case .discreteTemporallyWeighted: "discreteTemporallyWeighted"
        case .discreteEquivalentContinuousLevel: "discreteEquivalentContinuousLevel"
        @unknown default: "unknown(\(style.rawValue))"
        }
    }

    private static func workoutEventLabel(_ type: HKWorkoutEventType) -> String {
        switch type {
        case .pause: "pause"
        case .resume: "resume"
        case .lap: "lap"
        case .marker: "marker"
        case .motionPaused: "motionPaused"
        case .motionResumed: "motionResumed"
        case .segment: "segment"
        case .pauseOrResumeRequest: "pauseOrResumeRequest"
        @unknown default: "unknown(\(type.rawValue))"
        }
    }

    private static func workoutLocationLabel(_ type: HKWorkoutSessionLocationType) -> String {
        switch type {
        case .unknown: "unknown"
        case .indoor: "indoor"
        case .outdoor: "outdoor"
        @unknown default: "unknown(\(type.rawValue))"
        }
    }

    private static func swimmingLocationLabel(_ type: HKWorkoutSwimmingLocationType) -> String {
        switch type {
        case .unknown: "unknown"
        case .pool: "pool"
        case .openWater: "openWater"
        @unknown default: "unknown(\(type.rawValue))"
        }
    }

    private static func ecgClassificationLabel(_ classification: HKElectrocardiogram.Classification) -> String
    {
        switch classification {
        case .notSet: "notSet"
        case .sinusRhythm: "sinusRhythm"
        case .atrialFibrillation: "atrialFibrillation"
        case .inconclusiveLowHeartRate: "inconclusiveLowHeartRate"
        case .inconclusiveHighHeartRate: "inconclusiveHighHeartRate"
        case .inconclusivePoorReading: "inconclusivePoorReading"
        case .inconclusiveOther: "inconclusiveOther"
        case .unrecognized: "unrecognized"
        @unknown default: "unknown(\(classification.rawValue))"
        }
    }

    private static func ecgSymptomsStatusLabel(_ status: HKElectrocardiogram.SymptomsStatus) -> String {
        switch status {
        case .notSet: "notSet"
        case .none: "none"
        case .present: "present"
        @unknown default: "unknown(\(status.rawValue))"
        }
    }

    private static func stateOfMindValenceLabel(
        _ classification: HKStateOfMind.ValenceClassification
    ) -> String {
        switch classification {
        case .veryUnpleasant: "veryUnpleasant"
        case .unpleasant: "unpleasant"
        case .slightlyUnpleasant: "slightlyUnpleasant"
        case .neutral: "neutral"
        case .slightlyPleasant: "slightlyPleasant"
        case .pleasant: "pleasant"
        case .veryPleasant: "veryPleasant"
        @unknown default: "unknown(\(classification.rawValue))"
        }
    }

    private static func stateOfMindLabelName(_ label: HKStateOfMind.Label) -> String {
        switch label {
        case .amazed: "amazed"
        case .amused: "amused"
        case .angry: "angry"
        case .anxious: "anxious"
        case .ashamed: "ashamed"
        case .brave: "brave"
        case .calm: "calm"
        case .content: "content"
        case .disappointed: "disappointed"
        case .discouraged: "discouraged"
        case .disgusted: "disgusted"
        case .embarrassed: "embarrassed"
        case .excited: "excited"
        case .frustrated: "frustrated"
        case .grateful: "grateful"
        case .guilty: "guilty"
        case .happy: "happy"
        case .hopeless: "hopeless"
        case .irritated: "irritated"
        case .jealous: "jealous"
        case .joyful: "joyful"
        case .lonely: "lonely"
        case .passionate: "passionate"
        case .peaceful: "peaceful"
        case .proud: "proud"
        case .relieved: "relieved"
        case .sad: "sad"
        case .scared: "scared"
        case .stressed: "stressed"
        case .surprised: "surprised"
        case .worried: "worried"
        case .annoyed: "annoyed"
        case .confident: "confident"
        case .drained: "drained"
        case .hopeful: "hopeful"
        case .indifferent: "indifferent"
        case .overwhelmed: "overwhelmed"
        case .satisfied: "satisfied"
        @unknown default: "label(\(label.rawValue))"
        }
    }

    private static func stateOfMindAssociationName(_ association: HKStateOfMind.Association) -> String {
        switch association {
        case .community: "community"
        case .currentEvents: "currentEvents"
        case .dating: "dating"
        case .education: "education"
        case .family: "family"
        case .fitness: "fitness"
        case .friends: "friends"
        case .health: "health"
        case .hobbies: "hobbies"
        case .identity: "identity"
        case .money: "money"
        case .partner: "partner"
        case .selfCare: "selfCare"
        case .spirituality: "spirituality"
        case .tasks: "tasks"
        case .travel: "travel"
        case .work: "work"
        case .weather: "weather"
        @unknown default: "association(\(association.rawValue))"
        }
    }

    private static func gad7RiskLabel(_ risk: HKGAD7Assessment.Risk) -> String {
        switch risk {
        case .noneToMinimal: "noneToMinimal"
        case .mild: "mild"
        case .moderate: "moderate"
        case .severe: "severe"
        @unknown default: "unknown(\(risk.rawValue))"
        }
    }

    private static func phq9RiskLabel(_ risk: HKPHQ9Assessment.Risk) -> String {
        switch risk {
        case .noneToMinimal: "noneToMinimal"
        case .mild: "mild"
        case .moderate: "moderate"
        case .moderatelySevere: "moderatelySevere"
        case .severe: "severe"
        @unknown default: "unknown(\(risk.rawValue))"
        }
    }

    private static func prismBaseLabel(_ base: HKPrismBase) -> String {
        switch base {
        case .none: "none"
        case .up: "up"
        case .down: "down"
        case .in: "in"
        case .out: "out"
        @unknown default: "unknown(\(base.rawValue))"
        }
    }

    private static func medicationLogStatusLabel(_ status: HKMedicationDoseEvent.LogStatus) -> String {
        switch status {
        case .notInteracted: "notInteracted"
        case .notificationNotSent: "notificationNotSent"
        case .snoozed: "snoozed"
        case .taken: "taken"
        case .skipped: "skipped"
        case .notLogged: "notLogged"
        @unknown default: "unknown(\(status.rawValue))"
        }
    }

    private static func biologicalSexLabel(_ sex: HKBiologicalSex) -> String {
        switch sex {
        case .notSet: "notSet"
        case .female: "female"
        case .male: "male"
        case .other: "other"
        @unknown default: "unknown(\(sex.rawValue))"
        }
    }

    private static func bloodTypeLabel(_ type: HKBloodType) -> String {
        switch type {
        case .notSet: "notSet"
        case .aPositive: "A+"
        case .aNegative: "A-"
        case .bPositive: "B+"
        case .bNegative: "B-"
        case .abPositive: "AB+"
        case .abNegative: "AB-"
        case .oPositive: "O+"
        case .oNegative: "O-"
        @unknown default: "unknown(\(type.rawValue))"
        }
    }

    private static func fitzpatrickLabel(_ type: HKFitzpatrickSkinType) -> String {
        switch type {
        case .notSet: "notSet"
        case .I: "I"
        case .II: "II"
        case .III: "III"
        case .IV: "IV"
        case .V: "V"
        case .VI: "VI"
        @unknown default: "unknown(\(type.rawValue))"
        }
    }
}
