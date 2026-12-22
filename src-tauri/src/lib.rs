mod platform;

use platform::Platform;

/// Read a font from the system's font folders, for text in scripts the app's
/// built-in fonts do not cover. Only a bare file name is accepted.
#[tauri::command]
fn system_font(name: String) -> Result<tauri::ipc::Response, String> {
  if name.is_empty() || name.contains(['/', '\\', ':']) || name.contains("..") {
    return Err("Invalid font name".into());
  }
  platform::Current::system_font(&name).map(tauri::ipc::Response::new)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(tauri_plugin_clipboard_manager::init())
    .invoke_handler(tauri::generate_handler![system_font])
    .setup(|app| {
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .run(tauri::generate_context!())
    .expect("error while building tauri application");
}
