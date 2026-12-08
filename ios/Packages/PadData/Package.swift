// swift-tools-version: 6.2
// The native store and its sync (docs/native-app-plan.md §3.2, step 1.1): the GRDB database
// (path and migrations v1–v6 unchanged), the sync engine and socket, page history and the PDF
// files on disk. No UIKit, WebKit or app code: the app hands in how to reach the server
// (SyncTransport, a socket ticket), so `swift test` runs it on macOS.
import PackageDescription

let package = Package(
    name: "PadData",
    platforms: [.iOS(.v26), .macOS(.v15)],
    products: [.library(name: "PadData", targets: ["PadData"])],
    dependencies: [
        .package(path: "../PadModel"),
        .package(url: "https://github.com/groue/GRDB.swift", exact: "7.12.0"),
    ],
    targets: [
        .target(name: "PadData", dependencies: ["PadModel", .product(name: "GRDB", package: "GRDB.swift")]),
        .testTarget(name: "PadDataTests", dependencies: ["PadData"], resources: [.copy("Fixtures")]),
    ]
)
