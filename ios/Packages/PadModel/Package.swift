// swift-tools-version: 6.2
// Pure padSync logic shared by the app's screens: no database, no network, no UI. Each module is a
// port of TypeScript in src/lib, held to it by golden fixtures the TypeScript writes
// (tests/golden, `npm run golden:update`) and checked here with `swift test` on macOS
// (docs/native-app-plan.md §3.1, step 0.3).
import PackageDescription

let package = Package(
    name: "PadModel",
    platforms: [.iOS(.v26), .macOS(.v15)],
    products: [.library(name: "PadModel", targets: ["PadModel"])],
    targets: [
        .target(name: "PadModel"),
        .testTarget(name: "PadModelTests", dependencies: ["PadModel"], resources: [.copy("Golden")]),
    ]
)
