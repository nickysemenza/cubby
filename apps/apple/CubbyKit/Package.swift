// swift-tools-version: 6.4
import PackageDescription

// Line tables only for generated models: nothing here is ever stepped through, and full debug
// info for the generated client is what makes LLDB stall on launch. `unsafeFlags` is safe because
// CubbyKit is only ever consumed as a local path dependency, never as a versioned remote package.
// Forward to the frontend so the driver's later default -g cannot override this.
let generatedModelSettings: [SwiftSetting] = [
    .unsafeFlags(["-Xfrontend", "-gline-tables-only"]),
    // Optimize generated DTOs for size in Release: avoids aggressive LLVM/SIL inlining across
    // hundreds of boilerplate structs and cuts clean Release compile time nearly in half.
    .unsafeFlags(["-Osize"], .when(configuration: .release)),
]

let package = Package(
    name: "CubbyKit",
    platforms: [
        .iOS(.v27),
        .macOS(.v27),
    ],
    products: [
        .library(name: "CubbyKit", targets: ["CubbyKit"]),
        .library(name: "CubbyKitCore", targets: ["CubbyKitCore"]),
        // Test doubles for this package's tests and CubbyFeatures'.
        .library(name: "CubbyTestSupport", targets: ["CubbyTestSupport"]),
        .executable(name: "cubby", targets: ["cubby"]),
    ],
    dependencies: [
        .package(url: "https://github.com/apple/swift-http-types", from: "1.8.0"),
        .package(url: "https://github.com/apple/swift-argument-parser", from: "1.8.2"),
        .package(url: "https://github.com/apple/swift-async-algorithms", from: "1.1.7"),
        .package(url: "https://github.com/groue/GRDB.swift", from: "7.12.0"),
    ],
    targets: [
        // Rust FFI: the xcframework and the Swift shim in Sources/CubbyFFI are both produced by
        // apps/apple/tooling/build-rust.sh (gitignored outputs). Run `pnpm apple gen` from the repo root.
        .binaryTarget(
            name: "CubbyFFIBinary",
            path: "Frameworks/CubbyFFI.xcframework"
        ),
        .target(
            name: "CubbyFFI",
            dependencies: ["CubbyFFIBinary"]
        ),
        // Shared codecs and branded identifiers used by the plain generated native models.
        .target(name: "CubbyAPISupport"),
        // `pnpm generate` splits Models/*.gen.swift into Shared plus three balanced single-domain
        // buckets so Release WMO compiles the domain models in parallel across cores and edits to
        // one domain keep the other buckets warm in the compiler CAS.
        .target(
            name: "CubbyAPIShared",
            dependencies: ["CubbyAPISupport"],
            path: "Sources/CubbyAPI/Models/Shared",
            swiftSettings: generatedModelSettings
        ),
        .target(
            name: "CubbyAPIDomains1",
            dependencies: ["CubbyAPISupport", "CubbyAPIShared"],
            path: "Sources/CubbyAPI/Models/Domains1",
            swiftSettings: generatedModelSettings
        ),
        .target(
            name: "CubbyAPIDomains2",
            dependencies: ["CubbyAPISupport", "CubbyAPIShared"],
            path: "Sources/CubbyAPI/Models/Domains2",
            swiftSettings: generatedModelSettings
        ),
        .target(
            name: "CubbyAPIDomains3",
            dependencies: ["CubbyAPISupport", "CubbyAPIShared"],
            path: "Sources/CubbyAPI/Models/Domains3",
            swiftSettings: generatedModelSettings
        ),
        .target(
            name: "CubbyAPI",
            dependencies: [
                "CubbyAPIShared",
                "CubbyAPIDomains1",
                "CubbyAPIDomains2",
                "CubbyAPIDomains3",
            ],
            path: "Sources/CubbyAPI/Umbrella"
        ),
        // Operation envelopes, authenticated POSTs and batch NDJSON.
        // A leaf below Core with a non-inlinable `package` API, so a transport edit recompiles
        // only this module instead of re-emitting CubbyKitCore.
        .target(
            name: "CubbyHTTP",
            dependencies: [.product(name: "HTTPTypes", package: "swift-http-types")]
        ),
        // Core client, manifest, auth, records, and generated operation helpers. Keeps path
        // `Sources/CubbyKit` so `Sources/CubbyKit/Generated/` stays in place.
        .target(
            name: "CubbyKitCore",
            dependencies: [
                "CubbyAPI",
                "CubbyAPISupport",
                "CubbyFFI",
                "CubbyHTTP",
                .product(name: "HTTPTypes", package: "swift-http-types"),
                .product(name: "AsyncAlgorithms", package: "swift-async-algorithms"),
                .product(name: "GRDB", package: "GRDB.swift"),
            ],
            path: "Sources/CubbyKit",
            // Keep generated data out of Swift compilation when only the catalog changes.
            resources: [
                .copy("Generated/entity-manifest.json"),
                .copy("Generated/native-coverage.json"),
                .copy("Generated/operation-catalog.json"),
            ]
        ),
        // Photo library hashing, import staging, and Vision/CoreML image processing. Compiles in
        // parallel with `CubbyKitWorkflows` and `CubbyDesignSystem`.
        .target(
            name: "CubbyKitPhoto",
            dependencies: [
                "CubbyKitCore",
                "CubbyAPI",
                "CubbyAPISupport",
                "CubbyFFI",
                .product(name: "GRDB", package: "GRDB.swift"),
            ],
            path: "Sources/CubbyKitPhoto"
        ),
        // Independent domain workflows (Calendar, Audit, Today, Scan, Receiving, etc.). Compiles
        // in parallel with `CubbyKitPhoto` and `CubbyDesignSystem`.
        .target(
            name: "CubbyKitWorkflows",
            dependencies: [
                "CubbyKitCore",
                "CubbyAPI",
                "CubbyAPISupport",
                "CubbyFFI",
            ],
            path: "Sources/CubbyKitWorkflows"
        ),
        // Umbrella module preserving `import CubbyKit` for downstream consumers.
        .target(
            name: "CubbyKit",
            dependencies: [
                "CubbyKitCore",
                "CubbyKitPhoto",
                "CubbyKitWorkflows",
            ],
            path: "Sources/CubbyKitUmbrella"
        ),
        .executableTarget(
            name: "cubby",
            dependencies: [
                "CubbyKit",
                .product(name: "ArgumentParser", package: "swift-argument-parser"),
            ]
        ),
        .target(
            name: "CubbyTestSupport",
            dependencies: ["CubbyKit"],
            path: "Tests/CubbyTestSupport"
        ),
        .testTarget(
            name: "CubbyKitTests",
            dependencies: [
                "CubbyHTTP",
                "CubbyKit",
                "CubbyKitCore",
                "CubbyKitPhoto",
                "CubbyKitWorkflows",
                "CubbyTestSupport",
            ],
            resources: [.copy("Fixtures")]
        ),
        .testTarget(
            name: "CubbyCLITests",
            dependencies: ["cubby"]
        ),
    ],
    swiftLanguageModes: [.v6]
)
