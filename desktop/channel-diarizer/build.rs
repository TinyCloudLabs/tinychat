use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    let swift_files = [
        "swift/Community1Clustering.swift",
        "swift/Community1Configuration.swift",
        "swift/Community1CoreML.swift",
        "swift/Community1DiarizationPipeline.swift",
        "swift/DiarizationHelpers.swift",
        "swift/DiarizationResult.swift",
        "swift/Support.swift",
    ];
    for file in &swift_files {
        println!("cargo:rerun-if-changed={file}");
    }

    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR missing"));
    let lib_path = out_dir.join("libExoChannelDiarizer.a");
    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_else(|_| "aarch64".into());
    let swift_arch = if arch == "aarch64" { "arm64" } else { "x86_64" };
    let target = format!("{swift_arch}-apple-macosx14.2");

    let mut cmd = Command::new("swiftc");
    cmd.args([
        "-emit-library",
        "-static",
        "-O",
        "-module-name",
        "ExoChannelDiarizer",
        "-target",
        &target,
    ]);
    for file in &swift_files {
        cmd.arg(file);
    }
    cmd.arg("-o").arg(&lib_path);

    let status = cmd
        .status()
        .expect("failed to invoke swiftc to compile ExoChannelDiarizer");
    assert!(
        status.success(),
        "swiftc failed compiling ExoChannelDiarizer (exit: {status})"
    );

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=ExoChannelDiarizer");
    println!("cargo:rustc-link-lib=framework=Foundation");
    println!("cargo:rustc-link-lib=framework=CoreML");
    println!("cargo:rustc-link-lib=framework=AVFoundation");
    println!("cargo:rustc-link-lib=framework=Accelerate");
}
