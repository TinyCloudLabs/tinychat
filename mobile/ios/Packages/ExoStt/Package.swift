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
        .package(url: "https://github.com/ml-explore/mlx-swift.git", exact: "0.31.4"),
        .package(url: "https://github.com/huggingface/swift-transformers.git", exact: "1.4.0"),
    ],
    targets: [
        .target(name: "ExoStt", dependencies: [
            .product(name: "ExoCapture", package: "ExoCapture", condition: .when(platforms: [.iOS])),
            .product(name: "FluidAudio", package: "FluidAudio"),
            .product(name: "MLX", package: "mlx-swift"),
            .product(name: "MLXNN", package: "mlx-swift"),
            .product(name: "Hub", package: "swift-transformers"),
            .product(name: "Tokenizers", package: "swift-transformers"),
        ]),
        .testTarget(name: "ExoSttTests", dependencies: ["ExoStt"]),
    ],
    swiftLanguageModes: [.v5]
)
