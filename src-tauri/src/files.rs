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

/// Write the request's bytes as a new file called `name` in the folder `dest`.
/// Nothing is ever written over: a name already taken gets a number after it.
/// Resolves to the name used.
#[tauri::command]
pub async fn save_in_folder(files: State<'_, Files>, request: Request<'_>) -> Result<String, String> {
  let folder = files.path(header(&request, "dest")?)?;
  let name = unescaped(&header::<String>(&request, "name")?).filter(|name| plain_name(name)).ok_or("That is not a usable file name")?;
  if !folder.is_dir() {
    return Err("That folder is no longer there".into());
  }
  let bytes = body(&request)?;
  let (stem, extension) = match name.rfind('.') {
    Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
    _ => (name.as_str(), ""),
  };
  for attempt in 1..1000 {
    let candidate = if attempt == 1 { name.clone() } else { format!("{stem} ({attempt}){extension}") };
    match fs::OpenOptions::new().write(true).create_new(true).open(folder.join(&candidate)) {
      Ok(mut out) => {
        out.write_all(bytes).and_then(|_| out.sync_all()).map_err(|e| e.to_string())?;
        return Ok(candidate);
      }
      Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
      Err(e) => return Err(e.to_string()),
    }
  }
  Err("Too many files with that name are already in the folder".into())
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
      Some(("from", value)) => from = value.parse().map_err(|_| "Bad range".to_string())?,
      Some(("to", value)) => to = value.parse().map_err(|_| "Bad range".to_string())?,
      Some(("block", value)) => block = value.parse().map_err(|_| "Bad block size".to_string())?,
      Some(("at", value)) => at = value,
      _ => {}
    }
  }
  if block > 0 {
    let files = app.state::<Files>();
    let mut all = Vec::new();
    for number in at.split(',').filter(|n| !n.is_empty()) {
      let n: u64 = number.parse().map_err(|_| "Bad block number".to_string())?;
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
    .ok_or_else(|| format!("The save request has no usable {name}"))
}

fn body<'a>(request: &'a Request<'_>) -> Result<&'a [u8], String> {
  match request.body() {
    InvokeBody::Raw(bytes) => Ok(bytes),
    _ => Err("The save request has no bytes".into()),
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
    "it is open in another program. Close it there and save again, or use Save As to save under another name.".into()
  } else if error.kind() == io::ErrorKind::PermissionDenied {
    // What replacing a file that another program holds open is refused with, too.
    "it is open in another program, or is protected from changes. Close it there and save again, or use Save As to save under another name.".into()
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
      return Err(io::Error::other("the file on disk is shorter than when it was opened"));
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
