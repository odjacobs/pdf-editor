//! Everything the app needs from the operating system goes through the
//! `Platform` trait. Each system has one module implementing it, chosen
//! when the app is compiled; nothing outside this folder may name a system
//! (`npm run lint:platform` checks). Supporting another system means writing
//! its module here, and nothing else.

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::Windows as Current;

#[cfg(not(target_os = "windows"))]
mod unsupported;
#[cfg(not(target_os = "windows"))]
pub use unsupported::Unsupported as Current;

use std::path::PathBuf;

pub trait Platform {
  /// Folders that hold the system's installed fonts, most likely first.
  fn font_dirs() -> Vec<PathBuf>;

  /// Whether writing a file failed because another program has it open.
  fn in_use_elsewhere(_error: &std::io::Error) -> bool {
    false
  }

  /// The bytes of an installed font, by file name.
  fn system_font(name: &str) -> Result<Vec<u8>, String> {
    Self::font_dirs()
      .into_iter()
      .find_map(|dir| std::fs::read(dir.join(name)).ok())
      .ok_or_else(|| format!("{name} is not installed"))
  }
}
