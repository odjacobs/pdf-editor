//! The files opened or saved lately, newest first, kept in the app's data
//! directory. The page is told their names and folders only: it asks for one
//! by its place in the list, and gets a number for it as from the dialog.

use std::{
  fs::{self, File},
  io::{self, Write},
  path::{Path, PathBuf},
  sync::Mutex,
  time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::files::{Files, Picked};

const LIMIT: usize = 12;
const STORE: &str = "recent.json";

#[derive(Serialize, Deserialize, Clone)]
struct Entry {
  path: PathBuf,
  /// Seconds since 1970 when it was last opened or saved.
  opened: u64,
}

/// The list, read from disk the first time it is needed.
#[derive(Default)]
pub struct Recent(Mutex<Option<Vec<Entry>>>);

/// What the page is told about one file of the list.
#[derive(Serialize)]
pub struct RecentEntry {
  name: String,
  /// The containing folder, for display.
  folder: String,
  exists: bool,
}

/// Whether two paths name the same file. The system resolves each to its own
/// spelling, so differences of case count only where the file system says so;
/// a file that is not there is compared as written. Resolving opens the file,
/// so it is done only for paths whose file names could match.
fn same(a: &Path, b: &Path) -> bool {
  let name = |path: &Path| path.file_name().map(|n| n.to_string_lossy().to_lowercase());
  let real = |path: &Path| fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
  a == b || (name(a) == name(b) && real(a) == real(b))
}

/// Put `path` at the head of the list.
fn put_first(list: &mut Vec<Entry>, path: PathBuf, opened: u64) {
  list.retain(|entry| !same(&entry.path, &path));
  list.insert(0, Entry { path, opened });
  list.truncate(LIMIT);
}

/// The stored list; empty when there is none or it cannot be understood.
fn load(store: &Path) -> Vec<Entry> {
  let mut list: Vec<Entry> = fs::read(store).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
  list.truncate(LIMIT);
  list
}

/// Write the list to a new file and put that in the old one's place.
fn save(store: &Path, list: &[Entry]) -> io::Result<()> {
  if let Some(folder) = store.parent() {
    fs::create_dir_all(folder)?;
  }
  // Named after this process, so that two copies of the app do not share it.
  let temp = store.with_extension(format!("{}.saving", std::process::id()));
  let written = (|| {
    let mut out = File::create(&temp)?;
    out.write_all(&serde_json::to_vec(list)?)?;
    out.sync_all()?;
    drop(out);
    fs::rename(&temp, store)
  })();
  if written.is_err() {
    let _ = fs::remove_file(&temp);
  }
  written
}

fn now() -> u64 {
  SystemTime::now().duration_since(UNIX_EPOCH).map(|t| t.as_secs()).unwrap_or(0)
}

/// Run `change` on the list, and store the list if `change` says it altered
/// it. The list stays locked throughout, so writes happen one at a time. A
/// list that cannot be stored is still kept for this run.
fn with_list<T>(app: &AppHandle, change: impl FnOnce(&mut Vec<Entry>) -> (T, bool)) -> T {
  let store = app.path().app_data_dir().map(|folder| folder.join(STORE));
  let recent = app.state::<Recent>();
  let mut held = recent.0.lock().unwrap();
  let list = held.get_or_insert_with(|| store.as_deref().map(load).unwrap_or_default());
  let (result, altered) = change(list);
  if altered {
    match &store {
      Ok(store) => {
        if let Err(error) = save(store, list) {
          log::warn!("Could not store the recent files: {error}");
        }
      }
      Err(error) => log::warn!("No folder to store the recent files in: {error}"),
    }
  }
  result
}

/// Record that a file was opened or saved. Only PDFs are kept, so saving an
/// attachment as some other kind of file does not list it.
pub fn note(app: &AppHandle, path: &Path) {
  let is_pdf = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
  // A path that is not Unicode cannot be written as JSON.
  if !is_pdf || path.to_str().is_none() {
    return;
  }
  with_list(app, |list| {
    put_first(list, path.to_path_buf(), now());
    ((), true)
  });
}

/// The list, newest first. A file's place in it is how the page names it.
#[tauri::command]
pub async fn recent_files(app: AppHandle) -> Vec<RecentEntry> {
  // Looked at outside the lock: a file on a network drive can be slow to answer.
  let list = with_list(&app, |list| (list.clone(), false));
  list
    .into_iter()
    .map(|Entry { path, .. }| RecentEntry {
      name: path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
      folder: path.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
      exists: path.is_file(),
    })
    .collect()
}

/// Open the file at `index` of the list and move it to the head. One that has
/// gone is taken off the list.
#[tauri::command]
pub async fn open_recent(app: AppHandle, files: State<'_, Files>, index: usize) -> Result<Picked, String> {
  let path = with_list(&app, |list| (list.get(index).map(|entry| entry.path.clone()), false))
    .ok_or_else(|| "That file is not in the list now".to_string())?;
  let shown = path.display();
  let gone = match fs::metadata(&path) {
    Ok(found) => !found.is_file(),
    Err(error) if error.kind() == io::ErrorKind::NotFound => true,
    // It may well be there: keep it in the list.
    Err(error) => return Err(format!("The program cannot open {shown}: {error}")),
  };
  if gone {
    with_list(&app, |list| {
      list.retain(|entry| entry.path != path);
      ((), true)
    });
    return Err(format!("{shown} does not exist now"));
  }
  note(&app, &path);
  Ok(files.add(path))
}

/// Take the file at `index` off the list.
#[tauri::command]
pub async fn forget_recent(app: AppHandle, index: usize) {
  with_list(&app, |list| {
    let found = index < list.len();
    if found {
      list.remove(index);
    }
    ((), found)
  });
}

#[tauri::command]
pub async fn clear_recent(app: AppHandle) {
  with_list(&app, |list| {
    list.clear();
    ((), true)
  });
}

#[cfg(test)]
mod tests {
  use super::*;

  /// An empty folder of this test's own.
  fn scratch(name: &str) -> PathBuf {
    let folder = std::env::temp_dir().join(format!("pdf-editor-recent-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&folder);
    fs::create_dir_all(&folder).unwrap();
    folder
  }

  fn paths(list: &[Entry]) -> Vec<&Path> {
    list.iter().map(|entry| entry.path.as_path()).collect()
  }

  #[test]
  fn newest_first_without_repeats_up_to_the_limit() {
    let mut list = Vec::new();
    for n in 0..15 {
      put_first(&mut list, PathBuf::from(format!("{n}.pdf")), n);
    }
    assert_eq!(list.len(), LIMIT);
    assert_eq!(list[0].path, Path::new("14.pdf"));
    put_first(&mut list, PathBuf::from("10.pdf"), 20);
    assert_eq!(list.len(), LIMIT);
    assert_eq!(&paths(&list)[..2], [Path::new("10.pdf"), Path::new("14.pdf")]);
  }

  #[test]
  fn another_spelling_of_a_file_is_the_same_file() {
    let folder = scratch("spelling");
    let file = folder.join("Report.pdf");
    fs::write(&file, b"x").unwrap();
    assert!(same(&file, &folder.join(".").join("Report.pdf")));
    // Whether case matters is the file system's business.
    let other = folder.join("REPORT.PDF");
    assert_eq!(same(&file, &other), other.exists());
    let _ = fs::remove_dir_all(folder);
  }

  #[test]
  fn stored_and_read_back_and_a_bad_file_is_an_empty_list() {
    let folder = scratch("store");
    let store = folder.join("data").join(STORE);
    assert!(load(&store).is_empty());
    let mut list = Vec::new();
    put_first(&mut list, folder.join("a.pdf"), 1);
    save(&store, &list).unwrap();
    put_first(&mut list, folder.join("b.pdf"), 2);
    save(&store, &list).unwrap();
    assert_eq!(paths(&load(&store)), paths(&list));
    assert_eq!(fs::read_dir(store.parent().unwrap()).unwrap().count(), 1);
    fs::write(&store, b"[{\"path\":").unwrap();
    assert!(load(&store).is_empty());
    let _ = fs::remove_dir_all(folder);
  }
}
