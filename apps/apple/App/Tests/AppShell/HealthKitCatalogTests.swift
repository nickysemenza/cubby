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

    @Test func medicationAccessUsesTheMedicationPickerEvenForDoseOnlyRequests() {
        let dose = HKObjectType.medicationDoseEventType()
        let medications = HKObjectType.userAnnotatedMedicationType()
        for ids in [[dose.identifier], HealthKitCatalog.connectionIdentifiers(supportsHealthRecords: true)] {
            let reads = HealthKitCatalog.authorizationReadTypes(for: ids, supportsHealthRecords: true)
            #expect(!reads.bulkTypes.contains(dose))
            #expect(!reads.bulkTypes.contains(medications))
            #expect(!reads.perObjectTypes.contains(dose))
            #expect(reads.perObjectTypes.filter { $0 == medications }.count == 1)
            #expect(!reads.skippedUnavailable.contains(dose.identifier))
        }
        #expect(HealthKitCatalog.sampleType(for: dose.identifier) == dose)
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
