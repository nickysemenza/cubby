import HealthKit
import Testing

@testable import Cubby

@Suite("HealthKit connection")
struct HealthKitCatalogTests {
    @Test func catalogUsesUniqueRuntimeIdentifiers() {
        let all = HealthKitCatalog.allDescriptors
        #expect(Set(all.map(\.id)).count == all.count)
        let sound = HKCategoryTypeIdentifier.environmentalAudioExposureEvent.rawValue
        #expect(HealthKitCatalog.descriptor(for: sound) != nil)
    }

    /// HealthKit raises or fails the whole request if a correlation or per-object type is in it.
    @Test func fullSelectionResolvesBeforePresentingPermissions() {
        let ids = HealthKitCatalog.allDescriptors.map(\.id)
        let reads = HealthKitCatalog.authorizationReadTypes(for: ids)
        #expect(ids.allSatisfy { !HealthKitCatalog.authorizationReadTypes(for: [$0]).isEmpty })
        #expect(reads.contains(HKQuantityType(.bodyMass)))
        #expect(reads.contains(HKCategoryType(.environmentalAudioExposureEvent)))
        #expect(!reads.contains { $0 is HKCorrelationType || $0.requiresPerObjectAuthorization() })
    }
}
