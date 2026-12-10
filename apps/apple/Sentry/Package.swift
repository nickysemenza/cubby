// swift-tools-version: 6.0
import PackageDescription

// Thin local wrapper over Sentry's official static Sentry.xcframework release
// binary. Upstream getsentry/sentry-cocoa declares seven binary targets (3.1 GB
// total), forcing Xcode/SwiftPM to download and cache 2.8 GB of unused variants
// (Dynamic, ARM64e, WithoutUIKitOrAppKit, ObjC-only) on every checkout and CI
// runner.
let package = Package(
    name: "Sentry",
    platforms: [
        .iOS(.v15),
        .macOS(.v11),
    ],
    products: [
        .library(name: "Sentry", targets: ["Sentry", "SentryCppHelper"])
    ],
    targets: [
        .binaryTarget(
            name: "Sentry",
            url: "https://github.com/getsentry/sentry-cocoa/releases/download/9.30.2/Sentry.xcframework.zip",
            checksum: "593897dbdee24febeef45208b13960a4b389c5dbd25f64b1b3cb94c30291ed55"
        ),
        .target(
            name: "SentryCppHelper",
            linkerSettings: [.linkedLibrary("c++")]
        ),
    ]
)
