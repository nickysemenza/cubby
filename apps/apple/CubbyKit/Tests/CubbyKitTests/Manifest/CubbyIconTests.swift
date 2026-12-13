#if canImport(AppKit)
    import AppKit
    import Testing

    @testable import CubbyKitCore

    /// Every registry name resolves to an SF Symbol this OS ships, so a typo or a symbol newer
    /// than the deployment target fails here instead of drawing nothing.
    @Suite struct CubbyIconTests {
        @Test func everyIconResolvesToASystemSymbol() {
            let missing = CubbyIcon.allCases.filter {
                NSImage(systemSymbolName: $0.systemName, accessibilityDescription: nil) == nil
            }
            #expect(missing.isEmpty, "unresolved: \(missing.map { "\($0.rawValue) (\($0.systemName))" })")
        }
    }
#endif
