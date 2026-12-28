mod batch;
mod files;
mod media;
mod recent;
mod platform;
mod sign;

use platform::Platform;

/// Read a font from the system's font folders, for text in scripts the app's
/// built-in fonts do not cover. Only a bare file name is accepted.
#[tauri::command]
fn system_font(name: String) -> Result<tauri::ipc::Response, String> {
  if name.is_empty() || name.contains(['/', '\\', ':']) || name.contains("..") {
    return Err("The font name is not correct".into());
  }
  platform::Current::system_font(&name).map(tauri::ipc::Response::new)
}

/// An entry of the system's menu bar was chosen (see `Platform::menu`).
fn menu_chosen(app: &tauri::AppHandle, id: &str) {
  use tauri::{Emitter, Manager};
  if id == platform::MENU_QUIT {
    // Each window asks about its unsaved changes as it is closed; the app ends with its last window.
    for window in app.webview_windows().values() {
      let _ = window.close();
    }
  } else if id == platform::MENU_UNDO || id == platform::MENU_REDO {
    let _ = app.emit("menu-chosen", id);
  }
  // Any other entry is one the page put there, and it hears of it itself.
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(tauri_plugin_clipboard_manager::init())
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_opener::init())
    .manage(files::Files::default())
    .manage(recent::Recent::default())
    .manage(sign::commands::Identities::default())
    // Answered from another thread, so that reading never holds up the window.
    .register_asynchronous_uri_scheme_protocol("pdffile", |context, request, responder| {
      let app = context.app_handle().clone();
      std::thread::spawn(move || responder.respond(files::read(&app, request.uri())));
    })
    .invoke_handler(tauri::generate_handler![
      system_font,
      files::pick_pdf,
      files::pick_save,
      files::open_path,
      files::file_size,
      files::save_whole,
      files::save_append,
      files::pick_folder,
      files::save_in_folder,
      batch::pick_pdfs,
      batch::list_pdfs,
      batch::parent_folder,
      recent::recent_files,
      recent::open_recent,
      recent::forget_recent,
      recent::clear_recent,
      sign::commands::pick_identity_file,
      sign::commands::sign_identities,
      sign::commands::sign_open_identity,
      sign::commands::sign_create_identity,
      sign::commands::sign_forget_identity,
      sign::commands::sign_file,
      sign::commands::sign_verify,
      media::open_clip,
      media::read_beside
    ])
    .on_window_event(|window, event| {
      if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position }) = event {
        files::dropped(window, paths, position.x, position.y);
      }
    })
    .on_menu_event(|app, event| menu_chosen(app, event.id().as_ref()))
    .setup(|app| {
      if let Some(menu) = platform::Current::menu(app.handle())? {
        app.set_menu(menu)?;
      }
      platform::Current::ask_before_quitting(app.handle());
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
