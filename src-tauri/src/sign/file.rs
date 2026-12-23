//! The document on disk: reading the bytes a signature covers without ever
//! holding the file in memory (documents can be gigabytes), and writing the
//! signature into the room left for it.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;

use super::keys::Hash;

/// Why something to do with the file failed: the system's reason, or one in words already.
#[derive(Debug)]
pub enum Failure {
  Io(io::Error),
  Said(String),
}

impl From<io::Error> for Failure {
  fn from(error: io::Error) -> Self {
    Failure::Io(error)
  }
}

impl Failure {
  /// In words, with 'io' saying what a failure of the system means.
  pub fn words(self, io: impl FnOnce(io::Error) -> String) -> String {
    match self {
      Failure::Io(error) => io(error),
      Failure::Said(words) => words,
    }
  }
}

/// The two stretches of a file that a /ByteRange names, checked against
/// the file's size: [start, length, start, length] as (start, length) pairs.
pub fn ranges(byte_range: [u64; 4], size: u64) -> Result<[(u64, u64); 2], String> {
  let [first, first_length, second, second_length] = byte_range;
  let first_end = first.checked_add(first_length);
  let second_end = second.checked_add(second_length);
  match (first_end, second_end) {
    (Some(first_end), Some(second_end)) if first_end <= second && second_end <= size => Ok([(first, first_length), (second, second_length)]),
    _ => Err("The bytes the signature is said to cover do not fit the document".into()),
  }
}

/// Reads stretches of a file one after another, a piece at a time.
pub struct Covered {
  file: File,
  ranges: Vec<(u64, u64)>,
  /// Bytes still to come of the first stretch in 'ranges'.
  left: u64,
}

impl Covered {
  pub fn open(path: &Path, ranges: &[(u64, u64)]) -> io::Result<Covered> {
    Ok(Covered { file: File::open(path)?, ranges: ranges.iter().rev().copied().collect(), left: 0 })
  }
}

impl Read for Covered {
  fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
    while self.left == 0 {
      match self.ranges.pop() {
        Some((start, length)) => {
          self.file.seek(SeekFrom::Start(start))?;
          self.left = length;
        }
        None => return Ok(0),
      }
    }
    let want = buffer.len().min(self.left.min(usize::MAX as u64) as usize);
    let count = self.file.read(&mut buffer[..want])?;
    if count == 0 && want > 0 {
      return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "the document is shorter than the signature says"));
    }
    self.left -= count as u64;
    Ok(count)
  }
}

/// The digest of stretches of a file.
pub fn digest(path: &Path, ranges: &[(u64, u64)], hash: Hash) -> io::Result<Vec<u8>> {
  let mut covered = Covered::open(path, ranges)?;
  let mut hasher = hash.hasher();
  let mut buffer = vec![0u8; 1 << 20];
  loop {
    match covered.read(&mut buffer) {
      Ok(0) => return Ok(hasher.finish()),
      Ok(count) => hasher.update(&buffer[..count]),
      Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
      Err(e) => return Err(e),
    }
  }
}

/// Check that the room left for a signature is as it should be: 'length'
/// zero digits starting at 'offset', between angle brackets.
pub fn check_gap(file: &mut File, offset: u64, length: u64) -> Result<(), Failure> {
  let spoiled = || Failure::Said("The place left for the signature in the document is not empty or is not where it was said to be".into());
  if offset == 0 || length == 0 || length % 2 != 0 || length > 1 << 24 {
    return Err(spoiled());
  }
  let mut gap = vec![0u8; length as usize + 2];
  file.seek(SeekFrom::Start(offset - 1))?;
  file.read_exact(&mut gap).map_err(|e| if e.kind() == io::ErrorKind::UnexpectedEof { spoiled() } else { Failure::Io(e) })?;
  let digits = &gap[1..gap.len() - 1];
  if gap[0] != b'<' || gap[gap.len() - 1] != b'>' || digits.iter().any(|digit| *digit != b'0') {
    return Err(spoiled());
  }
  Ok(())
}

/// Write a signature as hexadecimal digits into the room left for it, in
/// place: nothing else of the file is touched, and the zeros after the
/// signature stay as padding.
pub fn write_signature(path: &Path, offset: u64, length: u64, signature: &[u8]) -> Result<(), Failure> {
  let mut file = OpenOptions::new().read(true).write(true).open(path)?;
  check_gap(&mut file, offset, length)?;
  if signature.len() as u64 * 2 > length {
    return Err(Failure::Said(format!(
      "The signature needs {} bytes and the document left room for {}. Sign again leaving more room for the signature.",
      signature.len(),
      length / 2
    )));
  }
  let digits: Vec<u8> = signature.iter().flat_map(|byte| [b"0123456789abcdef"[(byte >> 4) as usize], b"0123456789abcdef"[(byte & 15) as usize]]).collect();
  file.seek(SeekFrom::Start(offset))?;
  file.write_all(&digits)?;
  file.sync_all()?;
  Ok(())
}
