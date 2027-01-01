// swift-tools-version: 6.4
import PackageDescription

// The app's UI and app-state code, split out of the `Cubby` app target so an edit recompiles one
// module instead of the whole app. Layered bottom to top with parallel sibling slices; a module
// never imports one above it:
//
//   CubbyDesignSystem             tokens and shared controls (depends only on CubbyKitCore, so it
//                                 compiles in parallel with CubbyKitPhoto and CubbyKitWorkflows)
//   CubbyDesignSystemKitchenSink  Sunroom gallery & catalog (compiles in parallel with upper stack)
//   CubbyAppServices              diagnostics, installation, activity and notification primitives
//   CubbyPhotoServices            photo import, matching, library stores and background work
//   CubbyAppCore                  AppModel, app lifecycle, navigation and platform coordination
//   CubbyRecordUI                 row presentation, references and shared detail controls
//   CubbyRecordWorkflows          editors, explanations, reports, actions and receiving
//   CubbyFinance                  spending and project summaries
//   CubbyCooking                  recipes, meals and nutrition
//   CubbyRecordLists              browsing, filtering and selection
//   CubbyRecords                  record detail, summaries and detail slots
//   CubbyCalendar                 household calendar
//   CubbyPhoto                    Photos library, review and import screens
//
// The app target (`project.yml`) sits on top and installs the views lower modules present but
// cannot import (`AppHooks`). It compiles with this package's name (`SWIFT_PACKAGE_NAME`), so
// `package` declarations here are visible to it and to its tests.
//
// App code is MainActor by default and uses Approachable Concurrency (`project.yml`); every target
// here matches, so moving a file between the app and a module never changes its isolation.
// CubbyKit stays separate and SDK-free for the `cubby` CLI.
let appSettings: [SwiftSetting] = [
    .defaultIsolation(MainActor.self),
    .enableUpcomingFeature("NonisolatedNonsendingByDefault"),
    .enableUpcomingFeature("InferIsolatedConformances"),
    .enableUpcomingFeature("MemberImportVisibility"),
]

let package = Package(
    name: "CubbyFeatures",
    platforms: [
        .iOS(.v27),
        .macOS(.v27),
    ],
    products: [
        .library(
            name: "CubbyFeatures",
            targets: [
                "CubbyDesignSystem",
                "CubbyDesignSystemKitchenSink",
                "CubbyAppServices",
                "CubbyPhotoServices",
                "CubbyAppCore",
                "CubbyRecordUI",
                "CubbyRecordWorkflows",
                "CubbyFinance",
                "CubbyCooking",
                "CubbyRecordLists",
                "CubbyRecords",
                "CubbyCalendar",
                "CubbyPhoto",
            ]
        )
    ],
    dependencies: [
        .package(path: "../CubbyKit"),
        .package(path: "../Sentry"),
        // Same requirements as packages.yml, so the app graph resolves one copy of each.
        .package(url: "https://github.com/kean/Nuke", from: "13.2.0"),
    ],
    targets: [
        .target(
            name: "CubbyDesignSystem",
            dependencies: [
                .product(name: "CubbyKitCore", package: "CubbyKit"),
                .product(name: "Nuke", package: "Nuke"),
                .product(name: "NukeUI", package: "Nuke"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyDesignSystemKitchenSink",
            dependencies: [
                "CubbyDesignSystem",
                .product(name: "CubbyKitCore", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyAppServices",
            dependencies: [
                .product(name: "Sentry", package: "Sentry"),
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyPhotoServices",
            dependencies: [
                "CubbyAppServices",
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyAppCore",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyAppServices",
                "CubbyPhotoServices",
                .product(name: "Nuke", package: "Nuke"),
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyRecordUI",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyAppServices",
                "CubbyAppCore",
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyRecordWorkflows",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyAppServices",
                "CubbyAppCore",
                "CubbyRecordUI",
                "CubbyPhotoServices",
                .product(name: "Nuke", package: "Nuke"),
                .product(name: "NukeUI", package: "Nuke"),
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyFinance",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyAppServices",
                "CubbyAppCore",
                "CubbyRecordUI",
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyCooking",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyAppServices",
                "CubbyAppCore",
                "CubbyPhotoServices",
                "CubbyRecordUI",
                "CubbyRecordWorkflows",
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyRecordLists",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyAppServices",
                "CubbyAppCore",
                "CubbyRecordUI",
                "CubbyRecordWorkflows",
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyRecords",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyAppServices",
                "CubbyAppCore",
                "CubbyRecordUI",
                "CubbyRecordWorkflows",
                "CubbyPhotoServices",
                "CubbyFinance",
                "CubbyCooking",
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyCalendar",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyAppCore",
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyPhoto",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyAppServices",
                "CubbyAppCore",
                "CubbyRecordUI",
                "CubbyRecordWorkflows",
                "CubbyPhotoServices",
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        // Host-only Swift Testing for the design system's pure logic:
        // `swift test --package-path apps/apple/CubbyFeatures`.
        .testTarget(
            name: "CubbyDesignSystemTests",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyDesignSystemKitchenSink",
            ],
            swiftSettings: appSettings
        ),
        .testTarget(
            name: "CubbyDemoHouseholdTests",
            dependencies: [
                "CubbyPhotoServices",
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .testTarget(
            name: "CubbyAppCoreTests",
            dependencies: [
                "CubbyAppCore",
                "CubbyAppServices",
                "CubbyPhotoServices",
                .product(name: "CubbyKit", package: "CubbyKit"),
                .product(name: "CubbyTestSupport", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .testTarget(
            name: "CubbyRecordWorkflowsTests",
            dependencies: [
                "CubbyRecordWorkflows",
                "CubbyPhotoServices",
                "CubbyRecordUI",
                "CubbyAppCore",
                "CubbyDesignSystem",
                .product(name: "CubbyKit", package: "CubbyKit"),
                .product(name: "CubbyTestSupport", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .testTarget(
            name: "CubbyCookingTests",
            dependencies: [
                "CubbyCooking",
                "CubbyAppCore",
                "CubbyRecordWorkflows",
                .product(name: "CubbyKit", package: "CubbyKit"),
                .product(name: "CubbyTestSupport", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .testTarget(
            name: "CubbyRecordListsTests",
            dependencies: [
                "CubbyRecordLists",
                "CubbyRecordUI",
                "CubbyDesignSystem",
                "CubbyAppCore",
                .product(name: "CubbyKit", package: "CubbyKit"),
                .product(name: "CubbyTestSupport", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        .testTarget(
            name: "CubbyRecordsTests",
            dependencies: [
                "CubbyRecords",
                "CubbyRecordUI",
                "CubbyRecordWorkflows",
                "CubbyDesignSystem",
                "CubbyAppCore",
                .product(name: "CubbyKit", package: "CubbyKit"),
                .product(name: "CubbyTestSupport", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
    ],
    swiftLanguageModes: [.v6]
)
