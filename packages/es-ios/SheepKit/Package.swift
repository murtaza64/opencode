// swift-tools-version: 5.9
import PackageDescription

// Shared core of the iPhone and Apple Watch apps: wire models, the paired-gateway client and the
// pure rules (lane anchoring, reports, PRs, pins). No UI. `swift test` runs on the Mac.
let package = Package(
    name: "SheepKit",
    platforms: [.iOS(.v17), .watchOS(.v10), .macOS(.v14)],
    products: [.library(name: "SheepKit", targets: ["SheepKit"])],
    targets: [
        .target(name: "SheepKit"),
        .testTarget(name: "SheepKitTests", dependencies: ["SheepKit"], resources: [.copy("Resources")]),
    ]
)
