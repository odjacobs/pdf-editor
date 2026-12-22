use super::Platform;
use std::path::PathBuf;

pub struct Windows;

impl Platform for Windows {
  fn font_dirs() -> Vec<PathBuf> {
    let windows = std::env::var("WINDIR").unwrap_or_else(|_| "C:\\Windows".into());
    let mut dirs = vec![PathBuf::from(windows).join("Fonts")];
    // Fonts installed for one user only.
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
      dirs.push(PathBuf::from(local).join("Microsoft").join("Windows").join("Fonts"));
    }
    dirs
  }
}
