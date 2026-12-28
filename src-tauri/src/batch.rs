//! Many files at once, for batch actions: picking several PDFs, listing the
//! PDFs in a picked folder, and finding the folder a picked file is in, so
//! that a result can be written beside it. As in `files`, the page sees only
//! numbers, never paths.

use std::{
  fs, io,
  path::{Path, PathBuf},
};

use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::files::{Files, Picked};

/// The PDFs directly in a folder (none from folders inside it), by name.
fn pdfs_in(folder: &Path) -> io::Result<Vec<PathBuf>> {
  let mut found = Vec::new();
  for entry in fs::read_dir(folder)? {
    let path = entry?.path();
    if path.is_file() && path.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf")) {
      found.push(path);
    }
  }
  found.sort_by_key(|path| path.file_name().map(|n| n.to_string_lossy().to_lowercase()));
  Ok(found)
}

/// Ask the user for any number of PDFs; none when they back out.
#[tauri::command]
pub async fn pick_pdfs(app: AppHandle, files: State<'_, Files>) -> Result<Vec<Picked>, String> {
  let picked = app.dialog().file().add_filter("PDF documents", &["pdf"]).blocking_pick_files();
  picked.unwrap_or_default().into_iter().map(|file| Ok(files.add(file.into_path().map_err(|e| e.to_string())?))).collect()
}

/// The PDFs of a folder the user has picked.
#[tauri::command]
pub async fn list_pdfs(files: State<'_, Files>, id: u32) -> Result<Vec<Picked>, String> {
  let folder = files.path(id)?;
  Ok(pdfs_in(&folder).map_err(|e| e.to_string())?.into_iter().map(|path| files.add(path)).collect())
}

/// The folder a picked file is in.
#[tauri::command]
pub async fn parent_folder(files: State<'_, Files>, id: u32) -> Result<Picked, String> {
  let path = files.path(id)?;
  let folder = path.parent().ok_or("That file is not in a folder")?;
  Ok(files.add(folder.to_path_buf()))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn lists_only_the_pdfs_directly_in_a_folder_by_name() {
    let folder = std::env::temp_dir().join(format!("pdfed-batch-{}", std::process::id()));
    fs::create_dir_all(folder.join("inner.pdf")).unwrap();
    for name in ["b.PDF", "a.pdf", "notes.txt", "inner.pdf/c.pdf"] {
      fs::write(folder.join(name), b"x").unwrap();
    }
    let names: Vec<_> = pdfs_in(&folder).unwrap().iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect();
    fs::remove_dir_all(&folder).unwrap();
    assert_eq!(names, ["a.pdf", "b.PDF"]);
  }
}
