import HealthKit
import Testing

@testable import Cubby

@Suite("HealthKit connection")
struct HealthKitCatalogTests {
    @Test func catalogUsesUniqueRuntimeIdentifiers() {
        let all = HealthKitCatalog.allDescriptors
        #expect(Set(all.map(\.id)).count == all.count)
        let sound = HKCategoryTypeIdentifier.environmentalAudioExposureEvent.rawValue
        #expect(HealthKitCatalog.descriptor(for: sound)?.availability == .available)
        #expect(HealthKitCatalog.selectableDescriptors.filter { $0.id == sound }.count == 1)
    }

    @Test(arguments: [false, true])
    func fullSelectionResolvesBeforePresentingPermissions(clinical: Bool) {
        let ids = HealthKitCatalog.connectionIdentifiers(supportsHealthRecords: clinical)
        let reads = HealthKitCatalog.authorizationReadTypes(for: ids, supportsHealthRecords: clinical)
        #expect(reads.skippedUnavailable.isEmpty)
        #expect(reads.bulkTypes.contains(HKQuantityType(.bodyMass)))
        #expect(reads.bulkTypes.contains(HKCategoryType(.environmentalAudioExposureEvent)))
        #expect(!reads.bulkTypes.contains { $0 is HKCorrelationType || $0.requiresPerObjectAuthorization() })
        #expect(reads.bulkTypes.contains { $0 is HKClinicalType } == clinical)
        #expect(reads.perObjectTypes.allSatisfy { $0.requiresPerObjectAuthorization() })
    }
}
