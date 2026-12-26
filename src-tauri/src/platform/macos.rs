use super::{MENU_QUIT, MENU_REDO, MENU_UNDO, Platform, SystemChain};
use crate::sign::certs::Cert;
use crate::sign::{KeyKind, Trust};
use core_foundation::date::CFDate;
use core_foundation::error::CFError;
use security_framework::certificate::SecCertificate;
use security_framework::identity::SecIdentity;
use security_framework::item::{ItemClass, ItemSearchOptions, Limit, Reference, SearchResult};
use security_framework::key::Algorithm;
use security_framework::policy::SecPolicy;
use security_framework::trust::SecTrust;
use std::path::PathBuf;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};

pub struct MacOs;

/// The keychain's answers when the user turns a request for a key down: "cancelled", and "not allowed" after Deny.
const CANCELLED: [isize; 2] = [-128, -25293];
/// A certificate's time had passed, or had not come.
const EXPIRED: [isize; 2] = [-67818, -67819];
const REVOKED: isize = -67820;

impl Platform for MacOs {
  fn font_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = ["/System/Library/Fonts", "/System/Library/Fonts/Supplemental", "/Library/Fonts"].into_iter().map(PathBuf::from).collect();
    // Fonts installed for one user only.
    if let Some(home) = std::env::var_os("HOME") {
      dirs.push(PathBuf::from(home).join("Library").join("Fonts"));
    }
    // Fonts the system fetched when they were first wanted, each in a folder of its own.
    let fetched = std::fs::read_dir("/System/Library/AssetsV2").into_iter().flatten().flatten();
    for kind in fetched.filter(|kind| kind.file_name().to_string_lossy().starts_with("com_apple_MobileAsset_Font")) {
      for asset in std::fs::read_dir(kind.path()).into_iter().flatten().flatten() {
        let data = asset.path().join("AssetData");
        if data.is_dir() {
          dirs.push(data);
        }
      }
    }
    dirs
  }

  fn ask_before_quitting(app: &tauri::AppHandle) {
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{msg_send, sel};
    use tauri::Manager;
    static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();
    const CANCEL: usize = 0;
    const NOW: usize = 1;
    /// The system asks whether the app may end. With windows open, they are
    /// closed instead, each asking about its unsaved changes; the app ends
    /// with the last of them. With none, this is that ending.
    extern "C-unwind" fn should_terminate(_this: &AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> usize {
      let Some(app) = APP.get() else { return NOW };
      let windows = app.webview_windows();
      if windows.is_empty() {
        return NOW;
      }
      for window in windows.values() {
        let _ = window.close();
      }
      CANCEL
    }
    if APP.set(app.clone()).is_err() {
      return;
    }
    // The shell's own answer to the system has no such question in it, so it is added to the object the shell made.
    unsafe {
      let Some(class) = AnyClass::get(c"NSApplication") else { return };
      let shared: *mut AnyObject = msg_send![class, sharedApplication];
      let delegate: *mut AnyObject = msg_send![shared, delegate];
      let Some(delegate) = delegate.as_ref() else { return };
      let imp: Imp = std::mem::transmute(should_terminate as extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> usize);
      objc2::ffi::class_addMethod(delegate.class() as *const AnyClass as *mut AnyClass, sel!(applicationShouldTerminate:), imp, c"Q@:@".as_ptr());
    }
  }

  fn menu(app: &tauri::AppHandle) -> tauri::Result<Option<Menu<tauri::Wry>>> {
    let name = app.package_info().name.clone();
    let line = || PredefinedMenuItem::separator(app);
    let own = Submenu::with_items(
      app,
      &name,
      true,
      &[
        &PredefinedMenuItem::about(app, None, None)?,
        &line()?,
        &PredefinedMenuItem::services(app, None)?,
        &line()?,
        &PredefinedMenuItem::hide(app, None)?,
        &PredefinedMenuItem::hide_others(app, None)?,
        &PredefinedMenuItem::show_all(app, None)?,
        &line()?,
        // Not the system's own Quit, which would end the app with unsaved changes unasked about.
        &MenuItem::with_id(app, MENU_QUIT, format!("Quit {name}"), true, Some("Cmd+Q"))?,
      ],
    )?;
    // Without these entries the web view gets no cut, copy, paste or select all from the keyboard.
    let edit = Submenu::with_items(
      app,
      "Edit",
      true,
      &[
        &MenuItem::with_id(app, MENU_UNDO, "Undo", true, Some("Cmd+Z"))?,
        &MenuItem::with_id(app, MENU_REDO, "Redo", true, Some("Cmd+Shift+Z"))?,
        &line()?,
        &PredefinedMenuItem::cut(app, None)?,
        &PredefinedMenuItem::copy(app, None)?,
        &PredefinedMenuItem::paste(app, None)?,
        &PredefinedMenuItem::select_all(app, None)?,
      ],
    )?;
    let window = Submenu::with_items(app, "Window", true, &[&PredefinedMenuItem::minimize(app, None)?, &PredefinedMenuItem::maximize(app, Some("Zoom"))?])?;
    window.set_as_windows_menu_for_nsapp()?;
    Menu::with_items(app, &[&own, &edit, &window]).map(Some)
  }

  fn in_use_elsewhere(error: &std::io::Error) -> bool {
    // Busy, and a program file that is running. Another program merely having a document open stops nothing here.
    matches!(error.raw_os_error(), Some(16 | 26))
  }

  fn store_certificates() -> Vec<Vec<u8>> {
    identities().iter().filter_map(|identity| identity.certificate().ok()).map(|certificate| certificate.to_der()).collect()
  }

  fn store_sign(certificate: &[u8], kind: KeyKind, digest: &[u8; 32]) -> Result<Vec<u8>, String> {
    let identity = identities()
      .into_iter()
      .find(|identity| identity.certificate().is_ok_and(|found| found.to_der() == certificate))
      .ok_or("That certificate is no longer in the keychain")?;
    // The key is used where it is kept: nothing of it is read out. The system asks the user whether this app may use it, and for a smart card's PIN.
    let key = identity.private_key().map_err(|e| format!("The private key of this certificate could not be found. If it is on a smart card or a token, connect it and try again. ({e})"))?;
    // Both kinds are given the digest as it is; an elliptic-curve signature comes back in DER already.
    let algorithm = match kind {
      KeyKind::Rsa => Algorithm::RSASignatureDigestPKCS1v15SHA256,
      KeyKind::Ecdsa => Algorithm::ECDSASignatureDigestX962SHA256,
    };
    key.create_signature(algorithm, digest).map_err(|e| key_problem(&e))
  }

  fn system_chain(chain: &[Vec<u8>], at: i64) -> SystemChain {
    const HOW: &str = "This is the judgement of macOS, from the certificates in the signature and those this computer has; none were fetched from the network.";
    let unknown = |why: &str| SystemChain { certificates: Vec::new(), trust: Trust::Unknown, detail: format!("Whether this computer trusts the certificate could not be checked: {why}.") };
    if chain.is_empty() {
      return unknown("there is no certificate");
    }
    // The certificate itself must be readable; one of the others that is not is left out.
    let Ok(leaf) = SecCertificate::from_der(&chain[0]) else { return unknown("macOS could not read the certificate") };
    let mut given = vec![leaf];
    given.extend(chain[1..].iter().filter_map(|der| SecCertificate::from_der(der).ok()));
    // The plain policy: a chain of sound certificates up to a trusted authority, for no purpose in particular.
    let Ok(mut trust) = SecTrust::create_with_certificates(&given, &[SecPolicy::create_x509()]) else {
      return unknown("macOS could not follow the certificate to its issuers");
    };
    // macOS counts time in seconds from the start of 2001.
    let time = CFDate::new((at.max(0) - 978_307_200) as f64);
    // Missing issuers are not fetched from addresses inside certificates, and nothing is asked about revocation.
    if trust.set_trust_verify_date(&time).is_err() || trust.set_network_fetch_allowed(false).is_err() {
      return unknown("macOS could not be told how to judge the chain of certificates");
    }
    let verdict = trust.evaluate_with_error();
    let certificates: Vec<Vec<u8>> = trust.chain().iter().map(SecCertificate::to_der).collect();
    let top = certificates.last().and_then(|der| Cert::parse(der).ok());
    let top_name = top.as_ref().map(Cert::name).unwrap_or_else(|| "an authority".into());
    let alone = certificates.len() < 2;
    let (trust, found) = match verdict {
      Ok(()) => (Trust::Trusted, if alone { "The certificate is itself among those this computer trusts.".to_string() } else { format!("The certificate leads to {top_name}, an authority this computer trusts.") }),
      Err(error) if EXPIRED.contains(&error.code()) => (Trust::Expired, "A certificate in the chain was not valid at that time.".to_string()),
      Err(error) if error.code() == REVOKED => (Trust::Revoked, "A certificate in the chain was withdrawn by its issuer, as far as this computer already knows.".to_string()),
      // macOS gives one answer for every other way a chain falls short; where the chain stops says which it was.
      Err(error) => match &top {
        Some(top) if top.self_issued() && alone => (Trust::Untrusted, "The certificate is self-signed (issued by its own holder) and is not among those this computer trusts.".to_string()),
        Some(top) if top.self_issued() => (Trust::Untrusted, format!("The certificate leads to {top_name}, which this computer does not trust.")),
        Some(top) => (Trust::Untrusted, format!("The certificate leads to no authority: the certificate of its issuer ({}) is neither in the signature nor on this computer.", top.issuer_text())),
        None => (Trust::Untrusted, format!("macOS does not accept the chain of certificates: {}", error.description())),
      },
    };
    SystemChain { certificates, trust, detail: format!("{found} {HOW}") }
  }
}

/// The certificates in the user's keychains that have a private key, each with the way to that key. Asking does not touch the keys.
fn identities() -> Vec<SecIdentity> {
  let found = ItemSearchOptions::new().class(ItemClass::identity()).load_refs(true).limit(Limit::All).search().unwrap_or_default();
  found
    .into_iter()
    .filter_map(|result| match result {
      SearchResult::Ref(Reference::Identity(identity)) => Some(identity),
      _ => None,
    })
    .collect()
}

/// Why a key could not be used, in words.
fn key_problem(error: &CFError) -> String {
  if CANCELLED.contains(&error.code()) {
    "Signing was cancelled".into()
  } else {
    format!("The system could not sign with this certificate's key: {}", error.description())
  }
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::sign::certs::{self, CertSpec};
  use crate::sign::keys::{self, Hash, MemoryKey};
  use crate::sign::{NewKey, Signer, cms, time, verify};

  fn self_signed(spki: &[u8], signer: &dyn Signer) -> Cert {
    let now = time::now();
    let spec = CertSpec {
      subject: &certs::name(&[("2.5.4.3", "Made For A Test")]),
      spki,
      not_before: now - 60,
      not_after: now + 86400,
      authority: false,
      key_usage: certs::DIGITAL_SIGNATURE,
      email: None,
      extended_usage: &[],
    };
    Cert::parse(&certs::make(&spec, None, signer).unwrap()).unwrap()
  }

  #[test]
  fn macos_does_not_trust_a_certificate_made_here() {
    let key = MemoryKey::generate(NewKey::P256).unwrap();
    let certificate = self_signed(&key.public_key().unwrap(), &key);
    let answer = MacOs::system_chain(&[certificate.der.clone()], time::now());
    println!("{}", answer.detail);
    assert_eq!(answer.trust, Trust::Untrusted);
    assert_eq!(answer.certificates, vec![certificate.der]);
  }

  /// Reads the system's own trusted authorities (nothing is changed): each is read by the pure code, and
  /// macOS says of one of its own that it is trusted, and that it was not before its time.
  #[test]
  fn macos_trusts_its_own_authorities() {
    let now = time::now();
    let roots: Vec<Vec<u8>> = SecTrust::copy_anchor_certificates().expect("the trusted authorities").iter().map(SecCertificate::to_der).collect();
    let read: Vec<Cert> = roots.iter().filter_map(|der| Cert::parse(der).ok()).collect();
    let own = read.iter().filter(|cert| cert.self_issued() && cert.signed_by(cert) == Some(true)).count();
    let wrong = read.iter().filter(|cert| cert.self_issued() && cert.signed_by(cert) == Some(false)).count();
    println!("{} trusted authorities, {} read, {own} of them with a signature of their own that checks, {wrong} with one that does not, the rest of a kind not checked here", roots.len(), read.len());
    assert_eq!(wrong, 0);
    assert_eq!(read.len(), roots.len());
    assert!(own * 10 >= read.len() * 8, "most authorities' own signatures should check");
    // Some authorities are kept on for old signatures only; one that is trusted today is looked for.
    let (current, answer) = read
      .iter()
      .filter(|cert| cert.valid_at(now) && cert.self_issued())
      .map(|cert| (cert, MacOs::system_chain(&[cert.der.clone()], now)))
      .find(|(_, answer)| answer.trust == Trust::Trusted)
      .expect("an authority that is trusted today");
    println!("{}: {}", current.name(), answer.detail);
    assert_eq!(answer.certificates, vec![current.der.clone()]);
    let long_ago = MacOs::system_chain(&[current.der.clone()], 0);
    println!("in 1970: {}", long_ago.detail);
    assert_eq!(long_ago.trust, Trust::Expired);
  }

  /// Reads the keychain (nothing is changed) and says what is there.
  #[test]
  fn the_keychain_can_be_listed() {
    let found = MacOs::store_certificates();
    for der in &found {
      let certificate = Cert::parse(der).expect("a certificate from the keychain");
      println!("{} ({:?}) {:?}", certificate.subject_text(), certificate.key_kind(), certificate.warnings(time::now()));
    }
    println!("{} certificates with a private key", found.len());
  }

  /// Signs with the first usable certificate of the keychain. It changes nothing there, but it uses a real
  /// key and makes the system ask whether it may, so it runs only when asked for: cargo test -- --ignored
  #[test]
  #[ignore]
  fn a_keychain_certificate_signs() {
    let found = MacOs::store_certificates();
    let (certificate, kind) = found.iter().filter_map(|der| Cert::parse(der).ok()).find_map(|cert| cert.key_kind().map(|kind| (cert, kind))).expect("a certificate with a key of a kind that can sign");
    let document = b"what is signed";
    let signer = crate::platform::StoreSigner { certificate: certificate.der.clone(), kind };
    let signature = cms::sign(&keys::sha256(document), &signer, std::slice::from_ref(&certificate)).unwrap().to_der();
    assert!(verify::check_cms(&signature, Some(&|hash: Hash| Ok(hash.digest(document)))).unwrap().intact());
    println!("signed with {}", certificate.subject_text());
  }
}
