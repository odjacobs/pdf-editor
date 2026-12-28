//! Audio and video that the webview cannot play, or that a document keeps in
//! a file beside itself. Names and paths come from the document, so only
//! files that are audio or video by their ending are written, opened or read:
//! a PDF must not be able to have a program run or any other file read.

use std::{
  fs,
  path::{Component, Path, PathBuf},
  time::{Duration, SystemTime, UNIX_EPOCH},
};

use tauri::{
  State,
  ipc::{InvokeBody, Request, Response},
};

use crate::files::Files;

/// The endings the page's own list names (src/engine/media-formats.ts).
const EXTENSIONS: &[&str] = &[
  "mp4", "m4v", "mov", "webm", "ogv", "mkv", "avi", "wmv", "asf", "mpg", "mpeg", "3gp", "3g2", "flv", "mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "weba",
  "flac", "aif", "aiff", "au", "wma", "mid", "midi",
];

/// The most that is read from a file beside a document.
const LARGEST: u64 = 2 << 30;

fn is_media(path: &Path) -> bool {
  path.extension().and_then(|e| e.to_str()).is_some_and(|e| EXTENSIONS.iter().any(|known| e.eq_ignore_ascii_case(known)))
}

/// Whether `name` is the name of an audio or video file and nothing more.
fn clip_name(name: &str) -> bool {
  let reserved = |c: char| c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|');
  !name.is_empty() && name.len() <= 200 && !name.starts_with('.') && !name.chars().any(reserved) && is_media(Path::new(name))
}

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

/// Temporary clips older than this are cleared away when another is made.
const KEPT: Duration = Duration::from_secs(24 * 60 * 60);

fn clear_old(folder: &Path) {
  let Ok(entries) = fs::read_dir(folder) else { return };
  for entry in entries.flatten() {
    let old = entry.metadata().and_then(|m| m.modified()).is_ok_and(|at| at.elapsed().is_ok_and(|age| age > KEPT));
    if old {
      // A player may still hold one open; it goes another time.
      let _ = fs::remove_dir_all(entry.path());
    }
  }
}

/// Write a clip into a folder of its own under the system's temporary folder.
fn write_temporary(root: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
  if !clip_name(name) {
    return Err("That is not the name of an audio or video file".into());
  }
  fs::create_dir_all(root).map_err(|e| e.to_string())?;
  clear_old(root);
  let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
  let folder = root.join(format!("{}-{stamp}", std::process::id()));
  fs::create_dir(&folder).map_err(|e| e.to_string())?;
  let path = folder.join(name);
  fs::write(&path, bytes).map_err(|e| e.to_string())?;
  Ok(path)
}

/// Hand a clip (the request's bytes) to the program the system opens its kind with.
#[tauri::command]
pub async fn open_clip(request: Request<'_>) -> Result<(), String> {
  let name = request.headers().get("name").and_then(|v| v.to_str().ok()).and_then(unescaped).ok_or("The clip has no name")?;
  let InvokeBody::Raw(bytes) = request.body() else {
    return Err("The program did not receive the clip".into());
  };
  let path = write_temporary(&std::env::temp_dir().join("pdf-editor-clips"), &name, bytes)?;
  tauri_plugin_opener::open_path(path, None::<&str>).map_err(|e| e.to_string())
}

/// The file `relative` names within `folder`, if it is audio or video and really is in there.
fn beside(folder: &Path, relative: &str) -> Result<PathBuf, String> {
  let asked = Path::new(relative);
  let plain = !relative.contains(':') && !relative.starts_with(['/', '\\']) && asked.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir));
  if !plain || !is_media(asked) {
    return Err("The program can play only audio and video files in the folder of the document".into());
  }
  // Links can lead anywhere: where the file really is decides.
  let folder = folder.canonicalize().map_err(|e| e.to_string())?;
  let file = folder.join(asked).canonicalize().map_err(|_| format!("{relative} is not in the folder of the document"))?;
  if !file.starts_with(&folder) || !is_media(&file) {
    return Err("The program can play only audio and video files in the folder of the document".into());
  }
  Ok(file)
}

/// The bytes of a clip kept in a file beside the open document `id`.
#[tauri::command]
pub async fn read_beside(files: State<'_, Files>, id: u32, path: String) -> Result<Response, String> {
  let document = files.path(id)?;
  let file = beside(document.parent().ok_or("The document has no folder")?, &path)?;
  if fs::metadata(&file).map_err(|e| e.to_string())?.len() > LARGEST {
    return Err("The clip is too large to play in the program".into());
  }
  fs::read(&file).map(Response::new).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn only_media_is_written_for_the_system_to_open() {
    let root = tempfile::tempdir().unwrap();
    let path = write_temporary(root.path(), "a film.MP4", b"x").unwrap();
    assert_eq!(fs::read(path).unwrap(), b"x");
    for name in ["run.exe", "a.mp4.bat", "..\\a.mp4", "../a.mp4", "a.m3u", ".mp4", "a.mp4:b.exe"] {
      assert!(write_temporary(root.path(), name, b"x").is_err(), "{name}");
    }
  }

  #[test]
  fn only_media_within_the_folder_is_read() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("doc");
    fs::create_dir_all(folder.join("media")).unwrap();
    fs::write(folder.join("media").join("a.wav"), b"x").unwrap();
    fs::write(folder.join("notes.txt"), b"x").unwrap();
    fs::write(root.path().join("out.wav"), b"x").unwrap();
    assert!(beside(&folder, "media/a.wav").is_ok());
    assert!(beside(&folder, "./media/a.wav").is_ok());
    for path in ["../out.wav", "media/../../out.wav", "/out.wav", "C:/out.wav", "\\\\host\\share\\a.wav", "notes.txt", "gone.wav"] {
      assert!(beside(&folder, path).is_err(), "{path}");
    }
  }
}
