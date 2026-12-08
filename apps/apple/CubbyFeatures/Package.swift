// swift-tools-version: 6.4
import PackageDescription

// The app's UI and app-state code, split out of the `Cubby` app target so an edit recompiles one
// module instead of the whole app. Layered bottom to top; a module never imports one above it:
//
//   CubbyDesignSystem  tokens and shared controls
//   CubbyAppCore       AppModel, navigation, diagnostics, background activity, photo services
//   CubbyRecords       record lists and detail, editors, reports and the detail-slot features
//   CubbyPhoto         the Photos library, review and import screens
//
// The app target (`project.yml`) sits on top and installs the views lower modules present but
// cannot import (`FeatureViews`). It compiles with this package's name (`SWIFT_PACKAGE_NAME`), so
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
            targets: ["CubbyDesignSystem", "CubbyAppCore", "CubbyRecords", "CubbyPhoto"]
        )
    ],
    dependencies: [
        .package(path: "../CubbyKit"),
        // Same requirements as packages.yml, so the app graph resolves one copy of each.
        .package(url: "https://github.com/kean/Nuke", from: "13.2.0"),
        .package(url: "https://github.com/getsentry/sentry-cocoa", from: "9.30.2"),
    ],
    targets: [
        .target(
            name: "CubbyDesignSystem",
            dependencies: [
                .product(name: "CubbyKit", package: "CubbyKit"),
                .product(name: "Nuke", package: "Nuke"),
                .product(name: "NukeUI", package: "Nuke"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyAppCore",
            dependencies: [
                "CubbyDesignSystem",
                .product(name: "CubbyKit", package: "CubbyKit"),
                .product(name: "Nuke", package: "Nuke"),
                .product(name: "Sentry", package: "sentry-cocoa"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyRecords",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyAppCore",
                .product(name: "CubbyKit", package: "CubbyKit"),
                .product(name: "Nuke", package: "Nuke"),
                .product(name: "NukeUI", package: "Nuke"),
            ],
            swiftSettings: appSettings
        ),
        .target(
            name: "CubbyPhoto",
            dependencies: [
                "CubbyDesignSystem",
                "CubbyAppCore",
                "CubbyRecords",
                .product(name: "CubbyKit", package: "CubbyKit"),
            ],
            swiftSettings: appSettings
        ),
        // Host-only Swift Testing for the design system's pure logic:
        // `swift test --package-path apps/apple/CubbyFeatures`.
        .testTarget(
            name: "CubbyDesignSystemTests",
            dependencies: ["CubbyDesignSystem"],
            swiftSettings: appSettings
        ),
    ],
    swiftLanguageModes: [.v6]
)
