// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "ExoStt",
    platforms: [.iOS("26.0"), .macOS(.v15)],
    products: [
        .library(name: "ExoStt", targets: ["ExoStt"])
    ],
    dependencies: [
        .package(path: "../ExoCapture"),
        // ASR only: `traits: []` leaves out FluidAudio's prebuilt NeMo text-processing binary, TTS and diarization.
        .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.6", traits: []),
    ],
    targets: [
        .target(
            name: "CTstt",
            path: "Sources/CTstt",
            publicHeadersPath: "include",
            cSettings: [.define("TSTT_COHERE")]
        ),
        .target(name: "ExoStt", dependencies: [
            "CTstt",
            .product(name: "ExoCapture", package: "ExoCapture", condition: .when(platforms: [.iOS])),
            .product(name: "FluidAudio", package: "FluidAudio"),
        ]),
        .testTarget(name: "ExoSttTests", dependencies: ["ExoStt"]),
    ],
    swiftLanguageModes: [.v5]
)
