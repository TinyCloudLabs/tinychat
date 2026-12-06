# Vendored `tauri-plugin-windows` crate (anarlog MIT layer)

Source: `fastrepl/anarlog` `plugins/windows` @ rev
`864ddc1f692116d128eea2692fd72b0a51007768` — the same pin used for the
`tauri-plugin-*` dependencies in `desktop/src-tauri/Cargo.toml`.

License: MIT (see `LICENSE`, the anarlog root license covering `crates/**` and
`plugins/**` — the `enterprise/` tree is commercial and is not vendored). The
bundled `swift-lib/src/Resources/CabinSketch-Regular.ttf` font carries its own
SIL Open Font License in `swift-lib/src/Resources/OFL.txt`.

## Why vendored

Exo enables `tauri`'s `unstable` feature (`src-tauri/Cargo.toml`) for the
in-app HTML webview (`Window::add_child`, `Manager::get_window` /
`get_webview`). Cargo feature unification turns that feature on for every
crate in the graph, and under `tauri/unstable` the trait `tauri::Manager`
gains `fn windows(&self) -> HashMap<String, Window<R>>`. Upstream
`src/commands.rs` imports both `tauri::Manager` and this crate's
`WindowsPluginExt` (whose `windows(&self)` returns the plugin's `Windows`
helper), so every `app.windows()` call there fails with
`error[E0034]: multiple applicable items in scope` (12 errors on macOS CI).
There is no upstream configuration to avoid it.

## Local change

`src/commands.rs`: the 12 `app.windows()` calls are written as
`WindowsPluginExt::windows(&app)`. Each call chains a method that only exists
on the plugin's `Windows` helper (`show_async`, `hide`, `destroy`,
`set_show_app_in_dock`, `navigate`, `emit_navigate`, `visible_frame`,
`set_frame_animated`, `frame`, `is_exists`, `is_occluded`), so the plugin
trait is the one upstream meant; behavior is unchanged. rustfmt re-wrapped the
three single-line calls.

Upstream `Cargo.toml` `workspace = true` dependency entries were rewritten to
concrete versions from the pinned workspace root (`tauri 2.10`,
`tauri-plugin 2.5`, `tauri-plugin-os 2.3`, `tauri-plugin-window-state 2.4`,
`serde 1`, `serde_json 1`, `strum 0.28`, `url 2`, `uuid 1`,
`specta 2.0.0-rc.22`, `specta-typescript 0.0.9`, `tauri-specta 2.0.0-rc.21`,
`thiserror 2`, `tokio 1`, `tracing 0.1`, `objc2 0.6`, `objc2-* 0.3.2`).
The workspace-path plugins `tauri-plugin-analytics` and `tauri-plugin-sfx`
point at the same anarlog git rev, and `swift-rs` at the same
`yujonglee/swift-rs` rev `41a1605` (still replaced by `vendor/swift-rs`
through its own `[patch]`), so the lockfile resolves to the same packages.
`js/`, `package.json`, `tsconfig.json` and `.gitignore` (TypeScript bindings,
excluded from the Rust package upstream) are not vendored. No other source
changes.

This directory replaces the git copy via
`[patch."https://github.com/fastrepl/anarlog"]` in `src-tauri/Cargo.toml`.
