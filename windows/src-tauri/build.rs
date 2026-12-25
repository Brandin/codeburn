fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        // skipTaskbar alone cannot keep Explorer from recreating a taskbar button.
        // A build without either hook would silently ship a working-looking tray app.
        for (surface, source) in [
            ("popover", include_str!("src/lib.rs")),
            ("dock", include_str!("src/dock.rs")),
        ] {
            assert!(
                source.lines().any(|line| matches!(
                    line.trim(),
                    "taskbar::install(&window);" | "crate::taskbar::install(&window);"
                )),
                "Missing Windows taskbar protection for {surface}. Restore the hook before building."
            );
        }
    }
    tauri_build::build()
}
