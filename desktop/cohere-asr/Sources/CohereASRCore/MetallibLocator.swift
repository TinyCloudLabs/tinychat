//
//  MetallibLocator.swift
//  CohereASRCore
//
//  Where MLX finds its compiled Metal shaders. mlx-swift 0.31.4 (MLX
//  `mlx/backend/metal/device.cpp`, `load_default_library`) tries, in order:
//
//    1. <binary dir>/mlx.metallib
//    2. <binary dir>/Resources/mlx.metallib
//    3. <main bundle URL>/mlx-swift_Cmlx.bundle, then
//       <resourceURL of every loaded bundle>/mlx-swift_Cmlx.bundle,
//       each bundle's Resources/default.metallib
//    4. <binary dir>/Resources/default.metallib
//    5. default.metallib in the current directory
//
//  In TinyCloud One the helper is `<App>.app/Contents/MacOS/exo-cohere-asr`.
//  CFBundle makes the enclosing app its main bundle, whose resourceURL is
//  `Contents/Resources`, so step 3 finds
//  `Contents/Resources/mlx-swift_Cmlx.bundle/Contents/Resources/default.metallib`.
//  In a cargo build (`target/<profile>/exo-cohere-asr`, the bundle copied next
//  to it) the main bundle is that directory and step 3 finds it as well.
//  `prepare()` also makes step 5 resolve to the same file, so the shaders load
//  whichever way the process was started.
//

import Foundation

public enum MetallibLocator {

    public static let bundleName = "mlx-swift_Cmlx.bundle"
    public static let libraryName = "default.metallib"

    /// The places checked, in MLX's order, then the app layout relative to
    /// the binary (`../Resources/mlx-swift_Cmlx.bundle`).
    public static func candidates(
        binaryDirectory: URL, mainBundleURL: URL?, bundleResourceURLs: [URL]
    ) -> [URL] {
        var urls: [URL] = [
            binaryDirectory.appendingPathComponent("mlx.metallib"),
            binaryDirectory.appendingPathComponent("Resources/mlx.metallib"),
        ]
        let roots = (mainBundleURL.map { [$0] } ?? []) + bundleResourceURLs
        for root in roots {
            urls.append(bundleLibrary(in: root.appendingPathComponent(bundleName)))
        }
        urls.append(binaryDirectory.appendingPathComponent("Resources/\(libraryName)"))
        urls.append(bundleLibrary(in: binaryDirectory.appendingPathComponent("../Resources/\(bundleName)")))
        return urls.map(\.standardizedFileURL)
    }

    /// A resource bundle's library: `Contents/Resources/` on macOS, the
    /// bundle root for a flat bundle.
    static func bundleLibrary(in bundle: URL) -> URL {
        if let resources = Bundle(url: bundle)?.resourceURL {
            return resources.appendingPathComponent(libraryName)
        }
        return bundle.appendingPathComponent("Contents/Resources/\(libraryName)")
    }

    /// The first candidate that is a regular file.
    public static func locate(
        binaryDirectory: URL, mainBundleURL: URL?, bundleResourceURLs: [URL],
        fileManager: FileManager = .default
    ) -> URL? {
        candidates(binaryDirectory: binaryDirectory, mainBundleURL: mainBundleURL, bundleResourceURLs: bundleResourceURLs)
            .first { url in
                var isDirectory: ObjCBool = false
                return fileManager.fileExists(atPath: url.path, isDirectory: &isDirectory) && !isDirectory.boolValue
            }
    }

    /// The running helper's library, if it has one.
    public static func locateForCurrentProcess() -> URL? {
        let executable = Bundle.main.executableURL?.resolvingSymlinksInPath()
            ?? URL(fileURLWithPath: CommandLine.arguments.first ?? "/").resolvingSymlinksInPath()
        return locate(
            binaryDirectory: executable.deletingLastPathComponent(),
            mainBundleURL: Bundle.main.bundleURL,
            bundleResourceURLs: Bundle.allBundles.compactMap(\.resourceURL))
    }

    /// Makes the library MLX's last fallback too: changes the working
    /// directory to the folder of a located `default.metallib`. Every path the
    /// helper opens is absolute, so nothing else depends on it.
    @discardableResult
    public static func prepare() -> URL? {
        guard let library = locateForCurrentProcess() else { return nil }
        if library.lastPathComponent == libraryName {
            _ = FileManager.default.changeCurrentDirectoryPath(library.deletingLastPathComponent().path)
        }
        return library
    }
}
