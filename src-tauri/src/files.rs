//! Files on disk, for the desktop app. The page never names a path: the
//! user picks a file in a system dialog here, and the page gets a number
//! that stands for it. Through that number it can read any part of the
//! file (the `pdffile` protocol, which the engine's workers call as they
//! need bytes) and save to it, including adding to the end of a large file
//! without rewriting what is already there.
//!
//! Measured in the app on a 500 MB file: a read this way takes 3 to 10 ms.
//! Handing the page a file handle of its own (which WebView2 can do) was
//! tried and was ten times slower, because the browser opens the file anew
//! for every read.

use std::{
  borrow::Cow,
  collections::HashMap,
  fs::{self, File, OpenOptions},
  io::{self, Read, Seek, SeekFrom, Write},
  path::{Path, PathBuf},
  str::FromStr,
  sync::Mutex,
};

use serde::Serialize;
use tauri::{
  http,
  ipc::{InvokeBody, Request},
  AppHandle, Emitter, Manager, State,
};
use tauri_plugin_dialog::DialogExt;

/// A picked file. It is kept open for reading between requests: opening a
/// large file can cost a hundred times what reading a piece of it does
/// (virus scanners look at each open), and the engine reads thousands of pieces.
struct Held {
  path: PathBuf,
  reader: Option<File>,
  /// Opened by a test, by path: saving it is not noted in the user's list of recent files.
  by_test: bool,
}

/// The files the user has picked in this run, by number.
#[derive(Default)]
pub struct Files(Mutex<(u32, HashMap<u32, Held>)>);

/// What the page is told about a picked file.
#[derive(Serialize)]
pub struct Picked {
  id: u32,
  name: String,
  /// Bytes on disk now; 0 for a file that does not exist yet.
  size: u64,
}

impl Files {
  pub(crate) fn add(&self, path: PathBuf) -> Picked {
    self.hold(path, false)
  }

  /// Whether the user chose this file themselves, as opposed to a test naming it by path.
  fn chosen(&self, id: u32) -> bool {
    self.0.lock().unwrap().1.get(&id).is_some_and(|file| !file.by_test)
  }

  fn hold(&self, path: PathBuf, by_test: bool) -> Picked {
    let mut held = self.0.lock().unwrap();
    held.0 += 1;
    let id = held.0;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    held.1.insert(id, Held { path, reader: None, by_test });
    Picked { id, name, size }
  }

  pub(crate) fn path(&self, id: u32) -> Result<PathBuf, String> {
    let held = self.0.lock().unwrap();
    held.1.get(&id).map(|file| file.path.clone()).ok_or_else(|| "That file is not open".to_string())
  }

  /// Bytes `from` up to `to` of a file, or as many of them as it has.
  fn read(&self, id: u32, from: u64, to: u64) -> Result<Vec<u8>, String> {
    let mut held = self.0.lock().unwrap();
    let file = held.1.get_mut(&id).ok_or_else(|| "That file is not open".to_string())?;
    if file.reader.is_none() {
      file.reader = Some(File::open(&file.path).map_err(|e| e.to_string())?);
    }
    let reader = file.reader.as_mut().unwrap();
    let to = to.min(reader.metadata().map_err(|e| e.to_string())?.len());
    if from >= to {
      return Ok(Vec::new());
    }
    let mut bytes = Vec::with_capacity((to - from) as usize);
    reader.seek(SeekFrom::Start(from)).map_err(|e| e.to_string())?;
    reader.take(to - from).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes)
  }

  /// Stop holding any file at `path` open, before it is written.
  pub(crate) fn release(&self, path: &Path) {
    let same = |other: &Path| other == path || matches!((fs::canonicalize(other), fs::canonicalize(path)), (Ok(a), Ok(b)) if a == b);
    for file in self.0.lock().unwrap().1.values_mut() {
      if file.reader.is_some() && same(&file.path) {
        file.reader = None;
      }
    }
  }
}

const PDF: (&str, &[&str]) = ("PDF documents", &["pdf"]);

/// Ask the user for a PDF to open.
#[tauri::command]
pub async fn pick_pdf(app: AppHandle, files: State<'_, Files>) -> Result<Option<Picked>, String> {
  match app.dialog().file().add_filter(PDF.0, PDF.1).blocking_pick_file() {
    Some(picked) => {
      let path = picked.into_path().map_err(|e| e.to_string())?;
      crate::recent::note(&app, &path);
      Ok(Some(files.add(path)))
    }
    None => Ok(None),
  }
}

/// Ask the user where to save.
#[tauri::command]
pub async fn pick_save(app: AppHandle, files: State<'_, Files>, suggested: String, any_type: Option<bool>) -> Result<Option<Picked>, String> {
  // A file of any kind when saving something other than the document, such as one of its attachments.
  let dialog = app.dialog().file().set_file_name(suggested);
  let dialog = if any_type.unwrap_or(false) { dialog } else { dialog.add_filter(PDF.0, PDF.1) };
  match dialog.blocking_save_file() {
    Some(picked) => Ok(Some(files.add(picked.into_path().map_err(|e| e.to_string())?))),
    None => Ok(None),
  }
}

/// Ask for a folder to save several files into. It is held like a picked file; the page gets its number and name.
#[tauri::command]
pub async fn pick_folder(app: AppHandle, files: State<'_, Files>) -> Result<Option<Picked>, String> {
  match app.dialog().file().blocking_pick_folder() {
    Some(picked) => Ok(Some(files.add(picked.into_path().map_err(|e| e.to_string())?))),
    None => Ok(None),
  }
}

/// A file name the page sent in a header, where only plain characters travel: `%41` for a byte.
fn unescaped(text: &str) -> Option<String> {
  let bytes = text.as_bytes();
  let mut out = Vec::with_capacity(bytes.len());
  let mut i = 0;
  while i < bytes.len() {
    if bytes[i] == b'%' {
      let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
      out.push(u8::from_str_radix(hex, 16).ok()?);
      i += 3;
    } else {
      out.push(bytes[i]);
      i += 1;
    }
  }
  String::from_utf8(out).ok()
}

/// Whether `name` is the name of a file and nothing more: no folders, no way out of the folder it goes in.
fn plain_name(name: &str) -> bool {
  let reserved = |c: char| c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|');
  !name.is_empty() && name.len() <= 200 && name != "." && name != ".." && !name.chars().any(reserved) && !name.ends_with(['.', ' '])
}

/// The most folders deep a file is written below the chosen one.
const DEEPEST: usize = 32;

/// A folder name from a document, made fit to be one folder and nothing more.
/// What Windows forbids in a name is replaced. A part that is empty, all dots
/// (as `..` is) or an absolute path is refused.
fn folder_part(part: &str) -> Option<String> {
  let drive = matches!(part.as_bytes(), [letter, b':'] | [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic());
  if drive || part.starts_with(['/', '\\']) {
    return None;
  }
  // Windows drops full stops and spaces from the end of a name, so `.. ` would be `..`.
  let kept = part.trim_end_matches(['.', ' ']);
  if kept.is_empty() {
    return None;
  }
  let forbidden = |c: char| c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|');
  let safe: String = kept.chars().map(|c| if forbidden(c) { '_' } else { c }).take(100).collect();
  let safe = safe.trim_end_matches(['.', ' ']);
  // Names that stand for devices, whatever follows the first full stop.
  let stem = safe.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
  let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
    || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4 && stem.ends_with(|c: char| c.is_ascii_digit()));
  Some(if device { format!("_{safe}") } else { safe.to_string() })
}

/// The folder `parts` below `root`, each made where it is not there yet. A
/// part that is a file's name gets a number after it, and one that leads out
/// of `root` (a link) is refused.
pub(crate) fn folder_below(root: &Path, parts: &[String]) -> Result<PathBuf, String> {
  if parts.len() > DEEPEST {
    return Err("The folders have too many levels".into());
  }
  let root = fs::canonicalize(root).map_err(why)?;
  let mut at = root.clone();
  for part in parts {
    let name = folder_part(part).ok_or("That folder name is not correct")?;
    let mut attempt = 1;
    at = loop {
      let next = at.join(if attempt == 1 { name.clone() } else { format!("{name} ({attempt})") });
      match fs::create_dir(&next) {
        Ok(()) => break next,
        Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(why(e)),
        Err(_) if next.is_dir() => break next,
        Err(_) if attempt < 1000 => attempt += 1,
        Err(e) => return Err(why(e)),
      }
    };
    if !fs::canonicalize(&at).map_err(why)?.starts_with(&root) {
      return Err("That folder is outside the selected folder".into());
    }
  }
  Ok(at)
}

/// Write `bytes` as a new file called `name` in `folder`. Nothing is ever
/// written over: a name already taken gets a number after it.
fn save_new(folder: &Path, name: &str, bytes: &[u8]) -> Result<String, String> {
  let (stem, extension) = match name.rfind('.') {
    Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
    _ => (name, ""),
  };
  for attempt in 1..1000 {
    let candidate = if attempt == 1 { name.to_string() } else { format!("{stem} ({attempt}){extension}") };
    match fs::OpenOptions::new().write(true).create_new(true).open(folder.join(&candidate)) {
      Ok(mut out) => {
        out.write_all(bytes).and_then(|_| out.sync_all()).map_err(|e| e.to_string())?;
        return Ok(candidate);
      }
      Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
      // Windows says "access denied" of a name that a folder has.
      Err(_) if folder.join(&candidate).is_dir() => continue,
      Err(e) => return Err(e.to_string()),
    }
  }
  Err("The folder already has too many files with that name".into())
}

/// Write the request's bytes as a new file called `name` in the folder `dest`,
/// or in the folders `under` it (their names joined by `/`, each sent as
/// `name` is). Nothing is ever written over: a name already taken gets a number after it.
/// Resolves to the name used.
#[tauri::command]
pub async fn save_in_folder(files: State<'_, Files>, request: Request<'_>) -> Result<String, String> {
  let folder = files.path(header(&request, "dest")?)?;
  let name = unescaped(&header::<String>(&request, "name")?).filter(|name| plain_name(name)).ok_or("That file name is not correct")?;
  if !folder.is_dir() {
    return Err("That folder does not exist now".into());
  }
  let under = match request.headers().get("under") {
    Some(_) => header::<String>(&request, "under")?.split('/').map(unescaped).collect::<Option<Vec<_>>>().ok_or("That folder name is not correct")?,
    None => Vec::new(),
  };
  let bytes = body(&request)?;
  save_new(&folder_below(&folder, &under)?, &name, bytes)
}

/// What the page is told when the user drops a file on the window.
#[derive(Serialize, Clone)]
struct Dropped {
  id: u32,
  name: String,
  size: u64,
  /// Where in the window, in its own pixels.
  x: f64,
  y: f64,
}

/// A file was dropped on the window. The shell is told of drops in place of
/// the page, and with the file's path, so a dropped file is held, read and
/// saved the same way as one picked in a dialog. The first PDF among the
/// files is passed on to the page as a `pdf-dropped` event.
pub fn dropped(window: &tauri::Window, paths: &[PathBuf], x: f64, y: f64) {
  let is_pdf = |path: &&PathBuf| path.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf")) && path.is_file();
  if let Some(path) = paths.iter().find(is_pdf) {
    crate::recent::note(window.app_handle(), path);
    let Picked { id, name, size } = window.state::<Files>().add(path.clone());
    let _ = window.emit("pdf-dropped", Dropped { id, name, size, x, y });
  }
}

/// Open a file by its path, with no dialog: for automated tests of a
/// development build only.
#[tauri::command]
pub fn open_path(files: State<'_, Files>, path: String) -> Result<Picked, String> {
  if !cfg!(debug_assertions) {
    return Err("Not available".into());
  }
  Ok(files.hold(PathBuf::from(path), true))
}

/// A picked file's size on disk now.
#[tauri::command]
pub fn file_size(files: State<'_, Files>, id: u32) -> Result<u64, String> {
  fs::metadata(files.path(id)?).map(|m| m.len()).map_err(|e| e.to_string())
}

/// Answer a `pdffile` request: `/<number>?from=<byte>&to=<byte>`, the end
/// not included; without them, the whole file. Or many pieces in one
/// answer, each request being costly: `?block=<bytes>&at=<n>,<n>,...` gives
/// blocks of that size by number, one after another.
pub fn read(app: &AppHandle, uri: &http::Uri) -> http::Response<Cow<'static, [u8]>> {
  let (status, body) = match read_range(app, uri) {
    Ok(bytes) => (200, bytes),
    Err(message) => (404, message.into_bytes()),
  };
  http::Response::builder()
    .status(status)
    // The engine's workers ask from the page's address, which is not this one.
    .header("Access-Control-Allow-Origin", "*")
    .header("Cache-Control", "no-store")
    .header("Content-Type", "application/octet-stream")
    .body(Cow::Owned(body))
    .unwrap()
}

fn read_range(app: &AppHandle, uri: &http::Uri) -> Result<Vec<u8>, String> {
  let id = uri.path().trim_matches('/').parse().map_err(|_| "Not a file number".to_string())?;
  let (mut from, mut to) = (0u64, u64::MAX);
  let (mut block, mut at) = (0u64, "");
  for pair in uri.query().unwrap_or("").split('&') {
    match pair.split_once('=') {
      Some(("from", value)) => from = value.parse().map_err(|_| "Incorrect range".to_string())?,
      Some(("to", value)) => to = value.parse().map_err(|_| "Incorrect range".to_string())?,
      Some(("block", value)) => block = value.parse().map_err(|_| "Incorrect block size".to_string())?,
      Some(("at", value)) => at = value,
      _ => {}
    }
  }
  if block > 0 {
    let files = app.state::<Files>();
    let mut all = Vec::new();
    for number in at.split(',').filter(|n| !n.is_empty()) {
      let n: u64 = number.parse().map_err(|_| "Incorrect block number".to_string())?;
      all.extend(files.read(id, n * block, (n + 1) * block)?);
    }
    return Ok(all);
  }
  app.state::<Files>().read(id, from, to)
}

fn header<T: FromStr>(request: &Request<'_>, name: &str) -> Result<T, String> {
  request
    .headers()
    .get(name)
    .and_then(|value| value.to_str().ok())
    .and_then(|value| value.parse().ok())
    .ok_or_else(|| format!("The save request has no correct {name}"))
}

fn body<'a>(request: &'a Request<'_>) -> Result<&'a [u8], String> {
  match request.body() {
    InvokeBody::Raw(bytes) => Ok(bytes),
    _ => Err("The save request has no data".into()),
  }
}

/// Write a new file beside `dest` and put it in `dest`'s place only once it
/// is complete, so a failure part-way leaves the old file as it was.
pub(crate) fn replace(dest: &Path, fill: impl FnOnce(&mut File) -> io::Result<()>) -> Result<u64, String> {
  let mut name = dest.as_os_str().to_owned();
  name.push(".saving");
  let temp = PathBuf::from(name);
  let written = (|| {
    let mut out = File::create(&temp)?;
    fill(&mut out)?;
    out.sync_all()?;
    drop(out);
    fs::rename(&temp, dest)?;
    Ok::<u64, io::Error>(fs::metadata(dest)?.len())
  })();
  if written.is_err() {
    let _ = fs::remove_file(&temp);
  }
  written.map_err(why)
}

/// Why a file could not be written, in words for the person saving it.
pub(crate) fn why(error: io::Error) -> String {
  use crate::platform::{Current, Platform};
  if Current::in_use_elsewhere(&error) {
    "it is open in a different program. Close it in that program and save again, or use Save As with a different name.".into()
  } else if error.kind() == io::ErrorKind::PermissionDenied {
    // What replacing a file that another program holds open is refused with, too.
    "it is open in a different program, or it has protection from changes. Close it in that program and save again, or use Save As with a different name.".into()
  } else {
    error.to_string()
  }
}

/// Save a whole document: the request's bytes become the file `dest`.
/// Resolves to the file's new size.
#[tauri::command]
pub async fn save_whole(app: AppHandle, files: State<'_, Files>, request: Request<'_>) -> Result<u64, String> {
  let id = header(&request, "dest")?;
  let dest = files.path(id)?;
  let bytes = body(&request)?;
  files.release(&dest);
  let size = replace(&dest, |out| out.write_all(bytes))?;
  if files.chosen(id) {
    crate::recent::note(&app, &dest);
  }
  Ok(size)
}

/// Save a large document as the first `offset` bytes of the file it was
/// opened from (`source`) followed by the request's bytes. When `dest` is
/// that same file, only the new bytes are written, at `offset`: the cost
/// does not depend on the file's size. Resolves to the file's new size.
#[tauri::command]
pub async fn save_append(app: AppHandle, files: State<'_, Files>, request: Request<'_>) -> Result<u64, String> {
  let id = header(&request, "dest")?;
  let dest = files.path(id)?;
  let note = |dest: &Path| {
    if files.chosen(id) {
      crate::recent::note(&app, dest);
    }
  };
  let source = files.path(header(&request, "source")?)?;
  let offset: u64 = header(&request, "offset")?;
  let tail = body(&request)?;
  files.release(&dest);
  let same = matches!((fs::canonicalize(&dest), fs::canonicalize(&source)), (Ok(a), Ok(b)) if a == b);
  if !same {
    let size = replace(&dest, |out| {
      io::copy(&mut File::open(&source)?.take(offset), out)?;
      out.write_all(tail)
    })?;
    note(&dest);
    return Ok(size);
  }
  let size = (|| {
    let mut out = OpenOptions::new().write(true).open(&dest)?;
    if out.metadata()?.len() < offset {
      return Err(io::Error::other("the file on disk is shorter than when the program opened it"));
    }
    out.seek(SeekFrom::Start(offset))?;
    out.write_all(tail)?;
    let size = offset + tail.len() as u64;
    out.set_len(size)?;
    out.sync_all()?;
    Ok(size)
  })()
  .map_err(why)?;
  note(&dest);
  Ok(size)
}

#[cfg(test)]
mod tests {
  use super::*;

  /// An empty folder of this test's own.
  fn scratch(name: &str) -> PathBuf {
    let folder = std::env::temp_dir().join(format!("pdfed-files-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&folder);
    fs::create_dir_all(&folder).unwrap();
    folder
  }

  #[test]
  fn refuses_folder_names_that_are_empty_dots_or_absolute() {
    for part in ["", ".", "..", "...", ".. ", " . ", "/etc", "\\windows", "\\\\server\\share", "C:", "c:\\x", "C:/x"] {
      assert_eq!(folder_part(part), None, "{part:?}");
    }
  }

  #[test]
  fn makes_folder_names_safe() {
    let safe = |part: &str| folder_part(part).unwrap();
    assert_eq!(safe("Old letters"), "Old letters");
    assert_eq!(safe("a/b\\c"), "a_b_c");
    assert_eq!(safe("../up"), ".._up");
    assert_eq!(safe("A: notes?*\"<>|"), "A_ notes______");
    assert_eq!(safe("tab\there. "), "tab_here");
    assert_eq!(safe("con"), "_con");
    assert_eq!(safe("LPT1.old"), "_LPT1.old");
    assert_eq!(safe("company"), "company");
    assert_eq!(safe(&"x".repeat(300)).len(), 100);
  }

  #[test]
  fn writes_into_folders_below_the_chosen_one_and_over_nothing() {
    let root = scratch("below");
    let parts = |all: &[&str]| all.iter().map(|p| p.to_string()).collect::<Vec<_>>();
    let inner = folder_below(&root, &parts(&["Old", "Older?"])).unwrap();
    assert_eq!(save_new(&inner, "a.txt", b"one").unwrap(), "a.txt");
    // A second time the folders are used again and the file is not written over.
    let again = folder_below(&root, &parts(&["Old", "Older?"])).unwrap();
    assert_eq!(save_new(&again, "a.txt", b"two").unwrap(), "a (2).txt");
    assert_eq!(fs::read(root.join("Old/Older_/a.txt")).unwrap(), b"one");
    assert_eq!(fs::read(root.join("Old/Older_/a (2).txt")).unwrap(), b"two");

    // A file where a folder should be is left alone, and so is a folder where a file should be.
    fs::write(root.join("taken"), b"mine").unwrap();
    let beside = folder_below(&root, &parts(&["taken"])).unwrap();
    assert!(beside.ends_with("taken (2)"));
    assert_eq!(fs::read(root.join("taken")).unwrap(), b"mine");
    assert_eq!(save_new(&fs::canonicalize(&root).unwrap(), "Old", b"x").unwrap(), "Old (2)");

    assert!(folder_below(&root, &parts(&["Old", ".."])).is_err());
    assert!(folder_below(&root, &vec!["d".to_string(); DEEPEST + 1]).is_err());
    fs::remove_dir_all(&root).unwrap();
  }
}
