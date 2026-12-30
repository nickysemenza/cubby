#if canImport(Vision)
    import Testing
    import Vision

    @testable import CubbyKit
    @testable import CubbyKitCore
    @testable import CubbyKitPhoto

    /// `PhotoImportCatalog.categories` (generated from `packages/schemas/src/photo-categories.ts` —
    /// see `apps/web/generator/entities/render/image-policy.ts`) declares every category's *effective*
    /// classifier labels: its base vocabulary plus every member entity's own `classifierLabels`. A
    /// label Vision's on-device classifier does not recognize can never fire, so a typo on either side
    /// would silently never match — this asserts every effective label is one Vision actually emits.
    @Suite("PhotoCategoryClassifierLabels")
    struct PhotoCategoryClassifierLabelsTests {
        @Test
        func everyCategorysEffectiveLabelsAreVisionSupported() {
            let supported = Set(ClassifyImageRequest().supportedIdentifiers)
            for category in PhotoImportCatalog.categories {
                let unsupported = category.classifierLabels.filter { !supported.contains($0) }
                #expect(
                    unsupported.isEmpty,
                    "photoCategories.\(category.key) has classifierLabels outside Vision's taxonomy: \(unsupported)"
                )
            }
        }
    }
#endif
