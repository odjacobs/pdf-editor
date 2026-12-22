use super::Platform;
use std::path::PathBuf;

/// Stands in on systems that have no module of their own yet, so the app
/// still builds there; each feature that needs the system reports that it
/// is unavailable.
pub struct Unsupported;

impl Platform for Unsupported {
  fn font_dirs() -> Vec<PathBuf> {
    Vec::new()
  }
}
