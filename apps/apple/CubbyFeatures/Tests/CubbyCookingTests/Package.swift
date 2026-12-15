// swift-tools-version: 6.4
import PackageDescription

// Keep the focused cooking tests runnable independently of the app and design-system schemes.
let package = Package(
    name: "CubbyCookingTests",
    platforms: [.macOS(.v27)],
    dependencies: [.package(path: "../..")],
    targets: [
        .testTarget(
            name: "CubbyCookingTests",
            dependencies: [.product(name: "CubbyFeatures", package: "CubbyFeatures")],
            path: ".",
            exclude: ["Package.swift"]
        )
    ]
)
