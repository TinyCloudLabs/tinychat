const LIGHT_ICON_PNG: &[u8] = include_bytes!("../icons/app-icon-light.png");
const DARK_ICON_PNG: &[u8] = include_bytes!("../icons/app-icon-dark.png");

extern "C" {
    fn exo_app_icon_install(
        light_bytes: *const u8,
        light_len: usize,
        dark_bytes: *const u8,
        dark_len: usize,
    );
}

/// Switches the macOS Dock icon between Light Ceramic and Obsidian Mark
/// whenever `NSApp.effectiveAppearance` changes.
pub fn install() {
    unsafe {
        exo_app_icon_install(
            LIGHT_ICON_PNG.as_ptr(),
            LIGHT_ICON_PNG.len(),
            DARK_ICON_PNG.as_ptr(),
            DARK_ICON_PNG.len(),
        );
    }
}
