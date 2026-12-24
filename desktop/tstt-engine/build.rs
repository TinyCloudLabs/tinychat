use std::env;
use std::path::{Path, PathBuf};

fn configure_common(build: &mut cc::Build, tstt_root: &Path) {
    build
        .include(tstt_root.join("src"))
        .define("TSTT_COHERE", None)
        .opt_level(2)
        .flag_if_supported("-std=c99")
        .flag_if_supported("-Wno-unused-function")
        .warnings(false);
}

fn emit_rerun_directives(tstt_root: &Path) {
    let watched = [
        "src/tstt.h",
        "src/internal.h",
        "src/simd.h",
        "src/cohere.inc",
        "src/frontend.c",
        "src/model.c",
        "src/wav.c",
        "src/dispatch.c",
        "src/threads.c",
        "src/kernels.c",
        "src/kernels_arm64_sdot.c",
        "src/kernels_arm64_fp16.c",
        "src/kernels_x86_vnni.c",
        "cli/segmenter.c",
        "cli/segmenter.h",
    ];
    for rel in watched {
        println!(
            "cargo:rerun-if-changed={}",
            tstt_root.join(rel).to_string_lossy()
        );
    }
}

fn compile_group<F>(
    tstt_root: &Path,
    out_dir: &Path,
    subdir: &str,
    files: &[&str],
    configure: F,
) -> Vec<PathBuf>
where
    F: FnOnce(&mut cc::Build),
{
    let mut build = cc::Build::new();
    configure_common(&mut build, tstt_root);
    build.out_dir(out_dir.join(subdir));
    for rel in files {
        build.file(tstt_root.join(rel));
    }
    configure(&mut build);
    build.compile_intermediates()
}

fn main() {
    let manifest_dir =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR missing"));
    let tstt_root = manifest_dir
        .parent()
        .and_then(|p| p.parent())
        .expect("repo root")
        .join("third_party")
        .join("tstt");
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR missing"));
    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();

    emit_rerun_directives(&tstt_root);

    let core_sources = [
        "src/frontend.c",
        "src/model.c",
        "src/wav.c",
        "src/dispatch.c",
        "src/threads.c",
    ];

    let mut objects = Vec::new();
    match target_arch.as_str() {
        "aarch64" => {
            objects.extend(compile_group(
                &tstt_root,
                &out_dir,
                "core",
                &core_sources,
                |b| {
                    b.define("TSTT_DISPATCH_ARM64", None);
                },
            ));
            objects.extend(compile_group(
                &tstt_root,
                &out_dir,
                "arm64_neon",
                &["src/kernels.c"],
                |b| {
                    b.define("TSTT_NO_DOTPROD", None)
                        .define("TSTT_EMIT_ARM64_TABLES", None)
                        .define("TSTT_KNAME", Some("tstt_kernels_neon"));
                },
            ));
            objects.extend(compile_group(
                &tstt_root,
                &out_dir,
                "arm64_sdot",
                &["src/kernels_arm64_sdot.c"],
                |b| {
                    b.flag("-march=armv8.2-a+dotprod");
                },
            ));
            objects.extend(compile_group(
                &tstt_root,
                &out_dir,
                "arm64_fp16",
                &["src/kernels_arm64_fp16.c"],
                |b| {
                    b.flag("-march=armv8.2-a+fp16+dotprod");
                },
            ));
        }
        "x86_64" => {
            objects.extend(compile_group(
                &tstt_root,
                &out_dir,
                "core",
                &core_sources,
                |b| {
                    b.define("TSTT_DISPATCH_X86", None);
                },
            ));
            objects.extend(compile_group(
                &tstt_root,
                &out_dir,
                "x86_base",
                &["src/kernels.c"],
                |b| {
                    b.define("TSTT_KNAME", Some("tstt_kernels_base"));
                },
            ));
            objects.extend(compile_group(
                &tstt_root,
                &out_dir,
                "x86_avx2",
                &["src/kernels.c"],
                |b| {
                    b.flag("-mavx2")
                        .flag("-mfma")
                        .define("TSTT_EMIT_X86_VNNI_TABLE", None)
                        .define("TSTT_KNAME", Some("tstt_kernels_avx2"));
                },
            ));
            objects.extend(compile_group(
                &tstt_root,
                &out_dir,
                "x86_vnni",
                &["src/kernels_x86_vnni.c"],
                |b| {
                    b.flag("-mavx2")
                        .flag("-mfma")
                        .flag("-mavxvnni")
                        .define("TSTT_KNAME", Some("tstt_kernels_vnni"));
                },
            ));
        }
        _ => {
            objects.extend(compile_group(
                &tstt_root,
                &out_dir,
                "core",
                &core_sources,
                |_| {},
            ));
            objects.extend(compile_group(
                &tstt_root,
                &out_dir,
                "default_kernels",
                &["src/kernels.c"],
                |_| {},
            ));
        }
    }

    objects.extend(compile_group(
        &tstt_root,
        &out_dir,
        "segmenter",
        &["cli/segmenter.c"],
        |b| {
            b.include(tstt_root.join("cli"));
        },
    ));

    let mut archive = cc::Build::new();
    for obj in &objects {
        archive.object(obj);
    }
    archive.compile("tstt_engine_c");

    if target_os == "linux" {
        println!("cargo:rustc-link-lib=m");
        println!("cargo:rustc-link-lib=pthread");
    }
}
