//! Everything the app needs from the operating system goes through the
//! `Platform` trait. Each system has one module implementing it, chosen
//! when the app is compiled; nothing outside this folder may name a system
//! (`npm run lint:platform` checks). Supporting another system means writing
//! its module here, and nothing else.

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub use windows::Windows as Current;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use macos::MacOs as Current;

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
mod unsupported;
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub use unsupported::Unsupported as Current;

use std::path::PathBuf;

use crate::sign::{KeyKind, Signer, Trust, TrustAnswer, TrustStore};

/// What the system makes of a certificate: the certificates from it up to
/// an authority as the system found them (the certificate itself first,
/// each in DER), and whether the system trusts where they lead.
pub struct SystemChain {
  pub certificates: Vec<Vec<u8>>,
  pub trust: Trust,
  /// In words, what was found and how it was looked for.
  pub detail: String,
}

/// Menu entries the app answers itself. Quitting closes the window, so that
/// unsaved changes are asked about first.
pub const MENU_QUIT: &str = "quit";
/// Undo and redo belong to the document, or to a text box while one is being typed in: the page knows which.
pub const MENU_UNDO: &str = "undo";
pub const MENU_REDO: &str = "redo";

pub trait Platform {
  /// The certificates in the user's own certificate store that have a
  /// private key, each in DER. The keys stay where they are.
  fn store_certificates() -> Vec<Vec<u8>> {
    Vec::new()
  }

  /// Sign a SHA-256 digest with the private key of one of those
  /// certificates, without the key leaving the store; the system asks for
  /// a smart card's PIN itself. An RSA key answers with a PKCS#1 v1.5
  /// signature, an elliptic-curve key with an ECDSA signature in DER.
  fn store_sign(_certificate: &[u8], _kind: KeyKind, _digest: &[u8; 32]) -> Result<Vec<u8>, String> {
    Err("Signing with a certificate that the system keeps is not available on this system".into())
  }

  /// Ask the system where a certificate leads and whether it trusts that,
  /// as things stood at 'at' (seconds since 1970). 'chain' is the
  /// certificate first, then any others that may help. Revocation is not
  /// checked.
  fn system_chain(_chain: &[Vec<u8>], _at: i64) -> SystemChain {
    SystemChain {
      certificates: Vec::new(),
      trust: Trust::Unknown,
      detail: "Whether this computer trusts the signer's certificate could not be checked: asking the system for its trusted authorities is not available on this system.".into(),
    }
  }

  /// Have the app's windows asked about unsaved changes when the system is
  /// told to end the app by a way that passes the windows by (on macOS: Quit
  /// in the Dock, logging out, shutting down). Called once, as the app starts.
  /// Nothing to do where ending the app always means closing its windows.
  fn ask_before_quitting(_app: &tauri::AppHandle) {}

  /// The menu bar as the app starts, on a system that gives every app one
  /// of its own outside the window: what such a system expects of any app.
  /// The page puts the app's own menus there once it is up, with entries of
  /// the same names (src/platform/menu.ts). An entry made with one of the
  /// `MENU_` names is answered by the shell when chosen: see `menu_chosen`
  /// in lib.rs.
  fn menu(_app: &tauri::AppHandle) -> tauri::Result<Option<tauri::menu::Menu<tauri::Wry>>> {
    Ok(None)
  }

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

/// Signs with a certificate's key that stays in the system's store.
pub struct StoreSigner {
  pub certificate: Vec<u8>,
  pub kind: KeyKind,
}

impl Signer for StoreSigner {
  fn kind(&self) -> KeyKind {
    self.kind
  }

  fn sign_sha256(&self, digest: &[u8; 32]) -> Result<Vec<u8>, String> {
    Current::store_sign(&self.certificate, self.kind, digest)
  }
}

/// The system's own judgement of which authorities are trusted.
pub struct SystemTrust;

impl TrustStore for SystemTrust {
  fn check(&self, chain: &[Vec<u8>], at: i64) -> TrustAnswer {
    let found = Current::system_chain(chain, at);
    TrustAnswer { trust: found.trust, detail: found.detail }
  }
}
