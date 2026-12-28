//! What the page can ask for. Private keys never cross to the page: it
//! knows an identity by a name that stands for it during this run.

use std::collections::HashMap;
use std::fs;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use zeroize::Zeroizing;

use super::certs::Cert;
use super::keys::Hash;
use super::{Identity, NewIdentity, SignatureCheck, TrustStore, cms, file, pfx, time, tsp, verify};
use crate::files::{self, Files, Picked};
use crate::platform::{Current, Platform, StoreSigner, SystemTrust};

/// The identities opened from files in this run, by the name the page knows each by.
#[derive(Default)]
pub struct Identities(Mutex<(u32, HashMap<String, pfx::Opened>)>);

impl Identities {
  fn keep(&self, opened: pfx::Opened) -> Result<Identity, String> {
    let mut held = self.0.lock().unwrap();
    held.0 += 1;
    let id = format!("file-{}", held.0);
    let identity = opened.chain.first().ok_or("There is no certificate")?.identity(id.clone(), "file", time::now());
    held.1.insert(id, opened);
    Ok(identity)
  }
}

/// A store certificate is known to the page by its fingerprint.
fn store_id(cert: &Cert) -> String {
  format!("store-{}", cert.fingerprint())
}

fn store_certificates() -> Vec<Cert> {
  Current::store_certificates().iter().filter_map(|der| Cert::parse(der).ok()).collect()
}

/// Ask the user for a certificate file (.pfx or .p12) to sign with.
#[tauri::command]
pub async fn pick_identity_file(app: AppHandle, files: State<'_, Files>) -> Result<Option<Picked>, String> {
  match app.dialog().file().add_filter("Certificate files", &["pfx", "p12"]).blocking_pick_file() {
    Some(picked) => Ok(Some(files.add(picked.into_path().map_err(|e| e.to_string())?))),
    None => Ok(None),
  }
}

/// The identities there are to sign with: those the system keeps, then those opened from files in this run.
#[tauri::command]
pub async fn sign_identities(identities: State<'_, Identities>) -> Result<Vec<Identity>, String> {
  Ok(list(&identities))
}

pub fn list(identities: &Identities) -> Vec<Identity> {
  let now = time::now();
  let mut all: Vec<Identity> = store_certificates().iter().map(|cert| cert.identity(store_id(cert), "store", now)).collect();
  let held = identities.0.lock().unwrap();
  let mut opened: Vec<(u32, Identity)> = held
    .1
    .iter()
    .filter_map(|(id, opened)| Some((id.strip_prefix("file-")?.parse().ok()?, opened.chain.first()?.identity(id.clone(), "file", now))))
    .collect();
  opened.sort_by_key(|(number, _)| *number);
  all.extend(opened.into_iter().map(|(_, identity)| identity));
  all
}

/// Open the identity in a .pfx or .p12 file the user picked ('file' is its number, as from 'pick_identity_file').
#[tauri::command]
pub async fn sign_open_identity(files: State<'_, Files>, identities: State<'_, Identities>, file: u32, password: String) -> Result<Identity, String> {
  open_identity(&files, &identities, file, Zeroizing::new(password))
}

pub fn open_identity(files: &Files, identities: &Identities, file: u32, password: Zeroizing<String>) -> Result<Identity, String> {
  let path = files.path(file)?;
  if fs::metadata(&path).map_err(|e| e.to_string())?.len() > 16 << 20 {
    return Err("That file is too large for a certificate file".into());
  }
  let data = Zeroizing::new(fs::read(&path).map_err(|e| e.to_string())?);
  identities.keep(pfx::read(&data, &password)?)
}

/// Make a self-signed identity and write it, protected by 'password', as the .pfx file 'dest' (a file's number, as from 'pick_save').
#[tauri::command]
pub async fn sign_create_identity(files: State<'_, Files>, identities: State<'_, Identities>, new: NewIdentity, password: String, dest: u32) -> Result<Identity, String> {
  create_identity(&files, &identities, &new, Zeroizing::new(password), dest)
}

pub fn create_identity(files: &Files, identities: &Identities, new: &NewIdentity, password: Zeroizing<String>, dest: u32) -> Result<Identity, String> {
  if password.is_empty() {
    return Err("Type a password to protect the certificate file".into());
  }
  let dest = files.path(dest)?;
  let opened = pfx::create(new, time::now())?;
  let bytes = Zeroizing::new(pfx::write(&opened, &password)?);
  files.release(&dest);
  files::replace(&dest, |out| std::io::Write::write_all(out, &bytes)).map_err(|why| format!("The program cannot save the certificate file: {why}"))?;
  identities.keep(opened)
}

/// Forget an identity opened from a file; its key is wiped from memory.
#[tauri::command]
pub async fn sign_forget_identity(identities: State<'_, Identities>, id: String) -> Result<(), String> {
  forget(&identities, &id);
  Ok(())
}

pub fn forget(identities: &Identities, id: &str) {
  identities.0.lock().unwrap().1.remove(id);
}

/// Where the signature's hexadecimal digits go in the file, and how many there is room for.
#[derive(Deserialize)]
pub struct Gap {
  offset: u64,
  length: u64,
}

#[cfg(test)]
impl Gap {
  pub fn offset(&self) -> u64 {
    self.offset
  }
  pub fn length(&self) -> u64 {
    self.length
  }
}

#[derive(Serialize, Debug)]
pub struct Signed {
  /// The time a time authority vouched for (ISO 8601), when one was asked.
  pub timestamp: Option<String>,
  pub warnings: Vec<String>,
}

/// Sign a document prepared for signing, where it lies on disk: digest the
/// bytes 'byte_range' covers, sign with the identity, have the signature
/// stamped by the time authority at 'tsa_url' if one is given, and write
/// the signature into the room 'contents'. When anything fails, the time
/// authority included, nothing is written and the file is as it was.
#[tauri::command]
pub async fn sign_file(
  files: State<'_, Files>,
  identities: State<'_, Identities>,
  file: u32,
  byte_range: [u64; 4],
  contents: Gap,
  identity: String,
  tsa_url: Option<String>,
) -> Result<Signed, String> {
  sign(&files, &identities, file, byte_range, &contents, &identity, tsa_url.as_deref())
}

pub fn sign(files: &Files, identities: &Identities, file: u32, byte_range: [u64; 4], contents: &Gap, identity: &str, tsa_url: Option<&str>) -> Result<Signed, String> {
  let path = files.path(file)?;
  let unreadable = |e: std::io::Error| format!("The program cannot read the document: {e}");
  let size = fs::metadata(&path).map_err(unreadable)?.len();
  let ranges = file::ranges(byte_range, size)?;
  let mut warnings = Vec::new();
  // The digits must lie outside what is signed, or writing them would undo the signature.
  let digits_end = contents.offset.saturating_add(contents.length);
  if ranges.iter().any(|(start, length)| *length > 0 && *start < digits_end && start + length > contents.offset) {
    return Err("The bytes to sign include the space for the signature".into());
  }
  // What readers expect: all of the file is covered but the signature and its two angle brackets.
  if ranges[0] != (0, contents.offset.saturating_sub(1)) || ranges[1].0 != digits_end.saturating_add(1) || ranges[1].0 + ranges[1].1 != size {
    warnings.push("The signature does not cover all of the document outside the signature. Other programs can reject it.".into());
  }
  file::check_gap(&mut fs::File::open(&path).map_err(unreadable)?, contents.offset, contents.length).map_err(|failure| failure.words(unreadable))?;
  let covered = || file::Covered::open(&path, &ranges).map_err(unreadable);

  let now = time::now();
  let mut signature = if identity.starts_with("store-") {
    let certificate = store_certificates().into_iter().find(|cert| store_id(cert) == identity).ok_or("That certificate is not in the certificate store of the system now")?;
    let kind = certificate.key_kind().ok_or("This version cannot sign with the type of key in that certificate")?;
    warnings.extend(certificate.warnings(now));
    // The certificates above it, as the system finds them, go into the signature too.
    let above = Current::system_chain(std::slice::from_ref(&certificate.der), now).certificates;
    let mut chain = vec![certificate.clone()];
    chain.extend(above.iter().skip(1).filter_map(|der| Cert::parse(der).ok()));
    cms::sign_reader(covered()?, &StoreSigner { certificate: certificate.der.clone(), kind }, &chain)?
  } else {
    let held = identities.0.lock().unwrap();
    let opened = held.1.get(identity).ok_or("That certificate is not open now")?;
    warnings.extend(opened.chain.first().map(|cert| cert.warnings(now)).unwrap_or_default());
    cms::sign_reader(covered()?, &opened.key, &opened.chain)?
  };

  let mut timestamp = None;
  if let Some(url) = tsa_url.map(str::trim).filter(|url| !url.is_empty()) {
    let token = tsp::fetch(url, signature.value()).map_err(|why| format!("No timestamp could be had: {why}. Nothing was written to the document; it can be signed without a timestamp instead."))?;
    signature.add_timestamp(&token.der);
    timestamp = Some(time::iso(token.time));
  }
  let der = signature.to_der();
  // Before anything is written: the signature must check against its own certificate (a key that is not the
  // certificate's would show here). The digest is the one already made; the document is not read again.
  let digest = *signature.digest();
  let own_digest = |hash: Hash| if hash == Hash::Sha256 { Ok(digest.to_vec()) } else { Err("another digest".to_string()) };
  if !verify::check_cms(&der, Some(&own_digest)).is_ok_and(|core| core.intact()) {
    return Err("The new signature does not agree with the certificate. The program wrote nothing into the document.".into());
  }
  files.release(&path);
  file::write_signature(&path, contents.offset, contents.length, &der).map_err(|failure| failure.words(|e| format!("The program cannot write the signature into the document: {}", files::why(e))))?;
  Ok(Signed { timestamp, warnings })
}

/// A signature as the page sends it: hexadecimal digits, or a list of byte values.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum Bytes {
  Hex(String),
  List(Vec<u8>),
}

impl Bytes {
  pub fn bytes(self) -> Result<Vec<u8>, String> {
    match self {
      Bytes::List(bytes) => Ok(bytes),
      Bytes::Hex(text) => {
        let digits: Vec<u8> = text.bytes().filter(|c| !c.is_ascii_whitespace()).collect();
        let value = |digit: u8| (digit as char).to_digit(16).map(|value| value as u8);
        digits.chunks(2).map(|pair| Some(value(pair[0])? << 4 | value(*pair.get(1)?)?)).collect::<Option<Vec<u8>>>().ok_or_else(|| "it is not written in hexadecimal digits".to_string())
      }
    }
  }
}

/// Check one signature of a document on disk. 'byte_range' and 'contents'
/// are the signature dictionary's /ByteRange and /Contents, 'sub_filter'
/// its /SubFilter, and 'date' its /M (ISO 8601) when it has one. Trust is
/// the system's; revocation is not checked.
#[tauri::command]
pub async fn sign_verify(files: State<'_, Files>, file: u32, byte_range: Option<[u64; 4]>, contents: Bytes, sub_filter: String, date: Option<String>) -> Result<SignatureCheck, String> {
  check(&files, file, byte_range, contents, &sub_filter, date.as_deref(), &SystemTrust)
}

pub fn check(files: &Files, file: u32, byte_range: Option<[u64; 4]>, contents: Bytes, sub_filter: &str, date: Option<&str>, store: &dyn TrustStore) -> Result<SignatureCheck, String> {
  let path = files.path(file)?;
  let unreadable = |why: String| Ok(SignatureCheck::unreadable(format!("The program cannot read the signature: {why}.")));
  let Some(byte_range) = byte_range else { return unreadable("it does not identify the bytes of the document that it covers".into()) };
  let contents = match contents.bytes() {
    Ok(contents) => contents,
    Err(why) => return unreadable(why),
  };
  let size = fs::metadata(&path).map_err(|e| format!("The program cannot read the document: {e}"))?.len();
  let ranges = match file::ranges(byte_range, size) {
    Ok(ranges) => ranges,
    Err(_) => return unreadable("the bytes that it gives as covered do not agree with the document".into()),
  };
  let covered = |hash: Hash| file::digest(&path, &ranges, hash).map_err(|e| format!("the program cannot read the document ({e})"));
  let stated = date.and_then(time::from_iso);
  Ok(verify::verify(&covered, &contents, sub_filter, stated, store, time::now()))
}

