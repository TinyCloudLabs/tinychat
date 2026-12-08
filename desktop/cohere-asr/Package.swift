// swift-tools-version: 6.0
// `exo-cohere-asr`: the on-device Cohere Transcribe 2.0 helper TinyCloud One runs
// next to the app binary (Contents/MacOS/exo-cohere-asr). Built by
// `build-helper.sh` with xcodebuild, which also compiles MLX's Metal shaders
// into `mlx-swift_Cmlx.bundle` (shipped in Contents/Resources).

import PackageDescription

let package = Package(
    name: "exo-cohere-asr",
    platforms: [.macOS(.v15)],
    products: [
        .executable(name: "exo-cohere-asr", targets: ["exo-cohere-asr"]),
    ],
    dependencies: [
        .package(url: "https://github.com/ml-explore/mlx-swift.git", exact: "0.31.4"),
        .package(url: "https://github.com/huggingface/swift-transformers.git", exact: "1.4.0"),
    ],
    targets: [
        .target(
            name: "CohereASRCore",
            dependencies: [
                .product(name: "MLX", package: "mlx-swift"),
                .product(name: "MLXNN", package: "mlx-swift"),
                // CohereAlignment reads `Config` (Hub) and builds its encoder with
                // `AutoTokenizer.from(tokenizerConfig:tokenizerData:)` (Tokenizers)
                // from the model folder's own JSON files.
                .product(name: "Hub", package: "swift-transformers"),
                .product(name: "Tokenizers", package: "swift-transformers"),
            ]
        ),
        .executableTarget(
            name: "exo-cohere-asr",
            dependencies: ["CohereASRCore"]
        ),
        .testTarget(
            name: "CohereASRCoreTests",
            dependencies: ["CohereASRCore"]
        ),
    ]
)
