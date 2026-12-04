// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `--reap <ppid> <dir>`: the guard of a team profile, not the app.
    if let Some(code) = nexora_browser_lib::reap_if_asked() {
        std::process::exit(code);
    }
    nexora_browser_lib::run()
}
